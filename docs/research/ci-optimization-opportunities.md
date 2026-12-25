# CI optimisation and commercial opportunities

Measurements come from 30 days of the owner's own CI ([audit](boundry-ci-capability-audit.md)). Prices were read from
vendor pages on 2026-12-25. Scores and sizes are judgement and are labelled as such.

**Bottom line.** The money is in hangs, duplicate runs and false failures, not in clever caching. Result reuse is worth at
most 9% here. Commercially, "cheaper minutes" is a losing pitch: well-funded competitors already sell that. The
defensible offers are fixing broken CI, a verified release lane, and running existing workflows on infrastructure the
customer controls.

## Part A. Technical opportunities, ranked by measured value

| Rank | Opportunity | Measured here | Size | Risk |
|---|---|---|---|---|
| 1 | Validate pull requests on Boundry-CI, then stop the GitHub copies | $65.54 of $92.06 (71%) spent since cutover was on jobs that already have a Boundry pipeline | S (setting), then a proving period | Removing GitHub first would remove PR checks |
| 2 | Always enforce a timeout, and stop a job that has gone silent | One hanging job: $49.82 on GitHub in 3 days, and 33% of Boundry worker time | S | A silence limit can kill a quiet but healthy job, so make it opt-in per job |
| 3 | Retry infrastructure failures automatically | 6 of 124 Boundry verdicts (4.8%) were infrastructure faults | S | Must never retry a genuine test failure |
| 4 | Run more than one job per host | p90 queue wait 31 min, yet the worker was idle 74% of its busiest day | S | Needs memory for every slot |
| 5 | Run the macOS smoke test at release, not on every merge | $34.60 of $224 (15%), and release already builds macOS | none (workflow edit) | Mac breakage is found later |
| 6 | Reuse results for identical content | 610 jobs (14%), $19.47 (8.7%) | M | See section A2 |
| 7 | Avoid per-job rounding | $16.88 (7.5%); 1,017 jobs ran under a minute | none | Disappears off per-minute billing |
| 8 | Skip documentation-only changes | 57 jobs, $3.58 (1.6%) | S | 6 of the 57 failed, so "docs cannot break tests" is unproven here |

Rows overlap and cannot be added together. They are observed spend, not forecast savings.

### A1. The compilation pipeline

| Stage | Today | Gap |
|---|---|---|
| Parse and normalise | Schema-validated YAML and recipes | GitHub import; reject fields that are ignored |
| Resolve dependencies | `needs`, `extends`, matrix | Same-repository reusable workflows, include/exclude |
| Validated graph | Cycle and authority checks | none |
| Required capabilities | Declared by the author | Infer from `runs-on` and known tools |
| Environments | Toolchain images pinned by digest | Report tools the image lacks |
| Optimise | none | Shared setup, reuse of proven results |
| Executable plan | Canonical JSON with `planDigest` | none |
| Provenance | Source, plan, image and artifact digests | Signature |
| Execute | Hardened container | Step engine |

Most of the compiler exists. It needs a front end and an evidence rule for reuse, not a new optimiser.

### A2. When is skipping work safe?

Boundry-CI must never skip a test because a heuristic says it is probably fine. A previous pass may stand in for a new run
only if **all** of these hold:

1. The full source tree is identical, not just the paths that look relevant.
2. The job definition digest and image digest are identical.
3. The job ran with no network and no secrets.
4. It does not read the commit ID, branch, clock or other undeclared input.
5. The earlier pass came from a trusted run whose logs and artifacts are still stored and verifiable.
6. The job has never given two different answers for identical content.
7. It is not a release, deploy, scheduled or manual job.
8. The status says plainly "reused from run X".
9. A sample of reused results is re-executed, and any mismatch turns reuse off for that job.

**No current job qualifies.** All four migrated pipelines use `network: egress`, which fails condition 3. The first step
is to split dependency installation (network, keyed by lockfile) from testing (no network).

The data shows why this matters. Of the 610 repeats of content that had already passed, 13 failed. Identical source gave
a different answer, so something undeclared affected those jobs.

**Test selection** should wait. Two kinds of evidence would justify it: a build graph with declared, sandbox-enforced
inputs (the [Bazel](https://bazel.build/basics/hermeticity) approach), or a shadow period in which every "skippable" test
still runs. With zero misses across *N* genuinely failing changes, the 95% upper bound on the miss rate is about 3/*N*,
so 300 failing changes would support "under 1%".

### A3. What compiles into something small

| Compiles well | Size measured | Does not compile |
|---|---|---|
| Workflow to plan | kilobytes of JSON | Step results and generated child pipelines |
| Control plane | 289 KB of source, 4.4 MB of dependencies; 81 MB compressed image, mostly Node | Browsers, compilers and test suites |
| State store | 27 MB `feltdb-server` | Durable state and backups |
| Step engine | 32 MB `act` binary | Third-party action code |
| Required tools | Purpose-built image per toolchain | macOS and Windows |

WebAssembly is not a fit for running CI jobs: they start processes, compilers and browsers. No benefit was found from
moving the control plane to it either.

## Part B. The market, without wishful thinking

**Cheap minutes are taken.**

| Offer | Published price |
|---|---|
| [GitHub hosted](https://docs.github.com/en/billing/reference/actions-runner-pricing) | Linux 2-core $0.006/min, macOS $0.062/min |
| [GitHub self-hosted](https://github.blog/changelog/2025-12-16-coming-soon-simpler-pricing-and-a-better-experience-for-github-actions/) | Free. A $0.002/min charge was announced, then postponed with no date |
| [Blacksmith](https://www.blacksmith.sh/pricing) | $0.004/min Linux, 3,000 free minutes; its site announces a Series C at a $1B valuation |
| [Depot](https://depot.dev/pricing) | $20 and $200 a month plans, then $0.006/min |
| [Namespace](https://namespace.so/pricing) | $100 and $250 a month plans |
| [RunsOn](https://runs-on.com/pricing/) | From $350 a year plus your own AWS bill |
| [Buildkite](https://buildkite.com/pricing/) | $30 per active user a month |
| [Cirrus Runners](https://cirrus-runners.app/) | $150 a month per concurrent runner |

**At this owner's scale, dedicated hardware does not clearly save money.** Without the hanging workflow, 30 days used about
22,000 Linux minutes: about $132 on GitHub, or about $76 on Blacksmith after its free minutes. An AX42 is €99 a month
before setup, backups and anyone's time. At GitHub's price, 16,500 minutes a month only covers the hardware if €1 = $1.
**Saving money is not the reason to run Boundry-CI at this size.** Control, isolation, evidence and independence are.

**The average customer spends little.** A study of paid-tier repositories found an average of
[$504 a year](https://cispa.de/en/research/publications/104333-resource-usage-and-optimization-opportunities-in-workflows-of-github-actions).
GitHub said [96% of its customers](https://www.theregister.com/2025/12/17/github_charge_dev_own_hardware/) would see no
bill change from its new pricing. Sell to the minority with real CI pain.

**What supports demand:**

- *Reliability.* GitHub reported an August 2026 incident of
  [about nine hours affecting hosted and self-hosted runners](https://github.blog/news-insights/company-news/github-availability-report-august-2026/),
  and a July incident that
  [delayed or failed job starts for about ten hours](https://github.blog/news-insights/company-news/github-availability-report-july-2026/).
- *Agent load.* GitHub attributes its traffic growth
  [in large part to AI-assisted and agentic development](https://github.blog/news-insights/company-news/github-availability-report-may-2026/).
- *Supply chain.* In May 2026 a poisoned CI cache led to
  [malicious TanStack releases](https://safedep.io/tanstack-github-actions-cache-poisoning/). GitHub then made caches
  [read-only for untrusted triggers](https://github.blog/changelog/2026-06-26-read-only-actions-cache-for-untrusted-triggers/).
- *Independence.* Zig [left GitHub](https://ziglang.org/news/migrating-from-github-to-codeberg/), naming Actions as a
  main reason.

None of this proves anyone will buy Boundry-CI. No customer has been interviewed.

## Part C. Twelve commercial opportunities

Scores are 1 to 5, where 5 is best (fastest revenue, worst pain, most reuse, cheapest to build). They are judgement, for
ordering only.

| Rank | Opportunity | Revenue speed | Pain | Leverage | Cheapness | Total |
|---|---|---|---|---|---|---|
| 1 | CI cost and reliability audit | 5 | 4 | 2 | 5 | 16 |
| 2 | Verified release lane | 3 | 5 | 4 | 3 | 15 |
| 3 | Migration with proof of equal results | 4 | 3 | 4 | 4 | 15 |
| 4 | Private CI that runs existing GitHub workflows | 3 | 4 | 5 | 2 | 14 |
| 5 | Verification service for coding agents | 2 | 4 | 5 | 3 | 14 |
| 6 | Safe runner for untrusted contributions | 3 | 4 | 3 | 3 | 13 |
| 7 | Release and change evidence export | 2 | 3 | 4 | 4 | 13 |
| 8 | CI standby for platform outages | 2 | 3 | 4 | 3 | 12 |
| 9 | Embedded CI for software platforms | 2 | 2 | 4 | 4 | 12 |
| 10 | GitLab pipelines without GitLab seats | 2 | 3 | 3 | 2 | 10 |
| 11 | Isolated container-build lane | 2 | 3 | 3 | 2 | 10 |
| 12 | Flat-rate macOS | 1 | 3 | 1 | 1 | 6 |

### 1. CI cost and reliability audit

- **Buyer:** founder or engineering lead at a small software company with a rising Actions bill.
- **Pain:** nobody can say which jobs hang, repeat or fail for no reason.
- **Alternatives:** GitHub's usage report; runner vendors' dashboards.
- **Why inadequate:** they show minutes, not causes. Runner vendors make each minute cheaper; none has a reason to remove
  minutes.
- **Boundry provides:** `tools/inventory` and this study's scripts. On the owner's own account they found a $50 leak in
  three days.
- **Missing:** a single command and a readable report.
- **Smallest version:** read-only GitHub token in, ranked findings with evidence out.
- **Footprint:** none at the customer; runs once.
- **Revenue:** fixed-price service, credited towards a migration.
- **Differentiation:** measured per-commit evidence and no runner to sell.
- **Effort:** S.
- **Demand evidence:** research calls CI optimisations
  [underused](https://cispa.de/en/research/publications/104333-resource-usage-and-optimization-opportunities-in-workflows-of-github-actions).
  Willingness to pay is **untested**; this is also the cheapest way to test it.

### 2. Verified release lane

- **Buyer:** small vendors that ship binaries, containers or on-premises software.
- **Pain:** one poisoned cache or stolen token can ship malware to every customer.
- **Alternatives:** GitHub environments with trusted publishing; GitLab Premium approvals.
- **Why inadequate:** release jobs often share caches and permissions with ordinary CI. The TanStack attackers used that
  path, and a provenance statement does not reveal a poisoned cache.
- **Boundry provides:** release jobs that mount no cache, require approval, accept only digest-verified inputs, and
  record every digest (tests 12, 14, 15, R3, R11).
- **Missing:** signed attestations, container builds, and a live publish that has actually been exercised.
- **Smallest version:** leave CI where it is; move only build, approve and publish for one artifact type.
- **Footprint:** one small dedicated host, isolated from CI workers.
- **Revenue:** monthly subscription per organisation, plus setup.
- **Differentiation:** the separation is structural, not a setting to remember.
- **Effort:** M.
- **Demand evidence:** the 2026 incidents above. **Limit:** npm's trusted publishing accepts only
  [GitHub-hosted, GitLab.com and CircleCI cloud runners](https://docs.npmjs.com/trusted-publishers). Boundry-CI would
  need a stored token for npm, so do not lead with npm customers.

### 3. Migration with proof of equal results

- **Buyer:** a team already moving CI, or an audit customer.
- **Pain:** nobody trusts that the new system tests the same things.
- **Alternatives:** run both for a while and compare by eye; hire a consultant.
- **Why inadequate:** differences hide. Here, 22% of same-commit verdicts disagreed.
- **Boundry provides:** exact-commit execution and the comparison script used in this study.
- **Missing:** test and skip counts, so equal verdicts mean equal tests.
- **Smallest version:** a `parity` command that reads both systems' results.
- **Footprint:** one worker for the shadow period.
- **Revenue:** fixed fee per repository.
- **Differentiation:** cutover is decided by evidence.
- **Effort:** S to M.
- **Demand evidence:** direct experience on five repositories. External demand is **unproven**.

### 4. Private CI that runs existing GitHub workflows

- **Buyer:** teams whose code or test data must stay on their own machines, or who want CI to survive a change of Git
  host.
- **Pain:** workflows are tied to GitHub's scheduler, even when the runners are their own.
- **Alternatives:** GitHub self-hosted runners (free), Forgejo Actions, Buildkite.
- **Why inadequate:** self-hosted runners still depend on GitHub's scheduler, which failed for them in August. GitHub also
  warns they [should almost never be used for public repositories](https://docs.github.com/en/actions/reference/security/secure-use).
  Forgejo means moving the repository. Buildkite means rewriting pipelines.
- **Boundry provides:** scheduler, queue, isolation and evidence on one machine.
- **Missing:** the importer, step engine, directory artifacts and parallel slots.
- **Smallest version:** import, a coverage report, and the supported subset on one host.
- **Footprint:** one Linux host. The control plane idles at about 64 MB; jobs set the real size.
- **Revenue:** flat monthly price per host or slot, self-managed or operated.
- **Differentiation:** same workflow file, no per-minute fee, locked-down by default.
- **Effort:** M to L.
- **Demand evidence:** the fee backlash, the outages and Zig's move. Free self-hosted runners are a strong rival, so
  sell independence and isolation, not price.

### 5. Verification service for coding agents

- **Buyer:** teams running several coding agents, and tools that host them.
- **Pain:** agents claim success. Every push starts full CI, so queues and bills grow.
- **Alternatives:** GitHub Actions; agent vendors' sandboxes.
- **Why inadequate:** CI answers after a push, not on demand, and a sandbox run is not independent evidence.
- **Boundry provides:** `POST /v1/executions` runs build-only work at an exact commit with a scoped token and returns
  evidence (R12).
- **Missing:** low queue latency, test-level results, per-agent quotas.
- **Smallest version:** a documented AppPort capability over the existing endpoint.
- **Footprint:** same host.
- **Revenue:** subscription by concurrent slot.
- **Differentiation:** the verifier is independent of the agent.
- **Effort:** S to M.
- **Demand evidence:** GitHub's statement on agent traffic. FeltKit is the first user; there are **no outside users**.

### 6. Safe runner for untrusted contributions

- **Buyer:** companies with public repositories and outside contributors.
- **Pain:** a stranger's pull request can reach secrets, caches or the runner itself.
- **Alternatives:** GitHub-hosted runners with approval settings.
- **Why inadequate:** safe settings are easy to get wrong, as `pull_request_target` shows.
- **Boundry provides:** untrusted runs get no secrets, no trusted cache and no release rights (12, 13, 15).
- **Missing:** a network allow-list, an outside security review, and the withheld fixes.
- **Smallest version:** fork pull requests only, no network by default.
- **Footprint:** a host that runs nothing else.
- **Revenue:** monthly, per organisation.
- **Differentiation:** trust is part of the scheduler.
- **Effort:** M.
- **Demand evidence:** repeated 2026 attacks. Weak point: public repositories get GitHub runners free.

### 7. Release and change evidence export

- **Buyer:** vendors facing SOC 2, customer security reviews or the EU Cyber Resilience Act.
- **Pain:** proving which commit, tests and approval produced a release.
- **Alternatives:** compliance platforms; GitHub attestations.
- **Why inadequate:** screenshots and logs expire, and evidence is spread across tools.
- **Boundry provides:** source, plan, image and artifact digests, plus approvals, in one record.
- **Missing:** signatures, a standard format (SLSA/in-toto), long-term retention.
- **Smallest version:** a signed JSON bundle per release and an offline verifier.
- **Footprint:** none beyond storage.
- **Revenue:** add-on to opportunity 2.
- **Differentiation:** evidence is produced by the executor, not assembled later.
- **Effort:** M.
- **Demand evidence:** GitLab ships [SLSA provenance](https://docs.gitlab.com/ci/pipeline_security/slsa/). No source found
  says the Cyber Resilience Act requires SLSA, so do not claim it.

### 8. CI standby for platform outages

- **Buyer:** teams that deploy daily and cannot ship during an outage.
- **Pain:** a hotfix waits on someone else's incident.
- **Alternatives:** wait, or build by hand.
- **Why inadequate:** hand builds skip the checks when they matter most.
- **Boundry provides:** independent scheduling and a plain-Git adapter.
- **Missing:** the importer and a mirror for when the Git host is down too.
- **Smallest version:** one critical build-and-deploy workflow, tested monthly.
- **Footprint:** one small host.
- **Revenue:** monthly retainer.
- **Differentiation:** the same workflow, verified regularly.
- **Effort:** M, after opportunity 4.
- **Demand evidence:** GitHub's 2026 incident reports. Spending on standby is **unproven**.

### 9. Embedded CI for software platforms

- **Buyer:** makers of developer tools and internal platforms.
- **Pain:** they need "run this at that commit, safely, and prove it" without building CI.
- **Alternatives:** GitHub Actions API, Buildkite API, sandbox vendors.
- **Why inadequate:** they bring their own accounts, billing and pipeline model.
- **Boundry provides:** the execution API and evidence record.
- **Missing:** tenancy and quotas.
- **Smallest version:** FeltKit's current integration, documented.
- **Footprint:** embedded beside the host product.
- **Revenue:** licence per platform.
- **Differentiation:** small, with explicit contracts.
- **Effort:** S to document, L for multi-tenant use.
- **Demand evidence:** internal use only.

### 10. GitLab pipelines without GitLab seats

- **Buyer:** consultancies and vendors with GitLab YAML and code on another host.
- **Pain:** GitLab CI for an external repository
  [requires Premium or Ultimate](https://docs.gitlab.com/ci/ci_cd_for_external_repos/). Premium lists at
  [$29 per user a month](https://about.gitlab.com/pricing/).
- **Alternatives:** pay GitLab, or rewrite for GitHub Actions.
- **Why inadequate:** seats for people who only need CI; rewriting risks subtle changes.
- **Boundry provides:** a compiler and scheduler that suit GitLab's model.
- **Missing:** the parser, service containers and directory artifacts.
- **Smallest version:** the subset in section 5 of the [matrix](ci-compatibility-matrix.md).
- **Footprint:** one host, against GitLab's 8 vCPU and 16 GB baseline plus runners.
- **Revenue:** flat monthly price.
- **Differentiation:** no per-user price.
- **Effort:** M to L.
- **Demand evidence:** GitLab sells this feature. No independent demand was found.

### 11. Isolated container-build lane

- **Buyer:** teams building images in CI.
- **Pain:** image builds need Docker access, which weakens the runner.
- **Alternatives:** Depot, Blacksmith, BuildKit.
- **Why inadequate:** hosted builders receive the source; privileged local builds are risky.
- **Boundry provides:** capability-gated workers.
- **Missing:** the whole build path, rootless and isolated.
- **Smallest version:** one worker type that only builds an image from a verified context.
- **Footprint:** a separate host or virtual machine.
- **Revenue:** part of opportunities 2 and 4.
- **Differentiation:** ties the image to its evidence.
- **Effort:** L.
- **Demand evidence:** Depot and Blacksmith both sell it. Own use: 7 of 72 jobs.

### 12. Flat-rate macOS

- **Buyer:** makers of Mac, iOS and command-line software.
- **Pain:** macOS costs about ten times Linux on GitHub.
- **Alternatives:** Cirrus Runners, Blacksmith ($0.08/min), Buildkite, Bitrise.
- **Why inadequate:** they mostly are adequate.
- **Boundry provides:** nothing that runs on macOS today.
- **Missing:** executor, isolation, signing-key handling, hardware.
- **Smallest version:** one owned Mac for trusted jobs only.
- **Footprint:** Mac hardware.
- **Revenue:** monthly per slot.
- **Differentiation:** none yet.
- **Effort:** L.
- **Demand evidence:** an active paid market, already crowded. Own spend was $37 in 30 days, most of it avoidable.
