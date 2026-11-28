import type { Run } from "@tangent/shared/contracts.ts";

import type { CancelResult, RunCancellation } from "../connectors/types.ts";
import type { RunRegistry } from "./runRegistry.ts";

const MINUTE_MS = 60_000;

/** How long an open Run may go without progress before it is announced, and
 * before it is stopped. A limit of `0` turns that step off. */
export interface StallPolicy {
  noticeMs: number;
  timeoutMs: number;
  /** How long a timed-out Run's cancellation may take to land before the Run is
   * settled `failed` without it, so a hung connector can't keep it open. */
  cancelGraceMs: number;
}

/** A Run that went quiet: how long, and since when (epoch ms). */
export interface StallNotice {
  run: Run;
  idleMs: number;
  lastProgressAt: number;
  timeoutMs: number;
}

/** Whether `idleMs` has reached a limit; a limit of `0` is never reached. */
function reached(idleMs: number, limitMs: number): boolean {
  return limitMs > 0 && idleMs >= limitMs;
}

/** The error a stall-timed-out Run settles `failed` with. */
export class StallTimeoutError extends Error {
  override name = "StallTimeoutError";

  constructor(limitMs: number) {
    super(
      `no output for ${Math.round(limitMs / MINUTE_MS)} min (stall timeout)`,
    );
  }
}

export interface StallMonitorDeps {
  runs: RunRegistry;
  /** Cancels a Run's work through its connector. */
  cancel: (request: RunCancellation) => CancelResult;
  /** Announces a Run that has gone quiet. */
  notify: (notice: StallNotice) => void;
  policy: StallPolicy;
  now?: () => number;
}

/**
 * Watches open Runs for silence. A Run that shows no progress (output, a tool
 * step) for {@link StallPolicy.noticeMs} is announced once per silent stretch,
 * so the user and a supervising Prime can tell a long Run from a stuck one. At
 * {@link StallPolicy.timeoutMs} it is cancelled and settles `failed` with a
 * {@link StallTimeoutError}, which surfaces as a `run-error` with its reason.
 */
export class StallMonitor {
  private readonly deps: StallMonitorDeps;
  private readonly now: () => number;
  /** The progress mark each Run was last announced at, so one silent stretch
   * is announced once and a later one is announced again. */
  private readonly noticed = new Map<string, number>();
  /** When each timed-out Run's cancellation was asked for. */
  private readonly timedOut = new Map<string, number>();

  constructor(deps: StallMonitorDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** Checks every open Run once. */
  check(): void {
    const open = this.deps.runs.listOpen();
    for (const run of open) this.checkRun(run);
    const live = new Set(open.map((run) => run.id));
    for (const map of [this.noticed, this.timedOut]) {
      for (const id of map.keys()) if (!live.has(id)) map.delete(id);
    }
  }

  /** Checks on an interval until the returned stop is called. */
  start(intervalMs = MINUTE_MS): () => void {
    const timer = setInterval(() => this.check(), intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private checkRun(run: Run): void {
    const last = this.deps.runs.lastProgressAt(run.id);
    if (last === undefined) return;
    const idleMs = this.now() - last;
    const { noticeMs, timeoutMs } = this.deps.policy;
    if (reached(idleMs, timeoutMs)) {
      this.stop(run);
    } else if (reached(idleMs, noticeMs) && this.noticed.get(run.id) !== last) {
      this.noticed.set(run.id, last);
      this.deps.notify({ run, idleMs, lastProgressAt: last, timeoutMs });
    }
  }

  /** Cancels a timed-out Run so it settles `failed`, or settles it `failed`
   * outright when it can't be cancelled or the cancellation never lands. */
  private stop(run: Run): void {
    const { runs, cancel, policy } = this.deps;
    const askedAt = this.timedOut.get(run.id);
    if (askedAt !== undefined) {
      // Settles with the failure `failOnSettle` recorded.
      if (this.now() - askedAt >= policy.cancelGraceMs) {
        runs.settle(run.id, "failed");
      }
      return;
    }
    const error = new StallTimeoutError(policy.timeoutMs);
    this.timedOut.set(run.id, this.now());
    runs.failOnSettle(run.id, error);
    const { cancelled } = cancel({
      sessionId: run.sessionId,
      participantId: run.participantId,
      runId: run.id,
    });
    if (!cancelled) runs.settle(run.id, "failed", error);
  }
}
