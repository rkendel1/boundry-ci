# Boundry CLI and Git-native development: inventory and design (2026-12-27)

Status: **option A chosen by the owner (2026-12-27).** Implemented so far: `boundry auth` and `boundry ci` (backlog
CLI-1, `bin/boundry.ts`, `src/cli/`), tested against a real control plane and FeltDB (`test/cli.test.ts`). Every other
noun in §3.2 is a proposal. The inventory facts are
verified with file:line evidence; the design is a proposal for the owner to accept or change. Backlog: `docs/backlog.md`
(`CLI-*`, `FORGE-*`).

## 1. What exists (inventory)

| Area | Exists | Where | State |
|---|---|---|---|
| Git hosting (smart HTTP, upload/receive-pack), repository storage | **no** | `git http-backend` only in test fixtures (`test/checkout.test.ts:25`) | GitHub hosts every repository |
| Branch/ref model in FeltDB | **no** | `flow_db/docs/audits/FELTDB-GENERALIZED-VERSION-CONTROL-GAP-AUDIT.md:60` "Branches/refs … MISSING" | — |
| Reading repositories, posting commit statuses | yes | `src/scm/types.ts` (`ScmAdapter`), `scm/github.ts` (GitHub App), `scm/git.ts` (plain git, no statuses) | tested; GitHub adapter **live** (`boundry-ci[bot]` statuses) |
| Workspace git ops as recorded executions | yes | feltkit `platform/workspace-operations.ts` (`source.init/status/diff/commit/log/branch`; never pushes) | tested |
| Change sets: propose → verify → apply, version fence, event history | yes | feltkit `platform/changes.ts`; `approval.list/inspect/decide`; `/review` page uses the same ops | tested |
| Pull requests / reviews / comments / merge strategies / merge queue / required checks | **no** | only an experiment `repo.changes.publish` in appboundry `experiments/eve-host-boa` | — |
| Issues / work tracking | partial | feltkit Boards ("not deployed anywhere yet", `docs/BOARDS.md:3-6`); org-agent work records | not a forge issue tracker |
| CI runs, jobs, logs, artefacts, cancel, approve, dispatch | yes | boundry-ci HTTP API (`src/control/http.ts`) | **live**; **no CLI client** (operators use curl) |
| Releases / deployments | yes | AppBoundry portal API + `appboundry deploy/releases/rollback`; feltkit `release.*`/`deploy.*` | live (portal) |
| Identity, organisations, agents, policies, audit | yes | authboundry: principals Human/Agent/Service, `aga_` agent credentials (1 h, rotation, scope-narrowing), `POST /_authboundry/authorize/check`, audit export | tested; **boundry-ci does not use it** (own operator tokens, `http.ts:21-26`) |
| Agent discovery | yes | feltkit `op list` (typed catalogue) + `/mcp`; appport host `/apps/<sel>/mcp`; org-agent `GET /v1/` | tested |

### CLI conventions already in use (reuse, do not reinvent)

| Convention | Source | Adopt |
|---|---|---|
| `--json`: exactly one JSON value on stdout, progress on stderr; errors `{ok:false,error:{code,message,next}}` | appboundry `portal-cli.ts:139-180` | **yes**, for every command |
| Exit codes `0 done, 1 failed, 2 pending, 64 usage` | appboundry `portal-cli.ts:33` | **yes**, extended in §3.4 |
| Device-flow `login`, token only in the OS keychain, `*_URL`/`*_TOKEN` env for CI | appboundry `credential-store.ts`, feltkit | **yes** |
| Context order: flag > env > folder link file > user config | appboundry `portal-cli.ts:177-189` | **yes** |
| `--yes`, `--dry-run` for non-interactive confirmation | authboundry, appboundry | **yes** |
| `--version --json` reports interface versions | appboundry `version-cli.ts` | **yes** |
| Credentials in argv | appboundry `connect --credential`, authboundry `serve --account USER:PASS` | **no**: forbidden in the new CLI |
| Shell completion | none anywhere | new (generated from the catalogue, §3.5) |

## 2. The decision this requirement depends on (owner)

The requirement asks for reviews, merge strategies, merge queues, required checks and issues "implemented and
verified". **None of these exists in Boundry today; GitHub provides all of them.** There are two coherent ways to meet
the requirement, and they differ by months of work:

| | A. Boundry owns the capability contracts; GitHub is the first backend (recommended) | B. Boundry becomes the forge |
|---|---|---|
| Git storage | stays on GitHub (any Git remote later); `git` works unchanged | Boundry hosts Git (smart HTTP + SSH), backups, GC, LFS |
| Changes/reviews/merge | Boundry contracts, executed through a forge adapter (like `ScmAdapter`); GitHub's merge is the executor until a Boundry merge executor exists | Boundry implements review storage, merge engine, conflict handling, queue |
| Required checks | Boundry evaluates its own policy from boundry-ci results; GitHub Free cannot enforce them on private repos anyway (`docs/audit/2026-12-actions-baseline.md` §1) | same, natively |
| Replaceable | yes: a second backend (Boundry-hosted Git, Forgejo, GitLab) implements the same contract | n/a |
| First useful result | weeks | months |

Option A matches "keep repository storage independent of execution and workflow layers", "do not create duplicate
abstractions" and the existing pattern (`ScmAdapter`). Option B is a new product. This document designs A so that B
remains possible behind the same contracts.

## 3. Design (option A)

### 3.1 One capability layer, several interfaces

```
 git (unchanged) ─────────────► any Git remote (GitHub today)

 boundry CLI ─┐
 web UI ──────┤                ┌───────────────────────────────┐
 agents/MCP ──┼─► capability ─►│ authorize (authboundry check) │─► executor ─► backend adapter (GitHub, boundry-ci,
 HTTP API ────┤   contract     │ validate · audit · idempotency│                   AppBoundry, FeltDB)
 NL intent ───┘   (versioned)  └───────────────────────────────┘
```

- A **capability** is `{id, version, input schema, output schema, required authority, effects, idempotency key}`,
  e.g. `change.merge@1`. The CLI, web UI, MCP tools and HTTP routes are generated from or bound to the same contract
  and call the same server-side implementation. No interface implements Git or forge logic itself.
- **Authority is decided by the capability service, never by the interface.** (Implemented for `ci.*`: AUTHZ-1.) An agent holding an `aga_` credential
  gets exactly what authboundry's evaluator allows for that principal, whether it calls the CLI, MCP or HTTP.
  The CLI holds no privilege of its own (requirement E).
- **Audit**: every capability invocation produces one record `{principal, interface, capability@version, input digest,
  decision_id, outcome, evidence refs}`. Authboundry's `decision_id` links the authorisation to the action.
- **Natural language** is a client that proposes a plan of capability calls (`--dry-run` output), which the user or an
  approver accepts; it never calls an executor directly.
- **Git stays Git.** `git clone/commit/push/rebase` against the remote, with SSH or HTTPS as the remote supports.
  `boundry` reads the local repository with `git` itself (as feltkit's workspace ops do), never a reimplementation.

### 3.2 Command model

`boundry <noun> <verb> [args] [flags]`, nouns singular, verbs from a closed set
(`list show create update delete` plus domain verbs). Proposed tree, with what backs each:

| Noun | Verbs | Backed by (today) |
|---|---|---|
| `auth` | `login logout status token` | authboundry device flow / keychain |
| `context` | `list show use set` | local config |
| `org` | `list show members` | authboundry organisations |
| `repo` | `list show link` | forge adapter (GitHub) |
| `change` | `create show list diff log checks merge close reopen revert` | forge adapter; `merge` gated by policy (§3.3) |
| `review` | `request approve request-changes comment list` | forge adapter |
| `queue` | `add remove show` | **new** Boundry merge queue (FORGE-4) |
| `policy` | `show check` (merge policy, required checks) | **new** (FORGE-3) |
| `issue` | `list show create update close` | forge adapter (GitHub issues) or feltkit Boards (owner choice) |
| `ci` | `run list/show/cancel/rerun`, `job show/logs`, `artifact list/get`, `pipeline check` | **boundry-ci API (exists)** |
| `release` | `list show create` | AppBoundry portal / feltkit `release.*` |
| `deploy` | `list create status rollback` | AppBoundry portal |
| `task` | `create show list evidence` | org-agent `/v1/sessions`, `/v1/runs/{id}/evidence` |
| `audit` | `list show export` | authboundry audit + capability audit |
| `capability` | `list show` (`--json` = machine catalogue) | the capability registry |

Not copied from `gh`: there is no `pr` noun (a *change* is the unit, mapped to a PR by the GitHub backend), no
`api` escape hatch that bypasses authorisation, and merge goes through policy rather than straight to the forge.

### 3.3 Merge lifecycle (contract, backend-neutral)

`change.merge@1` input `{change, strategy: merge|squash|rebase|ff, expectedHead}`:

1. Re-read the change; refuse if head ≠ `expectedHead` (concurrency fence, like FeltDB `expectedVersion`).
2. Evaluate merge policy: required boundry-ci checks green **on that exact head**, approvals, no requested changes,
   mergeability (conflict detection from the backend).
3. Authorise via authboundry `change.merge` for the principal.
4. Execute through the backend (GitHub merge API with `sha` = expected head) or enqueue (`queue add`).
5. Record provenance: merged commit id, strategy, approvals, check run ids, decision id.

`revert` creates a new change, never rewrites history. Cross-repository changes are a set of changes with an ordered
merge plan whose members merge only when all are mergeable (FORGE-6).

### 3.4 Machine interface

- `--json` on every command (appboundry contract). `--jsonl` for streams (`ci job logs --follow`, `audit list`).
- Exit codes: `0` done, `1` failed (the operation ran and the answer is "no", e.g. checks failed), `2` pending,
  `3` needs approval/input, `4` not authorised, `5` conflict/precondition failed, `6` not found, `64` usage,
  `69` service unavailable. (Implemented: `src/cli/main.ts` `EXIT`.)
  `boundry-ci`'s existing `2` = usage is kept only inside `boundry-ci` itself.
- No credential is ever accepted in argv (`--token` is rejected with exit 64). Tokens: OS credential store
  (`auth login --token-stdin`), or `BOUNDRY_CI_TOKEN`. Login reads stdin only, never a typed prompt (a terminal echoes).
- Every prompt has a flag; `--yes` answers confirmations; with no TTY and no flag, exit `3` with the question in JSON.
- `boundry capability list --json` and `boundry --version --json` give agents the catalogue and contract versions.
  The same catalogue generates `boundry completion bash|zsh|fish`, the help text and the MCP tool list.
  (Implemented, CLI-2: `src/cli/catalogue.ts`, `schema/cli-catalogue.v1.schema.json`, `boundry mcp`.)
- Compatibility: commands and JSON fields are versioned with their capability (`@1`); a removed field needs a new
  major version; the CLI refuses a server whose contract major version it does not know (exit `69` with `next`).

## 4. What this does not decide

Where the capability service runs (a new service vs. part of an existing control plane) is decided in FORGE-1 with
evidence, not here. If option B is chosen, `repo`, `change`, `review` and `queue` keep their contracts and gain a
Boundry-hosted backend; the CLI does not change.
