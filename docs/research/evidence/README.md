# Evidence for the December 2026 capability research

Collected 2026-12-25 against `boundry-ci` commit `0120de5`. Read-only: no production repository, workflow, run or
setting was changed.

| File | What it shows |
|---|---|
| `probes.test.ts` | 8 defects reproduced on the unmodified control plane with a real `feltdb-server`. Each test asserts the defect, so `ok` means "reproduced". Two more probes (security-relevant) are withheld from this public repository. |
| `measurements.txt` | Output of every script below |
| `corpus.mjs` | Feature counts over 37 GitHub workflows, 72 jobs, 527 steps in six repositories |
| `coverage.mjs` | Which jobs become portable as each capability is added |
| `metrics.mjs` | GitHub cost, waste, start latency, repeat executions, recovery time |
| `dup.mjs` | GitHub jobs that Boundry CI also ran (or has a pipeline for) since cutover |
| `parity.mjs` | Same commit, same job: GitHub verdict against Boundry verdict |
| `statuses.mjs` | Production behaviour reconstructed from `boundry-ci[bot]` commit statuses |
| `reuse.mjs` | Jobs that re-ran on content that had already passed the same job |
| `docs-only.mjs` | Jobs whose only change since an earlier pass was documentation |

Run the probes:

```bash
FELTDB_SERVER_BIN=/path/to/feltdb-server node --test --test-concurrency=1 docs/research/evidence/probes.test.ts
```

The `.mjs` scripts take a data directory (raw Actions runs and commit statuses). That raw data describes private
repositories and is not committed; `tools/inventory/inventory.mjs` collects the Actions part. The scripts are kept to
make the arithmetic reviewable, and read repository clones from `/home/user/<repo>`.

## Limits of this evidence

- GitHub cost is gross, computed from job durations at list prices (Linux $0.006/min, macOS $0.062/min, each job
  rounded up). The billing API was not readable, so included minutes and discounts are not subtracted.
- Four small repositories were last collected on 17 December.
- Boundry CI timings are inferred from status timestamps (outbox polls every 5 s) assuming one serial worker. The live
  host, its logs and its database were not accessible.
- `act` and `gitlab-ci-local` were run from a scratch directory, not added to the repository.
