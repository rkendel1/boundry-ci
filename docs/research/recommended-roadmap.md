# Recommended roadmap

Order matters more than speed here. Boundry-CI first has to be believed, then be easy to adopt, then be sold. Each stage
has an exit test, and later stages do not start on assertion alone.

Sizes are estimates of changed code: S under about 200 lines, M 200 to 800, L more. Calendar time is set mostly by the
proving periods, not by coding.

```text
Stage 0  Stop the losses           settings and workflow edits, owner only
Stage 1  Trustworthy execution     needed by everything below
Stage 2  Proof of equal results    needed before removing any GitHub check
Stage 3  Import GitHub workflows   first thing an outside customer would use
         ---- 30 days: decide with evidence ----
Stage 4  Practical coverage        artifacts, services, images
Stage 5  Verified release lane     signing and one live publish
Stage 6  GitLab import             only with a named customer
```

## Stage 0. Stop the losses

Owner actions in GitHub. Nothing in Boundry-CI changes.

| Action | Why | Done when |
|---|---|---|
| Cancel the two hanging `cloud-portal.yml` runs and add `timeout-minutes: 30` | Each hang costs about $2.16; 23 so far | No portal job runs longer than 30 min |
| Fix what keeps the portal test process alive | A timeout limits the cost, not the fault. The job has not passed on either system | Three consecutive passes |
| Give the App **Pull requests: Read-only**, accept the new permission on each installation, and confirm the `pull_request` event is ticked | Probable cause of missing PR validation | A new PR shows `boundry-ci/*` on its head commit |
| Leave `BOUNDRY_CI` off until Stage 2 passes | Turning it on now would remove PR checks | n/a |
| Run authboundry's macOS smoke test on release tags or weekly | $34.60 of the last 30 days | macOS spend under $5 in 30 days |

Pull requests from forks are treated as untrusted, so check the first few PR runs closely.

## Stage 1. Trustworthy execution

| # | Work | Size | Acceptance test |
|---|---|---|---|
| 1.1 | Fix security items S1 and S2 (details given to the owner privately) | S | The two withheld probes, inverted, pass |
| 1.2 | Retry worker-reported infrastructure failures; show them as `error`, not `failure` | S | Probe P3 inverted. A real test failure is still never retried by default |
| 1.3 | Always send a final status for superseded or cancelled jobs | S | Probe P1 inverted. No status older than 6 h is pending |
| 1.4 | Refuse accepted-but-ignored fields, then implement `paths` | S | P4 and P5 inverted. An unsupported field fails with its name |
| 1.5 | Fail a job that no registered worker can serve, with the reason; page through the queue | S | P6 inverted, with 1,000 blocked jobs |
| 1.6 | Rotate the status outbox so failures cannot block others; drop removed schedules | S | P7 and P8 inverted |
| 1.7 | Run N jobs per host, as N worker identities within one memory budget | S to M | Four jobs overlap on one host, resource limits hold, and no cache is corrupted |
| 1.8 | Run artifact and cache cleanup with a kept-evidence rule | S | P9 inverted. Released artifacts survive a sweep |
| 1.9 | Test the merge result of a pull request, and record both commits | M | A PR that passes alone but breaks after merging goes red |
| 1.10 | Correct the out-of-date documents and remove `bbtok/` | S | Documents match production |

**Dependencies.** 1.1 comes first. 1.2 and 1.3 must land before 1.7, or parallelism multiplies false failures.

**Exit test, over 7 consecutive days on the migrated repositories:**

- Every pull request head has a final Boundry-CI verdict.
- Infrastructure faults cause no red verdict. The baseline is 6 of 124.
- Queue wait p90 is under 5 minutes. The baseline is 31.
- No job runs past its timeout.

## Stage 2. Proof of equal results

| # | Work | Size | Acceptance test |
|---|---|---|---|
| 2.1 | Read JUnit files, and record tests run, failed and skipped on the job | M | Counts appear in evidence and in the commit status |
| 2.2 | `boundry-ci parity`: compare verdicts and counts with GitHub for the same commit | S | Reproduces this study's 61 of 78 from the same data |
| 2.3 | Explain the seven undiagnosed disagreements | n/a | Each has a written cause: five Boundry-red (feltkit 3, appboundry 2) and two GitHub-red (feltkit) |
| 2.4 | Remove duplicate GitHub jobs, one repository at a time | n/a | See exit test |

**Exit test per repository:** 20 consecutive commits with matching test counts and no unexplained disagreement. Then
switch that repository only. Keep the manual GitHub trigger as the way back.

**Expected effect:** the duplicated jobs cost $65.54 in the 2.9 days after cutover, about $50 of it from the hang that
Stage 0 stops. The remainder is roughly $5 a day. Treat that as a ceiling until it is measured.

## Stage 3. Import GitHub workflows

The smallest version that an outside team could try.

| # | Work | Size | Acceptance test |
|---|---|---|---|
| 3.1 | Compile the workflow and job level into the existing plan: triggers, paths, `needs`, matrix with include/exclude, concurrency, timeout, `runs-on` | M | Same input gives the same `planDigest`; nothing new in the control plane |
| 3.2 | `boundry-ci import --check`: list each job as runs, needs a decision, or refused, with reasons | S | Correct for all 72 corpus jobs; nothing is dropped silently |
| 3.3 | Run step-level semantics with `act`, pinned by digest inside the toolchain image | M | The two jobs that passed in this study pass through the real executor |
| 3.4 | Map `checkout`, `setup-*` and `cache`; refuse other actions unless allowed by commit SHA | S to M | An unlisted action never executes |
| 3.5 | One documented image that adds the common missing tools (`jq`, a matching home directory, the toolchains) | S | The other two jobs pass |

**Is a step engine really necessary?** Translation plus image mapping alone reaches 9 of 72 jobs. Expressions, step
conditions and environment files depend on values that only exist while a job runs, so they cannot all be compiled away.
`act` is one binary inside the job image, not a service. Before committing to it, spend one short spike comparing it with
a small in-house step runner on the same jobs. Use the smaller one that passes. The plan format must not mention either.

**Exit test:** at least 21 of the 72 corpus jobs, the level reached by toolchain, expression and cache support, run through
Boundry-CI and match GitHub on the same commit. Every other job has a stated reason.

## The 30-day decision

By day 30 the shippable set is Stages 0 to 3, plus a paid audit offer that needs no new product code. Decide what comes
next from evidence:

| Evidence by day 30 | Then |
|---|---|
| Two or more paid audits, and at least one asks to move | Stage 4 with that customer's workflows |
| Interest centres on releases and supply chain | Stage 5 first |
| A team with GitLab YAML commits to a paid pilot | Stage 6 |
| No one pays for an audit | Stop building features. Keep Boundry-CI as internal infrastructure and revisit the buyer |

The last row matters. Demand is unproven, and more features will not prove it.

## Stage 4. Practical coverage

| # | Work | Size | Acceptance test |
|---|---|---|---|
| 4.1 | Directory and glob artifacts, stored by digest, and `inputs` in `ci.yaml` | M | Round trip is identical; path traversal and link escapes are refused |
| 4.2 | Job outputs, with only the declared values recorded | M | 45 of 72 jobs are portable |
| 4.3 | Service containers on a private per-job network with health checks | M | PostgreSQL and Redis examples pass; two jobs cannot reach each other's services |
| 4.4 | Split dependency fetch from sealed, offline tests | M | Tests pass with `network: none` in at least two repositories |
| 4.5 | Outbound allow-list for jobs that need the network | M | An unlisted destination is blocked and logged |

4.4 is the precondition for reusing results. Do not build reuse before it. Its measured ceiling here is 8.7% of spend.

## Stage 5. Verified release lane

| # | Work | Size | Acceptance test |
|---|---|---|---|
| 5.1 | Sign the existing evidence record with a standard statement format | M | A third party verifies it offline; one changed byte fails |
| 5.2 | One complete live release of one artifact type | M | Published digest equals the built digest; approval is recorded |
| 5.3 | OIDC identity for registry and cloud login | L | Only after a customer names the registry. npm does not accept self-hosted publishers |

Rehearse on a disposable package first.

## Stage 6. GitLab import, on demand

Compile the subset in the [matrix](ci-compatibility-matrix.md) into the same plan and add a GitLab `ScmAdapter`. Use
`gitlab-ci-local` as a test oracle, not a dependency. Acceptance: the customer's own pipeline produces the same job graph
as GitLab on 20 commits.

## Do not build

- A GitLab fork, or any GitLab component
- Another database, queue, control plane or sidecar
- Git hosting, issue tracking, or a package or container registry
- A marketplace runtime for arbitrary third-party actions
- Security scanners. Run them as jobs
- A dashboard product. Commit statuses and one evidence page are enough until a customer says otherwise
- Test skipping based on prediction
- WebAssembly execution for ordinary CI jobs
- A cheaper-minutes runner service
- macOS or Windows workers, until someone pays for one

## Risks

| Risk | Response |
|---|---|
| One host is one point of failure | Keep GitHub's manual trigger; rehearse the restore that is already tested |
| Imported workflows behave slightly differently | Coverage report, parity gate, and refusal over approximation |
| `act` changes or stalls | Pin it, keep the plan independent of it |
| FeltDB contention with many workers | Measure at 4 and 8 slots before promising more; the limit is known and documented |
| GitHub changes its self-hosted pricing | Boundry-CI does not use GitHub's runner protocol, so the postponed fee as announced should not apply |
| Selling isolation before an outside review | Do not offer the untrusted-code service until one is done |
