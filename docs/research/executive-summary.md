# Executive summary

Research completed 2026-12-25 against `boundry-ci@0120de5`. No production repository, workflow or setting was changed.

## The answer

**Do not reduce GitLab. Finish Boundry-CI.** The execution core works: 61 of 61 tests pass, including deployment,
rollback and restore, and it is live on five repositories. What stands between it and a commercial product is trust and
adoption, not a list of GitLab features.

**The best commercial wedge is not cheaper minutes.** Well-funded vendors already sell those, and at your volume a
dedicated server does not clearly beat them. Start with a paid CI audit, use it to find teams with real problems, and
offer private CI that runs the workflows they already have.

**No customer demand has been proven.** The case rests on public incidents, competitor prices and one owner's data.

## Act on these first

1. **A hanging job is spending money now.** appboundry's `cloud-portal.yml` has no timeout. It cost **$49.82 in three
   days**, and two more runs were still hanging when this was written. Add `timeout-minutes: 30`.
2. **Boundry-CI checks merges, not pull requests.** 0 of 38 pull requests since cutover got a verdict. The setup document
   omits a GitHub App permission that pull request events require. **Leave `BOUNDRY_CI` off until this is fixed**, or those
   checks disappear.
3. **GitHub spending rose after cutover**, from $4.77 to about $32 a day. The hang is over half of it, and daily jobs
   also rose nearly fourfold. The GitHub copies still run, so cutover has saved nothing yet.
4. **Two security items** were found. They are withheld from this public repository and reported to the owner.

## What the numbers say

| Measure (30 days) | Result |
|---|---|
| GitHub cost, list price | $224 (previous baseline $143) |
| Spent on failed or cancelled jobs | $106 (47%) |
| Boundry-CI queue wait, p90 | 31 min, on a worker idle most of the day |
| Boundry-CI verdicts wrong because of infrastructure | 6 of 124 |
| Same-commit agreement with GitHub | 61 of 78 |
| Spend on content that had already passed the same job | $19 (8.7%) |

## The seven questions

**1. The five most valuable capabilities to acquire**

1. Trustworthy execution: pull request runs, infrastructure retry, final statuses, parallel jobs
2. Import of GitHub workflows with an honest coverage report
3. Proof of equal results: test and skip counts, compared with the old system
4. Practical job support: directory artifacts, service containers, images with the tools workflows expect
5. Signed release evidence

**2. GitLab machinery Boundry-CI makes unnecessary**

For CI on a repository hosted elsewhere: Rails, Sidekiq, PostgreSQL, Redis, Gitaly, Workhorse, GitLab Shell, and the
high-availability components. FeltDB, the control process, the worker and the artifact store already fill those roles.
Registries, scanners and merge rules should stay external.

**3. What compiles into small artifacts**

Workflows compile into a fixed, digest-identified plan. The control plane is an 81 MB compressed image, FeltDB a 27 MB
binary, and a step engine 32 MB. Compilers, browsers, test suites and macOS do not shrink. WebAssembly does not suit
general CI jobs.

**4. GitLab, GitHub Actions, or both?**

**GitHub Actions first.** All 37 workflows examined are GitHub Actions; there are no GitLab files. GitLab is technically
easier to compile, so it is a sensible second step, but only for a named customer.

**5. The smallest implementation with a real commercial advantage**

Stages 1 to 3 of the [roadmap](recommended-roadmap.md): fix trust, prove equal results, and import a stated subset of
GitHub workflows onto one host. The advantage is keeping the same workflow file with no dependence on GitHub's scheduler,
sandboxed by default, with evidence for every result.

**6. What can ship in 30 days**

- Pull request validation, retries and parallel jobs on your own repositories
- A parity report that decides when each GitHub job can go
- An importer that runs at least 21 of the 72 corpus jobs and explains the rest
- A fixed-price CI audit, sellable immediately with the tools used here

These are targets with acceptance tests, not commitments. The proving periods set the calendar.

**7. What not to build**

A GitLab clone or fork, another database or control plane, Git hosting, registries, a marketplace runtime, scanners, a
dashboard product, predictive test skipping, WebAssembly for ordinary jobs, a cheap-runner service, or macOS workers before
someone pays.

## How sure is this?

| Confidence | Claim |
|---|---|
| High: tested or measured | Test results, eight published defects, GitHub cost, missing PR verdicts, agreement rate |
| Medium: inferred | App permission as the cause of missing PR runs; Boundry-CI queue times; `act` as the step engine (four jobs tried, with stand-ins for GitHub's own actions) |
| Low: judgement | Opportunity ranking, effort sizes, willingness to pay |
| Unknown | Host cost, cache hit rate, disk growth, Podman behaviour, the cause of seven verdict disagreements |

## Documents

- [Capability audit](boundry-ci-capability-audit.md)
- [GitLab machinery analysis](gitlab-machinery-analysis.md)
- [Compatibility matrix](ci-compatibility-matrix.md)
- [Optimisation and commercial opportunities](ci-optimization-opportunities.md)
- [Recommended roadmap](recommended-roadmap.md)
- [Evidence and scripts](evidence/README.md)
