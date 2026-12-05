import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { MemoryResolver } from "../memory/resolver.ts";
import { PiAgentManager, PRIME_AGENT_ID } from "../pi/piAgentManager.ts";
import type { ConversationEventSink } from "../pi/types.ts";
import { RunRegistry } from "../runs/runRegistry.ts";
import { InMemoryRunStore } from "../store/inMemoryRunStore.ts";
import { InMemoryUsageStore } from "../store/inMemoryUsageStore.ts";
import { TurnTracker } from "./turnTracker.ts";

// Drives a real PiAgentManager over a fake Pi process, wired to the tracker the
// way index.ts wires them, through the RPC orderings the pinned Pi (1.6) uses:
// `started` is answered before the prompt runs, while extension commands and
// input handlers run before a `handled` answer and may start work of their own.

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  readonly stdin = {
    write: (chunk: string): boolean => {
      this.writes.push(chunk);
      return true;
    },
  };

  kill(): boolean {
    return true;
  }
}

function stubResolver(): MemoryResolver {
  const resolution = () => ({
    init: () => {},
    preamble: () => "",
    sources: () => [],
    spawnPlan: () => ({
      env: {},
      extensionPaths: [],
      allowlistTools: [],
      deniedTools: [],
    }),
  });
  return {
    resolveDefault: resolution,
    resolve: async () => resolution(),
  } as unknown as MemoryResolver;
}

/** Speaks Pi's side of the RPC stdio on one fake process. */
function piDriver(child: FakeChild) {
  const emit = (event: Record<string, unknown>) =>
    child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
  const promptIds = () =>
    child.writes
      .map((line) => JSON.parse(line) as { id: string; type: string })
      .filter((command) => command.type === "prompt")
      .map((command) => command.id);
  const answer = (data: unknown, id = promptIds().at(-1), success = true) =>
    emit({ type: "response", id, command: "prompt", success, data });
  const say = (text: string) => {
    emit({ type: "message_start", message: { role: "assistant" } });
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: text },
    });
    emit({
      type: "message_end",
      message: { role: "assistant", content: text },
    });
  };
  const settle = (aborted = false) => {
    emit({ type: "agent_end" });
    emit({ type: "agent_settled", aborted });
  };
  return { emit, answer, say, settle };
}

/** A PiAgentManager over fake processes, its events and Runs fed to `turns`. */
function managerFor(turns: TurnTracker, children: FakeChild[]) {
  const fakeSpawn = (() => {
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcessWithoutNullStreams;
  }) as unknown as typeof spawn;
  const runs = new RunRegistry(new InMemoryRunStore());
  const sink: ConversationEventSink = {
    onAgentEvent: (sessionId, agent, event) =>
      turns.observe(sessionId, agent, event),
    onSubagentUpdate: () => {},
    onAgentMessage: () => {},
    onSessionStatus: () => {},
  };
  const pi = new PiAgentManager(
    sink,
    stubResolver(),
    runs,
    new InMemoryUsageStore(),
    undefined,
    () => [],
    fakeSpawn,
  );
  runs.useOnSettled((run, settlement) => {
    turns.settle(run, settlement);
    pi.recordSettled(run, settlement);
  });
  pi.usePromptPlacement((placement) => turns.placed(placement));
  pi.usePromptSubmission((submission) => turns.submitted(submission));
  pi.useOnDisposed((sessionId) => turns.abandonSession(sessionId));
  return pi;
}

/** A manager and tracker wired as in index.ts, plus Pi's side of the stdio. */
async function wired() {
  const children: FakeChild[] = [];
  const turns = new TurnTracker();
  const pi = managerFor(turns, children);
  // A session of its own per test: Pi's prompt files live under a directory
  // named for the session, which disposing removes, and other suites running
  // alongside use their own fixed ids.
  const session = `turn-tracker-pi-${randomUUID()}`;
  await pi.ensure(session, path.join(tmpdir(), session));
  const child = children[0] as FakeChild;
  const send = (messageId: string | undefined, text = "prompt") =>
    pi.sendToAgent({
      sessionId: session,
      agentId: PRIME_AGENT_ID,
      text,
      ...(messageId ? { messageId } : {}),
    });
  const follow = (turnId: string) =>
    turns.begin(session, PRIME_AGENT_ID, turnId, PRIME_AGENT_ID);
  const state = (turnId: string) => turns.snapshot(session, turnId);
  const dispose = () => pi.dispose(session);
  const abort = () => pi.abort(session, PRIME_AGENT_ID);
  return {
    pi,
    child,
    children,
    send,
    follow,
    state,
    dispose,
    abort,
    ...piDriver(child),
  };
}

test("an idle prompt Pi starts completes with the reply its own Run produced", async () => {
  const h = await wired();
  h.follow("m1");
  h.send("m1");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.say("the answer");
  h.settle();
  assert.deepEqual(h.state("m1"), {
    status: "completed",
    done: true,
    reply: "the answer",
    error: null,
  });
  h.dispose();
});

test("extension work that replies and settles before a handled answer never completes the turn", async () => {
  const h = await wired();
  h.follow("m1");
  h.send("m1", "/command");
  h.emit({ type: "agent_start" });
  h.say("an extension's reply");
  h.settle();
  assert.equal(h.state("m1")?.status, "running", "nothing is published yet");
  h.answer({ disposition: "handled" });
  const state = h.state("m1");
  assert.equal(state?.status, "failed");
  assert.equal(state?.reply, null);
  h.dispose();
});

test("extension work that replies before a rejection fails the turn", async () => {
  const h = await wired();
  h.follow("m1");
  h.send("m1");
  h.emit({ type: "agent_start" });
  h.say("an extension's reply");
  h.answer(undefined, undefined, false);
  h.settle();
  assert.equal(h.state("m1")?.status, "failed");
  assert.equal(h.state("m1")?.reply, null);
  h.dispose();
});

test("extension output before Pi starts the prompt in a new Run is discarded", async () => {
  const h = await wired();
  h.follow("m1");
  h.send("m1");
  h.emit({ type: "agent_start" });
  h.say("an extension's reply");
  h.settle();
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.say("the prompt's answer");
  h.settle();
  assert.equal(h.state("m1")?.reply, "the prompt's answer");
  h.dispose();
});

test("a prompt queued into a Run that settles straight after the answer fails without a reply", async () => {
  const h = await wired();
  h.send(undefined, "earlier work");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.say("the earlier work's answer");
  h.follow("m1");
  h.send("m1");
  h.answer({ disposition: "queued" });
  h.settle();
  assert.equal(h.state("m1")?.status, "failed");
  assert.equal(h.state("m1")?.reply, null);
  h.dispose();
});

test("a launch Pi queues behind earlier work fails, even with output after the answer", async () => {
  const h = await wired();
  h.send(undefined, "earlier work");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.follow("m1");
  h.send("m1");
  h.say("the earlier work's answer");
  h.answer({ disposition: "queued" });
  h.say("an answer to one of the two prompts");
  h.settle();
  assert.equal(h.state("m1")?.status, "failed");
  assert.equal(h.state("m1")?.reply, null);
  h.dispose();
});
test("a prompt with no disposition in Pi's answer fails rather than guess", async () => {
  const h = await wired();
  h.follow("m1");
  h.send("m1");
  h.answer({});
  assert.equal(h.state("m1")?.status, "failed");
  h.dispose();
});

test("a queued prompt cleared by an abort fails the turn", async () => {
  const h = await wired();
  h.send(undefined, "earlier work");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.follow("m1");
  h.send("m1");
  assert.equal(h.abort(), true);
  assert.equal(h.state("m1")?.status, "failed");
  h.dispose();
});

test("a prompt its process dies before answering fails the turn", async () => {
  const h = await wired();
  h.send(undefined, "earlier work");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.follow("m1");
  h.send("m1");
  h.dispose();
  assert.equal(h.state("m1")?.status, "failed");
});

test("a confirmed Run superseded by another prompt's Run never takes its answer", async () => {
  const h = await wired();
  h.follow("m1");
  h.send("m1");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.follow("m2");
  h.send("m2", "the same person's next prompt");
  h.answer({ disposition: "started" }, undefined);
  h.say("the next prompt's answer");
  h.settle();
  const state = h.state("m1");
  assert.equal(state?.status, "failed");
  assert.notEqual(state?.reply, "the next prompt's answer");
  h.dispose();
});

test("a prompt held through an abort keeps its Message and binds once written", async () => {
  const h = await wired();
  h.send(undefined, "earlier work");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.abort();
  h.follow("m1");
  h.send("m1");
  h.settle(true);
  const abortId = h.child.writes
    .map((line) => JSON.parse(line) as { id: string; type: string })
    .find((command) => command.type === "abort")?.id;
  h.emit({ type: "response", id: abortId, command: "abort", success: true });
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.say("answer after the abort");
  h.settle();
  assert.equal(h.state("m1")?.reply, "answer after the abort");
  h.dispose();
});

test("a later UI prompt Pi queues into the launch's Run fails the turn without touching the Run", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.say("the launch's answer so far");
  h.send("ui-prompt", "the same person's later UI prompt");
  h.answer({ disposition: "queued" });
  const state = h.state("launch");
  assert.equal(state?.status, "failed");
  assert.equal(state?.reply, null);
  h.say("the UI prompt's answer");
  h.settle();
  assert.equal(h.state("launch")?.reply, null);
  h.dispose();
});

test("a launch Pi queues into a Run already serving a UI prompt fails the turn", async () => {
  const h = await wired();
  h.send("ui-prompt", "an earlier UI prompt");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.follow("launch");
  h.send("launch");
  h.answer({ disposition: "queued" });
  h.say("an answer to one of them");
  h.settle();
  assert.equal(h.state("launch")?.status, "failed");
  assert.equal(h.state("launch")?.reply, null);
  h.dispose();
});

test("another prompt submitted before Pi answers the launch fails it for good", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.send("ui-prompt", "a UI prompt sent before Pi answered");
  assert.equal(h.state("launch")?.status, "failed");
  h.answer({ disposition: "started" }, undefined);
  h.emit({ type: "agent_start" });
  h.say("an answer to one of them");
  h.settle();
  const state = h.state("launch");
  assert.equal(state?.status, "failed");
  assert.equal(state?.reply, null);
  assert.match(state?.error ?? "", /Another prompt/);
  h.dispose();
});

test("a prompt with no Message reaching Prime while the launch waits fails it", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.send(undefined, "an extension's or trigger's prompt");
  assert.equal(h.state("launch")?.status, "failed");
  h.dispose();
});

test("prompts after the launch has settled leave its answer alone", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.say("the answer");
  h.settle();
  h.send("ui-prompt", "a later UI prompt");
  h.answer({ disposition: "started" });
  assert.equal(h.state("launch")?.reply, "the answer");
  h.dispose();
});

test("an extension command with no Message after binding, replying before its handled answer, fails the launch", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.send(undefined, "/extension-command");
  h.say("the extension command's reply");
  h.settle();
  h.answer({ disposition: "handled" });
  const state = h.state("launch");
  assert.equal(state?.status, "failed");
  assert.equal(state?.reply, null);
  h.dispose();
});

test("an extension command with no Message during the launch's preflight fails the launch", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.send(undefined, "/extension-command");
  h.emit({ type: "agent_start" });
  h.say("the extension command's reply");
  h.settle();
  h.answer({ disposition: "handled" });
  h.answer({ disposition: "started" }, undefined);
  const state = h.state("launch");
  assert.equal(state?.status, "failed");
  assert.equal(state?.reply, null);
  h.dispose();
});

test("a delivery with no Message queued into the launch's Run fails the launch", async () => {
  const h = await wired();
  h.follow("launch");
  h.send("launch");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.send(undefined, "a relay report or memory notice with no Message");
  h.answer({ disposition: "queued" });
  h.say("the follow-up's answer");
  h.settle();
  assert.equal(h.state("launch")?.status, "failed");
  assert.equal(h.state("launch")?.reply, null);
  h.dispose();
});

test("a crashed process's late output after its respawn never answers the fresh launch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await wired();
  h.send(undefined, "earlier work");
  h.answer({ disposition: "started" });
  h.emit({ type: "agent_start" });
  h.child.emit("exit", 1, null);
  t.mock.timers.tick(1_000);
  await Promise.resolve();
  const fresh = h.children[1];
  assert.ok(fresh, "the supervisor respawned Prime");

  h.follow("launch");
  h.send("launch");
  const live = piDriver(fresh);
  live.answer(
    { disposition: "started" },
    fresh.writes
      .map((line) => JSON.parse(line) as { id: string; type: string })
      .filter((command) => command.type === "prompt")
      .at(-1)?.id,
  );
  live.emit({ type: "agent_start" });

  h.say("the crashed process's buffered answer");
  h.settle();
  assert.equal(h.state("launch")?.status, "running", "stale output is ignored");

  live.say("the live process's answer");
  live.settle();
  assert.equal(h.state("launch")?.reply, "the live process's answer");
  h.dispose();
});
