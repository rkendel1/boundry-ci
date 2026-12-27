#!/usr/bin/env bash
# Host half of `npm run deploy:hetzner`. Uploaded and run as root by deploy.sh; not meant to be run by hand.
# Every step is idempotent. See docs/deploy/runbook.md for what each one is for.
set -euo pipefail
umask 022

die() { echo "ERROR: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

[ "$(id -u)" = 0 ] || die "must run as root"
dir=${1:?usage: deploy-remote.sh <upload-dir> [prepare]}
phase=${2:-release} # "prepare" stops once bci-worker can run containers, so deploy.sh can load images for it
cd "$dir"
# shellcheck disable=SC1091
. ./vars
# shellcheck disable=SC2154
: "$tag" "$rev" "$id" "$ingress" "$TOOLCHAIN_IMAGES"

step "Dedicated CI host"
# Boundry CI runs untrusted code. It is never installed on a host that also serves production (docs/deploy/runbook.md §0).
BCI_PRODUCTION_ADDRESSES=${PRODUCTION_ADDRESSES:-} bash ./dedicated-host-check.sh \
  || die "this host is not a dedicated CI host; Boundry CI is not installed on a host that serves production"

step "Checking the host"
command -v docker >/dev/null || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "the docker compose plugin is not installed"
command -v node >/dev/null || die "node is not installed on the host (the image identity check needs it)"
if [ -f /opt/boundry/image-identity.mjs ]; then
  identity=/opt/boundry/image-identity.mjs
elif [ -f "$dir/image-identity.mjs" ]; then
  install -D -m 0644 "$dir/image-identity.mjs" /opt/boundry-ci/bin/image-identity.mjs
  identity=/opt/boundry-ci/bin/image-identity.mjs
else
  die "image-identity.mjs is neither on the host nor in ../appboundry on your machine"
fi
export BCI_DEPLOY_IDENTITY_SCRIPT=$identity
if [ -z "$FELTDB_IMAGE" ]; then
  FELTDB_IMAGE=$(docker inspect "$FELTDB_CONTAINER" --format '{{.Config.Image}}') \
    || die "container $FELTDB_CONTAINER not found; set FELTDB_IMAGE in deploy.env"
fi
echo "FeltDB image: $FELTDB_IMAGE"

step "Packages"
missing=()
for p in podman uidmap passt fuse-overlayfs; do
  [ "$(dpkg-query -W -f='${db:Status-Status}' "$p" 2>/dev/null)" = installed ] || missing+=("$p")
done
if [ ${#missing[@]} -gt 0 ]; then
  apt-get update -q
  # Refuse an install that would remove or upgrade anything on this shared host.
  plan=$(apt-get -s install --no-upgrade "${missing[@]}")
  if grep -Eq '^Remv |^Inst [^ ]+ \[' <<<"$plan"; then
    grep -E '^(Remv|Inst) ' <<<"$plan"
    die "installing ${missing[*]} would upgrade or remove existing packages; review and install them by hand"
  fi
  DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get install -y --no-upgrade "${missing[@]}"
else
  echo "already installed"
fi

step "Worker account"
if ! getent passwd bci-worker >/dev/null; then
  useradd --system --create-home --home-dir /home/bci-worker --shell /usr/sbin/nologin bci-worker
fi
for kind in subuid subgid; do
  if ! grep -q '^bci-worker:' "/etc/$kind"; then
    awk -F: '$2 <= 365535 && $2 + $3 > 300000 { bad = 1 } END { exit bad }' "/etc/$kind" \
      || die "/etc/$kind already uses part of 300000-365535; assign bci-worker a free range by hand"
    if [ "$kind" = subuid ]; then usermod --add-subuids 300000-365535 bci-worker
    else usermod --add-subgids 300000-365535 bci-worker; fi
  fi
done
loginctl enable-linger bci-worker
uid=$(id -u bci-worker)
for _ in $(seq 30); do [ -d "/run/user/$uid" ] && break; sleep 1; done
[ -d "/run/user/$uid" ] || die "/run/user/$uid did not appear after enabling linger"
export BCI_DEPLOY_WORKER_UID=$uid
# Run as the worker does: in a transient unit with the worker unit's sandbox and a delegated cgroup. `runuser` from this
# root SSH session would leak root's session (DBUS_SESSION_BUS_ADDRESS=/run/user/0/bus, cgroup user-0.slice), so rootless
# Podman could not apply resource limits and the test would fail where a real job works. Keep in step with boundry-ci-worker.service.
as_worker() {
  systemd-run --quiet --wait --pipe --collect -p User=bci-worker -p Group=bci-worker -p WorkingDirectory=/home/bci-worker \
    -p Slice=boundry-ci.slice -p Delegate=yes -p ProtectSystem=strict -p 'ReadOnlyPaths=/home /root' \
    -p 'ReadWritePaths=-/var/lib/boundry-ci/work -/home/bci-worker/.local/share/containers /run/user' -p PrivateTmp=yes \
    -E HOME=/home/bci-worker -E "XDG_RUNTIME_DIR=/run/user/$uid" -E "TMPDIR=/run/user/$uid" -- "$@" </dev/null
}

step "Canary image and rootless Podman smoke test"
docker image inspect "$CANARY_IMAGE" >/dev/null 2>&1 || docker pull -q "$CANARY_IMAGE"
as_worker podman image exists "$CANARY_IMAGE" || as_worker podman pull -q "$CANARY_IMAGE"
as_worker podman run --rm --network none --user 65534:65534 --read-only --cap-drop ALL --entrypoint id "$CANARY_IMAGE" \
  || die "rootless Podman cannot run a container as bci-worker; fix that before deploying"
runuser -u bci-worker -- mkdir -p /home/bci-worker/.local/share/containers
[ "$phase" != prepare ] || exit 0

# linux-browser is only advertised once this worker has proven it for every toolchain image: the same sandbox flags as
# a job (src/worker/executor.ts), with egress to the npm registry and a real Chromium launch.
for image in $TOOLCHAIN_IMAGES; do
  step "Toolchain smoke test ($image)"
  as_worker podman image exists "$image" || die "$image is not loaded for bci-worker"
  as_worker podman run --rm --network bridge --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges \
    --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,size=1024m --memory 2048m --pids-limit 1024 -e HOME=/tmp "$image" \
    node -e '
      (async () => {
        const r = await fetch("https://registry.npmjs.org/-/ping");
        if (!r.ok) throw new Error("npm registry: HTTP " + r.status);
        const b = await require("/opt/pw/node_modules/playwright").chromium.launch();
        console.log("egress ok, Chromium " + b.version());
        await b.close();
      })().catch((e) => { console.error(e); process.exit(1); });' \
    || die "a job cannot run in $image as bci-worker; fix that before deploying"
done

step "systemd units and bci-deploy"
for u in boundry-ci.slice boundry-ci-worker.service boundry-ci-backup.service boundry-ci-backup.timer; do
  dst=/etc/systemd/system/$u
  if [ ! -e "$dst" ]; then
    install -m 0644 "$u" "$dst"; echo "installed $u"
  elif cmp -s "$u" "$dst"; then
    :
  elif [ "$u" = boundry-ci-worker.service ]; then
    # Not host-tunable (unlike the slice): it has to match the release, so fixes to it must reach the host.
    install -m 0644 "$u" "$dst"; echo "updated $u"
  else
    echo "NOTE: $dst differs from the repository; leaving the host's version in place"
  fi
done
systemctl daemon-reload
install -D -m 0750 bci-deploy /opt/boundry-ci/bin/bci-deploy
bci() { /opt/boundry-ci/bin/bci-deploy --image "$tag" "$@"; }

step "Release $id"
bundle=/root/boundry-ci-releases/$id
mkdir -p "$bundle"
install -m 0644 compose.yml "$bundle/compose.yml"
FELTDB_IMAGE=$FELTDB_IMAGE node -e '
const { execFileSync } = require("child_process");
const [identity, id, revision, control, canary, appId, installs, publicHost, abUrl, abApp] = process.argv.slice(1);
const pin = (ref) => ({ ref, configDigest: JSON.parse(execFileSync("node", [identity, "identity", ref], { encoding: "utf8" })).configDigest });
const settings = { workerCapabilities: "linux-small,linux-build,linux-browser", ociCli: "podman", casMinFreeBytes: 21474836480, leaseMs: 60000, requireGithubApp: !!appId };
if (appId) Object.assign(settings, { githubAppId: appId, githubInstallations: installs });
if (publicHost) settings.publicHost = publicHost;
if (abUrl) Object.assign(settings, { authboundryUrl: abUrl, authboundryApplication: abApp });
console.log(JSON.stringify({ releaseId: id, revision, images: { control: pin(control), feltdb: pin(process.env.FELTDB_IMAGE), canary: pin(canary) }, settings }, null, 2));
' "$identity" "$id" "$rev" "$tag" "$CANARY_IMAGE" "$GITHUB_APP_ID" "$GITHUB_INSTALLATIONS" "$PUBLIC_HOST" "${AUTHBOUNDRY_URL:-}" "${AUTHBOUNDRY_APPLICATION:-}" > "$bundle/release.json"

step "Secrets"
bci init "$bundle"
if [ -f github-app.pem ]; then
  install -m 0440 -o root -g 21030 github-app.pem /etc/boundry-ci/secrets/control/github-app.pem
  install -m 0440 -o root -g 21030 github-webhook /etc/boundry-ci/secrets/control/github-webhook
  echo "GitHub App key and webhook secret installed"
fi
if [ -f authboundry-check ]; then
  install -m 0440 -o root -g 21030 authboundry-check /etc/boundry-ci/secrets/control/authboundry-check
  echo "AuthBoundry check credential installed"
fi

step "Apply (preflight, start, verify, roll back on failure)"
# The canary has its own worker lane and goes ahead of the build queue, so it normally finishes in seconds. (Before that
# it waited 214 s behind real builds and a healthy release was rolled back at the default 180 s.) Five minutes is for a
# genuinely slow host; a real fault should roll back quickly, not after a quarter of an hour.
export BCI_DEPLOY_VERIFY_TIMEOUT_MS=${BCI_DEPLOY_VERIFY_TIMEOUT_MS:-300000}
if ! bci apply "$bundle"; then
  echo
  echo "The release was not committed. Diagnose on the server with:"
  echo "  /opt/boundry-ci/bin/bci-deploy --image $tag status"
  echo "  journalctl -u boundry-ci-worker -n 100"
  exit 1
fi

step "Enabling worker and backups on boot"
systemctl enable boundry-ci-worker
systemctl enable --now boundry-ci-backup.timer

if [ "$ingress" = 1 ]; then
  step "Caddy route for $PUBLIC_HOST"
  cf=/etc/caddy/Caddyfile; site=/etc/caddy/boundry-ci.caddy
  keep=$(mktemp -d)
  cp -p "$cf" "$keep/Caddyfile"
  [ ! -e "$site" ] || cp -p "$site" "$keep/site"
  sed "s/^ci\.example\.test {/$PUBLIC_HOST {/" boundry-ci.caddy > "$site"
  chmod 0644 "$site"
  grep -qxF "import $site" "$cf" || printf '\nimport %s\n' "$site" >> "$cf"
  if caddy validate --config "$cf" --adapter caddyfile && systemctl reload caddy; then
    rm -rf "$keep"
  else
    cp -p "$keep/Caddyfile" "$cf"
    if [ -e "$keep/site" ]; then cp -p "$keep/site" "$site"; else rm -f "$site"; fi
    rm -rf "$keep"
    die "Caddy rejected the new config; both files were restored. Boundry CI itself is deployed."
  fi
  echo "webhook URL: https://$PUBLIC_HOST/webhooks/github"
fi

step "Done: $id is live"
