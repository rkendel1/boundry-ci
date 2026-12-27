#!/usr/bin/env bash
# Deploy the committed HEAD of this repository to the Hetzner host, including first-time host setup.
#
#   npm run deploy:hetzner -- --check     read-only: report what is there and what is missing
#   npm run deploy:hetzner                set up (if needed), build, ship, apply, verify
#   npm run deploy:hetzner -- --ingress   ...and also add the Caddy route for PUBLIC_HOST
#   npm run deploy:hetzner -- --yes       do not ask for confirmation
#
# Settings come from deploy/hetzner/deploy.env (see deploy.env.example). HOST is the only one that is required.
# The host side is deploy-remote.sh; the install itself is `bci-deploy apply`, which verifies and rolls back.
# Runs on macOS's bash 3.2.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }
step() { printf '\n==> %s\n' "$*"; }

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
cd "$repo"

check=0; yes=0; ingress=0
for a in "$@"; do
  case "$a" in
    --check) check=1 ;;
    --yes) yes=1 ;;
    --ingress) ingress=1 ;;
    *) die "unknown option '$a' (--check, --yes, --ingress)" ;;
  esac
done

HOST=""
GITHUB_APP_ID=""
GITHUB_INSTALLATIONS=""
GITHUB_APP_KEY_FILE=""
GITHUB_WEBHOOK_SECRET=""
PUBLIC_HOST=""
AUTHBOUNDRY_URL=""
AUTHBOUNDRY_APPLICATION=""
AUTHBOUNDRY_CHECK_CREDENTIAL_FILE=""
# Space-separated addresses of production hosts. The deploy refuses a host that has any of them.
PRODUCTION_ADDRESSES=""
# shellcheck disable=SC2034  # read indirectly when writing vars
FELTDB_IMAGE=""
# shellcheck disable=SC2034  # read indirectly when writing vars
FELTDB_CONTAINER=boundry-feltdb-control
# shellcheck disable=SC2034  # read indirectly when writing vars
CANARY_IMAGE=mirror.gcr.io/library/node@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
if [ -f "$here/deploy.env" ]; then
  # shellcheck disable=SC1091
  . "$here/deploy.env"
fi
[ -n "$HOST" ] || die "HOST is empty: set it in deploy/hetzner/deploy.env (see deploy.env.example)"

if [ -n "$GITHUB_APP_ID$GITHUB_INSTALLATIONS$GITHUB_APP_KEY_FILE$GITHUB_WEBHOOK_SECRET" ]; then
  for v in GITHUB_APP_ID GITHUB_INSTALLATIONS GITHUB_APP_KEY_FILE GITHUB_WEBHOOK_SECRET; do
    [ -n "${!v}" ] || die "$v is empty: set all four GITHUB_* values, or none of them"
  done
  [ -r "$GITHUB_APP_KEY_FILE" ] || die "cannot read GITHUB_APP_KEY_FILE ($GITHUB_APP_KEY_FILE)"
fi
if [ -n "$AUTHBOUNDRY_URL$AUTHBOUNDRY_APPLICATION$AUTHBOUNDRY_CHECK_CREDENTIAL_FILE" ]; then
  for v in AUTHBOUNDRY_URL AUTHBOUNDRY_APPLICATION AUTHBOUNDRY_CHECK_CREDENTIAL_FILE; do
    [ -n "${!v}" ] || die "$v is empty: set all three AUTHBOUNDRY_* values, or none of them"
  done
  [ -r "$AUTHBOUNDRY_CHECK_CREDENTIAL_FILE" ] || die "cannot read AUTHBOUNDRY_CHECK_CREDENTIAL_FILE ($AUTHBOUNDRY_CHECK_CREDENTIAL_FILE)"
  [[ "$AUTHBOUNDRY_URL" == https://* ]] || die "AUTHBOUNDRY_URL must be https"
fi
if [ "$ingress" = 1 ]; then
  [ -n "$PUBLIC_HOST" ] || die "--ingress needs PUBLIC_HOST"
  [ -n "$GITHUB_APP_ID" ] || die "--ingress needs the GitHub App configured first (runbook §9)"
fi
[ -z "$PUBLIC_HOST" ] || [[ "$PUBLIC_HOST" =~ ^[A-Za-z0-9.-]+$ ]] || die "PUBLIC_HOST must be a bare host name"

for c in ssh git docker tar; do command -v "$c" >/dev/null || die "$c is not installed"; done

tmp=$(mktemp -d)
remote_dir=""
# One SSH connection for the whole run.
ssh_opts=(-o ConnectTimeout=10 -o ControlMaster=auto -o "ControlPath=/tmp/bci-ssh-%C" -o ControlPersist=60)
# shellcheck disable=SC2029
r() { ssh "${ssh_opts[@]}" "$HOST" "$@"; }
cleanup() {
  [ -z "$remote_dir" ] || r "rm -rf '$remote_dir'" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

step "Connecting to $HOST"
[ "$(r id -u)" = 0 ] || die "cannot connect to $HOST as root over SSH"
case "$(r uname -m)" in
  x86_64) platform=linux/amd64 ;;
  aarch64|arm64) platform=linux/arm64 ;;
  *) die "unsupported host architecture" ;;
esac
echo "ok ($platform)"

if [ "$check" = 1 ]; then
  step "Host report (read-only)"
  r "BCI_PRODUCTION_ADDRESSES='$PRODUCTION_ADDRESSES' bash -s" < "$here/dedicated-host-check.sh" || true
  r 'bash -s' < "$here/ci-preflight.sh"
  step "Also required"
  r "bash -s -- '$FELTDB_CONTAINER'" <<'EOF'
command -v node >/dev/null && echo "host node: $(node --version)" || echo "host node: MISSING"
docker compose version >/dev/null 2>&1 && echo "docker compose: ok" || echo "docker compose: MISSING"
img=$(docker inspect "$1" --format '{{.Config.Image}}' 2>/dev/null) && echo "FeltDB image: $img" || echo "FeltDB image: container $1 not found (set FELTDB_IMAGE in deploy.env)"
echo "CPUs: $(nproc)"
free -g
EOF
  echo; echo "Nothing was changed."
  exit 0
fi

[ "$platform" = linux/amd64 ] || die "the toolchain images are x86-64 only (deploy/toolchains/)"
docker info >/dev/null 2>&1 || die "Docker is not running on this machine"
rev=$(git rev-parse HEAD)
tag="boundry-ci:$rev"
# The toolchain images pipelines name (.boundry/ci.yaml `image:`), as "<image>=<Dockerfile>". Each image carries a label
# recording the Dockerfile it was built from, so an unchanged one is not shipped again.
toolchains="boundry-toolchain/node-browser:1.63.0=deploy/toolchains/node-browser.Dockerfile
boundry-toolchain/polyglot:1=deploy/toolchains/polyglot.Dockerfile
boundry-toolchain/flowdb:1=deploy/toolchains/flowdb.Dockerfile"
# shellcheck disable=SC2034  # read indirectly when writing vars
TOOLCHAIN_IMAGES=$(printf '%s\n' "$toolchains" | sed 's/=.*//' | tr '\n' ' ')
id="$(date -u +%Y%m%dT%H%M%SZ)-${rev:0:12}"
[ -z "$(git status --porcelain)" ] || echo "NOTE: you have uncommitted changes. They will NOT be deployed; only commit ${rev:0:12} will."

cat <<EOF

About to deploy to $HOST
  commit      ${rev:0:12}  $(git log -1 --format=%s)
  release     $id
  GitHub App  ${GITHUB_APP_ID:-not configured (deploys without GitHub integration)}
  Caddy route $([ "$ingress" = 1 ] && echo "$PUBLIC_HOST (edits /etc/caddy/Caddyfile, reloads Caddy)" || echo "untouched")

On the server this will, where not already done:
  - apt-get install podman uidmap passt fuse-overlayfs
  - create the bci-worker account (subuids, linger)
  - install the boundry-ci systemd units and bci-deploy
  - generate secrets under /etc/boundry-ci
  - load the toolchain images for bci-worker (1-2 GB each, only when changed)
  - start the new release, health-check it, and roll back if the checks fail
  - enable the worker and the hourly backup timer
This must be a dedicated CI host: the server half refuses a host that serves production.
EOF
if [ "$yes" != 1 ]; then
  printf 'Type "deploy" to continue: '
  read -r answer || answer=""
  [ "$answer" = deploy ] || die "aborted, nothing was changed"
fi

step "Control image $tag"
if r "docker image inspect '$tag'" >/dev/null 2>&1; then
  echo "already on the server"
else
  # Build from the committed tree only, so local edits and untracked files cannot leak into the image.
  mkdir "$tmp/src"
  git archive "$rev" | tar -x -C "$tmp/src"
  docker buildx build --platform "$platform" --load --provenance=false --sbom=false \
    --build-arg BCI_REVISION="$rev" -f "$tmp/src/deploy/Dockerfile" -t "$tag" "$tmp/src"
  echo "shipping..."
  docker save "$tag" | gzip | ssh "${ssh_opts[@]}" "$HOST" 'gunzip | docker load'
fi

if [ -n "$FELTDB_IMAGE" ] && ! r "docker image inspect '$FELTDB_IMAGE'" >/dev/null 2>&1; then
  # A dedicated host has no platform FeltDB container to copy the image from: ship it from this machine.
  step "FeltDB image $FELTDB_IMAGE"
  docker image inspect "$FELTDB_IMAGE" >/dev/null 2>&1 || die "FELTDB_IMAGE $FELTDB_IMAGE is neither on the server nor on this machine"
  docker save "$FELTDB_IMAGE" | gzip | ssh "${ssh_opts[@]}" "$HOST" 'gunzip | docker load'
fi

step "Uploading deploy files"
up="$tmp/up"; mkdir "$up"
git archive "$rev" deploy/hetzner | tar -x -C "$up" --strip-components 2
# The host-side half is the one next to this script, so it matches this file even before it is committed.
cp "$here/deploy-remote.sh" "$up/"
identity="$repo/../appboundry/deploy/boundry/image-identity.mjs"
[ ! -f "$identity" ] || cp "$identity" "$up/"
if [ -n "$GITHUB_APP_ID" ]; then
  (umask 077; cp "$GITHUB_APP_KEY_FILE" "$up/github-app.pem"; printf '%s' "$GITHUB_WEBHOOK_SECRET" > "$up/github-webhook")
fi
if [ -n "$AUTHBOUNDRY_URL" ]; then
  (umask 077; cp "$AUTHBOUNDRY_CHECK_CREDENTIAL_FILE" "$up/authboundry-check")
fi
{
  for v in tag rev id ingress PRODUCTION_ADDRESSES GITHUB_APP_ID GITHUB_INSTALLATIONS PUBLIC_HOST AUTHBOUNDRY_URL AUTHBOUNDRY_APPLICATION FELTDB_IMAGE FELTDB_CONTAINER CANARY_IMAGE TOOLCHAIN_IMAGES; do
    printf '%s=%q\n' "$v" "${!v}"
  done
} > "$up/vars"
remote_dir=$(r 'mktemp -d /root/bci-deploy.XXXXXXXX')
[[ "$remote_dir" == /root/bci-deploy.* ]] || { remote_dir=""; die "could not create a temp directory on the server"; }
COPYFILE_DISABLE=1 tar -c -C "$up" . | r "tar -x --no-same-owner --warning=no-unknown-keyword -C '$remote_dir'"

r "bash '$remote_dir/deploy-remote.sh' '$remote_dir' prepare"

worker_podman='cd /home/bci-worker && runuser -u bci-worker -- env HOME=/home/bci-worker XDG_RUNTIME_DIR=/run/user/$(id -u bci-worker) podman'
label=com.boundry.toolchain.source
for t in $toolchains; do
  image=${t%%=*}; file=${t#*=}; hash=$(git rev-parse "$rev:$file")
  step "Toolchain image $image"
  # </dev/null: ssh must not read this script's input.
  if [ "$(r "$worker_podman image inspect --format '{{index .Labels \"$label\"}}' '$image'" 2>/dev/null </dev/null)" = "$hash" ]; then
    echo "already on the server"
    continue
  fi
  rm -rf "$tmp/toolchain"; mkdir "$tmp/toolchain"
  git show "$rev:$file" > "$tmp/toolchain/Dockerfile"
  docker buildx build --platform "$platform" --load --provenance=false --sbom=false \
    --label "$label=$hash" -t "$image" "$tmp/toolchain"
  echo "shipping..."
  docker save "$image" | gzip | r "gunzip | ($worker_podman load)"
done

r "bash '$remote_dir/deploy-remote.sh' '$remote_dir'"
