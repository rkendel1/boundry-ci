// What failed, derived only from recorded facts: the attempt record and its log. Shared by every interface (CLI, web,
// agents) so they report the same step for the same attempt. The executor writes `::step:: <name>` before each step
// (src/worker/executor.ts), so the failing step of a failed attempt is the last one that started.

const STEP = /^::step:: (.*)$/;

/** Names of the steps that started, in order. */
export function stepsStarted(log: string): string[] {
  const out: string[] = [];
  for (const line of log.split("\n")) {
    const m = STEP.exec(line.replace(/\r$/, ""));
    if (m) out.push(m[1]);
  }
  return out;
}

/** The step a failed attempt was in when it ended, or null if no step had started (image pull, checkout, timeout before steps). */
export function failedStep(log: string): string | null {
  const s = stepsStarted(log);
  return s.length ? s[s.length - 1] : null;
}

/** The last `n` lines of the log, without a trailing empty line. */
export function logTail(log: string, n = 40): string[] {
  const lines = log.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-n);
}

export interface AttemptSummary { id: string; n: number; state: string; exitCode: number | null; reason: string | null }

/** An attempt that ended without success (states from ControlPlane.complete and the reaper; `late_*` results do not count). */
export const isFailed = (a: AttemptSummary) => ["failed", "timed_out", "lost", "cancelled"].includes(a.state);
