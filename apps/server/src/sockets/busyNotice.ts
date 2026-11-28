import type { Run, RunId } from "@tangent/shared/contracts.ts";

import type { RunRegistry } from "../runs/runRegistry.ts";

/**
 * Tells a human that their message to a busy Prime is queued. A message that
 * finds Prime mid-run waits as a follow-up until that run ends, which for a
 * long or stuck run can be hours; without a word in the thread it reads as
 * ignored. Once per run, so a burst of messages gets one notice, not one each.
 *
 * Process-local, like the run registry it reads: an open run only exists while
 * the process that opened it lives.
 */
export class BusyNotices {
  private readonly runs: Pick<RunRegistry, "current">;
  /** The last run noticed per participant; a newer run replaces it. */
  private readonly noticed = new Map<string, RunId>();

  constructor(runs: Pick<RunRegistry, "current">) {
    this.runs = runs;
  }

  /**
   * The open run a message to this participant would queue behind, when it has
   * not been noticed yet. Read before the message is posted: a message that
   * finds the participant idle opens a run of its own.
   */
  claim(sessionId: string, participantId: string): Run | undefined {
    const run = this.runs.current(sessionId, participantId);
    if (!run) return undefined;
    const key = `${sessionId}\u0000${participantId}`;
    if (this.noticed.get(key) === run.id) return undefined;
    this.noticed.set(key, run.id);
    return run;
  }
}

/** The notice posted under a human message that queued behind `run`. */
export function busyNoticeText(run: Run): string {
  const started = new Date(run.createdAt).toISOString().slice(11, 16);
  return (
    `Your message is queued: Prime is in a run that started at ${started} ` +
    `UTC and reads it when that run ends. To reach it sooner, steer it into ` +
    `the run or stop the run.`
  );
}
