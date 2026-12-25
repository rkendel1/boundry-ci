// What the executor guarantees about a job's end, output and disk use (docs/architecture.md, "What a job can use, and
// what ends it"), with real containers. The worker tests kill real `boundry-ci worker` processes that lease from a real
// control plane and feltdb-server.
// Requires a Docker-compatible engine (BCI_OCI_CLI, default docker) and an image with `sh` (BCI_TEST_IMAGE).
// Skips (with a reason) when those are absent. Touches only containers it started, or that a dead worker left.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeltDbProcess, FakeScm, MapSecrets } from "./helpers.ts";
import { ControlPlane, C, type JobRec } from "../src/control/core.ts";
import { createControlServer } from "../src/control/http.ts";
import { ContentStore } from "../src/artifacts/cas.ts";
import { OciExecutor, INSTANCE, workerAlive, type ExecInput } from "../src/worker/executor.ts";
import type { PlanJob } from "../src/spec/compile.ts";

const CLI = process.env.BCI_OCI_CLI ?? "docker";
const IMAGE = process.env.BCI_TEST_IMAGE ?? "mirror.gcr.io/library/node:22-bookworm-slim";
const skip = spawnSync(CLI, ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0 ? false : `${CLI} engine or image ${IMAGE} unavailable`;
const MIB = 1024 * 1024;

const oci = (...a: string[]) => spawnSync(CLI, a, { encoding: "utf8" }).stdout.trim();
const lines = (s: string) => s.split("\n").filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | Promise<T>, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
  }
}
/** Running containers of the worker process `pid`. */
const containersOf = (pid: number): string[] => {
  const ids = lines(oci("ps", "-q", "--no-trunc", "--filter", "label=com.boundry.ci.worker"));
  return ids.length ? lines(oci("container", "inspect", "--format", '{{.Id}} {{index .Config.Labels "com.boundry.ci.worker"}}', ...ids)).filter((l) => l.split(" ")[1].split("-")[1] === String(pid)).map((l) => l.split(" ")[0]) : [];
};

// ───────────────────────── one job, executed in this process ─────────────────────────

async function exec(run: string, resources: Partial<PlanJob["resources"]> = {}, over: Partial<ExecInput> = {}) {
  const job = { key: "j", image: IMAGE, requires: [], network: "none", env: {}, cache: [], permissions: {}, timeoutMinutes: 5, steps: [{ name: "s", run }],
    resources: { cpus: 1, memoryMb: 256, diskMb: 64, pids: 64, ...resources } } as unknown as PlanJob;
  const workspace = mkdtempSync(join(tmpdir(), "ex-"));
  const ex = new OciExecutor({ cli: CLI });
  let log = "";
  const t = Date.now();
  try {
    const r = await ex.run({ job, workspace, repository: "a/b", trusted: true, secrets: {}, onOutput: (s) => (log += s), signal: new AbortController().signal, ...over });
    const big = readdirSync(workspace).map((f) => statSync(join(workspace, f)).size).reduce((a, b) => a + b, 0);
    return { ...r, log, written: big, ms: Date.now() - t };
  } finally { await ex.cleanup(workspace); }
}

test("an ordinary job: exit codes, signals, out of memory and an empty input", { skip }, async () => {
  const ok = await exec(`cat; echo "input $(readlink /proc/self/fd/0)"; grep SigIgn /proc/self/status; ls /proc/$$/fd`);
  assert.deepEqual([ok.exitCode, ok.reason], [0, null], ok.log);
  assert.match(ok.log, /input \/dev\/null/, "and `cat` ended, so there is nothing to read");
  const ignored = BigInt(`0x${/SigIgn:\s*([0-9a-f]+)/.exec(ok.log)![1]}`);
  assert.equal(ignored & 2n, 0n, "SIGINT works in the steps (a background child of a shell would ignore it)");

  const e3 = await exec("exit 3; echo never");
  assert.deepEqual([e3.exitCode, e3.reason], [3, "exit code 3"]);
  const killed = await exec("sh -c 'kill -9 $$'; echo never");
  assert.deepEqual([killed.exitCode, killed.reason], [137, "killed (out of memory or signal)"]);
  const oom = await exec("tail /dev/zero", { memoryMb: 64 });
  assert.deepEqual([oom.exitCode, oom.reason], [137, "killed (out of memory or signal)"]);
});

test("a job that is cancelled before its container exists does not run", { skip }, async () => {
  const gone = new AbortController(); gone.abort();
  const a = await exec("sleep 5; echo ran to the end", {}, { signal: gone.signal });
  assert.deepEqual([a.cancelled, a.reason, a.log], [true, "cancelled", ""]);

  const soon = new AbortController(); setTimeout(() => soon.abort(), 100); // the engine needs longer to create a container
  const b = await exec("sleep 5; echo ran to the end", {}, { signal: soon.signal });
  assert.deepEqual([b.cancelled, b.reason], [true, "cancelled"]);
  assert.doesNotMatch(b.log, /ran to the end/);
});

test("endless output ends the job; nothing beyond the limit is passed on", { skip }, async () => {
  const r = await exec("yes é€0123456789", { outputMb: 1 });
  assert.equal(r.reason, "output exceeded 1 MiB");
  assert.ok(r.ms < 15_000, `${r.ms} ms`);
  const bytes = Buffer.byteLength(r.log);
  assert.ok(bytes <= MIB && bytes > MIB - 4, `${bytes} bytes`);
  assert.ok(!r.log.includes("\ufffd"), "no character is cut in half");

  const fits = await exec(`head -c ${MIB - "::step:: s\n".length} /dev/zero | tr '\\0' x`, { outputMb: 1 });
  assert.deepEqual([fits.reason, Buffer.byteLength(fits.log)], [null, MIB], "exactly the limit is allowed");
});

test("a job that wrote more than its disk limit never succeeds, however quick it is", { skip }, async () => {
  // One file: the kernel stops the write itself.
  const one = await exec("dd if=/dev/zero of=big bs=1M count=400 2>/dev/null; exit 0", { memoryMb: 64 });
  assert.equal(one.reason, "workspace exceeded 64 MiB");
  assert.equal(one.exitCode, 153, "128 + SIGXFSZ");
  assert.ok(one.written < 65 * MIB, `${one.written} bytes`);
  // Even when the job carries on and exits 0.
  const zero = await exec("dd if=/dev/zero of=big bs=1M count=400 2>/dev/null || true", { memoryMb: 64 });
  assert.deepEqual([zero.exitCode, zero.reason], [0, "workspace exceeded 64 MiB"]);

  // Many files, in a directory that only the job's own user may read (rootless, that is not the worker's).
  const many = "umask 077; mkdir d; i=0; while [ $i -lt 100 ]; do dd if=/dev/zero of=d/f$i bs=1M count=4 2>/dev/null; i=$((i+1)); done";
  const quick = await exec(`${many}; exit 0`);
  assert.equal(quick.reason, "workspace exceeded 64 MiB", `exit code ${quick.exitCode}`);
  const slow = await exec(`${many}; sleep 60`);
  assert.deepEqual([slow.reason, slow.exitCode], ["workspace exceeded 64 MiB", 137]);
  assert.ok(slow.ms < 15_000, `${slow.ms} ms`);

  // Inside the limits: a large file in the workspace, and one in /tmp (memory) that is larger than the disk limit.
  const fits = await exec("dd if=/dev/zero of=big bs=1M count=60 2>/dev/null; dd if=/dev/zero of=/tmp/big bs=1M count=100 2>/dev/null");
  assert.deepEqual([fits.exitCode, fits.reason], [0, null], fits.log);
});

// As a step: kill every process in the container that can be killed, except the steps' own shell.
const KILL_WATCHER = "for p in /proc/[0-9]*; do p=${p#/proc/}; [ $p = 1 ] || [ $p = $$ ] || kill -9 $p 2>/dev/null || true; done";

test("the engine's client is killed: the container still ends with the job", { skip }, async () => {
  let up = false;
  const job = exec(`${KILL_WATCHER}; echo up; sleep 60`, {}, { onOutput: (s) => { if (/^up$/m.test(s)) up = true; } });
  await until("the job runs", () => up);
  const client = lines(execFileSync("ps", ["-o", "pid=,args=", "--ppid", String(process.pid)], { encoding: "utf8" })).find((l) => l.includes(" run --rm -i "))!;
  process.kill(parseInt(client, 10), "SIGKILL");
  const r = await job;
  assert.deepEqual([r.exitCode, r.reason], [null, "exit code null"]);
  assert.deepEqual(containersOf(process.pid), []);
});

// ───────────────────────── who may be cleaned up after ─────────────────────────

test("a worker's name is recognised as living, dead or unknown", () => {
  const [where, pid, start] = INSTANCE.split("-");
  assert.equal(workerAlive(INSTANCE), true);
  assert.equal(workerAlive(`${where}-${pid}-${Number(start) + 1}`), false, "the pid was reused");
  const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  assert.equal(workerAlive(`${where}-${dead}-1`), false);
  assert.equal(workerAlive(`${"0".repeat(12)}-${pid}-${start}`), null, "another machine, boot or pid namespace");
  assert.equal(workerAlive("<no value>"), null);
});

test("what cannot be attributed stays until its own end time", { skip }, async () => {
  const name = `bci-test-${process.pid}`;
  const elsewhere = `${"0".repeat(12)}-1-1`;
  const start = (n: string, ends: number, ...labels: string[]) => oci("run", "-d", "--rm", "--name", `${name}-${n}`, "--network", "none", "--label", `com.boundry.ci.ends=${ends}`, ...labels, IMAGE, "sleep", "60");
  const now = Math.floor(Date.now() / 1000);
  const root = mkdtempSync(join(tmpdir(), "work-"));
  const dir = (n: string, days: number) => { mkdirSync(join(root, n)); writeFileSync(join(root, n, "f"), ""); utimesSync(join(root, n), now - days * 86_400, now - days * 86_400); return n; };
  try {
    start("over", now - 60, "--label", `com.boundry.ci.worker=${elsewhere}`);
    start("running", now + 60, "--label", `com.boundry.ci.worker=${elsewhere}`);
    start("mine", now - 60, "--label", `com.boundry.ci.worker=${INSTANCE}`);
    start("service", now - 60, "--label", "com.boundry.owner=boundry-ci"); // as the control plane's own containers
    const stay = [dir(`ws-${INSTANCE}-aaaaaa`, 9), dir(`ws-${elsewhere}-aaaaaa`, 0), dir("ws-aaaaaa", 0), dir("other", 9)];
    dir(`ws-${elsewhere}-bbbbbb`, 2); dir("ws-bbbbbb", 2); dir(`ws-${INSTANCE}1-aaaaaa`, 0);

    await new OciExecutor({ cli: CLI }).reclaim(root);
    assert.deepEqual(lines(oci("ps", "-a", "--filter", `name=${name}-`, "--format", "{{.Names}}")).sort(), ["mine", "running", "service"].map((n) => `${name}-${n}`));
    assert.deepEqual(readdirSync(root).sort(), stay.sort());
  } finally {
    for (const n of ["over", "running", "mine", "service"]) { oci("kill", `${name}-${n}`); oci("rm", "-f", `${name}-${n}`); }
    rmSync(root, { recursive: true, force: true });
  }
});

// ───────────────────────── real worker processes ─────────────────────────

const SECRET = "hunter2-correct-horse-battery-staple";
const root = mkdtempSync(join(tmpdir(), "bci-ex-"));
const work = join(root, "work"), tmp = join(root, "tmp"), src = join(root, "src"); // both workers share all of them
const workers: ChildProcess[] = [];
let db: FeltDbProcess, cp: ControlPlane, close = () => {}, url = "", sha = "", scm: FakeScm;

before(async () => {
  if (skip) return;
  for (const d of [work, tmp, src]) mkdirSync(d);
  const git = (...a: string[]) => execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q"); writeFileSync(join(src, "a"), "1"); git("add", "."); git("commit", "-qm", "one"); sha = git("rev-parse", "HEAD");
  db = new FeltDbProcess(); await db.start();
  scm = new FakeScm(); scm.checkoutAuth = async () => ({ url: src });
  cp = new ControlPlane({ store: db.store(), scm, secrets: new MapSecrets({ "acme/x": { TOKEN: SECRET } }), leaseMs: 30_000 });
  const server = createControlServer({ cp, cas: new ContentStore({ root: join(root, "cas"), minFreeBytes: 0 }), webhookSecret: "x", operators: {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`; close = () => { server.close(); server.closeAllConnections(); };
});
after(async () => {
  for (const w of workers) { w.kill("SIGKILL"); for (const c of containersOf(w.pid!)) { oci("kill", c); oci("rm", "-f", c); } }
  close(); await db?.stop();
  await new OciExecutor({ cli: CLI }).cleanup(root);
});

/** A `boundry-ci worker` process with its own identity, serving one capability; `token` = the identity's next life. */
async function startWorker(cap: string, token?: string) {
  token ??= await cp.createWorker(`w-${workers.length}`, [cap]);
  const file = join(root, `token-${workers.length}`); writeFileSync(file, token, { mode: 0o600 });
  const p = spawn(process.execPath, [join(import.meta.dirname, "../bin/boundry-ci.ts"), "worker"], { stdio: ["ignore", "pipe", "inherit"], env: {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmp, BCI_CONTROL_URL: url, BCI_WORKER_TOKEN_FILE: file, BCI_CAPABILITIES: cap, BCI_WORK_ROOT: work, BCI_OCI_CLI: CLI,
  } });
  const w = { pid: p.pid!, token, log: "", kill: () => new Promise<void>((r) => { p.on("exit", () => r()); p.kill("SIGKILL"); }) };
  p.stdout!.on("data", (d) => (w.log += d));
  workers.push(p);
  return w;
}
let runs = 0;
async function startJob(cap: string, run: string, extra = "") {
  scm.files.set(`acme/x@${sha}`, `version: 1\non: { push: {} }\njobs:\n  j:\n    image: ${IMAGE}\n    requires: [${cap}]\n    secrets: [TOKEN]\n    ${extra || "resources: { memory_mb: 256, disk_mb: 64 }"}\n    steps:\n      - run: |\n${run.split("\n").map((l) => `          ${l}`).join("\n")}\n`);
  const { runId } = await cp.intake({ provider: "github", deliveryId: `d-${++runs}`, kind: "push", repository: "acme/x", ref: "refs/heads/main", sha, trusted: true });
  const get = async () => (await cp.store.query<JobRec>(C.jobs, [{ field: "runId", eq: runId! }], { limit: 1 }))[0];
  return { get, log: async () => cp.readLog((await get()).attemptId!), ended: () => until("the job ends", async () => { const j = await get(); return j.finishedAt ? j : null; }, 30_000) };
}
/** What a worker process keeps on the disk while its job runs: [env file directories, workspaces]. */
const directoriesOf = (pid: number) => [tmp, work].map((d) => readdirSync(d).filter((f) => f.split("-").at(-3) === String(pid)).map((f) => join(d, f)));

test("a killed worker's job ends at once and its files at the next start; another worker's job goes on", { skip, timeout: 60_000 }, async () => {
  const a = await startWorker("linux-small"), b = await startWorker("linux-build");
  await startJob("linux-small", `trap "" TERM INT HUP\nwhile true; do sleep 100 || true; done`);
  const jobB = await startJob("linux-build", "while [ ! -e go ]; do sleep 0.2; done; echo finished in peace");
  await until("both jobs run", () => containersOf(a.pid).length && containersOf(b.pid).length);
  const [containerB] = containersOf(b.pid);

  await a.kill();
  const t = Date.now();
  await until("the abandoned container is gone", () => !containersOf(a.pid).length, 5_000);
  console.log(`container gone ${Date.now() - t} ms after its worker was killed`);
  const [[envA], [wsA]] = directoriesOf(a.pid);
  assert.ok(existsSync(join(envA, "env")) && existsSync(wsA), "what the worker itself had to remove is still there");

  const a2 = await startWorker("linux-small", a.token);
  await until("the next worker removes them", () => !existsSync(envA) && !existsSync(wsA));
  assert.match((await until("and says so", () => /.*dead worker.*/.exec(a2.log)?.[0]))!, /"directories":2/);
  assert.deepEqual(containersOf(b.pid), [containerB]);
  const [envB, wsB] = directoriesOf(b.pid);
  assert.deepEqual([envB.length, wsB.length], [1, 1]);
  writeFileSync(join(wsB[0], "go"), "");
  assert.equal((await jobB.ended()).state, "succeeded");
  assert.match(await jobB.log(), /finished in peace/);
  await a2.kill(); await b.kill();
});

test("a job that kills the watcher outlives its worker only until a worker starts", { skip, timeout: 60_000 }, async () => {
  const a = await startWorker("linux-small");
  const job = await startJob("linux-small", `${KILL_WATCHER}\necho alone now\nsleep 300`);
  await until("the watcher is dead", async () => (await job.get()).attemptId && /alone now/.test(await job.log()));
  await a.kill();
  await sleep(2_000);
  assert.equal(containersOf(a.pid).length, 1, "otherwise this test shows nothing");
  const other = await startWorker("linux-build"); // any worker on this engine, not only the same one
  await until("the container is ended", () => !containersOf(a.pid).length);
  await other.kill();
});

test("limits reach the control plane as failures with one reason, and the stored log ends at the limit, masked", { skip, timeout: 60_000 }, async () => {
  const w = await startWorker("linux-small");
  // One line without end, only secrets: wherever the limit cuts, it cuts inside one.
  const endless = await startJob("linux-small", `yes "$TOKEN" | tr -d '\\n'`, "resources: { memory_mb: 256, disk_mb: 64, output_mb: 1 }");
  const j = await endless.ended();
  assert.deepEqual([j.state, j.reason], ["failed", "output exceeded 1 MiB"]);
  const log = await endless.log();
  assert.match(log, /\*\*\*::boundry-ci:: failed \(output exceeded 1 MiB\)\n$/);
  assert.ok(log.length < MIB + 1000 && log.split("***").length > 25_000, `${log.length} characters`);
  assert.doesNotMatch(log, /hunt/, "no part of the secret, also not where the output was cut off");

  const disk = await startJob("linux-small", "for i in 1 2 3 4 5 6 7 8 9 10; do dd if=/dev/zero of=f$i bs=1M count=40 2>/dev/null; done; exit 0");
  const d = await disk.ended();
  assert.deepEqual([d.state, d.reason], ["failed", "workspace exceeded 64 MiB"]);
  assert.match(await disk.log(), /::boundry-ci:: failed \(workspace exceeded 64 MiB\)\n$/);
  await w.kill();
});
