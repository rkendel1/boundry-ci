# Boundry CI architecture

## Topology (smallest that works)

One control-plane process, one dedicated FeltDB instance, N workers. Logical components map to code:

| Logical component | Code | Owns |
|---|---|---|
| boundry-ci-control | `src/control/core.ts`, `src/control/http.ts` | intake, compilation, DAG scheduling, leases, recovery, operator API |
| boundry-ci-worker | `src/worker/agent.ts` | registration, leasing, heartbeats, checkout, log/artifact upload |
| boundry-ci-executor | `src/worker/executor.ts` | container lifecycle, limits, network, timeout, disk and output limits, cleanup after dead workers |
| artifacts & caches | `src/artifacts/cas.ts`, executor cache volumes | immutable content-addressed bytes; disposable, trust-scoped caches |
| source adapter | `src/scm/types.ts`, `src/scm/github.ts` | webhook verification, normalization, file reads, statuses |
| pipeline contract | `schema/ci.v1.schema.json`, `src/spec/compile.ts` | `.boundry/ci.yaml` v1, deterministic compilation |

No LLM anywhere. The scheduler, compiler and recovery are deterministic functions of FeltDB state.

## Authority

- **FeltDB is the only authority** for events, definitions, runs, jobs, attempts, workers, leases, log chunks, artifact metadata, approvals and the status outbox. The control plane holds no state between calls; any number of control-plane restarts are safe (acceptance test 06).
- **Workers own nothing.** A worker's lease is valid only while FeltDB says so. Results for a lease that expired are recorded on the attempt as `late_*` evidence and never change the job.
- **GitHub is an adapter** (`ScmAdapter`). Replacing it means implementing four methods; the scheduler and executor do not change.
- **Secrets** live on the host in 0600 per-repository files and are resolved only at lease time, only for trusted runs, only for names the pipeline declares and the repository is scoped to. They are never written to FeltDB. Logs mask the value and each of its lines (4 characters or longer), wherever output happens to be split; a job that encodes a secret (base64, hex) before printing it still reveals it.
- **A concurrency group is a name, not an authority.** It cancels older runs only in the same repository and at the same trust level, and a fork's run only those of its own pull request.
- **Capabilities are granted, not claimed.** A worker advertises capabilities; the effective set is the intersection with what the operator granted when creating the worker identity.

## Collections (FeltDB, namespace `boundry-ci`)

| Collection | Id | Notes |
|---|---|---|
| `ci_events` | `ev_<sha256(provider:delivery)>` | `requireAbsent` ⇒ duplicate deliveries are suppressed |
| `ci_pipeline_defs` | `def_<sha256(source)>` | exact source bytes retained by digest |
| `ci_runs` | `run_<hash(event)>` | `sourceDigest`, `planDigest`, trust, concurrency group |
| `ci_jobs` | `<run>-<hash(key)>` | state machine below; full compiled job spec |
| `ci_attempts` | `<job>-a<n>` | one per lease; never overwritten once terminal |
| `ci_log_chunks` | `<attempt>-<seq>` | ≤256 KiB, idempotent per sequence |
| `ci_artifacts` / `ci_artifact_refs` | `sha256-<hex>` / `<attempt>-<hash(name)>` | bytes on disk; refs carry commit, image, retention |
| `ci_workers` | operator-chosen id | token hash, granted and effective capabilities |
| `ci_approvals` | `<job>-<hash(approver)>` | approver and plan digest at approval |
| `ci_outbox` | `ob_<hash>` | commit statuses; delivered at least once, newest-final wins |
| `ci_schedules` | `sched_<hash(repo,cron,branch)>` | `nextFireAt`; slot-derived event ids |

## Job state machine

```
waiting ──deps succeeded──▶ queued ──lease (CAS)──▶ leased ──start──▶ running ──▶ succeeded | failed | cancelled
   │  └──approval required──▶ awaiting_approval ──approve──▶ queued
   └──a dependency failed/cancelled/skipped──▶ skipped
leased|running ──lease expired / timeout──▶ queued (retry budget left) | failed | cancelled (if cancel requested)
```

Every transition is a FeltDB transaction fenced on the record's version token (`fv1:<FeltDB-History>:<__version>`), which stays correct across a `feltdb-server backup restore` (a restore starts a new history and refuses bare numeric fences). A lease writes the job and creates the attempt in one transaction; two workers can never hold the same job (acceptance test 02).

## Deployment

`src/deploy/` owns install/upgrade/rollback/backup/restore on one host; see `docs/deploy/runbook.md`. Deployment
health is verified independently of process exit codes, including a canary run in the reserved `_boundry/` repository
namespace (never a valid GitHub owner), which exercises lease → executor → artifact → completion and never reports to a
source provider.

## Trust model

`trusted` is decided by the source adapter: pushes, tags and releases are trusted; pull requests are trusted only when the head repository equals the base repository. Untrusted runs: no secrets (rejected at intake), no release/deploy jobs (rejected at intake and again at lease), approvals refused, caches in a separate `u` namespace. Release/deploy jobs must pin images by digest, require the `release`/`deploy` capability and explicit `permissions`, and never mount caches.

## What a job can use, and what ends it

Memory, CPU and process limits are the kernel's. The rest is enforced by the worker, so this says what holds and what does not. A job that breaks a limit fails with one reason (`timed out after …`, `output exceeded …`, `workspace exceeded …`), whatever its exit code. Tested with real containers: `npm run test:executor`.

**Time, cancel, lost lease.** The worker kills the container and repeats that until it is gone, so a cancel or timeout also holds while the image is still being pulled. A worker that lives but cannot reach the control plane does not know that its lease is lost: its job goes on, at most until the timeout. Its result no longer counts.

**The end of the worker** (crash, SIGKILL, out of memory). A job's container ends with its worker:

- The container's first process waits on an input that only the worker holds open. When the worker is gone, everything in the container is killed (measured: within 0.2 s). The steps do not get this input, and nothing is ever sent through it.
- A hostile job can disable that watcher: it runs as the same user. Its container is then ended when a worker next starts on the same engine, or within a minute by one that is running. Workers find such containers by a label that names the worker process (boot, pid namespace, pid, start time) and never end one whose worker still lives.
- If that cannot be decided (the worker ran on another machine, or in another pid namespace, as in a container of its own), the container is left alone until 5 minutes after the job's timeout.
- Not covered: a hostile job on an engine where no worker ever starts again.
- The dead worker's workspace and the job's env file (mode 0600, it holds the job's secrets) stay on the disk until a worker with the same work and temporary directories starts. If their owner cannot be decided, they stay for a day.

**Output** (`resources.output_mb`, default 16, at most 64). Standard output and error together, in bytes, before masking. At the limit the job ends and nothing after it is stored. A slow control plane makes the worker queue at most this much.

**Disk** (`resources.disk_mb`). This is not a quota. What holds:

- A job whose workspace is over the limit when it ends has failed. It is measured after the container is gone, so this does not depend on timing.
- A single file cannot grow beyond `disk_mb`, or `memory_mb` if that is larger, because `/tmp` may hold such a file. The kernel enforces this for every file the job writes, also in `/tmp` and caches. The program gets SIGXFSZ (exit code 153, "File size limit exceeded") or, if it ignores that signal as Python and Node.js do, the error `EFBIG`, "File too large".
- While the job runs, the workspace is measured every 0.5 s, and less often if it is big: measuring takes at most a tenth of the time (130,000 files: 0.25 s, so every 2.5 s).

What remains possible: between two measurements a job can write as much, in many files, as the disk takes. Not counted at all are deleted files that are still open, cache volumes, and volumes that the image itself declares. File sizes are counted, not blocks, so very many tiny files need more disk than counted. Keep free space on the worker's disk accordingly; a hard limit would need a file system with quotas.

## Release and deployment (designed, not yet implemented)

Release = a job with `permissions.release`, `approval.required`, pinned image, inputs only from verified artifacts (by digest), scoped publish credentials from the secret provider, then a separate verification job that re-downloads and re-hashes the published output. Deployment of AppBoundry-hosted apps goes through AppBoundry's existing API (`POST /api/applications/{id}/artifacts`, `.../deployments` with an `Idempotency-Key`), and health is verified independently of AppBoundry's own report. Boundry CI does not add a second deployment control plane.
