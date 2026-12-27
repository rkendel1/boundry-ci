// The `boundry` command catalogue: the one description of every command. Help text, flag parsing and validation,
// `boundry capability list --json`, shell completion (src/cli/completion.ts) and the MCP tool list (src/cli/mcp.ts)
// are all derived from it, so they cannot disagree. Schema: schema/cli-catalogue.v1.schema.json.

export interface Arg { name: string; summary: string; required: boolean; complete?: "file" }
export interface Flag {
  name: string; summary: string;
  /** Absent: a boolean switch. Present: the flag takes a value; `type` says how it is checked. */
  value?: { placeholder: string; type: "string" | "integer"; values?: string[]; min?: number; max?: number; complete?: "file" };
  /** Not offered to MCP clients (see mcp.ts): interactive-only, or able to redirect where the credential goes. */
  mcp?: false;
}
export interface Command {
  path: string; summary: string; example: string;
  args: Arg[]; flags: Flag[];
  /** read: changes nothing; write: changes state on the server; local: no server involved. */
  effect: "read" | "write" | "local";
  /** The control-plane capability the server checks (an AuthBoundry capability for agent credentials), if any. */
  capability: string | null;
  /** Offered as an MCP tool. */
  mcp: boolean;
}

export const RUN_STATES = ["running", "succeeded", "failed", "cancelled"];
export const EVENT_KINDS = ["push", "pull_request", "tag", "release", "schedule", "manual", "upstream"];

const URL_FLAG: Flag = { name: "url", summary: "control plane URL (else BOUNDRY_CI_URL, else the one from `auth login`)", value: { placeholder: "URL", type: "string" }, mcp: false };
/** Accepted by every command. */
export const GLOBAL_FLAGS: Flag[] = [
  { name: "json", summary: "print exactly one JSON value on stdout" },
  { name: "help", summary: "show help for the command" },
];
const YES: Flag = { name: "yes", summary: "confirm without asking" };
const RUN: Arg = { name: "RUN", summary: "run id", required: true };

export const COMMANDS: Command[] = [
  { path: "auth login", summary: "store a token for a control plane in the OS credential store (read from stdin, never argv)", example: "boundry auth login --url https://ci.example.com --token-stdin < token.txt",
    args: [], flags: [{ ...URL_FLAG, summary: "control plane URL to log in to" }, { name: "token-stdin", summary: "read the token from standard input" }], effect: "local", capability: null, mcp: false },
  { path: "auth status", summary: "who the token is, which authority vouched for it, its scopes, and where it came from", example: "boundry auth status --json",
    args: [], flags: [URL_FLAG], effect: "read", capability: null, mcp: true },
  { path: "auth logout", summary: "remove the stored token", example: "boundry auth logout",
    args: [], flags: [URL_FLAG], effect: "local", capability: null, mcp: false },
  { path: "ci run list", summary: "runs, newest first", example: "boundry ci run list --repo acme/api --state failed --json",
    args: [], flags: [URL_FLAG,
      { name: "repo", summary: "only this repository", value: { placeholder: "OWNER/NAME", type: "string" } },
      { name: "sha", summary: "only this commit", value: { placeholder: "SHA", type: "string" } },
      { name: "state", summary: "only runs in this state", value: { placeholder: "STATE", type: "string", values: RUN_STATES } },
      { name: "limit", summary: "at most this many (default 20)", value: { placeholder: "N", type: "integer", min: 1, max: 200 } }],
    effect: "read", capability: "ci.run.read", mcp: true },
  { path: "ci run show", summary: "a run: trigger, jobs, attempts, statuses, and for each failure the failing step and log tail", example: "boundry ci run show run_0123 --json",
    args: [RUN], flags: [URL_FLAG], effect: "read", capability: "ci.run.read", mcp: true },
  { path: "ci run wait", summary: "wait until the run ends; exit 0 succeeded, 1 failed or cancelled, 2 still running at the timeout", example: "boundry ci run wait run_0123 --timeout 1800",
    args: [RUN], flags: [URL_FLAG,
      { name: "timeout", summary: "give up after this many seconds (default 1800)", value: { placeholder: "SECONDS", type: "integer", min: 1, max: 86400 } },
      { name: "interval", summary: "poll every this many seconds (default 5)", value: { placeholder: "SECONDS", type: "integer", min: 1, max: 300 } }],
    effect: "read", capability: "ci.run.read", mcp: true },
  { path: "ci run cancel", summary: "request cancellation", example: "boundry ci run cancel run_0123 --yes",
    args: [RUN], flags: [URL_FLAG, YES], effect: "write", capability: "ci.run.cancel", mcp: true },
  { path: "ci run rerun", summary: "run the same pipeline again on the same commit of the same branch (trusted branch runs only)", example: "boundry ci run rerun run_0123 --yes --json",
    args: [RUN], flags: [URL_FLAG, YES], effect: "write", capability: "ci.run.dispatch", mcp: true },
  { path: "ci job logs", summary: "a job's log (latest attempt unless --attempt); with --follow, until the attempt ends", example: "boundry ci job logs run_0123 test --follow",
    args: [RUN, { name: "JOB", summary: "job key, as `ci run show` lists it", required: true }], flags: [URL_FLAG,
      { name: "attempt", summary: "attempt number", value: { placeholder: "N", type: "integer", min: 1, max: 1000 } },
      { name: "follow", summary: "stream until the attempt ends; exit with its outcome", mcp: false },
      { name: "interval", summary: "with --follow, poll every this many seconds (default 2)", value: { placeholder: "SECONDS", type: "integer", min: 1, max: 60 }, mcp: false }],
    effect: "read", capability: "ci.run.read", mcp: true },
  { path: "ci artifact list", summary: "artifacts of a run with their sha256", example: "boundry ci artifact list run_0123 --json",
    args: [RUN], flags: [URL_FLAG], effect: "read", capability: "ci.run.read", mcp: true },
  { path: "ci artifact get", summary: "download an artifact; its sha256 and size are verified before the file appears", example: "boundry ci artifact get run_0123 dist.tgz --output ./dist.tgz",
    args: [RUN, { name: "NAME", summary: "artifact name", required: true }], flags: [URL_FLAG,
      { name: "job", summary: "the job that produced it, when several did", value: { placeholder: "JOB", type: "string" } },
      { name: "output", summary: "where to write it (default: its name, in the current directory)", value: { placeholder: "PATH", type: "string", complete: "file" } }],
    effect: "read", capability: "ci.artifact.read", mcp: true },
  { path: "ci pipeline check", summary: "validate and compile a .boundry/ci.yaml locally (no network)", example: "boundry ci pipeline check .boundry/ci.yaml --json",
    args: [{ name: "FILE", summary: "pipeline file (default .boundry/ci.yaml)", required: false, complete: "file" }], flags: [
      { name: "kind", summary: "event to compile for (default push)", value: { placeholder: "KIND", type: "string", values: EVENT_KINDS } },
      { name: "ref", summary: "ref to compile for (default refs/heads/main)", value: { placeholder: "REF", type: "string" } },
      { name: "base", summary: "for --kind pull_request: the branch it targets (default main)", value: { placeholder: "BRANCH", type: "string" } }],
    effect: "local", capability: null, mcp: true },
  { path: "capability list", summary: "this catalogue: every command, its arguments, flags, effect and required capability", example: "boundry capability list --json",
    args: [], flags: [], effect: "local", capability: null, mcp: false },
  { path: "completion", summary: "print a shell completion script generated from this catalogue", example: "boundry completion bash > /etc/bash_completion.d/boundry",
    args: [{ name: "SHELL", summary: "bash, zsh or fish", required: true }], flags: [], effect: "local", capability: null, mcp: false },
  { path: "mcp", summary: "serve the catalogue's tools over MCP on stdin/stdout (same commands, same authority)", example: "BOUNDRY_CI_URL=https://ci.example.com boundry mcp",
    args: [], flags: [], effect: "local", capability: null, mcp: false },
];

export const SHELLS = ["bash", "zsh", "fish"];

export const EXIT_CODES: Record<string, { code: number; label: string; meaning: string }> = {
  done: { code: 0, label: "done", meaning: "done" },
  failed: { code: 1, label: "failed", meaning: "the operation ran and the answer is no (e.g. the run failed, the pipeline is invalid)" },
  pending: { code: 2, label: "pending", meaning: "not finished yet (e.g. still running at the timeout)" },
  needsInput: { code: 3, label: "needs input", meaning: "needs a confirmation or input that was not given (add --yes, or the named flag)" },
  notAuthorized: { code: 4, label: "not authorised", meaning: "no token, or the authority refused" },
  conflict: { code: 5, label: "conflict", meaning: "conflict or precondition failed" },
  notFound: { code: 6, label: "not found", meaning: "not found" },
  usage: { code: 64, label: "usage", meaning: "usage error" },
  unavailable: { code: 69, label: "unavailable", meaning: "service unavailable" },
};

// ── derived ──

/** Every flag name with whether it takes a value: the parser's table, from the catalogue. */
export function flagKinds(): Map<string, boolean> {
  const m = new Map<string, boolean>([["version", false]]);
  for (const f of [...GLOBAL_FLAGS, ...COMMANDS.flatMap((c) => c.flags)]) {
    const takes = !!f.value;
    if (m.has(f.name) && m.get(f.name) !== takes) throw new Error(`catalogue: --${f.name} is both a switch and a valued flag`);
    m.set(f.name, takes);
  }
  return m;
}

/** The longest command path the positional words start with. */
export function resolve(pos: string[]): { command: Command; rest: string[] } | null {
  for (let n = Math.min(3, pos.length); n > 0; n--) {
    const c = COMMANDS.find((x) => x.path === pos.slice(0, n).join(" "));
    if (c) return { command: c, rest: pos.slice(n) };
  }
  return null;
}

/** Every path prefix that has commands below it (for "boundry ci" → run, job, artifact, pipeline). */
export function children(prefix: string): string[] {
  const depth = prefix ? prefix.split(" ").length : 0;
  const out = new Set<string>();
  for (const c of COMMANDS) {
    const parts = c.path.split(" ");
    if (parts.length > depth && parts.slice(0, depth).join(" ") === prefix) out.add(parts[depth]);
  }
  return [...out];
}
export const prefixes = (): string[] => [...new Set(COMMANDS.flatMap((c) => c.path.split(" ").map((_, i, a) => a.slice(0, i).join(" "))))];

export function usageLine(c: Command): string {
  const a = c.args.map((x) => (x.required ? x.name : `[${x.name}]`));
  const f = c.flags.filter((x) => x.name !== "url").map((x) => `[--${x.name}${x.value ? ` ${x.value.placeholder}` : ""}]`);
  return ["boundry", c.path, ...a, ...f].join(" ");
}

/** The machine-readable catalogue (schema/cli-catalogue.v1.schema.json). */
export function catalogue(version: string, contracts: Record<string, number>) {
  return { schema: "boundry-cli-catalogue/1", version, contracts, globalFlags: GLOBAL_FLAGS, exitCodes: EXIT_CODES, commands: COMMANDS };
}
