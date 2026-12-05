import type {
  LaunchTurnResponse,
  LaunchTurnStatus,
  Run,
  RunId,
} from "@tangent/shared/contracts.ts";

import type {
  AgentDescriptor,
  AgentEvent,
  PromptPlacement,
  PromptSubmission,
} from "../pi/types.ts";
import type { Settlement } from "../runs/runRegistry.ts";
import { describeRunFailure } from "./causes.ts";

/** How long a settled turn stays readable, so a slow poller still gets it. */
export const SETTLED_TURN_RETENTION_MS = 60 * 60_000;
/** Hygiene bound on a turn whose Run never settles (e.g. a lost process). */
export const RUNNING_TURN_MAX_MS = 6 * 60 * 60_000;

export interface TurnTrackerLimits {
  settledRetentionMs: number;
  runningMaxMs: number;
}

interface Waiter {
  resolve: () => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

interface Turn {
  id: string;
  sessionId: string;
  conversationId: string;
  /** The participant expected to answer: the session's Prime. */
  participantId: string;
  status: LaunchTurnStatus;
  /** The Run Pi confirmed the prompt in; only output after that counts. */
  runId?: RunId;
  /** The Run opened on delivery, before Pi answered. Its output is held, never
   * published: an extension's work can land in it before Pi says what it did
   * with the prompt. */
  candidateRunId?: RunId;
  reply?: string;
  error?: string;
  waiters: Set<Waiter>;
  expiry: NodeJS.Timeout;
}

const NO_REPLY = "Prime finished the turn without a reply.";
const CANCELLED = "Prime's turn was cancelled before it replied.";
const FAILED = "Prime's turn failed.";
const STOPPED = "The session stopped before Prime replied.";
const TIMED_OUT = "Timed out waiting for Prime's reply.";
const MOVED_ON = "Prime moved on to other work before it replied.";
const SHARED =
  "Prime took another message into the same run, so its reply can't be told apart.";
const COMPETING =
  "Another prompt reached Prime before it answered, so its reply can't be told apart.";
const QUEUED =
  "Prime queued the prompt behind other work, so its reply can't be told apart.";

function unrefTimer(callback: () => void, ms: number): NodeJS.Timeout {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return timer;
}

/**
 * Follows the one Prime turn an HTTP session launch started, so a caller that
 * can't hold a socket can still read the reply. It reads the same agent event
 * stream the `agent:delta`/`agent:end` broadcasts come from and the Run
 * lifecycle, and never drives an agent itself.
 *
 * The turn id is the prompt's Message id, and only Prime's placements of that
 * Message move it (see `PiAgentManager.usePromptPlacement`). The Run opened on
 * delivery is a candidate whose output is held; Pi's own answer confirms the
 * Run (`started`/`queued`) and only output after it can be the reply, or drops
 * the prompt (`handled`/rejected/lost) and fails the turn whatever was held.
 * Pi gives no boundary between prompts that share a run, so the turn also
 * fails when its prompt is `queued` behind other work, when any other prompt
 * reaches Prime while it waits, or when another Message lands in its Run.
 * When in doubt the turn fails rather than return another prompt's answer.
 *
 * State is in memory: a turn outlives neither the process nor its retention
 * window.
 */
export class TurnTracker {
  private readonly turns = new Map<string, Turn>();
  private readonly bySession = new Map<string, Set<string>>();
  private readonly limits: TurnTrackerLimits;

  constructor(
    limits: TurnTrackerLimits = {
      settledRetentionMs: SETTLED_TURN_RETENTION_MS,
      runningMaxMs: RUNNING_TURN_MAX_MS,
    },
  ) {
    this.limits = limits;
  }

  /** Starts following a turn, before its prompt is posted. */
  begin(
    sessionId: string,
    conversationId: string,
    turnId: string,
    participantId: string,
  ): void {
    const turn: Turn = {
      id: turnId,
      sessionId,
      conversationId,
      participantId,
      status: "running",
      waiters: new Set(),
      expiry: unrefTimer(
        () => this.finish(turn, "failed", TIMED_OUT),
        this.limits.runningMaxMs,
      ),
    };
    this.turns.set(turnId, turn);
    const ids = this.bySession.get(sessionId);
    if (ids) ids.add(turnId);
    else this.bySession.set(sessionId, new Set([turnId]));
  }

  /**
   * Follows where Prime placed this turn's exact Message. A provisional Run
   * becomes a candidate whose output is held; Pi's confirmation binds the Run
   * and discards anything held, since only output after it answers the
   * prompt; a drop fails the turn whatever was held.
   */
  placed(placement: PromptPlacement): void {
    this.failSharers(placement);
    const turn = this.placedTurn(placement);
    if (!turn) return;
    if ("dropped" in placement) {
      this.finish(turn, "failed", placement.dropped);
      return;
    }
    if (placement.queued) {
      this.failAmbiguous(turn, QUEUED);
      return;
    }
    if (!placement.confirmed && turn.runId) return;
    bind(turn, placement.runId, placement.confirmed);
  }

  /**
   * Fails every turn still waiting on its prompt in this session when another
   * prompt reaches the same Prime: one carrying a different Message, or none
   * (an unknown sender is not proof of absence). The turn's own prompt, resent
   * or released from a hold, is not a competitor. The prompts themselves run
   * as usual; only the turn's claim to the reply ends.
   */
  submitted(submission: PromptSubmission): void {
    for (const turn of this.runningIn(submission.sessionId)) {
      if (
        turn.participantId === submission.agentId &&
        submission.messageId !== turn.id
      )
        this.failAmbiguous(turn, COMPETING);
    }
  }

  /** Fails any turn whose Run another Message was just placed in. */
  private failSharers(placement: PromptPlacement): void {
    if (!("runId" in placement)) return;
    for (const turn of this.runningIn(placement.sessionId)) {
      if (sharedBy(turn, placement)) this.failAmbiguous(turn, SHARED);
    }
  }

  /** Fails a turn whose reply can't be attributed, publishing none of it. */
  private failAmbiguous(turn: Turn, reason: string): void {
    clearOutput(turn);
    this.finish(turn, "failed", reason);
  }

  /** Settles a turn that can never run, e.g. Prime refused its prompt. */
  fail(turnId: string, reason: string): void {
    const turn = this.turns.get(turnId);
    if (turn?.status !== "running") return;
    this.finish(turn, "failed", describeRunFailure(reason) ?? FAILED);
  }

  /** Forgets a turn outright, waking any waiter with its last state. */
  drop(turnId: string): void {
    const turn = this.turns.get(turnId);
    if (turn) this.evict(turn);
  }

  /** Taps one agent event; only Prime in a followed turn's Conversation counts. */
  observe(sessionId: string, agent: AgentDescriptor, event: AgentEvent): void {
    if (agent.role !== "prime" || !event.runId) return;
    for (const turn of this.runningIn(sessionId)) {
      if (follows(turn, agent, event.runId)) recordOutput(turn, event);
    }
  }

  /** Settles the turn whose Run just settled. */
  settle(run: Run, settlement: Settlement): void {
    for (const turn of this.runningIn(run.sessionId)) {
      if (turn.runId === run.id) this.settleConfirmed(turn, run, settlement);
      else if (!turn.runId && turn.candidateRunId === run.id)
        this.settleCandidate(turn, run, settlement);
    }
  }

  /**
   * A confirmed Run ends the turn. Superseded means Pi went on to other work
   * before this Run settled, which is never taken as an answer.
   */
  private settleConfirmed(turn: Turn, run: Run, settlement: Settlement): void {
    if (settlement.superseded) {
      clearOutput(turn);
      this.finish(turn, "failed", MOVED_ON);
      return;
    }
    this.settleFromRun(turn, run, settlement);
  }

  /**
   * A candidate settling before Pi answered: a failure or cancellation means
   * no answer can follow; a clean finish was not the prompt's work (Pi starts
   * the prompt only after answering), so its output is dropped and the turn
   * waits for Pi's answer.
   */
  private settleCandidate(turn: Turn, run: Run, settlement: Settlement): void {
    if (run.status !== "completed") {
      this.finish(turn, "failed", turn.error ?? failureOf(run, settlement));
      return;
    }
    turn.candidateRunId = undefined;
    clearOutput(turn);
  }

  /** Fails the session's turns still running once its agents are gone. */
  abandonSession(sessionId: string): void {
    for (const turn of this.runningIn(sessionId))
      this.finish(turn, "failed", STOPPED);
  }

  /** The Conversation a session's turn runs in, or undefined for no such turn. */
  conversationOf(sessionId: string, turnId: string): string | undefined {
    return this.find(sessionId, turnId)?.conversationId;
  }

  /** The turn's current state, or undefined when the session has no such turn. */
  snapshot(sessionId: string, turnId: string): LaunchTurnResponse | undefined {
    const turn = this.find(sessionId, turnId);
    return turn ? snapshotOf(turn) : undefined;
  }

  /**
   * Answers at once when the turn is done, otherwise parks up to `timeoutMs`
   * for it to settle. An abort (the client went away) frees the waiter.
   */
  async wait(
    sessionId: string,
    turnId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<LaunchTurnResponse | undefined> {
    const turn = this.find(sessionId, turnId);
    if (!turn) return undefined;
    if (turn.status === "running" && timeoutMs > 0 && !signal?.aborted) {
      await this.park(turn, timeoutMs, signal);
    }
    return snapshotOf(turn);
  }

  /** Waiters parked across every turn, for leak checks. */
  waiterCount(): number {
    let count = 0;
    for (const turn of this.turns.values()) count += turn.waiters.size;
    return count;
  }

  private park(
    turn: Turn,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    return new Promise((resolve) => {
      const onAbort = (): void => release();
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => release(), timeoutMs),
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      const release = (): void => {
        if (!turn.waiters.delete(waiter)) return;
        clearTimeout(waiter.timer);
        waiter.cleanup();
        resolve();
      };
      turn.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private settleFromRun(turn: Turn, run: Run, settlement: Settlement): void {
    if (run.status === "completed" && turn.reply) {
      this.finish(turn, "completed");
      return;
    }
    this.finish(turn, "failed", turn.error ?? failureOf(run, settlement));
  }

  private finish(turn: Turn, status: LaunchTurnStatus, error?: string): void {
    if (turn.status !== "running") return;
    turn.status = status;
    turn.error = status === "completed" ? undefined : (error ?? turn.error);
    clearTimeout(turn.expiry);
    turn.expiry = unrefTimer(
      () => this.evict(turn),
      this.limits.settledRetentionMs,
    );
    this.wake(turn);
  }

  private evict(turn: Turn): void {
    clearTimeout(turn.expiry);
    this.wake(turn);
    if (this.turns.get(turn.id) === turn) this.turns.delete(turn.id);
    const ids = this.bySession.get(turn.sessionId);
    ids?.delete(turn.id);
    if (ids?.size === 0) this.bySession.delete(turn.sessionId);
  }

  private wake(turn: Turn): void {
    for (const waiter of [...turn.waiters]) {
      turn.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanup();
      waiter.resolve();
    }
  }

  /** The running turn whose prompt this is: same Message and session, placed
   * by the expected Prime in its own thread. */
  private placedTurn(placement: PromptPlacement): Turn | undefined {
    const turn = this.find(placement.sessionId, placement.messageId);
    if (turn?.status !== "running") return undefined;
    if (turn.participantId !== placement.agentId) return undefined;
    return turn.conversationId === placement.homeConversationId
      ? turn
      : undefined;
  }

  private find(sessionId: string, turnId: string): Turn | undefined {
    const turn = this.turns.get(turnId);
    return turn?.sessionId === sessionId ? turn : undefined;
  }

  private runningIn(sessionId: string): Turn[] {
    const ids = this.bySession.get(sessionId);
    if (!ids) return [];
    const running: Turn[] = [];
    for (const id of ids) {
      const turn = this.turns.get(id);
      if (turn?.status === "running") running.push(turn);
    }
    return running;
  }
}

/** Moves the turn onto `runId`, dropping anything held from before. */
function bind(turn: Turn, runId: RunId, confirmed: boolean): void {
  clearOutput(turn);
  if (confirmed) {
    turn.runId = runId;
    turn.candidateRunId = undefined;
  } else {
    turn.candidateRunId = runId;
  }
}

/** Whether another Message's placement lands in the Run this turn follows. */
function sharedBy(
  turn: Turn,
  placement: PromptPlacement & { runId: RunId },
): boolean {
  return (
    turn.id !== placement.messageId &&
    turn.participantId === placement.agentId &&
    followedRun(turn) === placement.runId
  );
}

/** The Run whose output the turn is following: confirmed, else candidate. */
function followedRun(turn: Turn): RunId | undefined {
  return turn.runId ?? turn.candidateRunId;
}

/** Whether this agent's event in `runId` is output the turn is following. */
function follows(turn: Turn, agent: AgentDescriptor, runId: RunId): boolean {
  return (
    followedRun(turn) === runId &&
    turn.participantId === agent.agentId &&
    turn.conversationId === agent.homeConversationId
  );
}

function clearOutput(turn: Turn): void {
  turn.reply = undefined;
  turn.error = undefined;
}

/** Why a Run that left no reply ended. */
function failureOf(run: Run, settlement: Settlement): string {
  if (run.status === "cancelled") return CANCELLED;
  if (run.status === "failed")
    return describeRunFailure(settlement.error) ?? FAILED;
  return NO_REPLY;
}

/** Keeps the bound Run's last finished message; a cut-short one is not a reply. */
function recordOutput(turn: Turn, event: AgentEvent): void {
  if (event.type === "end" && !event.aborted && event.content.trim()) {
    turn.reply = event.content;
    return;
  }
  if (event.type === "error") {
    turn.error = describeRunFailure(event.message) ?? FAILED;
  }
}

function snapshotOf(turn: Turn): LaunchTurnResponse {
  return {
    status: turn.status,
    done: turn.status !== "running",
    // Only a settled turn's confirmed Run has a reply; held output is not one.
    reply:
      turn.status !== "running" && turn.runId ? (turn.reply ?? null) : null,
    error: turn.status === "running" ? null : (turn.error ?? null),
  };
}
