import assert from "node:assert/strict";
import { test } from "node:test";

import type { RunCancellation } from "../connectors/types.ts";
import { InMemoryRunStore } from "../store/inMemoryRunStore.ts";
import { RunRegistry, type Settlement } from "./runRegistry.ts";
import {
  StallMonitor,
  type StallMonitorDeps,
  type StallNotice,
} from "./stallMonitor.ts";

const MIN = 60_000;

/** A registry and monitor on one hand-cranked clock: 15 min to the notice, 60
 * to the timeout, 2 for a cancellation to land. */
function harness(overrides: Partial<StallMonitorDeps> = {}) {
  let now = 0;
  const runs = new RunRegistry(new InMemoryRunStore(), () => now);
  const notices: StallNotice[] = [];
  const cancels: RunCancellation[] = [];
  const settled: { status: string; settlement: Settlement }[] = [];
  runs.useOnSettled((run, settlement) =>
    settled.push({ status: run.status, settlement }),
  );
  const monitor = new StallMonitor({
    runs,
    cancel: (request) => {
      cancels.push(request);
      return { cancelled: true };
    },
    notify: (notice) => notices.push(notice),
    policy: { noticeMs: 15 * MIN, timeoutMs: 60 * MIN, cancelGraceMs: 2 * MIN },
    now: () => now,
    ...overrides,
  });
  const at = (minutes: number) => {
    now = minutes * MIN;
    monitor.check();
  };
  const run = runs.open({
    sessionId: "s1",
    participantId: "w1",
    ingress: "tool",
  });
  return { runs, run, notices, cancels, settled, at };
}

test("a quiet run is announced once per silent stretch", () => {
  const h = harness();

  h.at(14);
  assert.equal(h.notices.length, 0, "not before the notice limit");
  h.at(15);
  h.at(20);
  assert.equal(h.notices.length, 1, "once, not on every check");
  assert.equal(h.notices[0].idleMs, 15 * MIN);
  assert.equal(h.notices[0].lastProgressAt, 0);

  h.at(21);
  h.runs.touch("s1", "w1");
  h.at(35);
  assert.equal(h.notices.length, 1, "progress restarts the clock");
  h.at(36);
  assert.equal(h.notices.length, 2, "a new silent stretch is announced again");
  assert.equal(h.notices[1].lastProgressAt, 21 * MIN);
});

test("a run that keeps showing progress is never flagged", () => {
  const h = harness();
  for (let minute = 10; minute <= 120; minute += 10) {
    h.runs.touch("s1", "w1");
    h.at(minute);
  }
  assert.equal(h.notices.length, 0);
  assert.equal(h.cancels.length, 0);
});

test("a run silent past the timeout is cancelled and settles failed with the reason", () => {
  const h = harness();

  h.at(60);
  assert.deepEqual(h.cancels, [
    { sessionId: "s1", participantId: "w1", runId: h.run.id },
  ]);
  assert.equal(h.settled.length, 0, "waits for the cancellation to land");

  // The connector settles the aborted run as a cancellation.
  h.runs.settle(h.run.id, "cancelled");
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].status, "failed", "a stall, not a user cancel");
  const error = h.settled[0].settlement.error;
  assert.ok(error instanceof Error);
  assert.equal(error.name, "StallTimeoutError");
  assert.equal(error.message, "no output for 60 min (stall timeout)");
});

test("a timed-out run that can't be cancelled settles failed at once", () => {
  const h = harness({ cancel: () => ({ cancelled: false }) });

  h.at(60);

  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].status, "failed");
  assert.match(String(h.settled[0].settlement.error), /stall timeout/);
});

test("a cancellation that never lands is settled failed after the grace", () => {
  const h = harness();

  h.at(60);
  h.at(61);
  assert.equal(h.settled.length, 0, "still within the grace");
  h.at(62);
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].status, "failed");
  assert.equal(h.cancels.length, 1, "cancelled once, not on every check");
});

test("a zero limit turns that step off", () => {
  const h = harness({
    policy: { noticeMs: 0, timeoutMs: 0, cancelGraceMs: 2 * MIN },
  });
  h.at(600);
  assert.equal(h.notices.length, 0);
  assert.equal(h.cancels.length, 0);
});
