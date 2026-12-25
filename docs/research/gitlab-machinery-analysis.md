# GitLab machinery analysis

Source: the [`gitlabhq/gitlabhq`](https://github.com/gitlabhq/gitlabhq) mirror at 19.6.0-pre (December 2026) and GitLab's
documentation at the same revision. GitLab was read, not installed or benchmarked. Nothing here claims a measured
GitLab footprint; sizes are GitLab's own published requirements.

**Bottom line.** Most of GitLab's machinery exists to host Git, serve a web product and scale to thousands of users. The
CI part is a state machine, a queue, a short runner protocol, a log store and an artifact store. Boundry-CI already has
its own version of each. Take GitLab's *semantics*, not its code.

## 1. Two different things people call "reducing GitLab"

| Approach | What it means | Verdict |
|---|---|---|
| **Source optimisation**: delete Rails modules from GitLab | CI models depend on projects, users, permissions, merge requests and Sidekiq. You would keep Rails, PostgreSQL, Redis and Sidekiq anyway, plus a permanent fork of a fast-moving codebase. | **Reject** |
| **Independent compatible implementation**: accept the same YAML, produce the same behaviour | You own a small parser and compiler. The cost is tracking GitLab's documented semantics. | **Viable for a bounded subset** |

Licensing supports the second. Code outside `ee/` and `jh/` is MIT, the docs are CC BY-SA, and `ee/` is proprietary
([LICENSE](https://raw.githubusercontent.com/gitlabhq/gitlabhq/master/LICENSE)). Behaviour can be reimplemented from
documentation. Do not copy from `ee/`.

## 2. What GitLab requires

- The single-node baseline is **8 vCPU and 16 GB**, with 8 GB as the constrained minimum
  ([requirements](https://docs.gitlab.com/install/requirements/)). That excludes the runners that execute jobs.
- PostgreSQL is the only supported database, and Redis or Valkey is mandatory.
- Each Sidekiq process needs at least 200 MB.
- GitLab's Sidekiq configuration lists 777 queues; 58 have names related to CI, pipelines or builds.

Boundry-CI's control plane and FeltDB idled at 64 MiB together in the deployment test. **This is not a like-for-like
comparison.** GitLab does far more, and Boundry-CI has not been load-tested at GitLab's scale. It shows only that CI
coordination for a small team does not need GitLab's platform.

## 3. Component by component

| Component | What it does for CI | Class | For Boundry-CI |
|---|---|---|---|
| Rails (Puma) | API, YAML processing, permissions, pipeline state, UI | General-purpose; the CI logic can be reimplemented | `compile.ts` and `core.ts` cover the pipeline part |
| Sidekiq | Moves pipelines forward, expires artifacts, sends hooks | Replaceable | Advance-on-event plus a tick loop, with a durable outbox in FeltDB |
| PostgreSQL | System of record | Replaceable | FeltDB, with fenced versions |
| Redis | Sidekiq queues, sessions, live log chunks | Replaceable at this scale | Not needed; log chunks go to FeltDB. Contention there is a known limit ([readiness report](../deploy/readiness-report.md)) |
| Gitaly / Praefect | Git storage over RPC | Unnecessary | The repository stays on its host; Boundry-CI does a shallow fetch by commit |
| Workhorse | Offloads large uploads and Git HTTP from Rails | Unnecessary | Exists because Rails workers are scarce; uploads stream into the artifact store |
| GitLab Shell | Git over SSH | Unnecessary | No Git hosting |
| GitLab Runner | Polls for work, runs scripts, sends logs | Independently implementable; MIT | The worker agent has the same role with stricter leases |
| CI scheduling | `Ci::RegisterJobService` picks by scope, tags and fairness | Independently implementable | Boundry-CI has leases and capabilities. **Missing: fairness and stuck-job handling** |
| Pipelines | Jobs created up front, unlocked by stage or `needs` | Compilable | Plan and DAG exist |
| Artifacts | Archives, expiry, passing between jobs | Independently implementable | Store exists. **Missing: directories and expiry** |
| Cache | Runner-side archives, optional object storage | Independently implementable | Volumes exist. **Missing: fallback keys, sharing, pruning** |
| Container registry | Stores images | Keep external | Use the customer's registry |
| Package registry | npm, Maven, PyPI and others | Keep external | Use public registries |
| Environments and deployments | Deployment history, protected environments, approvals | Optional | Approvals and deploy authority exist. A history view is optional |
| Security scanning | Runs scanner containers and collects their reports | Keep external | Run any scanner as a job and keep its report |
| Test reports | Parses JUnit and compares with the target branch | Independently implementable | Small parser. **Missing** |
| Merge checks and approvals | Merge rules | Keep external | The Git host owns them; Boundry-CI only needs reliable statuses |
| Analytics | Pipeline duration and failure rate | Optional | A query over existing records |
| NGINX, Consul, Patroni, PgBouncer, Praefect, Geo | High availability and scale | Unnecessary | Exist to scale the parts above |

"Unnecessary" means unnecessary for CI on a repository hosted elsewhere. A customer who wants issues, merge requests and
Git hosting still needs a forge.

## 4. Which components each feature uses

| Feature | GitLab uses | Minimum independent implementation |
|---|---|---|
| Create a pipeline | Rails, PostgreSQL, Gitaly, Sidekiq | Compiler, state store, one file read |
| Schedule and lease a job | Rails, PostgreSQL, Redis | State store with atomic compare-and-set |
| Live logs | Workhorse, Rails, Redis, PostgreSQL, object storage | Append-only chunks plus sealed storage |
| Artifacts | Workhorse, Rails, object storage, Sidekiq (expiry) | Content store plus a cleanup sweep |
| Cache | Runner, optional object storage | Worker-side volume or content store |
| Child pipelines | Rails, Sidekiq, artifacts | Compile generated YAML at run time, with limits |
| Test report on a change | Rails, artifacts, merge requests | Parser plus a status or check run |
| Environments | Rails, PostgreSQL, Redis locks | Approval, capability and a named lock |

## 5. Where GitLab CI is easier to compile than GitHub Actions

GitLab evaluates `rules` **when the pipeline is created**, before any job runs. Its documentation says job-created
variables cannot be used in `rules` for that reason
([job rules](https://docs.gitlab.com/ci/jobs/job_rules/)). Includes, `extends`, `!reference`, inputs and matrices are also
resolved then. So a GitLab file mostly reduces to a fixed graph.

GitHub Actions evaluates step conditions, job conditions and job outputs **while running**. It also depends on
third-party action code. That is why the two need different designs
([compatibility matrix](ci-compatibility-matrix.md)).

What remains dynamic in GitLab: child pipelines generated from artifacts, dotenv variables passed between jobs, manual
jobs, and `resource_group` locks.

An existing MIT-licensed tool, [`gitlab-ci-local`](https://github.com/firecow/gitlab-ci-local) 4.79.1, expanded a test file
with `extends`, defaults, matrix, rules, services, a manual job and a child pipeline into a normalised form in 0.5 s. It
is 4.6 MB. It is useful as a test oracle for a Boundry-CI compiler.

## 6. The runner protocol

GitLab's runner talks to the server through 13 endpoints (`lib/api/ci/runner.rb`): register, verify, reset
token, request a job, update a job, append to the log, and authorise, upload and download artifacts.

| Option | Result | Verdict |
|---|---|---|
| Boundry-CI as an executor under the official runner | Full GitLab compatibility with Boundry isolation, but the customer keeps GitLab | Possible later, only on customer request |
| Boundry-CI serves the runner protocol so official runners connect to it | Reuses GitLab's executors but adds a second worker protocol to maintain | Reject: duplicates the lease protocol |
| Compile GitLab YAML into the existing plan | One control plane, one worker, one evidence format | **Preferred, when there is demand** |

## 7. Semantics worth taking

Each closes a gap found in the [audit](boundry-ci-capability-audit.md).

1. **Failure classes.** GitLab separates runner system failure from script failure in `retry:when`. Boundry-CI records both
   as "failure".
2. **Stuck-job handling.** GitLab drops a job that no runner can serve, with a reason, after an hour. Boundry-CI leaves it
   queued, where it can block others.
3. **Fair scheduling.** GitLab favours projects with fewer running jobs. Boundry-CI is first in, first out.
4. **`interruptible` per job.** Protects a deploy from being cancelled by a newer commit.
5. **`resource_group`.** A named lock with a queue.
6. **`artifacts:reports:junit`.** Declares a report the server understands.
7. **`rules:changes` with a declared comparison base.** Safer than an implicit one.
