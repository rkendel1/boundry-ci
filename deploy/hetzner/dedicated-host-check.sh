#!/usr/bin/env bash
# Is this machine a dedicated CI host? Exit 0 only if it is. Read-only: changes nothing.
#
# Boundry CI runs untrusted repository code (pull requests). It must never be installed on a host that also serves
# production. This check is what makes deploy-remote.sh refuse such a host; ci-preflight.sh runs it to report.
#
# A host is dedicated when ALL of these hold:
#   1. The operator declared it, when provisioning it for CI only:  install -D -m 0644 /dev/null /etc/boundry-ci/dedicated-ci-host
#   2. No container runs on it except Boundry CI's own (label com.boundry.owner=boundry-ci). A production service in a
#      container is the signature of a shared host, whatever the marker says.
#   3. None of the platform's production state directories exists (BCI_PRODUCTION_PATHS).
#   4. None of its addresses is listed in BCI_PRODUCTION_ADDRESSES (space-separated; set from the gitignored deploy.env).
#
# Overridable for tests: BCI_DEDICATED_MARKER, BCI_PRODUCTION_PATHS, BCI_DOCKER, BCI_HOST_ADDRESSES.
set -u
marker=${BCI_DEDICATED_MARKER:-/etc/boundry-ci/dedicated-ci-host}
paths=${BCI_PRODUCTION_PATHS:-/var/lib/appboundry /opt/boundry/platform}
docker_cmd=${BCI_DOCKER:-docker}
addresses=${BCI_HOST_ADDRESSES:-$(hostname -I 2>/dev/null || true)}
denied=${BCI_PRODUCTION_ADDRESSES:-}

fail=0
no() { echo "NOT DEDICATED: $*"; fail=1; }

[ -f "$marker" ] || no "$marker is absent (the operator has not declared this host CI-only)"

if command -v "$docker_cmd" >/dev/null 2>&1; then
  if ! others=$("$docker_cmd" ps --format '{{.Names}} {{.Label "com.boundry.owner"}}' 2>&1); then
    no "cannot list running containers ($others)"
  else
    others=$(printf '%s\n' "$others" | awk 'NF && $2 != "boundry-ci" { print $1 }')
    [ -z "$others" ] || no "containers not owned by Boundry CI are running: $(echo "$others" | tr '\n' ' ')"
  fi
fi

for p in $paths; do
  [ ! -e "$p" ] || no "production state directory $p exists"
done

for a in $addresses; do
  for d in $denied; do
    [ "$a" != "$d" ] || no "address $a is listed as a production address"
  done
done

[ "$fail" = 0 ] && echo "dedicated CI host: yes"
exit "$fail"
