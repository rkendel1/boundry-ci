# Boundry CI backlog: Hetzner execution, migration, experimental Xcode, Boundry CLI

Maintained in the repository; update it in the same commit as the work it describes. Words used:
**implemented** (code exists), **tested** (ran outside production), **live** (runs in production),
**verified** (live and observed with recorded evidence), **blocked** (cannot proceed; blocker named), **missing**.

Last full inspection: **2026-12-27**. The scripts that produce every measurement are in `docs/audit/evidence/2026-12-27/`
(§6); their outputs and the raw GitHub data describe private repositories and are not committed here.

## 1. State as of 2026-12-27

Boundry CI is live and posts `boundry-ci/*` commit statuses through its GitHub App. Repositories with a
`.boundry/ci.yaml` run on Boundry CI **in shadow** (statuses only, nothing gates on them); **no repository has cut over**
(`BOUNDRY_CI` is on nowhere), so every job still runs on GitHub-hosted runners, and GitHub-hosted spend has not fallen.
Shadow verdicts do not yet agree with GitHub's on enough consecutive commits for any repository to meet the cutover rule
(runbook §10). Where Boundry CI is installed today does not meet the dedicated-host rule (runbook §0); HOST-0/HOST-1
fix that.

Per-repository and per-job measurements, parity counts and the host finding are kept out of this public repository
(they describe private repositories and a production system). The owner holds them; regenerate them with §6.
Apple's Xcode and Apple SDKs Agreement prohibits running Xcode on non-Apple hardware, and no inventoried repository
has an Xcode project (`docs/research/xcode-linux-arm64.md`). GitHub Free gives private repositories no enforceable
required checks (`docs/audit/2026-12-actions-baseline.md` §1).

## 2. Done in this change (2026-12-27)

| Item | Status | Evidence |
|---|---|---|
| `deploy/hetzner/dedicated-host-check.sh`: refuses any host that is not declared CI-only, runs a non-Boundry-CI container, has platform state, or has a listed production address | implemented, tested | `test/dedicated-host.test.ts` 7/7; in `npm test` and the dogfood pipeline |
| `deploy-remote.sh` runs it before anything else; `deploy.sh --check` reports it; `PRODUCTION_ADDRESSES` in `deploy.env` | implemented | **not run against a host** (no access) |
| `deploy.sh` ships `FELTDB_IMAGE` from the operator's machine when the host lacks it (a dedicated host has no platform FeltDB container to copy it from) | implemented | not run against a host |
| `BLOCKED_CAPABILITIES`: `experimental-linux-arm64-xcode` refused at compile (with the licence reason) and when granting worker capabilities | implemented, tested | `test/compile.test.ts` |
| Runbook §0 (dedicated host rule), §11 (move to a dedicated CI host: interim stop, provision, deploy, backup → restore, DNS, removal) | documented | `docs/deploy/runbook.md` |
| Xcode/iDroid investigation: what the action does, what iDroid needs, licence text | documented | `docs/research/xcode-linux-arm64.md` |
| CLI / forge inventory and design (option A recommended) | documented | `docs/cli/design.md` |
| Measurement and parity scripts (outputs held privately) | implemented, run | `docs/audit/evidence/2026-12-27/` |

## 3. Migration status

| Repository | Boundry pipeline | Runs on Boundry CI | Cut over | Blocking tasks |
|---|---|---|---|---|
| boundry-ci | yes | yes (no GitHub workflows) | yes | HOST-1 |
| authboundry, org-agent | yes (gated jobs) | shadow | no | HOST-1, PAR-1 |
| feltkit | yes (`test`, `e2e`) | shadow | no | HOST-1, PAR-1, PAR-2, RED-2 |
| appboundry | yes (`build`, `portal`) | shadow | no | HOST-1, RED-1, RED-3, PAR-3 |
| flow_db | on a branch (26/26 jobs agreed once, sandbox) | not yet | no | HOST-1, FLOW-1 parity, FLOW-2, CONT-1 |
| appport | no | no | no | APPPORT-1 |

Jobs that stay on GitHub, with the reason:

| Jobs | Reason | Task |
|---|---|---|
| flow_db `ci.yml`, `architecture-conformance`, `rust-contract-mutations`, `rust-crate-validate`, `proof-qualification`, `disaster-recovery` | no `.boundry/ci.yaml`; `build-container` needs a container engine; `release.yml` promotes what `ci.yml` attests | FLOW-1, CONT-1 |
| appport (11 workflows) | no `.boundry/ci.yaml` | APPPORT-1 |
| feltkit `isolation`; appboundry `host-isolation`, `boundry-images`, `feltkit-deploy-acceptance`, `host-build-compatibility` | need a container engine inside the job | CONT-1 |
| feltkit `e2e-feltdb` | failing on GitHub; needs `FLOW_DB_READ_TOKEN` | RED-2 |
| authboundry `cli-smoke` darwin, linux-arm64; `release.yml` `build-native` | macOS / ARM64 hardware | MAC-1, ARM-1 |
| all publish/release/deploy workflows | release and deploy stay out of ordinary CI migration | REL-1 |

## 4. Tasks

Ordered by dependency, then value. Each has acceptance criteria that are observable.

### Safety: a dedicated CI host

**HOST-0. Interim: stop any worker on a host that is not dedicated. Owner, now.** No dependency.
`systemctl disable --now boundry-ci-worker` (runbook §11.0). No coverage is lost while no repository is cut over.
*Accept:* `systemctl is-active boundry-ci-worker` = inactive; `podman ps` as bci-worker empty; shadow statuses stay pending.

**HOST-1. Dedicated CI host and migration.** Depends on owner provisioning (runbook §11.1).
*Accept:* `deploy:hetzner --check` prints `dedicated CI host: yes`; `apply` → `committed`; restore journal entry;
the public CI host name resolves to the CI host; a push to `rkendel1/boundry-ci` gets `boundry-ci/*` success from the new
worker (status `target_url` run shows the new worker id); the previous host shows no `com.boundry.owner=boundry-ci`
containers and no `boundry-ci-worker` unit.

**HOST-2. Separate control plane address from the production host's network.** Depends on HOST-1.
Firewall: CI host has no route/credential to the production host (test: from a job, `curl` the production host's
address and its internal ports → refused). *Accept:* the test is a job in `.boundry/ci.yaml` that must fail to connect.

### Stop paying for red CI (no migration needed)

**RED-1. appboundry `cloud-portal`.** Never green in the measured window and the largest single cost. Fix the failing
unit and browser tests, or disable the workflow until fixed.
*Accept:* ≥ 5 consecutive green runs on `main`, or the workflow disabled with an issue linked.

**RED-2. feltkit `e2e-feltdb`.** Fails at checkout on every run. Fix the token or remove the job.
*Accept:* green on `main`, or removed.

**RED-3. appboundry `ci` `build`.** Mostly failing on GitHub. *Accept:* green on `main` for a week.

### Parity, then cutover

**PAR-1. Explain the "absent" statuses.** Needs an operator token (`runs:read`) or host access. For each repository,
list the commits GitHub ran that Boundry CI did not, and why (event kind not in `on:`, branch filter, superseded by
concurrency, worker capacity, pipeline file not yet on that branch). *Accept:* every absent commit classified; any
unintended gap fixed in the pipeline file.

**PAR-2. feltkit `test` verdicts differ from GitHub on several commits.** The 2026-12-17 audit found
environment-specific failures (Chromium + proxy, webhook destination, null exit code). *Accept:* failing test names per
commit from Boundry CI logs; each cause fixed or documented as a real defect; 20 consecutive agreeing commits.

**PAR-3. appboundry `build` verdicts differ from GitHub on several commits**, mostly Boundry-pass/GitHub-fail. A job that passes on Boundry
CI and fails on GitHub can hide a real failure. *Accept:* causes recorded; 20 consecutive agreeing commits.

**CUT-n. Cut over one repository.** Depends on HOST-1 and that repository's PAR tasks. Order: authboundry, org-agent,
feltkit, appboundry. Runbook §10. *Accept:* `BOUNDRY_CI=on`; for 7 days the gated jobs show `skipped` on GitHub
(re-run `jobs-by-conclusion.py`), `boundry-ci/*` statuses present on every push and PR head; GitHub minutes for those
jobs = 0.

### Remaining migration

**CONT-1. Container builds in jobs.** feltkit `isolation`, flow_db `build-container`, appboundry `host-isolation`,
`boundry-images`. Design a `container-build` capability on a separate worker (rootless Podman/BuildKit inside a
throwaway VM or a dedicated worker account), never the Docker socket. *Accept:* feltkit `isolation` runs on Boundry CI
and agrees with GitHub on 20 commits; a hostile job cannot reach the host's Podman/Docker (test job).

**FLOW-1. flow_db pipeline. Implemented; 26/26 jobs agree with GitHub on one commit (in a sandbox, not yet on the
dedicated host).** `.boundry/ci.yaml` on flow_db branch `claude/eloquent-allen-kbwlfe` runs the same `tools/ci.mjs` stages
as `ci.yml`: rust, rust-growth, dependency-audit, native, packages, the package tests on Node 26.15.0 and 24.9.0,
studio-browser, proof, site, upgrade-lifecycle, create-feltdb and the 10 acceptance groups. Build outputs move between
jobs as verified `inputs`. Everything comes from one image, `deploy/toolchains/flowdb.Dockerfile`. `build-container`
and `attest` stay on GitHub. Evidence: Boundry CI's real components (control plane, worker, Podman executor) ran it at
`main` + the pipeline. GitHub ran the same code (`73f1be0`, run 52152261557). The first comparison agreed on 2 of 5 jobs,
the second on 23 of 26, the third on all 26 (56 min, one 4-vCPU worker, jobs one after another). Each difference had a
concrete cause, now fixed:
- the image lacked `jq`;
- cargo-audit ignored the proxy's CA, so egress jobs now also get `SSL_CERT_FILE`;
- the executor wrote its steps script into the checkout;
- flow_db's repository check rejected `.boundry/` (fixed in flow_db; it would have failed on GitHub too);
- no system browser for the browser-matrix test (the image links `/usr/bin/chromium`);
- `/dev/shm` was mounted noexec, which broke the power-loss recorder.
On the way: `podman unshare` broke rootful Podman, and a disk-limit boundary let a truncated file pass.
**Do not merge the pipeline into flow_db's main before the dedicated host exists.** If the Boundry CI GitHub App
covers flow_db, the worker would start running these jobs (4 CPU and 8 GB each) wherever it runs today.
*Remaining:* 20 agreeing commits on the dedicated host; FLOW-2.

**FLOW-2. flow_db releases without GitHub test jobs.** `release.yml` promotes the candidate that `ci.yml`'s `attest`
signs, and `attest` needs every test job. Gating those jobs on `BOUNDRY_CI` would skip `attest`. Options: `attest`
checks the `boundry-ci/*` statuses of the same commit instead of the GitHub jobs; or `attest` and the candidate move to
Boundry CI with a `release` worker. *Accept:* a release rehearsal promotes a candidate whose tests ran only on Boundry CI.

**APPPORT-1. appport pipeline.** *Accept:* `.boundry/ci.yaml`, parity on 20 commits, gate variable, cutover.

**VAL-1. Validation on the dedicated host.** Depends on HOST-1. These behaviours are tested locally
(`test/platform.test.ts`, `test/e2e.test.ts`) and **not verified on Hetzner**: deliberate failure, cancellation,
timeout, concurrent jobs at the configured slot count, worker restart mid-job, host reboot, artefact upload/download,
secret absent in fork PR (`rkendel1/boundry-ci` is public: open a fork PR that prints its env and tries the secret
files), workspace cleanup, no access to the production host. *Accept:* each run recorded with run id and outcome in
`docs/deploy/validation-<date>.md`.

**COST-1. Measured cost report after cutover.** Re-run `collect-actions.mjs` + `jobs-by-conclusion.py` for 30 days after
the last CUT; compare with the private baseline of 2026-12-27; add the CI host's monthly price. No extrapolation from one job.

**ARM-1. Linux ARM64 worker** for authboundry `cli-smoke` linux-arm64 (Hetzner CAX). Only if the owner wants it off GitHub (small cost today). *Accept:* parity on 20 commits.

**MAC-1. macOS worker** (Apple-branded hardware) for authboundry darwin `cli-smoke` and `release` `build-native`. Needs a macOS sandbox strategy in the executor (no OCI on macOS). *Accept:* darwin legs agree on
20 commits; job cannot read the worker account's files.

**REL-1. Release/deploy workflows** stay on GitHub until the `release`/`deploy` capabilities are proven on a separate,
pinned worker (compile rules already require digest-pinned images and explicit permissions). Out of scope for ordinary
CI migration.

### Experimental Xcode on Linux ARM64

**XCODE-1. Blocked (licence).** `docs/research/xcode-linux-arm64.md`. Unblock only with Apple's written permission or a
legal opinion the owner accepts. Then: run iDroid `spikes/p0probe.c` on a Hetzner ARM64 machine; build a real Swift
package with this backend and with native macOS; compare build result, Mach-O contents, test results, time; remove the
entry from `BLOCKED_CAPABILITIES` only then. Enforcement exists (compile + worker grant refuse it).

### Boundry CLI and Git-native development (`docs/cli/design.md`)

**FORGE-0. Done 2026-12-27: option A** (Boundry capability contracts; GitHub is the first backend; Git storage stays
independent).

**CLI-1. `boundry ci` against the boundry-ci API. Implemented, tested; not yet run against the live control plane.**
`boundry auth login|status|logout`, `boundry ci run list|show|wait|cancel|rerun`, `ci job logs [--follow]`,
`ci artifact list|get`, `ci pipeline check` (`bin/boundry.ts`, `src/cli/`). Server additions: `GET /v1/runs`
(filters; non-admin tokens see only their own runs) and `GET /v1/whoami`. Failing-step derivation is shared code
(`src/ci/failure.ts`) for every interface. `test/cli.test.ts` (9 tests, real control plane + FeltDB) proves the
acceptance path: an agent lists failed runs, gets commit, failing step and log tail, follows a live log, downloads an
artefact whose sha256 and size are verified before the file appears (a tampered download is rejected and leaves no
file), and the server's scopes decide what it may do (read-only token cannot cancel; non-admin sees only its runs;
an untrusted run cannot be re-run through trusted dispatch; a re-run that creates no run exits 1 and says why).
*Remaining to verify:* the same commands against the live control plane with a `runs:read`, `artifacts:read` token
(owner issues it), once that deployment runs a revision with `GET /v1/runs`.

**CLI-SHARED. One credential-store module.** `src/cli/credentials.ts` ports appboundry's `credential-store.ts` (same
semantics, service `boundry-cli`). When the CLIs share a package, both use one copy.

**CLI-2. Catalogue, completion, MCP. Implemented, tested.** `src/cli/catalogue.ts` is the one description of every
command: arguments, typed flags with value sets and ranges, effect (read/write/local), and the server capability it
needs. Derived from it: the parser's flag table and per-command validation, help, `boundry capability list --json`
(schema `schema/cli-catalogue.v1.schema.json`), `boundry completion bash|zsh|fish` (`src/cli/completion.ts`) and
`boundry mcp`, an MCP server on stdio whose tools run the same `main()` (`src/cli/mcp.ts`). MCP adds three limits: no
`--url` (a tool call cannot send the credential elsewhere), `--output` inside the working directory, and write tools
act only with `confirm: true`. Evidence: `test/catalogue.test.ts` (schema validation of the real binary's output;
help, bash script and MCP tools agree with the catalogue; every catalogued command implemented; completion exercised in
real bash, zsh 5 and fish), `test/cli.test.ts` (the real binary speaking MCP over stdio to a real control plane: tools
listed, a failure diagnosed, a write without confirm answered "needs input", a read-only token refused by the server,
a redirect attempt rejected). Found and fixed on the way: `ci artifact get --output` into a missing directory ended the
process (unhandled stream error); it now creates the directory, and a write failure fails the command (exit 1).
*Not done:* completion is static (no run ids from the server); MCP tools/call runs one call at a time.

**AUTHZ-1. boundry-ci accepts AuthBoundry agent credentials. Implemented, tested, verified against a real
AuthBoundry (not yet enabled on any deployment).** `src/authz/authboundry.ts` is the enforcement point: per request,
`POST /_authboundry/authorize/check` with the boundry-ci check credential beside the agent's `aga_` credential, the
principal derived by AuthBoundry, no cache. Each route asks one capability (`ci.run.read`, `ci.artifact.read`,
`ci.execution.submit`, `ci.run.cancel`, `ci.job.approve`, `ci.run.dispatch`); operator tokens keep their scopes and
never reach AuthBoundry; diagnostics stay operator-only. Fail closed: unreachable, 5xx, `fail_closed`, an allow
without `decision_id`, or an answer for another capability/application is never an allow. The `decision_id` is logged
and stored with cancels, approvals and dispatch events. Deploy path: `deploy.env` → `release.json` → compose env and a
0440 secret file (runbook §12).
Evidence: `test/authz.test.ts` (8 tests, contract-faithful authority, real control plane + FeltDB, and the `boundry`
CLI with an agent credential); `test/authz-real.test.ts` 4/4 against a real AuthBoundry (production runtime at
authboundry@f99c66b, fixture `docs/research/evidence/authboundry-fixture.rs`, result
`docs/research/evidence/authz-real-2026-12-27.txt`): `ci.run.read` allowed, `ci.run.cancel` outside the credential's
scopes denied with a `decision_id` even though policy grants it, an allowed cancel stores its `decision_id`, a revoked
credential is refused on the next request.
*Remaining:* provision the boundry-ci application in the real AuthBoundry deployment and enable it (runbook §12),
then repeat the four checks there. The authority tests need authboundry's npm dependencies installed (`npm ci`): its
production runtime's FeltDB bridge requires `@feltdb/core`, and without it authboundry's own real-service tests fail too.

**FORGE-1. Decided 2026-12-27: inside the Boundry CI control plane**, as its own module (`src/forge/`, not yet
created) behind a forge adapter like `ScmAdapter`, so it can move out later. Reuses what the control plane already
has: the GitHub App, FeltDB, `authorize()` with AuthBoundry decisions and their recorded `decision_id`s. Needs the
owner to widen the GitHub App's permissions (pull requests read/write, contents read) when FORGE-2 starts. One audit
record per invocation regardless of interface (CLI, MCP, HTTP).

**FORGE-2. `change`/`review` through the GitHub backend.** create, show, diff, log, checks, review request/approve/
request-changes/comment. *Accept:* full cycle on a test repository via CLI and via HTTP produce identical audit records.

**FORGE-3. Merge policy + `change merge`.** Required boundry-ci checks on the exact head, approvals, conflict detection,
`expectedHead` fence, strategies merge/squash/rebase/ff, provenance record, `revert`. Fills the gap GitHub Free leaves
(no enforceable required checks on private repos). *Accept:* merge refused with exit 1/5 when a check is red or head
moved; allowed and recorded when green.

**FORGE-4. Merge queue.** Serialised, re-tests the merge result before landing. *Accept:* two concurrent merges onto
the same base never land an untested combination (test).

**FORGE-5. Issues.** Owner choice: GitHub issues via adapter, or feltkit Boards (not deployed today).

**FORGE-6. Cross-repository change sets.** Ordered merge plan; members merge only when all are mergeable.

**NL-1. Intent interface.** Last. Produces a `--dry-run` plan of capability calls for approval; never executes directly.

## 5. Next: getting the Boundry stack off GitHub-hosted minutes (owner decision 2026-12-27: dedicated host first,
differences fixed before any repository switches)

Order. Steps 1 to 4 are the owner's: they need the Hetzner account and SSH, which a cloud session cannot use (its
network is HTTPS through a proxy only).

1. **HOST-0.** Stop the worker on any host that also serves production (runbook §11.0). No coverage is lost while no
   repository has switched.
2. **Provision one dedicated CI machine** (runbook §11.1): x86-64, at least 16 vCPU, 64 GB, 1 TB NVMe. flow_db jobs take
   4 CPU, 8 GB and up to 40 GB of workspace each; this sizing runs about four of them, or eight smaller jobs, at once.
3. **Deploy from your machine** (runbook §11.2 to 11.4): `deploy.env` with `HOST`, `PRODUCTION_ADDRESSES` and
   `FELTDB_IMAGE`, then `npm run deploy:hetzner -- --check`, then the deploy itself. It ships the node-browser,
   polyglot and flowdb toolchain images. Then back up and restore the existing state, and switch DNS.
4. **Issue a read-only token** for the comparison work: a line `<sha256> parity runs:read-all` in
   `/etc/boundry-ci/secrets/control/operators`, then restart the control plane. Give it to a session through its
   credential form for the CI host name. It reads every run and log and can change nothing.
5. **PAR-1..3 on the new host.** For each repository, compare Boundry CI with GitHub on the same commits and explain or
   fix every difference. Switch only after 20 consecutive agreeing commits.
6. **CUT-n.** Set `BOUNDRY_CI=on` (an Actions *variable*) on authboundry, org-agent, feltkit and appboundry, in that
   order (runbook §10). These are the jobs already gated: most of the measured spend.
7. **flow_db (FLOW-1), the largest remaining share.** Its pipeline is on its branch `claude/eloquent-allen-kbwlfe`. Before
   its jobs can be gated, `attest` (which `release.yml` relies on) must accept Boundry CI's results; that is FLOW-2.
8. **appport (APPPORT-1).** No pipeline yet; a small share of the spend.

Stays on GitHub after all of the above, with the reason:
- jobs that build containers (CONT-1), including flow_db `build-container`;
- macOS jobs (MAC-1; Apple's licence requires Apple hardware);
- publish, release and deploy workflows (REL-1).

These are rare (dispatch or release events), except authboundry's darwin smoke tests, which run on every push to
`main`. Cost backstop at any time: Settings → Billing → Budgets → Actions $0 with "stop usage".

## 6. Reproduce the measurements

```bash
node tools/inventory/collect-actions.mjs --since 2026-12-17 --out /tmp/actions rkendel1/feltkit rkendel1/appboundry rkendel1/authboundry rkendel1/org-agent rkendel1/appport rkendel1/flow_db
```

```bash
python3 -I docs/audit/evidence/2026-12-27/jobs-by-conclusion.py /tmp/actions 2026-12-17
```

```bash
python3 -I docs/audit/evidence/2026-12-27/parity.py /tmp/actions 2026-12-22
```

`parity.py` reads commit statuses live, so later runs reflect later statuses.
