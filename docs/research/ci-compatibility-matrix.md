# CI compatibility matrix

Compares Boundry-CI at `0120de5`, GitLab CI 19.6 and GitHub Actions in December 2026. Boundry-CI entries come from code
and tests ([audit](boundry-ci-capability-audit.md)); the others come from vendor documentation.

**Bottom line.** Prioritise GitHub Actions. Every workflow in the seven repositories examined is GitHub Actions; there is
no `.gitlab-ci.yml`. A useful boundary is reachable without cloning the platform: Boundry-CI compiles the workflow, and
an existing open-source engine runs the steps inside Boundry-CI's own sandbox. Two of four real jobs passed that way
unmodified, and the other two failed only on missing tools.

## 1. Status by capability

Y = supported, P = partial, N = missing. "Own use" counts the 72 jobs in 37 workflows across six repositories.

| Capability | Boundry | GitLab | GitHub | Own use |
|---|---|---|---|---|
| Jobs with dependencies | Y | Y | Y | 23 jobs |
| Static matrix | P (no include/exclude) | Y | Y | 11 |
| Dynamic matrix or generated pipelines | N | Y | Y | 3 |
| Reusable configuration | P (`extends`, one file) | Y | Y | 1 reusable workflow, 7 jobs using a local action |
| Job conditions | P (event, branch, tag) | Y | Y | 13, 8 of them the Boundry switch |
| Step conditions, `continue-on-error` | N | N/A (script-level) | Y | 11 and 3 |
| Path filters | N (accepted, ignored) | Y | Y | 15 workflows |
| Passing values between jobs | N | Y (dotenv) | Y (outputs) | 11 |
| Artifacts: files | Y | Y | Y | 24 |
| Artifacts: directories and globs | N | Y | Y | within the 24 |
| Artifacts: expiry | N | Y | Y | all |
| Cache with exact key | P | Y | Y | 15 |
| Cache fallback keys | N | Y | Y | not counted |
| Service containers | N | Y | Y | **0** |
| Container engine inside a job | N | P (runner config) | Y on hosted Linux | 7 |
| Timeout | Y (always set) | Y | Y (6 h default) | 38 set it |
| Retry with failure class | P | Y | N (manual re-run) | n/a |
| Concurrency groups | P | Y | Y | 29 workflows |
| Protect a job from cancellation | N | Y | P (group level) | n/a |
| Manual approval | Y | Y | Y (environments) | 6 |
| Manual inputs | N (accepted, unused) | Y | Y | 15 jobs |
| Schedules | P (removal ignored) | Y | Y | 4 |
| Secrets withheld from forks | Y | Y | Y | 14 use secrets |
| OIDC identity | N | Y | Y | 3 |
| Trust-separated cache | Y | Y (protected refs) | P (read-only for untrusted triggers since June 2026) | all |
| Non-root, read-only sandbox by default | Y | N (depends on runner) | N (VM isolation when hosted) | all |
| Artifact digests checked on both ends | Y | P | P | all |
| Signed provenance | N | Y | Y | not counted |
| Test reports | N | Y | N (log or third party) | n/a |
| Merge result tested, not just the head | N (tests PR head) | Y (merged results pipelines) | Y (default) | all PRs |
| Linux arm64 | N (no worker) | Y | Y | 2 |
| macOS | N | Y | Y | 2 |
| Windows | N | Y | Y | 0 |

## 2. Gaps worth discussing

Complexity is an estimate: S under about 200 lines, M 200 to 800, L more or new infrastructure.

| Gap | User need | How GitLab does it | GitHub equivalent | Boundry primitive to extend | Size | Runtime cost | Compatibility effect | Commercial value |
|---|---|---|---|---|---|---|---|---|
| Pull request runs actually firing | Know before merging | Merge request pipelines | `pull_request` | Adapter exists; the App needs the Pull requests: read permission | S | none | Prerequisite for everything | **Critical** |
| Parallel jobs per host | Short queues | Runner `concurrent` | Hosted fleet | Leases already support many workers | S | CPU and memory per slot | none | **High** |
| Infrastructure retry | Trust a red result | `retry:when` | manual | `retry.on` exists | S | none | none | **High** |
| Step engine (conditions, outputs, composite actions) | Keep existing workflows | Not applicable | Native runner | Toolchain image and executor | M | 32 MB binary in an image | Unlocks most jobs | **High** |
| Directory artifacts and job inputs in `ci.yaml` | Build once, test many | Archives | `upload-artifact` | Content store, recipe `inputs` | M | storage | 24 jobs | **High** |
| Expiry and cleanup | Disk does not fill | Sidekiq expiry | retention days | `cas.sweep()` exists, uncalled | S | lowers cost | none | Medium |
| Test reports and skip counts | See what failed; catch silent skips | JUnit reports | none built in | Artifact store and evidence record | M | small | GitLab `reports:junit` | **High** |
| Service containers | Test against PostgreSQL and similar | Runner starts linked containers | `services:` | OCI executor, one network per job | M | memory per service | Common in other teams' workflows; unused in ours | Medium to high for customers |
| Container builds | Ship images | Privileged runner or Kaniko/BuildKit | Docker on the VM | A separate `container-build` capability | L | isolated worker | 7 jobs | Medium |
| OIDC identity | Deploy without stored keys | `id_tokens` | OIDC | Signed evidence, AuthBoundry | L | key management | 3 jobs | Medium |
| GitLab YAML import | Leave GitLab, or use it without seats | Native | Not applicable | Compiler and `ScmAdapter` | M to L | none | New customers only | Unproven |
| macOS | Test and sign Apple software | Hosted macOS | Hosted macOS | Capability name only | L | Mac hardware | 2 jobs | Unproven |

## 3. How far does each step take us?

Each row adds a capability and counts the real jobs that become portable. "Portable" means every construct the job uses
is covered. It does not mean the job was run.

| Added capability | Portable jobs (of 72) |
|---|---|
| Checkout, run steps, static matrix, `needs` | 1 |
| Toolchain actions become pinned images | 9 |
| Expressions, environment files, step conditions, matrix include | 17 |
| Cache actions | 21 |
| Artifact actions | 30 |
| Local composite actions | 36 |
| Manual inputs | 38 |
| Job outputs, dynamic matrix, reusable workflow | 45 |
| Secrets | 51 |
| Tools installed with `sudo` or `apt` moved into the image | 56 |
| Container engine in a job | 62 |
| Environments with approval | 65 |
| OIDC and publishing actions | 69 |
| Linux arm64 | 70 |
| macOS | 72 |

228 `uses:` steps resolve to only 16 distinct actions, and `checkout` plus `setup-node` account for 133. **A marketplace
runtime is not needed for this workload.** This is one owner's corpus; a customer's may differ, which is why the importer
must report coverage before anyone commits.

## 4. The recommended boundary for GitHub Actions

Split each workflow at the job line.

| Level | Handled by | Contents |
|---|---|---|
| Workflow and job | Boundry-CI compiler, deterministic | Triggers, path filters, `needs`, matrix, concurrency, timeout, retry, `runs-on`, permissions, approvals, secrets |
| Step | [`act`](https://github.com/nektos/act) (MIT, pinned by digest) inside the job container | Expressions, step conditions, environment files, composite actions |

The split fits because `act` documents that it ignores `concurrency`, `job.permissions`, `job.timeout-minutes`,
`job.continue-on-error` and `job.environment`, and has no OIDC endpoint
([unsupported list](https://nektosact.com/not_supported.html)). Those are job-level controls, and Boundry-CI already
owns the first three and approvals.

**Tested here.** `act` 0.2.99 parsed all 37 workflows. Four real jobs then ran with the restrictions the Boundry executor
applies: uid 65534, no capabilities, `no-new-privileges`, read-only root and no container engine. Setup actions were
replaced by a no-op because the image supplies the tool.

| Job | Result |
|---|---|
| feltkit `release-rehearsal` / patch | Passed (89 s) |
| appport `agent-benchmark` / harness-tests | Passed |
| flow_db `rust-crate-validate` / guards | 15 of 22 tests passed; the rest failed on missing `jq` and a home-directory mismatch |
| authboundry `cli-smoke` / linux-x64 | Failed: no `cargo` in the image |

What that shows:

- **The hidden dependency is the `ubuntu-latest` image**, not the YAML. Workflows assume tools GitHub preinstalls. The
  importer has to detect and report them.
- `act -j b` also runs the jobs `b` needs. Boundry-CI must hand it one job with `needs` removed, so job outputs are not
  covered by the first version.
- Host networking was used to reach a proxy in this test environment. Production networking still has to be tested.

### Translate, run natively, or refuse

| Handling | Constructs |
|---|---|
| **Compile** | Triggers, path filters, `needs`, static matrix with include/exclude, concurrency, timeouts, `runs-on` for known Linux labels, reusable workflows in the same repository |
| **Run in the step engine** | Shell steps, expressions, step conditions, environment files, local composite actions |
| **Map to a Boundry feature** | `checkout`, `setup-*`, `cache`, `upload-artifact`, `download-artifact` within a run |
| **Refuse with a reason** | Third-party actions not on an allow-list, Docker actions, `pull_request_target`, `workflow_run`, `GITHUB_TOKEN` writes, macOS, Windows |

Refusing `pull_request_target` is deliberate. It was the entry point in the
[May 2026 TanStack compromise](https://safedep.io/tanstack-github-actions-cache-poisoning/).

## 5. The boundary for GitLab, when a customer asks

| Handling | Constructs |
|---|---|
| **Compile** | Local and same-project `include`, `extends`, `!reference`, `default`, `stages`, `needs`, variables, `rules`, `workflow:rules`, `parallel:matrix`, `retry`, `timeout`, `interruptible`, tags to capabilities |
| **Run natively** | `script`, `before_script`, `after_script`, artifacts, cache, services, `when: manual` as approval, `resource_group` as a lock |
| **Later** | Dynamic child pipelines, dotenv passing, inputs, protected variables |
| **Refuse with a reason** | CI/CD components from another instance, `id_tokens`, DAST and other proprietary scanner configuration, Pages, GitLab registry variables |

GitLab documents 39 job keywords and 24 report types. The first two rows cover the common ones; no percentage is claimed
because no real GitLab corpus was available to test.

## 6. What may be claimed

- Today: "Boundry-CI runs its own pipeline format and can draft from GitHub workflows."
- After the importer passes its acceptance tests: "Runs the supported subset of GitHub Actions; the importer lists
  anything it cannot run."
- Never, on present evidence: "GitHub Actions compatible" or "GitLab compatible" without a qualifier. `act` itself says
  full compatibility is not possible.
