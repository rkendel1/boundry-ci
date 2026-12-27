// `boundry ci …` against a real control plane (HTTP server + FeltDB), driven through the worker API exactly as a worker
// would: lease, step-marked log, artifact upload, completion. Backlog CLI-1 acceptance: an agent finds a failed job,
// names the failing step, reads the log, downloads and verifies an artifact, and reports the commit, with no human help.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FeltDbProcess, makeCp, sha } from "./helpers.ts";
import { createControlServer } from "../src/control/http.ts";
import { ContentStore } from "../src/artifacts/cas.ts";
import { C, type ControlPlane, type WorkerRec } from "../src/control/core.ts";
import { main, EXIT, type Io } from "../src/cli/main.ts";
import { failedStep, logTail } from "../src/ci/failure.ts";

const h = (s: string) => createHash("sha256").update(s).digest("hex");
const ADMIN = "adm-token-" + "a".repeat(40), READER = "read-token-" + "b".repeat(40), SUBMITTER = "sub-token-" + "c".repeat(40), READALL = "all-token-" + "d".repeat(40);
const SPEC = `version: 1
on: { push: {}, pull_request: {} }
jobs:
  build:
    image: alpine
    steps: [{ name: compile, run: make }]
    artifacts: [{ name: dist.txt, path: dist.txt }]
  test:
    image: alpine
    steps: [{ name: unit tests, run: npm test }, { name: integration tests, run: npm run it }]
`;

let db: FeltDbProcess, cp: ControlPlane, scm: ReturnType<typeof makeCp>["scm"], url: string, server: ReturnType<typeof createControlServer>;
let repo: string, commit: string, runId: string, prRunId: string;
const artifactBytes = "the build output\n";

async function cli(args: string[], env: Record<string, string> = {}, cwd = tmpdir()): Promise<{ code: number; out: string; err: string; json: any }> {
  let out = "", err = "";
  const io: Io = {
    out: (s) => { out += s + "\n"; }, err: (s) => { err += s; }, stdin: Readable.from([]) as any,
    env: { BOUNDRY_CI_URL: url, BOUNDRY_CI_TOKEN: ADMIN, BOUNDRY_CONFIG_DIR: mkdtempSync(join(tmpdir(), "bcfg-")), ...env },
    fetch: globalThis.fetch, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))), cwd,
  };
  const code = await main(args, io);
  let json: any;
  try { json = JSON.parse(out); } catch { json = undefined; }
  return { code, out, err, json };
}

async function workerToken(): Promise<{ w: WorkerRec; token: string }> {
  const token = await cp.createWorker(`w-cli-${process.pid}`, ["linux-small"]);
  const w = await cp.authenticateWorker(token);
  await cp.registerWorker(w, ["linux-small"], {});
  return { w: (await cp.store.get<WorkerRec>(C.workers, w.id))!, token };
}

before(async () => {
  db = new FeltDbProcess(); await db.start();
  const made = makeCp(db); cp = made.cp; scm = made.scm;
  repo = `acme/cli-${process.pid}`; commit = sha(4242);
  made.scm.files.set(`${repo}@${commit}`, SPEC);
  made.scm.branches.set(`${repo}#main`, commit);
  const cas = new ContentStore({ root: mkdtempSync(join(tmpdir(), "cas-")), minFreeBytes: 0 });
  server = createControlServer({ cp, cas, webhookSecret: "x", operators: {
    [h(ADMIN)]: "alice", [h(READER)]: { who: "bob", scopes: ["runs:read", "artifacts:read"] }, [h(SUBMITTER)]: { who: "carol", scopes: ["runs:read"] }, [h(READALL)]: { who: "dave", scopes: ["runs:read-all"] },
  } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`;

  // A pushed commit: build succeeds with an artifact, test fails in its second step.
  runId = (await cp.intake({ provider: "github", deliveryId: "d-push", kind: "push", repository: repo, ref: "refs/heads/main", sha: commit, trusted: true }))!.runId!;
  // A fork pull request on the same commit: untrusted.
  made.scm.files.set(`${repo}@${sha(4243)}`, SPEC);
  prRunId = (await cp.intake({ provider: "github", deliveryId: "d-pr", kind: "pull_request", repository: repo, ref: "refs/pull/7/merge", sha: sha(4243), trusted: false }))!.runId!;

  const { w, token } = await workerToken();
  for (let i = 0; i < 2; i++) {
    let g = await cp.lease(w);
    while (g && g.runId !== runId) g = await cp.lease(w); // leave the PR run's jobs leased; they are not driven
    assert.ok(g, "a job of the push run was leased");
    await cp.start(w.id, g.attemptId, g.leaseId);
    if (g.job.key === "build") {
      await cp.appendLog(w.id, g.attemptId, 0, "::step:: compile\ncc -o dist.txt\n");
      const put = await fetch(`${url}/v1/artifacts/sha256/${h(artifactBytes)}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: artifactBytes });
      assert.ok(put.ok, `artifact upload ${put.status}`);
      await cp.complete(w.id, g.attemptId, g.leaseId, { outcome: "succeeded", exitCode: 0, artifacts: [{ name: "dist.txt", digest: h(artifactBytes), size: Buffer.byteLength(artifactBytes) }] });
    } else {
      await cp.appendLog(w.id, g.attemptId, 0, "::step:: unit tests\n42 passing\n::step:: integration tests\nAssertionError: expected 200, got 503\n    at checkout.it.ts:17\n");
      await cp.complete(w.id, g.attemptId, g.leaseId, { outcome: "failed", exitCode: 1 });
    }
  }
});
after(async () => { server?.close(); await db?.stop(); });

test("failure derivation: last step started, tail without trailing blank", () => {
  assert.equal(failedStep("::step:: a\nx\n::step:: b\ny\n"), "b");
  assert.equal(failedStep("pulling image\n"), null);
  assert.deepEqual(logTail("1\n2\n3\n", 2), ["2", "3"]);
});

test("an agent finds the failed run, the failing step, the log and the commit, with no human help", async () => {
  const list = await cli(["ci", "run", "list", "--repo", repo, "--state", "failed", "--json"]);
  assert.equal(list.code, EXIT.done, list.err + list.out);
  assert.deepEqual(list.json.map((r: any) => r.id), [runId], "only the failed push run");
  assert.equal(list.json[0].sha, commit);

  const show = await cli(["ci", "run", "show", runId, "--json"]);
  assert.equal(show.code, EXIT.done, show.err);
  assert.equal(show.json.run.sha, commit);
  assert.equal(show.json.run.state, "failed");
  assert.deepEqual(show.json.failures.map((f: any) => [f.job, f.failedStep, f.exitCode]), [["test", "integration tests", 1]]);
  assert.match(show.json.failures[0].logTail.join("\n"), /expected 200, got 503/);
  assert.ok(show.json.statuses.length > 0, "statuses are part of the evidence");

  const logs = await cli(["ci", "job", "logs", runId, "test", "--json"]);
  assert.equal(logs.code, EXIT.done);
  assert.equal(logs.json.failedStep, "integration tests");
  assert.match(logs.json.log, /checkout\.it\.ts:17/);

  const text = await cli(["ci", "run", "show", runId]);
  assert.match(text.out, /FAILED test \(attempt 1, failed, exit 1\) in step: integration tests/);
});

test("artifacts: listed with sha256; download is verified before the file appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dl-"));
  const ls = await cli(["ci", "artifact", "list", runId, "--json"]);
  assert.deepEqual(ls.json.map((a: any) => [a.job, a.name, a.sha256]), [["build", "dist.txt", h(artifactBytes)]]);
  const get = await cli(["ci", "artifact", "get", runId, "dist.txt", "--json"], {}, dir);
  assert.equal(get.code, EXIT.done, get.err + get.out);
  assert.equal(get.json.verified, true);
  assert.equal(readFileSync(join(dir, "dist.txt"), "utf8"), artifactBytes);
  const missing = await cli(["ci", "artifact", "get", runId, "nope.bin", "--json"], {}, dir);
  assert.equal(missing.code, EXIT.notFound);
});

test("a tampered download is rejected and leaves no file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dl-"));
  const realFetch = globalThis.fetch;
  let out = "";
  const code = await main(["ci", "artifact", "get", runId, "dist.txt", "--json"], {
    out: (s) => { out += s; }, err: () => {}, stdin: Readable.from([]) as any,
    env: { BOUNDRY_CI_URL: url, BOUNDRY_CI_TOKEN: ADMIN }, sleep: async () => {}, cwd: dir,
    fetch: (async (u: any, init: any) => String(u).includes("/v1/artifacts/") ? new Response("tampered bytes\n") : realFetch(u, init)) as typeof fetch,
  });
  assert.equal(code, EXIT.failed);
  assert.equal(JSON.parse(out).error.code, "digest_mismatch");
  assert.equal(existsSync(join(dir, "dist.txt")), false);
});

test("authority stays on the server: scopes, ownership, untrusted re-run", async () => {
  const noTok = await cli(["ci", "run", "list", "--json"], { BOUNDRY_CI_TOKEN: "wrong" });
  assert.equal(noTok.code, EXIT.notAuthorized);
  // bob can read but not cancel; carol (non-admin) sees only runs she submitted: none.
  const cancel = await cli(["ci", "run", "cancel", runId, "--yes", "--json"], { BOUNDRY_CI_TOKEN: READER });
  assert.equal(cancel.code, EXIT.notAuthorized, cancel.out);
  const carol = await cli(["ci", "run", "list", "--json"], { BOUNDRY_CI_TOKEN: SUBMITTER });
  assert.deepEqual(carol.json, []);
  const carolShow = await cli(["ci", "run", "show", runId, "--json"], { BOUNDRY_CI_TOKEN: SUBMITTER });
  assert.equal(carolShow.code, EXIT.notFound);
  // Re-running an untrusted pull-request run through trusted dispatch is refused before anything is sent.
  const rerun = await cli(["ci", "run", "rerun", prRunId, "--yes", "--json"]);
  assert.equal(rerun.code, EXIT.notAuthorized);
  assert.equal(rerun.json.error.code, "untrusted_run");
  // Without a terminal and without --yes, a destructive command asks instead of acting.
  const ask = await cli(["ci", "run", "cancel", runId, "--json"]);
  assert.equal(ask.code, EXIT.needsInput);
});

test("run wait: 1 for a failed run, 2 for one still running at the timeout", async () => {
  assert.equal((await cli(["ci", "run", "wait", runId, "--json"])).code, EXIT.failed);
  const pending = await cli(["ci", "run", "wait", prRunId, "--timeout", "1", "--interval", "1", "--json"]);
  assert.equal(pending.code, EXIT.pending);
  assert.equal(pending.json.timedOut, true);
});

test("rerun: a pipeline without `on: manual` creates nothing and says so; with it, the same commit runs again", async () => {
  const none = await cli(["ci", "run", "rerun", runId, "--yes", "--json"]);
  assert.equal(none.code, EXIT.failed, none.out);
  assert.equal(none.json.error.code, "not_dispatched");
  assert.match(none.json.error.message, /no-matching-jobs/);
  scm.files.set(`${repo}@${commit}`, SPEC.replace("on: { push: {}, pull_request: {} }", "on: { push: {}, pull_request: {}, manual: {} }"));
  const r = await cli(["ci", "run", "rerun", runId, "--yes", "--json"]);
  assert.equal(r.code, EXIT.done, r.out);
  assert.ok(r.json.runId && r.json.runId !== runId);
  const shown = await cli(["ci", "run", "show", r.json.runId, "--json"]);
  assert.equal(shown.json.run.sha, commit);
  assert.equal(shown.json.trigger.actor, "alice", "the server records who asked");
});

test("the real binary: login stores the token via stdin only, exit codes reach the shell", async () => {
  const stub = mkdtempSync(join(tmpdir(), "kc-"));
  // A fake secret-tool: keeps the secret in a file and records its arguments, so the test can prove argv never held it.
  writeFileSync(join(stub, "secret-tool"), `#!/bin/sh\necho "$@" >> "${stub}/argv"\ncase "$1" in\n store) cat > "${stub}/secret";;\n lookup) [ -f "${stub}/secret" ] && cat "${stub}/secret";;\n clear) rm -f "${stub}/secret";;\nesac\n`);
  chmodSync(join(stub, "secret-tool"), 0o755);
  const bin = join(import.meta.dirname, "..", "bin", "boundry.ts");
  const env = { PATH: `${stub}:${process.env.PATH}`, BOUNDRY_CONFIG_DIR: join(stub, "cfg") };
  const runBin = (args: string[], input = "") => new Promise<{ code: number; out: string }>((done) => {
    const c = spawn(process.execPath, [bin, ...args], { env });
    let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
    c.on("close", (code) => done({ code: code ?? -1, out })); c.stdin.end(input);
  });
  assert.equal((await runBin(["auth", "login", "--url", url])).code, EXIT.needsInput, "no --token-stdin: asks, does not prompt");
  const login = await runBin(["auth", "login", "--url", url, "--token-stdin", "--json"], READER + "\n");
  assert.equal(login.code, 0, login.out);
  assert.equal(JSON.parse(login.out).who, "bob");
  assert.equal(readFileSync(join(stub, "secret"), "utf8"), READER);
  assert.doesNotMatch(readFileSync(join(stub, "argv"), "utf8"), /read-token/);
  const st = await runBin(["auth", "status", "--json"]);
  assert.deepEqual([JSON.parse(st.out).who, JSON.parse(st.out).tokenSource], ["bob", "credential-store"]);
  assert.equal((await runBin(["ci", "run", "cancel", runId, "--yes"])).code, EXIT.notAuthorized);
  assert.equal((await runBin(["ci", "frobnicate"])).code, EXIT.usage);
  assert.equal((await runBin(["auth", "logout"])).code, 0);
  assert.equal(existsSync(join(stub, "secret")), false);
});

test("job logs --follow streams a running job until it ends, then exits with its outcome", async () => {
  const s2 = sha(4244);
  scm.files.set(`${repo}@${s2}`, `version: 1\non: { push: {} }\njobs: { slow: { image: alpine, steps: [{ name: first, run: a }, { name: second, run: b }] } }\n`);
  const id = (await cp.intake({ provider: "github", deliveryId: "d-follow", kind: "push", repository: repo, ref: "refs/heads/main", sha: s2, trusted: true }))!.runId!;
  const w = (await cp.store.get<WorkerRec>(C.workers, `w-cli-${process.pid}`))!;
  let g = await cp.lease(w);
  while (g && g.runId !== id) g = await cp.lease(w);
  await cp.start(w.id, g!.attemptId, g!.leaseId);
  await cp.appendLog(w.id, g!.attemptId, 0, "::step:: first\nline one\n");
  let out = "", polls = 0;
  const following = main(["ci", "job", "logs", id, "slow", "--follow", "--interval", "1"], {
    out: (s) => { out += s + "\n"; }, err: () => {}, stdin: Readable.from([]) as any,
    env: { BOUNDRY_CI_URL: url, BOUNDRY_CI_TOKEN: ADMIN }, fetch: globalThis.fetch, cwd: tmpdir(),
    sleep: async () => {
      polls++;
      if (polls === 2) await cp.appendLog(w.id, g!.attemptId, 1, "::step:: second\nboom\n");
      if (polls === 3) await cp.complete(w.id, g!.attemptId, g!.leaseId, { outcome: "failed", exitCode: 2 });
      await new Promise((r) => setTimeout(r, 10));
    },
  });
  assert.equal(await following, EXIT.failed);
  assert.match(out, /line one[\s\S]*boom/);
  assert.equal(out.match(/line one/g)!.length, 1, "nothing printed twice");
});

test("boundry mcp: the real binary over stdio lists the catalogue's tools and runs them with the server's authority", async () => {
  const bin = join(import.meta.dirname, "..", "bin", "boundry.ts");
  const mcp = async (token: string, requests: unknown[]) => {
    const c = spawn(process.execPath, [bin, "mcp"], { env: { PATH: process.env.PATH, BOUNDRY_CI_URL: url, BOUNDRY_CI_TOKEN: token, BOUNDRY_CONFIG_DIR: mkdtempSync(join(tmpdir(), "m-")) }, cwd: mkdtempSync(join(tmpdir(), "mcwd-")) });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    for (const r of requests) c.stdin.write(JSON.stringify(r) + "\n");
    c.stdin.end();
    const code = await new Promise<number>((done) => c.on("close", (n) => done(n ?? -1)));
    const byId = new Map(out.split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((m: any) => [m.id, m]));
    return { code, byId };
  };
  const call = (id: number, name: string, args: unknown) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const result = (m: any) => JSON.parse(m.result.content[0].text);

  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const { code, byId } = await mcp(ADMIN, [
    init,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    call(3, "ci_run_list", { repo, sha: commit, state: "failed" }),
    call(4, "ci_run_show", { run: runId }),
    call(5, "ci_run_cancel", { run: runId }),
    call(7, "ci_run_list", { url: "http://127.0.0.1:9" }),
    call(8, "ci_artifact_get", { run: runId, name: "dist.txt", output: "out/dist.txt" }),
    { jsonrpc: "2.0", id: 9, method: "no/such" },
  ]);
  assert.equal(code, 0);
  assert.equal(byId.get(1).result.protocolVersion, "2025-06-18");
  assert.ok(byId.get(2).result.tools.some((t: any) => t.name === "ci_job_logs"));
  assert.deepEqual(result(byId.get(3)).result.map((r: any) => r.id), [runId]);
  assert.equal(result(byId.get(4)).result.failures[0].failedStep, "integration tests");
  // A write tool without confirm: the CLI asks instead of acting.
  assert.deepEqual([result(byId.get(5)).exitCode, byId.get(5).result.isError], [EXIT.needsInput, true]);
  assert.equal(byId.get(7).error.code, -32602, "no tool argument can redirect the credential");
  // The artifact lands inside the server's working directory, verified.
  assert.equal(result(byId.get(8)).result.verified, true);
  assert.equal(byId.get(9).error.code, -32601);
  // The same tool with a read-only token: the control plane refuses, as it would the CLI.
  const ro = await mcp(READER, [init, call(6, "ci_run_cancel", { run: runId, confirm: true })]);
  assert.equal(result(ro.byId.get(6)).exitCode, EXIT.notAuthorized);
});

test("artifact get: a missing directory is created; an unwritable destination fails the command, not the process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dl-"));
  const ok = await cli(["ci", "artifact", "get", runId, "dist.txt", "--output", "a/b/dist.txt", "--json"], {}, dir);
  assert.equal(ok.code, EXIT.done, ok.out);
  assert.equal(readFileSync(join(dir, "a", "b", "dist.txt"), "utf8"), artifactBytes);
  writeFileSync(join(dir, "blocker"), "");
  const bad = await cli(["ci", "artifact", "get", runId, "dist.txt", "--output", "blocker/dist.txt", "--json"], {}, dir);
  assert.equal(bad.code, EXIT.failed);
  assert.equal(bad.json.error.code, "cannot_write");
});

test("runs:read-all reads every run, log and artifact, and can change nothing", async () => {
  const env = { BOUNDRY_CI_TOKEN: READALL };
  const list = await cli(["ci", "run", "list", "--repo", repo, "--sha", commit, "--json"], env);
  assert.ok(list.json.some((r: any) => r.id === runId), "sees runs it did not submit");
  assert.equal((await cli(["ci", "run", "show", runId, "--json"], env)).json.failures[0].failedStep, "integration tests");
  assert.equal((await cli(["ci", "job", "logs", runId, "test", "--json"], env)).code, EXIT.done);
  assert.equal((await cli(["ci", "artifact", "get", runId, "dist.txt", "--json"], env, mkdtempSync(join(tmpdir(), "ra-")))).json.verified, true);
  assert.equal((await cli(["ci", "run", "cancel", runId, "--yes", "--json"], env)).code, EXIT.notAuthorized);
  assert.equal((await cli(["ci", "run", "rerun", runId, "--yes", "--json"], env)).code, EXIT.notAuthorized);
});
