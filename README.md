# Boundry CI

Boundry-owned CI/CD control plane. FeltDB is the authoritative state store, GitHub is a replaceable source adapter, workers execute jobs in isolated containers and own no state, and no LLM is involved anywhere.

**Status (2026-12-27):** live; the `boundry-ci[bot]` GitHub App posts commit statuses. Execution must be on a dedicated CI host: the deploy refuses any other (runbook §0, §11). No repository has cut over from GitHub Actions yet (shadow mode; parity not established). Current state, tasks and next task: [`docs/backlog.md`](docs/backlog.md).

| Document | Contents |
|---|---|
| [`docs/backlog.md`](docs/backlog.md) | **Start here.** Verified state, migration status of every job, tasks with acceptance criteria, next task |
| [`docs/cli/design.md`](docs/cli/design.md) | Boundry CLI / Git-native development: inventory of what exists, design proposal, owner decision |
| [`docs/research/xcode-linux-arm64.md`](docs/research/xcode-linux-arm64.md) | Xcode on Linux ARM64 via iDroid: what it does, what it needs, why it is blocked (licence) |
| [`docs/audit/2026-12-actions-baseline.md`](docs/audit/2026-12-actions-baseline.md) | **2026-12 Actions spend baseline** (measured, $142.78/30 days), changes made, FeltKit run on Boundry CI vs GitHub, blockers to $0, migration status |
| [`docs/discovery/FINDINGS.md`](docs/discovery/FINDINGS.md) | What was inspected, measured Actions usage, infrastructure facts, contradictions, risks |
| [`docs/migration-register.md`](docs/migration-register.md) | 239 GitHub Actions jobs (257 found; `feltgit` excluded) with capability, secrets, destinations, duration, status, and the owner decisions applied |
| [`docs/architecture.md`](docs/architecture.md) | Authority model, FeltDB collections, job state machine, trust model |
| [`docs/deploy/runbook.md`](docs/deploy/runbook.md) | Operator install/upgrade/rollback/backup/restore + host activation checklist |
| [`docs/deploy/readiness-report.md`](docs/deploy/readiness-report.md) | Host capacity requirements, FeltDB isolation evidence, constraints |
| [`docs/github-app.md`](docs/github-app.md) | GitHub App permissions, verified behaviour, remaining blocker |
| [`schema/ci.v1.schema.json`](schema/ci.v1.schema.json) | The `.boundry/ci.yaml` contract |

## Use

Requires Node ≥ 22.18 (runs TypeScript directly; no build step).

```bash
npm ci
node bin/boundry-ci.ts compile .boundry/ci.yaml kind=push ref=refs/heads/main
FELTDB_SERVER_BIN=/path/to/feltdb-server npm test
```

Developer CLI (`docs/cli/design.md`): the token comes from stdin or `BOUNDRY_CI_TOKEN`, never an argument.

```bash
node bin/boundry.ts auth login --url https://ci.example.com --token-stdin < token.txt
```

```bash
node bin/boundry.ts ci run list --repo owner/name --state failed --json
```

Every command, its flags and the capability it needs: `boundry capability list --json`. Shell completion:
`boundry completion bash|zsh|fish`. For agents, the same commands as MCP tools on stdio: `boundry mcp`.

Slower suites (`test:e2e`, `test:deploy`) are described in [`test/README.md`](test/README.md).

Configuration is `BCI_*` environment variables (see `bin/boundry-ci.ts`); secrets are read only from files that are neither group-writable nor world-accessible (0600, or 0440 owned root:<service group>).
