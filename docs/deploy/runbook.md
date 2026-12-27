# Boundry CI operator runbook (dedicated Hetzner CI host)

Everything here is executed by an operator. Steps marked **APPROVAL** change the host and must be
explicitly authorized first. Nothing in this runbook modifies or restarts an existing Boundry service,
the platform compose project, `/etc/caddy` (until step 9), the firewall, or the Docker daemon.

Layout: `/opt/boundry-ci/{releases/<id>,active,current,bin}`, `/etc/boundry-ci/{secrets,repo-secrets,deployer,worker}`,
`/var/lib/boundry-ci/{feltdb,data,work,deployments.jsonl}`, `/var/backups/boundry-ci`.
`<host>` is the address of the Hetzner host. It is not kept in this repository.
Identities: uid 21030 (control), uid 21031 (CI FeltDB), account `bci-worker` (worker + rootless Podman).

## 0. Read-only checks (no approval needed)

The target must be a **dedicated CI host**: a machine that serves nothing else. The deploy enforces it
(`dedicated-host-check.sh`): the operator's declaration `/etc/boundry-ci/dedicated-ci-host` must exist, no container
may run there except Boundry CI's own, no platform state directory may exist, and none of the host's addresses may be in
`PRODUCTION_ADDRESSES` (set it in the gitignored `deploy.env`). `npm run deploy:hetzner -- --check` prints the verdict.

```bash
appboundry/deploy/boundry/host-preflight.sh root@<host> host-preflight.json
```

```bash
ssh root@<host> 'bash -s' < deploy/hetzner/ci-preflight.sh
```

Record both outputs in `docs/deploy/readiness-report.md`. Size `boundry-ci.slice` from them.
**Stop** if: CPU/memory pressure is already present, ports 21032/21031 or 172.31.8.0/24 are in use, or `/var/lib` has less than 40 GiB free.

## 1. Host preparation — APPROVAL

```bash
apt-get install -y podman uidmap passt fuse-overlayfs
```

```bash
useradd --system --create-home --home-dir /home/bci-worker --shell /usr/sbin/nologin bci-worker && usermod --add-subuids 300000-365535 --add-subgids 300000-365535 bci-worker && loginctl enable-linger bci-worker
```

Verify rootless Podman works for that account *before* going further (this is the evidence that it is viable):

```bash
sudo -u bci-worker XDG_RUNTIME_DIR=/run/user/$(id -u bci-worker) podman run --rm --network none --user 65534:65534 --read-only --cap-drop ALL docker.io/library/alpine@sha256:<pinned> id
```

Install the units (new files only; `daemon-reload` does not restart anything else):

```bash
install -m 0644 deploy/hetzner/boundry-ci.slice deploy/hetzner/boundry-ci-worker.service deploy/hetzner/boundry-ci-backup.service deploy/hetzner/boundry-ci-backup.timer /etc/systemd/system/ && systemctl daemon-reload
```

```bash
install -d -m 0755 /opt/boundry-ci/bin && install -m 0750 deploy/hetzner/bci-deploy /opt/boundry-ci/bin/bci-deploy
```

## 2. Build and ship a release (workstation, never on the host)

```bash
BCI_IDENTITY_SCRIPT=../appboundry/deploy/boundry/image-identity.mjs deploy/hetzner/make-release.sh ./releases <platform-feltdb-image-tag> <canary-image>@sha256:<digest> settings.json
```

`settings.json` must set `githubAppId`, `githubInstallations` (`rkendel1=<installation id>`), `publicHost`. It must not set `allowRootfulExecutor`.

```bash
appboundry/deploy/boundry/ship-images.sh root@<host> boundry-ci:<commit> <canary-image>@sha256:<digest>
```

```bash
scp -r ./releases/<release-id> root@<host>:/root/boundry-ci-releases/
```

## 3. Secrets (operator-supplied, never committed, never in an image)

```bash
/opt/boundry-ci/bin/bci-deploy --image boundry-ci:<commit> init /root/boundry-ci-releases/<release-id>
```

`init` generates (never overwrites, never prints): CI FeltDB master/session/grant keys, the control plane's FeltDB key (`state:read,state:write`), the backup key (`cluster:write`), the deployer's operator token. It reports `MISSING` for what only the owner can supply; install those with:

```bash
install -m 0440 -o root -g 21030 github-app.pem /etc/boundry-ci/secrets/control/github-app.pem
```

```bash
install -m 0440 -o root -g 21030 webhook-secret /etc/boundry-ci/secrets/control/github-webhook
```

Per-repository build secrets (only if a pipeline declares them): `/etc/boundry-ci/repo-secrets/<owner>__<repo>.env`, mode 0440, group 21030. One `NAME=value` per line; write a multi-line value such as a private key on one line with `\n` between its lines.

## 4. Install / upgrade (transactional)

```bash
BCI_DEPLOY_WORKER_UID=$(id -u bci-worker) /opt/boundry-ci/bin/bci-deploy --image boundry-ci:<commit> preflight /root/boundry-ci-releases/<release-id>
```

```bash
BCI_DEPLOY_WORKER_UID=$(id -u bci-worker) /opt/boundry-ci/bin/bci-deploy --image boundry-ci:<commit> apply /root/boundry-ci-releases/<release-id>
```

`apply` exits 0 only when the release is **committed**: pinned images are what run, FeltDB is ready with auth and writable storage, the control plane serves the release's revision, a FeltDB write/read/delete and an artifact write/read/hash succeed, the worker reports the release's revision, and a canary job is leased, executed in isolation, and stores an artifact. Any failure rolls back automatically to the previous committed release (`rolled_back`), or, on a first install, removes what it started (`aborted_first_install`; data kept). Re-running the same release is a verified no-op.

## 5. Diagnose (read-only)

```bash
/opt/boundry-ci/bin/bci-deploy status
```

Shows current/active release, the last 12 journal events (hash chain verified), service state, workers (revision, last seen), active jobs by state, and the status outbox (pending, failing, last errors). It never prints secrets.

```bash
/opt/boundry-ci/bin/bci-deploy verify
```

Re-runs all health checks including a canary (writes a canary run; not read-only). `verify --no-canary` skips the canary.

## 6. Rollback

```bash
/opt/boundry-ci/bin/bci-deploy rollback
```

Re-activates the previous committed release (image **and** configuration) and verifies it before committing.

## 7. Backup and restore

```bash
systemctl enable --now boundry-ci-backup.timer
```

```bash
/opt/boundry-ci/bin/bci-deploy restore /var/backups/boundry-ci/<YYYYMMDDTHHMMSSZ>
```

Restore stops the worker and CI services, verifies checksums and the bundle, restores with `feltdb-server backup restore`, moves current data aside (never deletes), restores missing artifacts, restarts and runs full verification.

## 8. Remove Boundry CI completely (no effect on other services)

```bash
systemctl disable --now boundry-ci-worker boundry-ci-backup.timer && docker compose -p boundry-ci -f /opt/boundry-ci/active/compose.yml --env-file /opt/boundry-ci/active/release.env down
```

Data stays in `/var/lib/boundry-ci` and `/var/backups/boundry-ci` until deliberately deleted.

## 9. Ingress — APPROVAL (only after the GitHub App exists)

Copy `deploy/hetzner/boundry-ci.caddy` to `/etc/caddy/boundry-ci.caddy` with the real host name, add `import /etc/caddy/boundry-ci.caddy` to the Caddyfile, then:

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

Re-run `host-preflight.sh` and compare with the step-0 baseline: no existing container restarted, no other change.

## 10. Cut a repository over from GitHub Actions

Needs a release deployed with `linux-browser` (`npm run deploy:hetzner` loads the toolchain images and refuses to deploy
if a browser job cannot run as `bci-worker`), the GitHub App installed on the repository, and its `.boundry/ci.yaml` on
the default branch. The GitHub jobs carry `if: vars.BOUNDRY_CI != 'on'`, so both systems run until the switch.

1. Push a commit or open a pull request. Wait for the `boundry-ci/<job>` statuses on it.
2. Compare them with the GitHub jobs on the same commit. **Stop** if a verdict differs or a status stays pending.
3. Switch: repository *Settings → Secrets and variables → Actions → **Variables** tab*, `BOUNDRY_CI` = `on`. A secret
   (Actions, Agents, Codespaces or Dependabot) of that name does nothing: the workflows read `vars.BOUNDRY_CI`. The migrated jobs
   show as skipped on GitHub from the next event. Skipped jobs are not billed.
4. Roll back: delete the variable. For one run on GitHub without rolling back: *Actions → Run workflow*.

| Repository | Jobs | Still on GitHub |
|---|---|---|
| feltkit | `test`, `e2e` | `isolation` (needs a container engine), `e2e-feltdb` (needs `FLOW_DB_READ_TOKEN`), publish workflows |
| org-agent | `consistency`, `tests` | none |
| appboundry | `build` (ci), `portal` (cloud-portal) | `host-isolation`, `boundry-images`, acceptance (need a container engine), publish workflows |
| authboundry | `verify`, `portal`, `cli-smoke` linux-x64 | `cli-smoke` linux-arm64 and darwin (no such worker), release |

Not cut over: **flow_db** `ci.yml`. `release.yml` promotes the candidate that run attests, and its container stage needs
Docker, which jobs here do not get.

The `boundry-ci/browser-toolchain` status on this repository shows whether the deployed worker can take these jobs: if
it stays pending, no worker advertises `linux-browser`, and a repository already switched has **no** test coverage.

## Host activation checklist

| # | Step | Approval | Evidence to record |
|---|---|---|---|
| 1 | Run both preflights (§0) | no | JSON + text output |
| 2 | Size `boundry-ci.slice` from evidence | no | chosen values + reasoning |
| 3 | Install Podman, create `bci-worker`, linger (§1) | **yes** | package versions |
| 4 | Rootless Podman smoke run as `bci-worker` (§1) | no | output of `id` in container |
| 5 | Install units + `bci-deploy` (§1) | **yes** | `systemctl cat` |
| 6 | Create GitHub App (`docs/github-app.md`) | **owner** | app id, installation id |
| 7 | Build/ship release (§2) | no | release.json |
| 8 | `init` + supply App key and webhook secret (§3) | no | init report (names only) |
| 9 | `preflight` then `apply` (§4) | **yes** | apply output: `committed` + 6 checks |
| 10 | `backup` + `restore` drill on the host (§7) | **yes** | journal entries |
| 11 | Neighbour comparison (host-preflight again) | no | diff = only boundry-ci additions |
| 12 | Caddy route + webhook delivery test (§9) | **yes** | GitHub "Recent deliveries" 2xx, run created |
| 13 | Status delivered to a test repository | no | commit status visible on GitHub |

## 11. Move Boundry CI from a shared host to a dedicated CI host — APPROVAL

### 11.0 Interim (old, shared host)

```bash
systemctl disable --now boundry-ci-worker
```

The control plane keeps receiving webhooks and records runs as queued; no repository code runs on the shared host.
Shadow `boundry-ci/*` statuses stay pending. GitHub-hosted jobs are unaffected for repositories that have not set `BOUNDRY_CI=on`; for any that have, delete the
variable first (§10 step 4) so their jobs run on GitHub meanwhile.
Verify no job container remains: `runuser -u bci-worker -- env XDG_RUNTIME_DIR=/run/user/$(id -u bci-worker) podman ps`.

### 11.1 Provision the dedicated host (owner)

One machine that runs nothing else. Sizing from measured load (`docs/audit/2026-12-actions-baseline.md` §5): 8 job slots
of 2 vCPU / 4–8 GB cover 94% of busy time, so ≥ 16 vCPU / 64 GB / ≥ 500 GB NVMe, x86-64 (the toolchain images are
x86-64 only). Ubuntu 24.04. Docker Engine with the compose plugin, Caddy, Node ≥ 22 (for `image-identity.mjs`).
Put it in its own Hetzner project or firewall group: inbound 22 (operator addresses only) and 443; **no route or
credential to any production host**. Then declare it:

```bash
install -D -m 0644 /dev/null /etc/boundry-ci/dedicated-ci-host
```

### 11.2 Deploy there

Run this from your own machine (macOS or Linux with Docker and SSH access to the CI host). A Claude cloud session cannot
do it: its network allows HTTPS through a proxy only, never SSH. The deploy builds the control image and the toolchain
images on your machine (node-browser, polyglot, flowdb: the flowdb image is about 5 GB and compiles cargo-audit, so the first
deploy takes a while) and ships them over SSH.

In `deploy.env`: `HOST=root@<ci-host>`, `PRODUCTION_ADDRESSES=<production host addresses>`,
`FELTDB_IMAGE=<the image tag the old host's CI FeltDB runs>` (shipped from your machine if absent), the four
`GITHUB_*` values and `PUBLIC_HOST`. Then:

```bash
npm run deploy:hetzner -- --check
```

```bash
npm run deploy:hetzner
```

### 11.3 Bring the state across (backup → restore)

On the old host, after §11.0: `/opt/boundry-ci/bin/bci-deploy backup /var/backups/boundry-ci` (writes `/var/backups/boundry-ci/<ts>`).
Copy that directory to the CI host, then there:

```bash
/opt/boundry-ci/bin/bci-deploy restore /var/backups/boundry-ci/<YYYYMMDDTHHMMSSZ>
```

Restore verifies checksums, restores FeltDB and artefacts, restarts and runs full verification (§7).

### 11.4 Switch ingress, then remove from the old host

1. Run `npm run deploy:hetzner -- --ingress` against the CI host.
2. Point the `PUBLIC_HOST` DNS record at the CI host. The GitHub App webhook URL does not change.
3. Check that GitHub *App settings → Advanced → Recent deliveries* returns 2xx from the new host, and that a push to
   `rkendel1/boundry-ci` gets `boundry-ci/*` statuses.
4. On the old host, run §8 (remove), remove `/etc/caddy/boundry-ci.caddy` and its `import` line, then
   `caddy validate` and `systemctl reload caddy`. Keep `/var/lib/boundry-ci` until the CI host has run for a week.

Evidence to record privately, referenced from `docs/backlog.md` (HOST-1): the `--check` verdict, the `apply` output (`committed`), the restore
journal entry, a delivered status, and `host-preflight.sh` on the old host showing no boundry-ci containers.

## 12. Accept AuthBoundry agent credentials (optional)

Agents can then call Boundry CI with their own short-lived AuthBoundry credential (`aga_…`) instead of an operator
token. Boundry CI asks AuthBoundry about every request and acts only on an explicit allow with a `decision_id`, which
it logs and stores with what the request changed (`cancelDecisionId` on a run, `decisionId` on an approval or on the
event of a dispatch). Contract: `authboundry/docs/AGENT-CREDENTIALS.md`.

In AuthBoundry (owner):

1. Create the application `boundry-ci` and publish its contract with the capabilities Boundry CI asks about:
   `ci.run.read`, `ci.artifact.read`, `ci.execution.submit`, `ci.run.cancel`, `ci.job.approve`, `ci.run.dispatch`.
2. Issue a check credential for it (`POST …/applications/boundry-ci/check-credentials`). Save the `abc_…` secret alone
   in a file on your machine, mode 0600.
3. For each agent: create the agent principal, grant it capabilities by policy, and issue its agent credential with
   the narrowest scopes it needs (`POST …/applications/boundry-ci/agent-credentials`).
4. Consider setting the application's agent-credential policy to `agent_required`.

In `deploy.env`: `AUTHBOUNDRY_URL` (https), `AUTHBOUNDRY_APPLICATION=boundry-ci`, `AUTHBOUNDRY_CHECK_CREDENTIAL_FILE`.
Then `npm run deploy:hetzner`: the credential is installed as `/etc/boundry-ci/secrets/control/authboundry-check`
(0440, root:21030), and preflight refuses half a configuration.

Check from the agent's side:

```bash
BOUNDRY_CI_TOKEN="$(cat agent-credential)" node bin/boundry.ts auth status --url https://<ci-host> --json
```

Behaviour to expect: an unreachable or failing AuthBoundry means 503 for agent requests (never an allow); operator
tokens keep working and never reach AuthBoundry; diagnostics (`/v1/diag/*`) remain operator-only. AuthBoundry
credentials expire after at most 24 h and are renewed by the agent (`POST /_authboundry/agent-credentials/renew`);
Boundry CI does not renew them.
