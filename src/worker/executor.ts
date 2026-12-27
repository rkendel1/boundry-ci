// Isolated job execution through an OCI CLI (docker or podman; identical flags).
// Boundaries: non-root uid inside the container, all capabilities dropped, no-new-privileges,
// read-only root filesystem, tmpfs /tmp, pids/memory/cpu limits, no network unless the job
// declares `network: egress`, no container-runtime socket, ephemeral workspace, wall-clock timeout,
// bounded output, polled workspace disk limit, and a container that ends with its worker. What each of these
// guarantees, and what not, is in docs/architecture.md. Container isolation is one boundary, not a guarantee
// against hostile code; untrusted jobs additionally never receive secrets or trusted caches.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync, readlinkSync, existsSync, lstatSync, statSync, chmodSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { PlanJob } from "../spec/compile.ts";

export interface ExecInput {
  job: PlanJob;
  workspace: string; // host path with the checked-out source, mounted at /workspace
  repository: string;
  trusted: boolean;
  secrets: Record<string, string>;
  onOutput: (text: string) => void;
  signal: AbortSignal; // aborted on cancel / lost lease
}
/** `reason` is null exactly when the job succeeded: a job that broke a limit has failed, whatever its exit code. */
export interface ExecResult { exitCode: number | null; timedOut: boolean; cancelled: boolean; diskExceeded: boolean; outputExceeded: boolean; reason: string | null }

export interface ExecutorOptions {
  cli?: string; jobUid?: string; cacheSchema?: string; diskPollMs?: number;
  /** Output allowed to a job that does not declare `resources.output_mb`. */
  outputMb?: number;
  /**
   * Operator setting: CA bundle for `network: egress` jobs behind a TLS-intercepting proxy, mounted read-only. It becomes
   * SSL_CERT_FILE too, replacing the system store, so it must be a complete bundle (public roots plus the proxy's CA).
   */
  egressCaFile?: string;
  /**
   * Operator setting: the HTTP(S) proxy `network: egress` jobs must use, for workers whose only route out is a proxy.
   * Jobs can read it, so it must not carry credentials (refused).
   */
  egressProxy?: string;
}

const MIB = 1024 * 1024;
const WORKER_LABEL = "com.boundry.ci.worker"; // the worker process a container belongs to (see INSTANCE)
const ENDS_LABEL = "com.boundry.ci.ends"; // epoch seconds after which the container has no right to run, whoever started it
/** Past a job's timeout: room for its own worker to end it, and for clocks that differ. */
const ENDS_GRACE_MS = 5 * 60_000;
const ENGINE_MS = 60_000; // an engine that does not answer must not stop the worker from starting

/**
 * First process of a job's container. Its standard input is a pipe that only the worker holds, so it closes when the
 * worker is gone, however the worker ended; then everything in here is killed. The steps are an ordinary foreground
 * child that never sees this input (they get /dev/null) and whose exit code is the container's.
 */
const INIT = `exec 3<&0 </dev/null
(read -r x; kill -9 -1) <&3 &
exec 3<&-
sh /boundry-ci/steps.sh
exit $?`;

export class OciExecutor {
  readonly cli: string;
  readonly jobUid: string;
  readonly cacheSchema: string;
  readonly diskPollMs: number;
  readonly outputMb: number;
  readonly egressCaFile: string | undefined;
  readonly egressProxy: string | undefined;
  constructor(o: ExecutorOptions = {}) {
    this.egressCaFile = o.egressCaFile;
    if (o.egressProxy) {
      let u: URL;
      try { u = new URL(o.egressProxy); } catch { throw new Error("egress proxy must be a URL such as http://10.88.0.1:3128"); }
      if (!/^https?:$/.test(u.protocol)) throw new Error("egress proxy must be http:// or https://");
      if (u.username || u.password) throw new Error("egress proxy must not carry credentials: jobs can read it");
    }
    this.egressProxy = o.egressProxy;
    this.cli = o.cli ?? "docker";
    this.jobUid = o.jobUid ?? "65534:65534";
    this.cacheSchema = o.cacheSchema ?? "1";
    this.diskPollMs = o.diskPollMs ?? 500;
    this.outputMb = o.outputMb ?? 16;
  }

  /** Cache volume name: trust-scoped so untrusted jobs can never write a cache trusted jobs read. */
  cacheVolume(repository: string, job: PlanJob, cache: PlanJob["cache"][number], workspace: string, trusted: boolean): string {
    const h = createHash("sha256");
    h.update(`schema=${this.cacheSchema}\0repo=${repository}\0name=${cache.name}\0image=${job.image}\0caps=${job.requires.join(",")}\0`);
    for (const f of cache.keyFiles) {
      const p = safeJoin(workspace, f);
      h.update(`file=${f}\0`);
      h.update(p && existsSync(p) ? readFileSync(p) : Buffer.from("<absent>"));
    }
    return `bci-cache-${trusted ? "t" : "u"}-${h.digest("hex").slice(0, 32)}`;
  }

  /** New volumes are root-owned; hand them to the job uid with a fixed, network-less command. */
  async #prepareVolume(vol: string, image: string): Promise<void> {
    const exists = await new Promise<boolean>((r) => spawn(this.cli, ["volume", "inspect", vol], { stdio: "ignore" }).on("close", (c) => r(c === 0)));
    if (exists) return;
    await new Promise<void>((res, rej) => spawn(this.cli, ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--user", "0:0",
      "--label", "com.boundry.owner=boundry-ci", "--pull", image.startsWith("boundry-toolchain/") ? "never" : "missing", "-v", `${vol}:/c`, "--entrypoint", "chown", image, this.jobUid, "/c"], { stdio: "ignore" })
      .on("close", (c) => (c === 0 ? res() : rej(new Error(`cache volume init failed (${c})`)))));
  }

  /** Refuse an image whose config digest is not the pinned one (images referenced by tag). */
  async #verifyImage(image: string, expected: string): Promise<void> {
    const id = await new Promise<string>((res) => {
      const p = spawn(this.cli, ["image", "inspect", "--format", "{{.Id}}", image], { stdio: ["ignore", "pipe", "ignore"] });
      let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", () => res(out.trim()));
    });
    const norm = id.startsWith("sha256:") ? id : `sha256:${id}`;
    if (norm !== expected) throw new Error(`image ${image} is ${id ? norm.slice(0, 19) : "absent"}, pinned ${expected.slice(0, 19)}`);
  }

  /** Rootless Podman: files of the job's uid are only reachable inside the user's namespace (`podman unshare`). Rootful Podman refuses `unshare`. */
  get #rootless(): boolean { return this.cli.endsWith("podman") && process.getuid?.() !== 0; }
  /** Give the workspace to the job uid: chown under a rootful engine, `podman unshare chown` under rootless Podman. */
  async #own(dir: string): Promise<void> {
    const args = this.#rootless ? [this.cli, "unshare", "chown", "-R", this.jobUid, dir] : ["chown", "-R", this.jobUid, dir];
    await new Promise<void>((res, rej) => spawn(args[0], args.slice(1), { stdio: "ignore" }).on("close", (c) => (c === 0 ? res() : rej(new Error(`could not hand the workspace to the job user (${args[0]} exit ${c})`)))));
  }

  /** Remove a workspace the job owned (rootless: files belong to a subordinate uid, so remove inside the user namespace). */
  async cleanup(dir: string): Promise<void> {
    if (this.#rootless) await new Promise<void>((res) => spawn(this.cli, ["unshare", "rm", "-rf", dir], { stdio: "ignore" }).on("close", () => res()));
    rmSync(dir, { recursive: true, force: true });
  }

  /** Apparent size of a directory in bytes; NaN if it cannot be measured. Rootless: a job can close its directories to us, not to its own user namespace. */
  #sizeOf(dir: string): Promise<number> {
    const args = this.#rootless ? [this.cli, "unshare", "du", "-sb", dir] : ["du", "-sb", dir];
    return output(args).then((r) => parseInt(r.out, 10), () => NaN);
  }

  /** End a container whatever state it is in. (`rm -f` alone: Podman first waits 10 s for the job to react to SIGTERM.) */
  async #end(container: string): Promise<void> {
    for (const args of [["kill", container], ["rm", "-f", container]]) await output([this.cli, ...args], ENGINE_MS).catch(() => {});
  }

  /**
   * End what dead workers left behind: containers (a job can kill the watcher in INIT), env files (they hold secrets) and
   * workspaces. Workers may share an engine and directories, so whatever belongs to a living worker stays. Where that
   * cannot be known from here, a container stays until its own end time and a directory for a day (no job runs that long).
   */
  async reclaim(workRoot: string): Promise<{ containers: number; directories: number }> {
    const envDirs = leftBehind(tmpdir(), "bci-env-", process.getuid?.()); // /tmp may be shared with other users
    for (const d of envDirs) rmSync(d, { recursive: true, force: true });

    const ps = await output([this.cli, "ps", "-aq", "--no-trunc", "--filter", `label=${WORKER_LABEL}`], ENGINE_MS);
    if (ps.code !== 0) throw new Error(`${this.cli} ps failed (${ps.code})`);
    const ids = ps.out.split("\n").filter(Boolean);
    // One that has gone since makes the command fail, but the others are still printed.
    const labels = ids.length ? (await output([this.cli, "container", "inspect", "--format", `{{.Id}} {{index .Config.Labels "${WORKER_LABEL}"}} {{index .Config.Labels "${ENDS_LABEL}"}}`, ...ids], ENGINE_MS)).out : "";
    const dead = labels.split("\n").map((l) => l.split(" ")).filter(([id, worker, ends]) => id && abandoned(worker, Number(ends) * 1000));
    for (const [id] of dead) await this.#end(id);

    const workspaces = leftBehind(workRoot, "ws-");
    for (const d of workspaces) await this.cleanup(d);
    return { containers: dead.length, directories: envDirs.length + workspaces.length };
  }

  async run(x: ExecInput): Promise<ExecResult> {
    if (x.job.imageDigest) await this.#verifyImage(x.job.image, x.job.imageDigest);
    const secretDir = mkdtempSync(join(tmpdir(), `bci-env-${INSTANCE}-`));
    try { return await this.#run(x, secretDir); } finally { rmSync(secretDir, { recursive: true, force: true }); }
  }

  async #run(x: ExecInput, secretDir: string): Promise<ExecResult> {
    const { job } = x;
    const name = `bci-${randomUUID()}`;
    const envFile = join(secretDir, "env");
    const env: Record<string, string> = { ...job.env, CI: "true", BOUNDRY_CI: "true", HOME: "/tmp", ...(x.trusted ? x.secrets : {}) };
    writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}=${envFileValue(v)}`).join("\n") + "\n", { mode: 0o600 });

    const script = job.steps.map((s) => `printf '%s\\n' ${shq(`::step:: ${s.name}`)}\n${s.run}`).join("\n");
    // Outside the checkout: tools that inspect the repository tree must see only the repository. Mounted read-only.
    const scriptPath = join(secretDir, "steps.sh");
    writeFileSync(scriptPath, `set -eu\n${script}\n`, { mode: 0o644 });
    chmodSync(x.workspace, 0o777);
    // The job must OWN its workspace (tools such as npm chmod files they install or link).
    await this.#own(x.workspace);

    const args = [
      "run", "--rm", "-i", "--name", name,
      // Our toolchain images are loaded by the deploy, never published. If one is missing, fail rather than let the engine
      // fetch that name from Docker Hub, where someone else could own it.
      ...(job.image.startsWith("boundry-toolchain/") ? ["--pull", "never"] : []),
      "--user", this.jobUid,
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      // exec is allowed: build/test tools legitimately run helpers from temp dirs (the workspace is executable anyway).
      "--read-only", "--tmpfs", `/tmp:rw,exec,nosuid,nodev,size=${job.resources.memoryMb}m`,
      // /dev/shm as on an ordinary Linux host (exec allowed, like /tmp): engines mount it noexec, which breaks tests that build
      // and load a library there (flow_db's power-loss recorder). Podman only: Docker's handling of this override is untested.
      ...(this.cli.endsWith("podman") ? ["--tmpfs", `/dev/shm:rw,exec,nosuid,nodev,size=${job.resources.memoryMb}m`] : []),
      "--pids-limit", String(job.resources.pids + 2), // + INIT and its watcher
      // The kernel stops a single file at this size, wherever it is; /tmp may hold one as large as the memory limit.
      // One byte over the limit, so a write the kernel had to stop always measures as exceeding it (a file stopped at exactly
      // the limit would not, and the job would pass with a truncated file).
      "--ulimit", `fsize=${Math.max(job.resources.diskMb, job.resources.memoryMb) * MIB + 1}`,
      "--memory", `${job.resources.memoryMb}m`, "--memory-swap", `${job.resources.memoryMb}m`,
      "--cpus", String(job.resources.cpus),
      "--network", job.network === "egress" ? "bridge" : "none",
      "--env-file", envFile,
      "-v", `${x.workspace}:/workspace:rw`, "-w", "/workspace",
      "-v", `${scriptPath}:/boundry-ci/steps.sh:ro`,
      "--label", "com.boundry.owner=boundry-ci",
      "--label", `${WORKER_LABEL}=${INSTANCE}`,
      "--label", `${ENDS_LABEL}=${Math.ceil((Date.now() + job.timeoutMinutes * 60_000 + ENDS_GRACE_MS) / 1000)}`,
    ];
    if (job.network === "egress" && this.egressCaFile) {
      args.push("-v", `${this.egressCaFile}:/etc/boundry-ci/egress-ca.crt:ro`, "-e", "NODE_EXTRA_CA_CERTS=/etc/boundry-ci/egress-ca.crt", "-e", "PIP_CERT=/etc/boundry-ci/egress-ca.crt", "-e", "CARGO_HTTP_CAINFO=/etc/boundry-ci/egress-ca.crt",
        // Tools that only read the system trust store (rustls-native-certs, OpenSSL, curl): the file must be a full bundle.
        "-e", "SSL_CERT_FILE=/etc/boundry-ci/egress-ca.crt");
    }
    if (job.network === "egress" && this.egressProxy) {
      for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) args.push("-e", `${k}=${this.egressProxy}`);
      args.push("-e", "NO_PROXY=localhost,127.0.0.1,::1", "-e", "no_proxy=localhost,127.0.0.1,::1");
    }
    // Release/deploy jobs never mount caches: their inputs must come from verified artifacts only.
    if (!job.permissions.release && !job.permissions.deploy) {
      for (const c of job.cache) {
        const vol = this.cacheVolume(x.repository, job, c, x.workspace, x.trusted);
        await this.#prepareVolume(vol, job.image);
        args.push("-v", `${vol}:${c.path}:rw`);
      }
    }
    args.push(job.image, "sh", "-c", INIT);

    let timedOut = false, cancelled = false, diskExceeded = false, outputExceeded = false, ended = false;
    if (x.signal.aborted) return { exitCode: null, timedOut, cancelled: true, diskExceeded, outputExceeded, reason: "cancelled" };
    const child = spawn(this.cli, args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {}); // never written to, only held open: see INIT
    // `kill` finds nothing until the engine has created the container (it may still be pulling the image), so it is
    // repeated; a container that starts after this finds its input closed.
    let killing: NodeJS.Timeout | undefined;
    const kill = () => {
      if (killing || ended) return;
      child.stdin.destroy();
      const send = () => { spawn(this.cli, ["kill", name], { stdio: "ignore" }).on("error", () => {}); };
      killing = setInterval(send, 1_000);
      send();
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, job.timeoutMinutes * 60_000);
    const onAbort = () => { cancelled = true; kill(); };
    x.signal.addEventListener("abort", onAbort, { once: true });
    // Measuring a big tree is not free (25k files: 60 ms, 130k: 250 ms), so it may take a tenth of the time, not more.
    const overDisk = async () => (await this.#sizeOf(x.workspace)) > job.resources.diskMb * MIB;
    const pollDisk = async () => {
      const t = Date.now();
      const over = await overDisk();
      if (ended) return;
      if (over) { diskExceeded = true; kill(); } else diskTimer = setTimeout(pollDisk, Math.max(this.diskPollMs, 10 * (Date.now() - t)));
    };
    let diskTimer = setTimeout(pollDisk, this.diskPollMs);
    // The limit also bounds what a fast job and a slow control plane can queue up in this process.
    const outputMb = job.resources.outputMb ?? this.outputMb;
    let room = outputMb * MIB;
    const onData = (d: string) => {
      if (outputExceeded) return;
      const bytes = Buffer.from(d);
      if (bytes.length > room) { outputExceeded = true; kill(); d = new StringDecoder("utf8").write(bytes.subarray(0, room)); }
      room -= bytes.length;
      x.onOutput(d);
    };
    // Decoded per stream: a character split across two reads would otherwise be garbled, and a secret containing it missed.
    child.stdout.setEncoding("utf8").on("data", onData);
    child.stderr.setEncoding("utf8").on("data", onData);
    const exitCode: number | null = await new Promise((res) => child.on("close", (code) => res(code)));
    ended = true;
    clearTimeout(timer); clearTimeout(diskTimer); clearInterval(killing);
    x.signal.removeEventListener("abort", onAbort);
    if (exitCode === null) await this.#end(name); // something killed the client, which by itself ends nothing
    // The poll cannot see what a quick job wrote; now that nothing writes any more, the size is exact.
    if (!timedOut && !cancelled && !outputExceeded && !diskExceeded) {
      const size = await this.#sizeOf(x.workspace);
      if (Number.isNaN(size)) throw new Error("could not measure the workspace");
      diskExceeded = size > job.resources.diskMb * MIB;
    }
    rmSync(scriptPath, { force: true });
    const reason = timedOut ? `timed out after ${job.timeoutMinutes}m`
      : cancelled ? "cancelled"
      : outputExceeded ? `output exceeded ${outputMb} MiB`
      : diskExceeded ? `workspace exceeded ${job.resources.diskMb} MiB`
      : exitCode === 137 ? "killed (out of memory or signal)"
      : exitCode === 0 ? null : `exit code ${exitCode}`;
    return { exitCode, timedOut, cancelled, diskExceeded, outputExceeded, reason };
  }
}

/** [state, start time] of a process; throws if there is none (or no /proc). A pid alone is reused, together they are not. */
function procOf(pid: number): [string, string] {
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
  return [f[0], f[19]];
}

/** Names this worker process for good: machine boot and pid namespace, pid, start time. Without /proc: a name nobody can check. */
export const INSTANCE = (() => {
  try {
    const where = createHash("sha256").update(readFileSync("/proc/sys/kernel/random/boot_id")).update(readlinkSync("/proc/self/ns/pid")).digest("hex");
    return `${where.slice(0, 12)}-${process.pid}-${procOf(process.pid)[1]}`;
  } catch { return randomUUID(); }
})();

/** Does the worker of that name still live? Null if it cannot be known from here: another machine, boot or pid namespace. */
export function workerAlive(instance: string): boolean | null {
  const m = /^([0-9a-f]{12})-(\d+)-(\d+)$/.exec(instance);
  if (!m || !INSTANCE.startsWith(`${m[1]}-`)) return null;
  const pid = Number(m[2]);
  try { const [state, start] = procOf(pid); return start === m[3] && state !== "Z"; }
  catch { /* gone, or hidden from us */ }
  try { process.kill(pid, 0); return null; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH" ? false : null; }
}

/** Has the worker of that name left its things for good? Where that cannot be known: only once `until` (epoch ms) has passed. */
function abandoned(instance: string, until: number): boolean {
  const alive = workerAlive(instance);
  return alive === null ? until < Date.now() : !alive;
}

/** Abandoned directories `<prefix><instance>-<random>` in `root`, of user `uid` if given. */
function leftBehind(root: string, prefix: string, uid?: number): string[] {
  return readdirSync(root).filter((f) => f.startsWith(prefix)).map((f) => join(root, f)).filter((p) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st?.isDirectory() || (uid !== undefined && st.uid !== uid)) return false;
    return abandoned(p.slice(join(root, prefix).length).replace(/-[^-]*$/, ""), st.mtimeMs + 86_400_000);
  });
}

/** A value as a job receives it: an env file holds one line per variable, so a newline becomes a literal \n. */
export function envFileValue(v: string): string { return v.replace(/\n/g, "\\n"); }

export function safeJoin(root: string, rel: string): string | null {
  if (isAbsolute(rel)) return null;
  const p = resolve(root, rel);
  const r = relative(root, p);
  return r.startsWith("..") || isAbsolute(r) ? null : p;
}

export function shq(s: string): string { return `'${s.replace(/'/g, `'\\''`)}'`; }

/** Run a command that prints little: its standard output and exit code. Rejects if it cannot be started. */
function output(args: string[], timeout?: number): Promise<{ code: number | null; out: string }> {
  return new Promise((res, rej) => {
    const p = spawn(args[0], args.slice(1), { stdio: ["ignore", "pipe", "ignore"], timeout });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", rej).on("close", (code) => res({ code, out }));
  });
}

export function fileSizeIfRegular(p: string): number | null {
  try { const s = statSync(p); return s.isFile() ? s.size : null; } catch { return null; }
}
