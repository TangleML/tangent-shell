import assert from "node:assert/strict";
import { test } from "node:test";

import type { Run, RunStatus } from "@tangent/shared/contracts.ts";

import type { AgentDescriptor, AgentEvent } from "../pi/types.ts";
import { TurnTracker } from "./turnTracker.ts";

const PRIME: AgentDescriptor = {
  agentId: "prime",
  role: "prime",
  name: "Prime",
  homeConversationId: "conv-prime",
};

const WORKER: AgentDescriptor = {
  agentId: "sub-1",
  role: "subagent",
  name: "Worker",
  homeConversationId: "conv-sub-1",
};

function run(id: string, status: RunStatus, sessionId = "s1"): Run {
  const now = new Date().toISOString();
  return {
    id,
    sessionId,
    participantId: "prime",
    homeConversationId: "conv-prime",
    status,
    ingress: "reaction",
    createdAt: now,
    updatedAt: now,
  };
}

function end(runId: string, content: string, aborted = false): AgentEvent {
  return {
    type: "end",
    messageId: `m-${content.length}`,
    content,
    thinking: "",
    runId,
    ...(aborted ? { aborted } : {}),
  };
}

/** Reports where Prime placed a Message's prompt, as PiAgentManager does. */
function place(
  turns: TurnTracker,
  where:
    | { runId: string; confirmed: boolean; queued?: boolean }
    | { dropped: string },
  {
    messageId = "t1",
    sessionId = "s1",
    agentId = "prime",
    homeConversationId = "conv-prime",
  } = {},
): void {
  turns.placed({ sessionId, agentId, homeConversationId, messageId, ...where });
}

/** Pi confirms the turn's own prompt in `runId` (`started` or `queued`). */
function open(turns: TurnTracker, runId: string): void {
  place(turns, { runId, confirmed: true });
}

/** The server opens `runId` for the prompt, before Pi has answered. */
function provisional(turns: TurnTracker, runId: string): void {
  place(turns, { runId, confirmed: false });
}

function tracker(): TurnTracker {
  const turns = new TurnTracker();
  turns.begin("s1", "conv-prime", "t1", "prime");
  return turns;
}

test("a turn whose Run completes with a reply is done with that reply", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "Here is the answer."));
  assert.equal(turns.snapshot("s1", "t1")?.done, false);

  turns.settle(run("r1", "completed"), { superseded: false });

  assert.deepEqual(turns.snapshot("s1", "t1"), {
    status: "completed",
    done: true,
    reply: "Here is the answer.",
    error: null,
  });
});

test("the reply is Prime's last finished message, not an earlier one", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "Let me check."));
  turns.observe("s1", PRIME, end("r1", "   "));
  turns.observe("s1", PRIME, end("r1", "Final answer."));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "Final answer.");
});

test("a Run that ends without any text fails the turn with no reply", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", ""));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.deepEqual(turns.snapshot("s1", "t1"), {
    status: "failed",
    done: true,
    reply: null,
    error: "Prime finished the turn without a reply.",
  });
});

test("a cut-short message is not a reply and a cancelled Run fails the turn", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "Half an ans", true));
  turns.settle(run("r1", "cancelled"), { superseded: false });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.equal(snapshot?.reply, null);
  assert.match(snapshot?.error ?? "", /cancelled/);
});

test("a failed Run reports its error with credentials redacted", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.settle(run("r1", "failed"), {
    superseded: false,
    error: "upstream said 401 for Bearer abc.def.ghi",
  });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.ok(snapshot?.error?.includes("401"));
  assert.ok(!snapshot?.error?.includes("abc.def.ghi"));
});

test("an agent error event names why the turn failed", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, {
    type: "error",
    message: "model overloaded",
    runId: "r1",
  });
  turns.settle(run("r1", "failed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.error, "model overloaded");
});

test("a run that failed after a partial message is failed, keeping the text", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "Looking into it"));
  turns.settle(run("r1", "failed"), { superseded: false, error: "boom" });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.equal(snapshot?.reply, "Looking into it");
  assert.equal(snapshot?.error, "boom");
});

test("events from another Run, a sub-agent, or another session are ignored", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r-other", "not mine"));
  turns.observe("s1", WORKER, end("r1", "a worker's report"));
  turns.observe("s2", PRIME, end("r1", "another session"));
  turns.settle(run("r-other", "completed"), { superseded: false });
  turns.settle(run("r1", "completed", "s2"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.status, "running");

  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.status, "failed");
});

test("output from a Run the prompt was never placed in is not a reply", () => {
  const turns = tracker();
  turns.observe("s1", PRIME, end("r-stray", "unrelated output"));
  const confirmed = (runId: string) => ({ runId, confirmed: true });
  place(turns, confirmed("r-other-msg"), { messageId: "another-message" });
  place(turns, confirmed("r-elsewhere"), { homeConversationId: "conv-sub" });
  place(turns, confirmed("r-other-session"), { sessionId: "s2" });
  place(turns, confirmed("r-worker"), { agentId: "sub-1" });
  turns.observe(
    "s1",
    PRIME,
    end("r-other-msg", "the same person's other message"),
  );
  turns.settle(run("r-other-msg", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.status, "running");

  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "the prompt's answer"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "the prompt's answer");
});

test("a later message's Run never replaces the Run the prompt was placed in", () => {
  const turns = tracker();
  open(turns, "r1");
  place(
    turns,
    { runId: "r2", confirmed: true },
    { messageId: "later-message" },
  );
  turns.observe("s1", PRIME, end("r2", "a later message's answer"));
  turns.observe("s1", PRIME, end("r1", "mine"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "mine");
});

test("a prompt queued into the Run in flight follows that Run, even if it settles at once", () => {
  const turns = tracker();
  open(turns, "r-busy");
  turns.observe("s1", PRIME, end("r-busy", "covers both"));
  turns.settle(run("r-busy", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "covers both");
});

test("Pi starting the prompt in a new Run drops the provisional Run's output", () => {
  const turns = tracker();
  provisional(turns, "r-provisional");
  turns.observe("s1", PRIME, end("r-provisional", "an extension's output"));
  open(turns, "r-started");
  turns.settle(run("r-provisional", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.status, "running");
  turns.observe("s1", PRIME, end("r-started", "for this prompt"));
  turns.settle(run("r-started", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "for this prompt");
});

test("output and a clean settle before Pi answers are never published", () => {
  const turns = tracker();
  provisional(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "an extension's reply"));
  assert.equal(turns.snapshot("s1", "t1")?.reply, null);
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.deepEqual(turns.snapshot("s1", "t1"), {
    status: "running",
    done: false,
    reply: null,
    error: null,
  });
});

test("a prompt handled after provisional output and settle fails, not completes", () => {
  const turns = tracker();
  provisional(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "an extension's reply"));
  turns.settle(run("r1", "completed"), { superseded: false });
  place(turns, { dropped: "The agent handled the prompt without a reply." });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.equal(snapshot?.reply, null);
});

test("a prompt rejected while its provisional Run is still running fails", () => {
  const turns = tracker();
  provisional(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "an extension's reply"));
  place(turns, { dropped: "The agent rejected the prompt." });
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.status, "failed");
});

test("a provisional Run that fails or is cancelled before Pi answers fails the turn", () => {
  for (const status of ["failed", "cancelled"] as const) {
    const turns = tracker();
    provisional(turns, "r1");
    turns.settle(run("r1", status), { superseded: false, error: "boom" });
    assert.equal(turns.snapshot("s1", "t1")?.status, "failed", status);
  }
});

test("confirming the provisional Run discards what it produced before the answer", () => {
  const turns = tracker();
  provisional(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "before the answer"));
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "after the answer"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "after the answer");
});

test("a queued prompt whose Run settles straight after the answer fails without a reply", () => {
  const turns = tracker();
  provisional(turns, "r-busy");
  turns.observe("s1", PRIME, end("r-busy", "the previous prompt's answer"));
  open(turns, "r-busy");
  turns.settle(run("r-busy", "completed"), { superseded: false });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.equal(snapshot?.reply, null);
});

test("a provisional placement never overrides a confirmed one", () => {
  const turns = tracker();
  open(turns, "r1");
  provisional(turns, "r2");
  turns.observe("s1", PRIME, end("r2", "not mine"));
  turns.observe("s1", PRIME, end("r1", "mine"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "mine");
});

test("a dropped prompt fails the turn with the reason", () => {
  const turns = tracker();
  place(turns, { dropped: "The agent handled the prompt without a reply." });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.match(snapshot?.error ?? "", /without a reply/);
});

test("another message's dropped prompt leaves the turn alone", () => {
  const turns = tracker();
  place(turns, { dropped: "nope" }, { messageId: "other" });
  place(turns, { dropped: "nope" }, { homeConversationId: "conv-sub" });
  place(turns, { dropped: "nope" }, { agentId: "sub-1" });
  assert.equal(turns.snapshot("s1", "t1")?.status, "running");
});

test("a provisional Run superseded by the prompt's own started Run follows it", () => {
  const turns = tracker();
  provisional(turns, "r1");
  turns.settle(run("r1", "completed"), { superseded: true });
  open(turns, "r2");
  turns.observe("s1", PRIME, end("r2", "answer from the prompt's run"));
  turns.settle(run("r2", "completed"), { superseded: false });
  assert.equal(
    turns.snapshot("s1", "t1")?.reply,
    "answer from the prompt's run",
  );
});

/** A confirmed Run that another prompt's Run supersedes, after `said`. */
function supersededAfter(said: string) {
  const turns = tracker();
  open(turns, "r1");
  if (said) turns.observe("s1", PRIME, end("r1", said));
  turns.settle(run("r1", "completed"), { superseded: true });
  place(turns, { runId: "r2", confirmed: true }, { messageId: "later" });
  turns.observe("s1", PRIME, end("r2", "the later prompt's answer"));
  return turns.snapshot("s1", "t1");
}

test("a confirmed Run superseded by other work fails the turn, reply or not", () => {
  for (const said of ["", "partial"]) {
    const snapshot = supersededAfter(said);
    assert.equal(snapshot?.status, "failed");
    assert.match(snapshot?.error ?? "", /moved on/);
    assert.notEqual(snapshot?.reply, "the later prompt's answer");
  }
});

test("a refusal reason is redacted like a run failure", () => {
  const turns = tracker();
  turns.fail("t1", "refused with Bearer abc.def.ghi");
  assert.ok(!turns.snapshot("s1", "t1")?.error?.includes("abc.def.ghi"));
});

test("a turn is only visible under its own session", () => {
  const turns = tracker();
  assert.equal(turns.snapshot("s2", "t1"), undefined);
  assert.equal(turns.conversationOf("s2", "t1"), undefined);
  assert.equal(turns.conversationOf("s1", "t1"), "conv-prime");
});

test("fail settles a running turn and leaves a settled one alone", () => {
  const turns = tracker();
  turns.fail("t1", "Prime refused.");
  turns.fail("t1", "second reason");
  assert.equal(turns.snapshot("s1", "t1")?.error, "Prime refused.");
});

test("abandonSession fails the session's running turns", () => {
  const turns = tracker();
  turns.abandonSession("s1");
  assert.match(turns.snapshot("s1", "t1")?.error ?? "", /stopped/);
});

test("wait times out while the turn is still running", async () => {
  const turns = tracker();
  const started = Date.now();
  const snapshot = await turns.wait("s1", "t1", 30);
  assert.ok(Date.now() - started >= 25);
  assert.deepEqual(snapshot, {
    status: "running",
    done: false,
    reply: null,
    error: null,
  });
  assert.equal(turns.waiterCount(), 0);
});

test("wait resolves as soon as the turn settles", async () => {
  const turns = tracker();
  open(turns, "r1");
  const waiting = turns.wait("s1", "t1", 10_000);
  turns.observe("s1", PRIME, end("r1", "done"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal((await waiting)?.reply, "done");
  assert.equal(turns.waiterCount(), 0);
});

test("wait answers at once for a turn that settled before the poll", async () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "early"));
  turns.settle(run("r1", "completed"), { superseded: false });
  const started = Date.now();
  assert.equal((await turns.wait("s1", "t1", 10_000))?.reply, "early");
  assert.ok(Date.now() - started < 1_000);
});

test("aborting a parked wait frees its waiter", async () => {
  const turns = tracker();
  const controller = new AbortController();
  const waiting = turns.wait("s1", "t1", 10_000, controller.signal);
  assert.equal(turns.waiterCount(), 1);
  controller.abort();
  assert.equal((await waiting)?.done, false);
  assert.equal(turns.waiterCount(), 0);
});

test("an already-aborted wait never parks", async () => {
  const turns = tracker();
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    (await turns.wait("s1", "t1", 10_000, controller.signal))?.done,
    false,
  );
  assert.equal(turns.waiterCount(), 0);
});

test("concurrent waiters all wake on settle", async () => {
  const turns = tracker();
  open(turns, "r1");
  const waits = [1, 2, 3].map(() => turns.wait("s1", "t1", 10_000));
  turns.observe("s1", PRIME, end("r1", "for everyone"));
  turns.settle(run("r1", "completed"), { superseded: false });
  for (const snapshot of await Promise.all(waits))
    assert.equal(snapshot?.reply, "for everyone");
  assert.equal(turns.waiterCount(), 0);
});

test("wait on an unknown turn answers undefined without parking", async () => {
  const turns = tracker();
  assert.equal(await turns.wait("s1", "nope", 10_000), undefined);
  assert.equal(await turns.wait("s2", "t1", 10_000), undefined);
});

test("a settled turn is evicted after its retention window", async () => {
  const turns = new TurnTracker({
    settledRetentionMs: 20,
    runningMaxMs: 60_000,
  });
  turns.begin("s1", "conv-prime", "t1", "prime");
  turns.fail("t1", "nope");
  assert.ok(turns.snapshot("s1", "t1"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(turns.snapshot("s1", "t1"), undefined);
});

test("a turn whose Run never settles times out and wakes its waiters", async () => {
  const turns = new TurnTracker({
    settledRetentionMs: 60_000,
    runningMaxMs: 20,
  });
  turns.begin("s1", "conv-prime", "t1", "prime");
  const snapshot = await turns.wait("s1", "t1", 10_000);
  assert.equal(snapshot?.status, "failed");
  assert.match(snapshot?.error ?? "", /Timed out/);
});

test("drop forgets a turn and wakes its waiters", async () => {
  const turns = tracker();
  const waiting = turns.wait("s1", "t1", 10_000);
  turns.drop("t1");
  assert.equal((await waiting)?.done, false);
  assert.equal(turns.snapshot("s1", "t1"), undefined);
  assert.equal(turns.waiterCount(), 0);
});

test("another message queued into the turn's confirmed Run fails it, publishing nothing", () => {
  const turns = tracker();
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "the launch's answer so far"));
  place(turns, { runId: "r1", confirmed: true }, { messageId: "ui-prompt" });
  turns.observe("s1", PRIME, end("r1", "the UI prompt's answer"));
  turns.settle(run("r1", "completed"), { superseded: false });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.equal(snapshot?.reply, null);
  assert.match(snapshot?.error ?? "", /same run/);
});

test("a turn queued into a Run that already carries another message fails", () => {
  const turns = tracker();
  place(turns, { runId: "r-ui", confirmed: true }, { messageId: "ui-prompt" });
  place(turns, { runId: "r-ui", confirmed: true, queued: true });
  turns.observe("s1", PRIME, end("r-ui", "an answer to both, or either"));
  turns.settle(run("r-ui", "completed"), { superseded: false });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.equal(snapshot?.reply, null);
});
test("another message in the turn's provisional Run fails it too", () => {
  const turns = tracker();
  provisional(turns, "r1");
  place(turns, { runId: "r1", confirmed: true }, { messageId: "ui-prompt" });
  assert.equal(turns.snapshot("s1", "t1")?.status, "failed");
});

test("other messages in other Runs, sessions or agents leave the turn alone", () => {
  const turns = tracker();
  open(turns, "r1");
  const confirmed = (runId: string) => ({ runId, confirmed: true });
  place(turns, confirmed("r2"), { messageId: "ui-prompt" });
  place(turns, confirmed("r1"), { messageId: "ui-prompt", sessionId: "s2" });
  place(turns, confirmed("r1"), { messageId: "ui-prompt", agentId: "sub-1" });
  turns.observe("s1", PRIME, end("r1", "mine"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.reply, "mine");
});

/** Another prompt written to an agent's process. */
function submit(
  turns: TurnTracker,
  messageId: string | undefined,
  { sessionId = "s1", agentId = "prime" } = {},
): void {
  turns.submitted({ sessionId, agentId, ...(messageId ? { messageId } : {}) });
}

test("another prompt reaching Prime while the turn waits fails it with nothing published", () => {
  for (const other of ["ui-prompt", undefined]) {
    const turns = tracker();
    open(turns, "r1");
    turns.observe("s1", PRIME, end("r1", "partial"));
    submit(turns, other);
    const snapshot = turns.snapshot("s1", "t1");
    assert.equal(snapshot?.status, "failed", String(other));
    assert.equal(snapshot?.reply, null);
  }
});

test("the turn's own prompt resubmitted, or prompts elsewhere, are not competitors", () => {
  const turns = tracker();
  provisional(turns, "r1");
  submit(turns, "t1");
  submit(turns, "ui-prompt", { sessionId: "s2" });
  submit(turns, "ui-prompt", { agentId: "sub-1" });
  assert.equal(turns.snapshot("s1", "t1")?.status, "running");
});

test("a failed turn can't be revived by its own later placement", () => {
  const turns = tracker();
  submit(turns, "ui-prompt");
  open(turns, "r1");
  turns.observe("s1", PRIME, end("r1", "too late"));
  turns.settle(run("r1", "completed"), { superseded: false });
  assert.equal(turns.snapshot("s1", "t1")?.status, "failed");
  assert.equal(turns.snapshot("s1", "t1")?.reply, null);
});

test("a prompt Pi confirms as queued fails the turn", () => {
  const turns = tracker();
  provisional(turns, "r1");
  place(turns, { runId: "r-busy", confirmed: true, queued: true });
  const snapshot = turns.snapshot("s1", "t1");
  assert.equal(snapshot?.status, "failed");
  assert.match(snapshot?.error ?? "", /queued/);
});
