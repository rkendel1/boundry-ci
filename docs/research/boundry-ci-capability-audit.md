# Boundry-CI capability audit

Audited commit: `rkendel1/boundry-ci@0120de5` on 2026-12-25. Method: read the source, run every test suite, reproduce
suspected defects against a real FeltDB, and reconstruct production behaviour from commit statuses and GitHub Actions
history. Evidence is in [`evidence/`](evidence/README.md).

**Bottom line.** The core is real and well tested: 61 of 61 tests pass here, including deployment, rollback and restore.
The service is live. It is not yet trustworthy enough to replace GitHub Actions, for three measured reasons: it does not
validate pull requests, it runs one job at a time, and it reports its own infrastructure faults as test failures.

## 1. What is live

Existing documents (`README.md`, `docs/github-app.md`, `docs/milestones/*`, `docs/audit/2026-12-actions-baseline.md`)
say Boundry-CI is not deployed. That is out of date.

- `boundry-ci[bot]` has posted commit statuses since 2026-12-17 and has run the migrated pipelines since about
  2026-12-22 19:40 UTC.
- One worker, `hetzner-1`, serves five repositories: boundry-ci, feltkit, appboundry, authboundry and org-agent.
- 88 commits have runs. Terminal job verdicts: 97 success, 27 failure, 9 cancelled.

**It validates merges, not proposals.** None of the 38 pull requests opened in the four migrated repositories since
cutover has a Boundry-CI status on its head commit. All 37 that were merged have statuses on the merge commit. All four
pipelines declare `pull_request`, and the adapter handles the event (`src/scm/github.ts:32`).

The probable cause is one missing App permission. [`docs/github-app.md`](../github-app.md) tells the owner to grant
Contents, Commit statuses and Metadata, "Nothing else", and to subscribe to `pull_request`. GitHub only delivers that
event to Apps with at least read access to **Pull requests**
([webhook reference](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request)). An App built from
that document cannot receive it. The live App's settings were not readable, so this is inferred, not confirmed.

> **Do not set `BOUNDRY_CI=on` yet.** The migrated GitHub jobs skip themselves when that variable is `on`. With no
> Boundry-CI run on pull requests, those checks would silently disappear from review.

## 2. Tests run

| Suite | Result | Conditions |
|---|---|---|
| `npm test` (compile 7, recipes 13, github 6, scm-git 1, checkout 1, platform 21) | 49/49 pass | real `feltdb-server` built from `flow_db@9f22fa8` |
| `npm run test:e2e` | 1/1 pass | real commit from GitHub, Docker 29.10, hardened container |
| `npm run test:deploy` (D0 to D9) | 11/11 pass | real Compose project; the FeltDB image was rebuilt on Ubuntu 24.04 because the locally built binary needs glibc 2.39 |
| Defect probes | 10/10 reproduced | unmodified control plane, real FeltDB |

Not tested: rootless Podman (production uses it; only Docker was available here), macOS, arm64, and the live host.

## 3. Capability classification

VERIFIED means a test passed here or production data shows it. PARTIAL means it works with a gap that matters. FLAKY
means production shows intermittent wrong results.

| # | Area | Status | Evidence and gap |
|---|---|---|---|
| 1 | Architecture | VERIFIED | One Node process, one dedicated FeltDB, N workers. About 4,750 lines of TypeScript, two dependencies (`ajv`, `yaml`). Idle memory measured in the deployment test: control 51 MiB, FeltDB 13 MiB. |
| 2 | Workflow formats | VERIFIED | `.boundry/ci.yaml` v1 (`src/spec/compile.ts`) and plain-language recipes (`src/recipes/`). Deterministic: tests R1 and "compilation is deterministic". |
| 3 | GitHub Actions compatibility | PARTIAL | `src/recipes/convert.ts` drafts a recipe. Over 37 real workflows, 14 drafts compile and 23 do not. Multi-line shell is split into separate checks (`fi` and `exit 1` become checks), so it is a drafting aid, not a translator. |
| 4 | GitLab compatibility | MISSING | No parser, no GitLab `ScmAdapter`. Plain Git works (`test/scm-git.test.ts`) but reports no statuses. |
| 5 | Parsing and execution | PARTIAL | Schema-validated, steps run as one shell script. No step conditions, step outputs or `continue-on-error`. `on.push.paths` and `on.upstream.repositories` are accepted and silently ignored (probes P4, P5). |
| 6 | Scheduling and dependencies | PARTIAL | `needs` DAG, cron, cross-repository triggers and exactly-once intake are tested (01, 02, 10, 20). A schedule removed from the file keeps firing (P8). 200 queued jobs that no worker can serve starve a runnable job (P6, `core.ts:390`). |
| 7 | Parallelism | PARTIAL | Matrix cross-product up to 64 jobs, no include/exclude. A worker process runs one job at a time (`src/worker/agent.ts:69`). Parallelism needs more worker processes. |
| 8 | Worker lifecycle and isolation | VERIFIED | Fenced leases, heartbeats and lost-worker recovery (02 to 06). Non-root, no capabilities, read-only root, memory/PID/CPU/disk limits (e2e). `network: egress` is unrestricted, with no destination allow-list. |
| 9 | Caching | FLAKY | Trust-scoped volumes; release jobs mount none (test 15). Exact key only, local to one host, never pruned (P9). In production, volume initialisation failed 5 jobs in one minute on 22 December. |
| 10 | Artifacts | PARTIAL | Content-addressed, digest-checked at both ends (14, R11). Single regular files only (`agent.ts:172`). Passing artifacts between jobs works from recipes, not `ci.yaml`. Retention is recorded but nothing deletes expired data (P9). |
| 11 | Secrets and identity | PARTIAL | Secrets withheld from untrusted runs, separate read-only checkout token, scoped operator tokens (13, G1 to G3, R12). No OIDC identity for cloud or registry login. |
| 12 | Retry and recovery | FLAKY | Worker loss, control restart, database restart and restore are tested. But an infrastructure failure reported by a worker is classed as a test failure and is not retried (P3, `core.ts:580`). |
| 13 | Test reporting and provenance | PARTIAL | Each run records source, plan, image and artifact digests, and the evidence endpoint exports them. No signed attestation, JUnit parsing, skip accounting or web page. |
| 14 | Cross-platform | PARTIAL | Linux x64 verified. `linux-arm64`, `macos-arm64` and `macos-x64` are names in the schema; no macOS executor exists. |
| 15 | Deployment and operations | VERIFIED | Preflight, install, upgrade, rollback, backup and restore pass (D0 to D9). No metrics endpoint. |

## 4. Defects reproduced

| Probe | Defect | Seen in production |
|---|---|---|
| P1 | A queued job in a superseded run never gets a final status (`cancelRun`, `core.ts:653`) | Yes: 59 of 60 pending job statuses are permanently orphaned |
| P3 | Worker-reported infrastructure failures are not retried | Yes: 5 false reds on 22 December |
| P4, P5 | Path and upstream filters are accepted and ignored | Not observed |
| P6 | Unservable jobs block runnable ones | Not observed |
| P7 | 100 undeliverable statuses block all newer ones | Not observed |
| P8 | Removed schedules keep firing | Not observed |
| P9 | No artifact or cache cleanup | Certain over time; disk use is unknown |
| P2, P10 | Two security items (S1, S2), withheld from this public document and reported to the owner | Not observed |

P1 has a visible cost: commits show "pending" for ever, and a branch rule that requires a per-job status could never pass
on them.

## 5. Production measurements

### GitHub Actions, trailing 30 days (25 November to 25 December)

| Measure | Value |
|---|---|
| Gross cost at list price | **$224** (31,165 Linux minutes, 603 macOS minutes, 4,425 jobs) |
| Previous 30-day baseline in this repository | $142.78 |
| Failed jobs | $51.58 (23%) |
| Cancelled jobs | $54.82 (24%), of which $49.82 is one hanging job |
| Cost per successful job | $0.079 all-in; $0.041 for the successful job itself |
| Start latency for a run's first job | median 4 s, p90 19 s |
| Red to green on main | median 13 h, p90 9 days, 57 recoveries |
| macOS | $37.39 (17%), of which $34.60 is one smoke test |

**Spend rose after cutover.** From 22 December 19:40 to 25 December, GitHub cost $92: about $32 a day against $4.77 a day
before. Cutover did not cause the rise. The hanging job below added about $17 a day, and activity grew from about 114 to
435 jobs a day. But cutover has not lowered GitHub cost either, because the GitHub copies still run. $65.54 of that (71%) was GitHub running jobs that already have a Boundry-CI pipeline: $19.42 where both systems
finished the same commit, and $46.12 where Boundry-CI produced no verdict.

**One job is most of the waste.** appboundry's `cloud-portal.yml` has no `timeout-minutes`. Since 22 December 21:08 its
browser step has finished its tests and then hung. 23 jobs ran into GitHub's 6-hour limit, costing $49.82. The same job
hits Boundry-CI's 30-minute limit, which is how a default timeout should behave. Two more runs were still hanging when
this was written.

### Boundry-CI, 22 to 25 December

| Measure | Value |
|---|---|
| Queue wait | median 4.9 min, p90 31 min, max 54 min (GitHub: seconds) |
| Execution | median 4.8 min, p90 23 min |
| Worker busy time | 376 of 1,440 min on 23 December (26%); 208 (14%) on 24 December |
| Time lost to the hanging portal job | about 330 of 1,008 busy minutes (33%) |
| Verdicts wrong because of infrastructure | 6 of 124 (4.8%): 5 cache initialisation, 1 lost lease |
| Superseded or cancelled runs | 35 of 88 |

Low utilisation with long queues means the bottleneck is serial execution, not total capacity.

### Do the two systems agree?

Same commit, same job, both finished: **61 of 78 agree (78%)**.

| Disagreement | Count | Cause |
|---|---|---|
| GitHub red, Boundry green: `appboundry/build` | 8 | GitHub-side. Three worker-RPC timeouts with zero failing tests, three hook timeouts, one timing assertion, one crashed test subprocess. Five of this job's GitHub failures were on content that had already passed. |
| GitHub red, Boundry green: `feltkit/test` | 2 | Undiagnosed |
| Boundry red, GitHub green: infrastructure | 2 | Cache initialisation (P3) |
| Boundry red, GitHub green: exit code 1 | 5 | Undiagnosed; needs Boundry-CI's own logs |

I first suspected the eight green builds were false greens caused by skipped tests. The logs do not support that. One
caveat remains: Boundry-CI does not report skipped tests, so it cannot currently prove a green run executed the same
tests.

`appboundry/build` took a median 5.7 min on Boundry-CI and 18.9 min on GitHub. The Boundry job had 4 CPUs and different
hardware, so this is suggestive, not a benchmark.

### Not measurable from here

- **Boundry-CI cost per job.** The host's price and share are unknown. For scale only: a dedicated
  [Hetzner AX42](https://www.hetzner.com/dedicated-rootserver/ax42) lists at €99 a month plus €49 setup, before anyone's
  time.
- **Cache hit rate.** Neither system exposed it. Boundry-CI does not record it.
- **Host reliability, disk growth and memory pressure.**

## 6. Housekeeping found on the way

- `bbtok/` is a FeltDB test backup committed by accident (`900cec4`). It holds hashes of disposable test keys, no live
  secrets. Remove it.
- No private key was found in any revision.
- The documents listed in section 1 need correcting.
