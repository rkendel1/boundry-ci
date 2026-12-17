# GitHub Actions spend: baseline, changes made, and the path to $0 (2026-12-17)

Every figure below is measured from GitHub's own run and job records unless it says otherwise.
Reproduce: `node tools/inventory/collect-actions.mjs --since 2026-11-01 --out DIR owner/repo…` then
`node tools/inventory/analyze-actions.mjs DIR --from 2026-11-17 --to 2026-12-17`. Raw evidence:
`evidence/actions-raw-2026-11-01_2026-12-17.tar.gz` (every run, every job of every attempt, step timings, artifacts).

Status words: **implemented** (code exists), **tested** (ran here), **pushed** (on a branch, not merged),
**deployed** (on Hetzner), **verified** (deployed and observed). Nothing in this report is deployed.

## 1. Where the money comes from

GitHub's billing API is not reachable from the session that produced this (`users/*/settings/billing/*` → 403), so the
invoice itself was not read. Billable minutes were computed from job start/end with GitHub's rule (each job rounded up to
a whole minute; Linux $0.006, macOS $0.062 per minute, Jan-2026 list prices). The per-run `/timing` "billable" field
returns 0 ms for jobs GitHub does bill and is not used.

| Window | Runs | Jobs | Linux min | macOS min | Gross metered |
|---|---|---|---|---|---|
| **2026-11-17 .. 12-17 (trailing 30 days)** | 1,596 | 3,553 | 17,028 | 655 | **$142.78** |
| 2026-11 (calendar) | 1,883 | 4,153 | 21,474 | 1,319 | $210.62 |
| 2026-12-01 .. 17 | 1,049 | 2,169 | 10,900 | 485 | $95.47 |

The trailing-30-day figure matches the reported $141 within 1%; that agreement is an observation, not a reconciliation
with the invoice. Plan allowance and storage overage are the unverified difference.

**Scope.** 113 private repositories exist. All 42 pushed in 2026 were attached and measured; 10 ran Actions since
2026-11-01. Public repositories are not billed for standard runners, and no job in any inventoried workflow (257 jobs,
plus all 6,940 measured jobs of 2,932 runs since 2026-11-01) used a larger runner or a self-hosted runner. The 71 private repositories untouched since
2025 were not attached; a scheduled workflow there would appear as an unexplained remainder on the invoice.

### By repository and workflow (trailing 30 days)

| Repository | Gross | Biggest workflow | Note |
|---|---|---|---|
| authboundry | $45.84 | `cli-smoke.yml` **$39.20** | 625 macOS min: `--help`/`status` on 4 platforms, every branch push *and* its PR |
| feltkit | $38.51 | `ci.yml` $37.28 | 49% of its minutes were failed runs; `main` is red (see §3) |
| flow_db | $26.31 | `ci.yml` $21.91 | already build-once/test-many, concurrency, push=main only |
| appboundry | $19.74 | `ci.yml` $13.87 | **100% of billed minutes were failed runs** |
| org-agent | $8.61 | `control-plane.yml` | up to 35-min runs |
| djangoOS | $1.86 | `golden-applications.yml` | daily macOS schedule, failing for 30 days; repo unchanged since 2026-08-18 |
| appport | $1.67 | `ci.yml` | |
| stack-intel, new-cline, attn | $0.24 | schedules, dependabot | |

By event: push $75.29, pull_request $58.51, schedule $4.51, dispatch $4.34.

### Waste (trailing 30 days)

| Kind | $ | Evidence |
|---|---|---|
| Failed jobs | **$43.04** (30%) | appboundry `ci`, `cloud-portal`, `host-isolation`: 0 successes in 30 days; feltkit `test` red on `main`; feltkit `e2e-feltdb` fails at checkout (91 times) |
| Same commit validated twice (branch push + its PR) | $10.78 | authboundry `cli-smoke`, `architecture-invariants` |
| Cancelled jobs | $4.53 | |
| Superseded PR runs (would be cancelled by a concurrency group) | $0.39 | replayed: commits on a PR are far apart; cancellation barely matters for this workload |
| Setup steps (checkout, setup-*, cache, Chromium install) | 675 of 15,703 step-minutes (4%) | test execution dominates; e.g. feltkit `test`: 13.3 of 15.8 min is the unit-test step |

**Storage.** Live artifacts: appboundry 2.9 GB (`boundry-images-amd64` 2.5 GB), flow_db 3.8 GB (`release-container`
1.8 GB, `ci-release-candidate` 1.1 GB), others < 0.1 GB. Cache usage and retention settings are not readable from this
session (proxy 403).

**Plan.** Repository rulesets answer "Upgrade to GitHub Pro or make this repository public": the account appears to be on
GitHub Free. Consequence: **the private repositories have no enforceable branch protection or required checks today.**
"Keep branch protection intact" currently protects nothing on the repositories that cost money.

## 2. Changes made (Phase B): all **pushed** to `claude/vigilant-hypatia-k16rjf`, none merged

| Repository | Change | Measured effect (replayed on the same 30 days) |
|---|---|---|
| authboundry | `cli-smoke`, `architecture-invariants`: push only for `main`; darwin legs in a job gated on `push` (decided before a runner is allocated); PR runs cancelled when superseded. `portal`: PR cancellation. | these workflows $41.69 → **$15.82** |
| flow_db | `release-container`, `ci-release-candidate` kept 7 days, not 30 (nothing reads them later; `release.yml` keeps its own candidate 90 days) | ≈2.9 GB less live storage at steady state (not yet observed) |
| appboundry | PR cancellation on 5 workflows; acceptance evidence 7 days, not 30 | $0.16 + ≈0.35 GB |
| appport (10 workflows), org-agent | PR cancellation | $0.07 |
| djangoOS | **not changed**: disabling the failing schedule needs a permission this session lacks | $1.86/month; one click: *Actions → Golden application acceptance → Disable workflow* |

Phase B is worth ≈ $28–30 of $142.78. The remaining ≈ $113 is real validation work plus failing runs. Trigger hygiene
cannot reach $0; moving execution can.

## 3. Hetzner execution: what exists and what was proven here

**Decision: complete Boundry CI (this repository); do not add GitHub self-hosted runners as the destination.**

- Boundry CI already implements the target: FeltDB as the only authority, GitHub as a replaceable adapter, workers that
  own nothing, containers with no capabilities / read-only root / non-root uid / per-job limits, untrusted PRs without
  secrets, release/deploy jobs pinned, approved and capability-gated, transactional deploy/rollback/backup (M2).
- Self-hosted Actions runners would cut minutes to $0 *today*, but GitHub announced a $0.002/min platform fee on
  self-hosted minutes for 2026-03-01 and **postponed** it, not withdrew it. Orchestration on GitHub keeps that exposure.
  Boundry CI uses no Actions at all, so it removes the billing surface instead of moving it.

**Tested in this session (not on Hetzner):**

- `npm test`: **47/47 pass** against a feltdb-server built from flow_db `4fc729d`.
- **FeltKit's real CI on Boundry CI.** `.boundry/ci.yaml` (a translation of the GitHub `test` and `e2e` jobs, same
  commands, same no-skip guard) pushed to feltkit `claude/vigilant-hypatia-k16rjf` at `24695d0`, dispatched through the
  plain-git adapter, executed by a real worker in containers. Evidence: `evidence/feltkit-24695d0/`.

| Same commit (main `c118cac` + pipeline file) | GitHub-hosted run 49852173081 | Boundry CI (this container: 4 vCPU, 1 worker) |
|---|---|---|
| `test`: unit tests executed / passed / failed / skipped | 1,387 / 1,373 / 0 / 13 | 1,387 / 1,371 / **2** / 13 |
| `test`: no-skip guard | **fails**: 4 object-storage tests skipped (`APPPORT_S3_TEST_*` not configured) | **fails**: same 4 |
| `test`: time to that verdict | 14.3 min | 12.9 min |
| `e2e`: passed / failed / skipped | succeeded | 62 / **1** / 10 |
| `e2e`: time | 11.1 min | 8.3 min |

Boundry CI reproduced GitHub's verdict for the same reason. Its 3 extra failures are environmental to this sandbox and
**unverified on Hetzner**: a browser `fetch` to huggingface.co through this sandbox's TLS-intercepting proxy (Chromium
does not take `NODE_EXTRA_CA_CERTS`), a webhook destination rejected as `destination_forbidden`, and a workspace command
returning a null exit code inside the locked-down container. The timing is one sample on different hardware
(GitHub private runners are 2 vCPU), sequential on one worker: suggestive, not a benchmark.

New here: `deploy/toolchains/node-browser.Dockerfile` (Node 26 + Playwright 1.63 Chromium, pinned base digest,
checksum-verified Node), proven to launch Chromium as uid 1000 with a read-only root and all capabilities dropped;
`tools/local-run.sh` (run any repository's pipeline at an exact commit with the real components).

## 4. What blocks $0, in order

| # | Blocker | Who | Effect |
|---|---|---|---|
| 1 | No route from this environment to the Hetzner host (TCP 22 refused; HTTPS refused by policy) | operator | nothing can be deployed or verified on Hetzner from here |
| 2 | Boundry CI must not run on the shared production host (FINDINGS §6) | owner | needs a dedicated CI machine; sizing below |
| 3 | GitHub App not created (`docs/github-app.md`) | owner | no commit statuses/checks from Boundry CI yet |
| 4 | Jobs that need a container engine: feltkit `isolation`, flow_db `container`, appboundry `boundry-images` | Boundry CI | executor gives jobs no Docker; needs a rootless-in-job design (e.g. a separate `container-build` capability on an isolated worker) |
| 5 | macOS: authboundry `cli-smoke` darwin legs, `release.yml` | owner | Hetzner has no macOS; a Mac worker (the agent runs unchanged) or drop darwin smoke to release-only |
| 6 | Secrets: feltkit `FLOW_DB_READ_TOKEN`, publish tokens | owner | moved into Boundry CI's 0600 secret files for trusted runs only |
| 7 | Red CI: appboundry (3 workflows, 0 successes), feltkit `test` (S3 endpoint), feltkit `e2e-feltdb` (checkout) | repo owners | moving red CI to Hetzner moves the waste; it does not create confidence |

**The only hard $0 guarantee available today is a billing setting:** Settings → Billing → Budgets → Actions budget
$0 with "stop usage". With it, hosted jobs on private repositories stop when included minutes run out. It is the
owner's call because, set today, CI stops mid-month until execution has moved.

## 5. Capacity (measured)

Linux CI in the trailing 30 days: **255 job-hours**, average concurrency 0.35, peak 26. While anything ran, ≤ 4
concurrent jobs covered 79% of the time, ≤ 8 covered 94%, ≤ 12 covered 97%. One dedicated machine with 8 job slots
(2 vCPU / 4–8 GB each) carries this load with queueing only at peaks; queue time must be measured after cut-over.
Hetzner's 2026 list prices are in flux (its own price-adjustment page shows conflicting AX42 figures); price at order.

## 6. Migration status

| Repository | Actions $/30d | Workflow audit | Phase B | Boundry pipeline | Run on Boundry CI | On Hetzner |
|---|---|---|---|---|---|---|
| authboundry | 45.84 | done | pushed | — | — | — |
| feltkit | 38.51 | done | n/a (already concurrency + push=main) | pushed (`test`, `e2e`) | **tested here** (verdict parity) | — |
| flow_db | 26.31 | done | pushed | — (stages already in `tools/ci.mjs`; needs Rust+Node image) | — | — |
| appboundry | 19.74 | done | pushed | — (red; needs Node+Python+Java image) | — | — |
| org-agent | 8.61 | done | pushed | — | — | — |
| djangoOS | 1.86 | done | owner action | — | — | — |
| appport | 1.67 | done | pushed | — | — | — |
| stack-intel, new-cline, attn | 0.24 | done | none needed | — | — | — |
| 32 other private repos pushed in 2026 | 0 | attached, no runs since 2026-11-01 | — | — | — | — |
| public repos (incl. hub, appport-services, appworks, boundry-ci) | 0 (free standard runners) | inventoried in `migration-register.md` | — | — | — | — |
