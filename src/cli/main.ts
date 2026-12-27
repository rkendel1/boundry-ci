// `boundry`: the Boundry developer CLI (docs/cli/design.md). This file implements the `ci` noun (backlog CLI-1) and
// `auth`. It is a client of the boundry-ci control-plane HTTP API: authority, validation and audit stay on the server;
// the CLI holds no privilege of its own.
//
// Output contract (shared with appboundry's CLI): with --json, stdout carries exactly one JSON value (the answer, or
// {ok:false,error:{code,message,next?}}); progress and prompts go to stderr. Exit codes are EXIT below.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { failedStep, isFailed, logTail, stepsStarted } from "../ci/failure.ts";
import { compile, SpecError } from "../spec/compile.ts";
import { CredentialStoreError, readConfig, systemCredentialStore, writeConfig } from "./credentials.ts";

export const CLI_VERSION = "0.1.0";
/** Contract versions this CLI speaks. A change to a command's arguments or JSON fields that breaks callers bumps it. */
export const CONTRACTS = { "boundry-cli": 1, ci: 1 } as const;

export const EXIT = {
  done: 0, failed: 1, pending: 2, needsInput: 3, notAuthorized: 4, conflict: 5, notFound: 6, usage: 64, unavailable: 69,
} as const;

export class CliError extends Error {
  readonly exit: number; readonly code: string; readonly next?: string;
  constructor(exit: number, code: string, message: string, next?: string) { super(message); this.exit = exit; this.code = code; this.next = next; }
}
const usage = (msg: string, next?: string) => new CliError(EXIT.usage, "usage", msg, next);

export interface Io {
  out: (s: string) => void; err: (s: string) => void; stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  env: NodeJS.ProcessEnv; fetch: typeof fetch; sleep: (ms: number) => Promise<void>; cwd: string;
}

// ── arguments ──
interface Parsed { pos: string[]; flags: Map<string, string | true> }
const VALUE_FLAGS = new Set(["url", "repo", "sha", "state", "limit", "timeout", "interval", "output", "job", "attempt", "kind", "ref", "since"]);
const BOOL_FLAGS = new Set(["json", "yes", "follow", "help", "version", "token-stdin"]);
export function parse(argv: string[]): Parsed {
  const pos: string[] = [], flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { flags.set("help", true); continue; }
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (k === "token" || k.startsWith("token=")) throw usage("tokens are never accepted as arguments", "pipe it: `boundry auth login --token-stdin < file`, or set BOUNDRY_CI_TOKEN");
    if (BOOL_FLAGS.has(k)) { if (inline !== undefined) throw usage(`--${k} takes no value`); flags.set(k, true); continue; }
    if (!VALUE_FLAGS.has(k)) throw usage(`unknown flag --${k}`, "run `boundry help`");
    const v = inline ?? argv[++i];
    if (v === undefined) throw usage(`--${k} needs a value`);
    flags.set(k, v);
  }
  return { pos, flags };
}
const str = (p: Parsed, k: string) => { const v = p.flags.get(k); return typeof v === "string" ? v : undefined; };
const int = (p: Parsed, k: string, d: number, min: number, max: number) => {
  const v = str(p, k); if (v === undefined) return d;
  const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw usage(`--${k} must be an integer ${min}..${max}`);
  return n;
};
const need = (p: Parsed, i: number, name: string) => { const v = p.pos[i]; if (!v) throw usage(`missing <${name}>`); return v; };

// ── help (also the source of truth for completion and the capability catalogue in CLI-2) ──
export const COMMANDS: { path: string; args: string; summary: string; example: string }[] = [
  { path: "auth login", args: "--url URL --token-stdin", summary: "store a token for a control plane in the OS credential store (read from stdin, never argv)", example: "boundry auth login --url https://ci.example.com --token-stdin < token.txt" },
  { path: "auth status", args: "", summary: "who the token is, its scopes, and where it came from", example: "boundry auth status --json" },
  { path: "auth logout", args: "", summary: "remove the stored token", example: "boundry auth logout" },
  { path: "ci run list", args: "[--repo OWNER/NAME] [--sha SHA] [--state STATE] [--limit N]", summary: "runs, newest first", example: "boundry ci run list --repo acme/api --state failed --json" },
  { path: "ci run show", args: "RUN", summary: "a run: trigger, jobs, attempts, statuses, and for each failure the failing step and log tail", example: "boundry ci run show run_0123 --json" },
  { path: "ci run wait", args: "RUN [--timeout SECONDS] [--interval SECONDS]", summary: "wait until the run ends; exit 0 succeeded, 1 failed/cancelled, 2 still running at timeout", example: "boundry ci run wait run_0123 --timeout 1800" },
  { path: "ci run cancel", args: "RUN [--yes]", summary: "request cancellation (admin)", example: "boundry ci run cancel run_0123 --yes" },
  { path: "ci run rerun", args: "RUN [--yes]", summary: "run the same pipeline again on the same commit of the same branch (admin; trusted branch runs only)", example: "boundry ci run rerun run_0123 --yes --json" },
  { path: "ci job logs", args: "RUN JOB [--attempt N] [--follow]", summary: "a job's log (latest attempt unless --attempt)", example: "boundry ci job logs run_0123 test --follow" },
  { path: "ci artifact list", args: "RUN", summary: "artifacts of a run with their sha256", example: "boundry ci artifact list run_0123 --json" },
  { path: "ci artifact get", args: "RUN NAME [--job JOB] [--output PATH]", summary: "download an artifact; its sha256 and size are verified before the file appears", example: "boundry ci artifact get run_0123 dist.tgz --output ./dist.tgz" },
  { path: "ci pipeline check", args: "[FILE] [--kind push] [--ref refs/heads/main]", summary: "validate and compile a .boundry/ci.yaml locally (no network)", example: "boundry ci pipeline check .boundry/ci.yaml --json" },
];
function helpText(prefix: string): string {
  const rows = COMMANDS.filter((c) => c.path.startsWith(prefix));
  if (!rows.length) return "";
  const lines = [`boundry ${CLI_VERSION}${prefix ? `: ${prefix}` : ""}`, ""];
  for (const c of rows) lines.push(`  boundry ${c.path} ${c.args}`.trimEnd(), `      ${c.summary}`, `      e.g. ${c.example}`, "");
  lines.push("Global: --json (one JSON value on stdout), --url URL (control plane; else BOUNDRY_CI_URL, else `auth login`), --yes.",
    "Token: BOUNDRY_CI_TOKEN, else the OS credential store. Never an argument.",
    "Exit: 0 done, 1 failed, 2 pending, 3 needs input, 4 not authorised, 5 conflict, 6 not found, 64 usage, 69 unavailable.");
  return lines.join("\n");
}

// ── control-plane client ──
interface Ctx { url: string; token: string; tokenSource: string }
async function context(p: Parsed, io: Io, needToken = true): Promise<Ctx> {
  const cfg = readConfig();
  const url = (str(p, "url") ?? io.env.BOUNDRY_CI_URL ?? cfg.ciUrl ?? "").replace(/\/+$/, "");
  if (!url) throw new CliError(EXIT.usage, "no_url", "no control plane URL", "pass --url, set BOUNDRY_CI_URL, or run `boundry auth login --url URL`");
  if (!/^https?:\/\//.test(url)) throw usage(`--url must be http(s): ${url}`);
  let token = io.env.BOUNDRY_CI_TOKEN ?? "", tokenSource = token ? "env:BOUNDRY_CI_TOKEN" : "";
  if (!token && needToken) {
    try { token = (await systemCredentialStore().get(url)) ?? ""; tokenSource = "credential-store"; } catch (e) { if (!(e instanceof CredentialStoreError)) throw e; }
    if (!token) throw new CliError(EXIT.notAuthorized, "no_token", `no token for ${url}`, "run `boundry auth login --url URL --token-stdin`, or set BOUNDRY_CI_TOKEN");
  }
  return { url, token, tokenSource };
}

async function call(io: Io, c: Ctx, method: string, path: string, body?: unknown): Promise<Response> {
  let r: Response;
  try {
    r = await io.fetch(c.url + path, { method, headers: { authorization: `Bearer ${c.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch (e) {
    throw new CliError(EXIT.unavailable, "unavailable", `cannot reach ${c.url}: ${(e as Error).message}`);
  }
  if (r.ok) return r;
  let msg = `HTTP ${r.status}`;
  try { const j = await r.json() as { error?: string }; if (j?.error) msg = j.error; } catch { /* not JSON */ }
  if (r.status === 401 || r.status === 403) throw new CliError(EXIT.notAuthorized, "not_authorized", msg, r.status === 401 ? "check the token: `boundry auth status`" : undefined);
  if (r.status === 404) throw new CliError(EXIT.notFound, "not_found", msg);
  if (r.status === 409) throw new CliError(EXIT.conflict, "conflict", msg);
  if (r.status >= 500) throw new CliError(EXIT.unavailable, "unavailable", msg);
  throw new CliError(EXIT.failed, "rejected", msg);
}
const getJson = async <T>(io: Io, c: Ctx, path: string) => (await (await call(io, c, "GET", path)).json()) as T;
const enc = encodeURIComponent;

interface Evidence {
  run: { id?: string; repository: string; ref: string; sha: string; kind: string; trusted: boolean; state: string; createdAt: number; finishedAt: number | null; reason: string | null; cancelRequested: boolean };
  trigger: { kind: string; ref: string; sha: string; actor: string | null; provider: string } | null;
  definition: { path: string; sha256: string } | null;
  jobs: { key: string; name: string; state: string; reason: string | null; attempts: { id: string; n: number; worker: string; state: string; exitCode: number | null; reason: string | null; startedAt: number | null; finishedAt: number | null; artifacts: { name: string; digest: string; size: number }[] }[] }[];
  statuses: { context: string; state: string; delivered: boolean }[];
}
const TERMINAL_RUN = new Set(["succeeded", "failed", "cancelled"]);
const iso = (t: number | null | undefined) => (t ? new Date(t).toISOString() : null);

async function showRun(io: Io, c: Ctx, id: string) {
  const ev = await getJson<Evidence>(io, c, `/v1/runs/${enc(id)}/evidence`);
  const failures = [];
  for (const j of ev.jobs) {
    const last = j.attempts[j.attempts.length - 1];
    if (!last || !isFailed(last)) continue;
    const log = await (await call(io, c, "GET", `/v1/attempts/${enc(last.id)}/log`)).text();
    failures.push({ job: j.key, attempt: last.id, n: last.n, state: last.state, exitCode: last.exitCode, reason: last.reason, failedStep: failedStep(log), stepsStarted: stepsStarted(log), logTail: logTail(log, 40) });
  }
  return {
    run: { id, repository: ev.run.repository, ref: ev.run.ref, sha: ev.run.sha, kind: ev.run.kind, trusted: ev.run.trusted, state: ev.run.state, reason: ev.run.reason, createdAt: iso(ev.run.createdAt), finishedAt: iso(ev.run.finishedAt) },
    trigger: ev.trigger, definition: ev.definition,
    jobs: ev.jobs.map((j) => ({ key: j.key, name: j.name, state: j.state, reason: j.reason, attempts: j.attempts.map((a) => ({ id: a.id, n: a.n, worker: a.worker, state: a.state, exitCode: a.exitCode, reason: a.reason, startedAt: iso(a.startedAt), finishedAt: iso(a.finishedAt), artifacts: a.artifacts })) })),
    failures, statuses: ev.statuses,
  };
}

async function confirm(io: Io, p: Parsed, question: string): Promise<void> {
  if (p.flags.has("yes")) return;
  if (!io.stdin.isTTY) throw new CliError(EXIT.needsInput, "confirmation_required", `${question} (not confirmed)`, "add --yes");
  io.err(`${question} [y/N] `);
  const rl = createInterface({ input: io.stdin });
  const answer = await new Promise<string>((r) => rl.once("line", (l) => { rl.close(); r(l); }));
  if (!/^y(es)?$/i.test(answer.trim())) throw new CliError(EXIT.failed, "declined", "not confirmed");
}

async function readStdin(io: Io): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of io.stdin) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks).toString("utf8").trim();
}

// ── commands ──
type Out = { value: unknown; text: string; exit?: number };

async function run(p: Parsed, io: Io): Promise<Out> {
  const [noun, a, b] = p.pos;
  const key = [noun, a, b].filter(Boolean).join(" ");

  if (noun === "auth" && a === "login") {
    const url = (str(p, "url") ?? io.env.BOUNDRY_CI_URL ?? readConfig().ciUrl ?? "").replace(/\/+$/, "");
    if (!url) throw usage("missing --url");
    // Read from a pipe or file, never typed: a terminal would echo it, and an argument would land in shell history.
    if (!p.flags.has("token-stdin")) throw new CliError(EXIT.needsInput, "token_required", "the token is read from standard input", "boundry auth login --url URL --token-stdin < token-file (or pipe it from your secret manager)");
    const token = await readStdin(io);
    if (!token) throw usage("empty token on stdin");
    const c: Ctx = { url, token, tokenSource: "stdin" };
    const me = await getJson<{ who: string; scopes: string[] }>(io, c, "/v1/whoami"); // proves the token before storing it
    await systemCredentialStore().set(url, token, `Boundry CI (${url})`);
    writeConfig({ ...readConfig(), ciUrl: url });
    return { value: { url, who: me.who, scopes: me.scopes, stored: "credential-store" }, text: `Logged in to ${url} as ${me.who} (${me.scopes.join(", ")}).` };
  }
  if (noun === "auth" && a === "status") {
    const c = await context(p, io);
    const me = await getJson<{ who: string; scopes: string[]; authority?: string; expiresAt?: unknown }>(io, c, "/v1/whoami");
    const authority = me.authority ?? "operator-token";
    return { value: { url: c.url, who: me.who, scopes: me.scopes, authority, ...(me.expiresAt !== undefined ? { expiresAt: me.expiresAt } : {}), tokenSource: c.tokenSource }, text: `${c.url}\n  as ${me.who} (${authority})\n  scopes ${me.scopes.join(", ")}\n  token from ${c.tokenSource}` };
  }
  if (noun === "auth" && a === "logout") {
    const c = await context(p, io, false);
    await systemCredentialStore().delete(c.url);
    return { value: { url: c.url, removed: true }, text: `Removed the token for ${c.url}.` };
  }

  if (noun === "ci" && a === "pipeline" && b === "check") {
    const file = resolve(io.cwd, p.pos[3] ?? ".boundry/ci.yaml");
    let source: string;
    try { source = readFileSync(file, "utf8"); } catch { throw new CliError(EXIT.notFound, "not_found", `cannot read ${file}`); }
    const kind = (str(p, "kind") ?? "push") as "push";
    try {
      const r = compile(source, { repository: "local/check", kind, ref: str(p, "ref") ?? "refs/heads/main", sha: "0".repeat(40), trusted: true });
      const jobs = r.plan.jobs.map((j) => ({ key: j.key, requires: j.requires, needs: j.needs }));
      return { value: { ok: true, file, kind, jobs, planDigest: r.planDigest }, text: `${file}: ok, ${jobs.length} job(s) for ${kind}: ${jobs.map((j) => j.key).join(", ")}` };
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      const problems = e.problems;
      return { value: { ok: false, file, problems }, text: `${file}: invalid\n${problems.map((x) => `  - ${x}`).join("\n")}`, exit: EXIT.failed };
    }
  }

  if (noun !== "ci") throw usage(`unknown command '${p.pos.join(" ")}'`, "run `boundry help`");
  const c = await context(p, io);

  if (key === "ci run list") {
    const q = new URLSearchParams();
    if (str(p, "repo")) q.set("repository", str(p, "repo")!);
    if (str(p, "sha")) q.set("sha", str(p, "sha")!);
    if (str(p, "state")) q.set("state", str(p, "state")!);
    q.set("limit", String(int(p, "limit", 20, 1, 200)));
    const runs = await getJson<{ id: string; repository: string; ref: string; sha: string; state: string; createdAt: number }[]>(io, c, `/v1/runs?${q}`);
    return { value: runs.map((r) => ({ ...r, createdAt: iso(r.createdAt), finishedAt: iso((r as any).finishedAt) })), text: runs.map((r) => `${r.id}  ${r.state.padEnd(9)}  ${r.repository}  ${r.ref.replace("refs/heads/", "")}  ${r.sha.slice(0, 12)}  ${iso(r.createdAt)}`).join("\n") || "(no runs)" };
  }
  if (key === "ci run show") {
    const s = await showRun(io, c, need(p, 3, "run"));
    const lines = [`${s.run.id}  ${s.run.state}  ${s.run.repository}@${s.run.sha.slice(0, 12)} (${s.run.ref})${s.run.trusted ? "" : "  UNTRUSTED"}`];
    for (const j of s.jobs) lines.push(`  ${j.key.padEnd(24)} ${j.state.padEnd(10)} ${j.reason ?? ""}`.trimEnd());
    for (const f of s.failures) lines.push("", `FAILED ${f.job} (attempt ${f.n}, ${f.state}, exit ${f.exitCode ?? "-"}) in step: ${f.failedStep ?? "(before any step)"}`, ...f.logTail.slice(-15).map((l) => `  | ${l}`));
    return { value: s, text: lines.join("\n") };
  }
  if (key === "ci run wait") {
    const id = need(p, 3, "run");
    const deadline = Date.now() + int(p, "timeout", 1800, 1, 86400) * 1000;
    const every = int(p, "interval", 5, 1, 300) * 1000;
    for (;;) {
      const r = await getJson<{ state: string }>(io, c, `/v1/runs/${enc(id)}`);
      if (TERMINAL_RUN.has(r.state)) {
        const s = await showRun(io, c, id);
        return { value: s, text: `${id} ${r.state}`, exit: r.state === "succeeded" ? EXIT.done : EXIT.failed };
      }
      if (Date.now() >= deadline) return { value: { id, state: r.state, timedOut: true }, text: `${id} still ${r.state}`, exit: EXIT.pending };
      await io.sleep(every);
    }
  }
  if (key === "ci run cancel") {
    const id = need(p, 3, "run");
    await confirm(io, p, `Cancel run ${id}?`);
    await call(io, c, "POST", `/v1/runs/${enc(id)}/cancel`, {});
    return { value: { id, cancelRequested: true }, text: `Cancellation requested for ${id}.` };
  }
  if (key === "ci run rerun") {
    const id = need(p, 3, "run");
    const r = await getJson<{ repository: string; ref: string; sha: string; trusted: boolean }>(io, c, `/v1/runs/${enc(id)}`);
    // Dispatch runs as trusted. Re-running an untrusted (fork pull request) commit through it would hand that code the
    // repository's secrets, so only trusted branch runs can be re-run here.
    if (!r.trusted) throw new CliError(EXIT.notAuthorized, "untrusted_run", `${id} is untrusted; re-running it here would run it as trusted`, "push to a branch of the repository, or re-run from the pull request");
    if (!r.ref.startsWith("refs/heads/")) throw new CliError(EXIT.failed, "not_a_branch", `${id} ran for ${r.ref}; only branch runs can be re-run`);
    await confirm(io, p, `Re-run ${r.repository}@${r.sha.slice(0, 12)} (${r.ref})?`);
    const d = await (await call(io, c, "POST", "/v1/dispatch", { repository: r.repository, branch: r.ref.slice("refs/heads/".length), sha: r.sha, requestId: `rerun:${id}:${randomUUID()}` })).json() as { runId: string | null; runIds: string[]; state: string };
    // A re-run is a manual event: a pipeline whose `on:` has no `manual` creates no run, and that is not a success.
    if (!d.runId) throw new CliError(EXIT.failed, "not_dispatched", `no run was created for ${r.repository}@${r.sha.slice(0, 12)}: ${d.state}`, d.state === "no-matching-jobs" ? "add `manual: {}` under `on:` in .boundry/ci.yaml" : undefined);
    return { value: { rerunOf: id, runId: d.runId, runIds: d.runIds, outcome: d.state }, text: `Re-run of ${id}: ${d.runIds.join(", ")}` };
  }
  if (key === "ci job logs") {
    const id = need(p, 3, "run"), job = need(p, 4, "job");
    const pick = async () => {
      const ev = await getJson<Evidence>(io, c, `/v1/runs/${enc(id)}/evidence`);
      const j = ev.jobs.find((x) => x.key === job);
      if (!j) throw new CliError(EXIT.notFound, "not_found", `no job '${job}' in ${id}`, `jobs: ${ev.jobs.map((x) => x.key).join(", ")}`);
      const n = str(p, "attempt");
      const at = n ? j.attempts.find((x) => String(x.n) === n) : j.attempts[j.attempts.length - 1];
      return { j, at };
    };
    let { j, at } = await pick();
    if (!at) {
      if (!p.flags.has("follow")) throw new CliError(EXIT.pending, "no_attempt", `job '${job}' has not started (${j.state})`);
      while (!at) { await io.sleep(2000); ({ j, at } = await pick()); }
    }
    if (!p.flags.has("follow")) {
      const text = await (await call(io, c, "GET", `/v1/attempts/${enc(at.id)}/log`)).text();
      return { value: { run: id, job, attempt: at.id, n: at.n, state: at.state, exitCode: at.exitCode, failedStep: isFailed(at) ? failedStep(text) : null, log: text }, text: text.replace(/\n$/, "") };
    }
    let shown = 0, text = "";
    for (;;) {
      text = await (await call(io, c, "GET", `/v1/attempts/${enc(at.id)}/log`)).text();
      if (text.length > shown) { if (!p.flags.has("json")) io.out(text.slice(shown).replace(/\n$/, "")); shown = text.length; }
      const cur = (await pick()).j.attempts.find((x) => x.id === at!.id)!;
      if (!["leased", "running"].includes(cur.state)) {
        const final = await (await call(io, c, "GET", `/v1/attempts/${enc(at.id)}/log`)).text();
        if (final.length > shown && !p.flags.has("json")) io.out(final.slice(shown).replace(/\n$/, ""));
        return { value: { run: id, job, attempt: cur.id, state: cur.state, exitCode: cur.exitCode, failedStep: isFailed(cur) ? failedStep(final) : null, log: final }, text: "", exit: cur.state === "succeeded" ? EXIT.done : EXIT.failed };
      }
      await io.sleep(int(p, "interval", 2, 1, 60) * 1000);
    }
  }
  if (key === "ci artifact list") {
    const id = need(p, 3, "run");
    const ev = await getJson<Evidence>(io, c, `/v1/runs/${enc(id)}/evidence`);
    const rows = ev.jobs.flatMap((j) => j.attempts.flatMap((a) => a.artifacts.map((x) => ({ job: j.key, attempt: a.id, n: a.n, name: x.name, sha256: x.digest, size: x.size }))));
    return { value: rows, text: rows.map((r) => `${r.job.padEnd(20)} ${r.name.padEnd(28)} ${String(r.size).padStart(10)}  sha256:${r.sha256}`).join("\n") || "(no artifacts)" };
  }
  if (key === "ci artifact get") {
    const id = need(p, 3, "run"), name = need(p, 4, "name");
    const ev = await getJson<Evidence>(io, c, `/v1/runs/${enc(id)}/evidence`);
    const jobFilter = str(p, "job");
    const matches = ev.jobs.filter((j) => !jobFilter || j.key === jobFilter).flatMap((j) => {
      const a = [...j.attempts].reverse().find((x) => x.artifacts.some((y) => y.name === name));
      return a ? [{ job: j.key, attempt: a, art: a.artifacts.find((y) => y.name === name)! }] : [];
    });
    if (!matches.length) throw new CliError(EXIT.notFound, "not_found", `no artifact '${name}' in ${id}`);
    if (matches.length > 1) throw usage(`artifact '${name}' exists in jobs ${matches.map((m) => m.job).join(", ")}`, "add --job JOB");
    const { job, attempt, art } = matches[0];
    const dest = resolve(io.cwd, str(p, "output") ?? basename(name));
    const tmp = join(dirname(dest), `.${basename(dest)}.${process.pid}.part`);
    const r = await call(io, c, "GET", `/v1/artifacts/sha256/${art.digest}?run=${enc(id)}`);
    const h = createHash("sha256"); let size = 0;
    const ws = createWriteStream(tmp, { mode: 0o644 });
    try {
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) { h.update(chunk); size += chunk.length; if (!ws.write(chunk)) await new Promise((ok) => ws.once("drain", ok)); }
      await new Promise<void>((ok, bad) => ws.end((e?: Error | null) => (e ? bad(e) : ok())));
      const got = h.digest("hex");
      if (got !== art.digest || size !== art.size) throw new CliError(EXIT.failed, "digest_mismatch", `downloaded ${size} bytes sha256:${got}; the run recorded ${art.size} bytes sha256:${art.digest}`);
      renameSync(tmp, dest);
    } catch (e) { ws.destroy(); rmSync(tmp, { force: true }); throw e; }
    return { value: { run: id, job, attempt: attempt.id, name, path: dest, sha256: art.digest, size, verified: true }, text: `${dest}  ${size} bytes  sha256:${art.digest} (verified)` };
  }
  throw usage(`unknown command '${p.pos.join(" ")}'`, "run `boundry help ci`");
}

export async function main(argv: string[], io: Io): Promise<number> {
  let json = argv.includes("--json");
  try {
    const p = parse(argv);
    json = p.flags.has("json");
    if (p.flags.has("version")) {
      const v = { version: CLI_VERSION, contracts: CONTRACTS };
      io.out(json ? JSON.stringify(v) : `boundry ${CLI_VERSION} (contracts ${Object.entries(CONTRACTS).map(([k, n]) => `${k}@${n}`).join(", ")})`);
      return EXIT.done;
    }
    if (!p.pos.length || p.pos[0] === "help" || p.flags.has("help")) {
      const prefix = (p.pos[0] === "help" ? p.pos.slice(1) : p.pos).join(" ");
      const text = helpText(prefix);
      if (!text) throw usage(`no command '${prefix}'`);
      if (json) io.out(JSON.stringify({ version: CLI_VERSION, contracts: CONTRACTS, commands: COMMANDS.filter((c) => c.path.startsWith(prefix)) }));
      else io.out(text);
      return EXIT.done;
    }
    const r = await run(p, io);
    if (json) io.out(JSON.stringify(r.value));
    else if (r.text) io.out(r.text);
    return r.exit ?? EXIT.done;
  } catch (e) {
    const err = e instanceof CliError ? e
      : e instanceof CredentialStoreError ? new CliError(EXIT.unavailable, "credential_store", e.message, "set BOUNDRY_CI_TOKEN instead")
      : new CliError(EXIT.failed, "internal", (e as Error).message);
    if (json) io.out(JSON.stringify({ ok: false, error: { code: err.code, message: err.message, ...(err.next ? { next: err.next } : {}) } }));
    else io.err(`error ${err.code}: ${err.message}${err.next ? `\n  next: ${err.next}` : ""}`);
    return err.exit;
  }
}
