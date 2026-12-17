#!/usr/bin/env bash
# Run a repository's .boundry/ci.yaml at an exact commit on this machine, with the real components:
# feltdb-server (state), `boundry-ci control` (git source adapter), N `boundry-ci worker`s and the container
# executor. Dispatched by an operator (POST /v1/dispatch); nothing is reported to GitHub.
# Usage: tools/local-run.sh <owner/repo> <sha> <branch> [capabilities] [workers]
# Env: FELTDB_SERVER_BIN, optional BCI_EGRESS_CA_FILE, GIT_URL_TEMPLATE (default https://github.com/{repo}.git).
# Leaves run.json, jobs.json, attempt logs and evidence.json in $WORK.
set -euo pipefail
repo=$1; sha=$2; branch=$3; caps=${4:-linux-small,linux-build}; nworkers=${5:-1}
here=$(cd "$(dirname "$0")/.." && pwd)
WORK=${WORK:-$(mktemp -d /tmp/bci-run-XXXX)}
port_db=${PORT_DB:-7721}; port_cp=${PORT_CP:-21031}
mkdir -p "$WORK/secrets" "$WORK/repo-secrets" "$WORK/work"
chmod 700 "$WORK/secrets" "$WORK/repo-secrets"
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; [ -f "$WORK/feltdb/pid" ] && kill "$(cat "$WORK/feltdb/pid")" 2>/dev/null || true; }
trap cleanup EXIT

"$here/tools/feltdb-dev.sh" "$WORK/feltdb" "$port_db" >/dev/null
install -m 600 "$WORK/feltdb/token" "$WORK/secrets/feltdb-token"
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$WORK/secrets/webhook"; chmod 600 "$WORK/secrets/webhook"
op=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
printf '%s operator\n' "$(printf %s "$op" | sha256sum | cut -d' ' -f1)" > "$WORK/secrets/operators"; chmod 600 "$WORK/secrets/operators"

export BCI_FELTDB_URL=http://127.0.0.1:$port_db BCI_FELTDB_TOKEN_FILE=$WORK/secrets/feltdb-token
export BCI_WEBHOOK_SECRET_FILE=$WORK/secrets/webhook BCI_OPERATOR_TOKENS_FILE=$WORK/secrets/operators
export BCI_SECRETS_DIR=$WORK/repo-secrets BCI_DATA_DIR=$WORK/data BCI_LISTEN=127.0.0.1:$port_cp BCI_CAS_MIN_FREE_BYTES=0
default_tpl='https://github.com/{repo}.git'
export BCI_LEASE_MS=${BCI_LEASE_MS:-30000} BCI_SCM=git BCI_GIT_URL_TEMPLATE=${GIT_URL_TEMPLATE:-$default_tpl}

node "$here/bin/boundry-ci.ts" control > "$WORK/control.log" 2>&1 & pids+=($!)
for _ in $(seq 1 100); do curl -sf "http://127.0.0.1:$port_cp/readyz" >/dev/null && break; sleep 0.1; done
for i in $(seq 1 "$nworkers"); do
  mkdir -p "$WORK/work/$i"
  node "$here/bin/boundry-ci.ts" admin create-worker "local-$i" ${caps//,/ } > "$WORK/secrets/worker-$i"; chmod 600 "$WORK/secrets/worker-$i"
  BCI_CONTROL_URL=http://127.0.0.1:$port_cp BCI_WORKER_TOKEN_FILE=$WORK/secrets/worker-$i BCI_WORK_ROOT=$WORK/work/$i \
    BCI_CAPABILITIES=$caps node "$here/bin/boundry-ci.ts" worker > "$WORK/worker-$i.log" 2>&1 & pids+=($!)
done

t0=$(date +%s)
resp=$(curl -sS -XPOST "http://127.0.0.1:$port_cp/v1/dispatch" -H "authorization: Bearer $op" -H 'content-type: application/json' \
  --data "{\"repository\":\"$repo\",\"branch\":\"$branch\",\"sha\":\"$sha\",\"requestId\":\"local-$sha\"}")
echo "intake: $resp"
case $resp in *'"error"'*) exit 1;; esac
run=$(printf %s "$resp" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);console.log(r.runId??(r.runIds||[])[0])})')
while :; do
  st=$(curl -sf -H "authorization: Bearer $op" "http://127.0.0.1:$port_cp/v1/runs/$run" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).state))')
  [ "$st" != "running" ] && [ "$st" != "queued" ] && break; sleep 5
done
t1=$(date +%s)
curl -sf -H "authorization: Bearer $op" "http://127.0.0.1:$port_cp/v1/runs/$run" > "$WORK/run.json"
curl -sf -H "authorization: Bearer $op" "http://127.0.0.1:$port_cp/v1/runs/$run/jobs" > "$WORK/jobs.json"
for a in $(node -e 'for (const j of JSON.parse(require("fs").readFileSync(process.argv[1]))) if (j.attemptId) console.log(j.attemptId)' "$WORK/jobs.json"); do
  curl -sf -H "authorization: Bearer $op" "http://127.0.0.1:$port_cp/v1/attempts/$a/log" > "$WORK/log-$a.txt" || true
done
node -e '
const fs=require("fs"); const [w,wall,caps,n]=process.argv.slice(1);
const run=JSON.parse(fs.readFileSync(w+"/run.json")); const jobs=JSON.parse(fs.readFileSync(w+"/jobs.json"));
console.log(JSON.stringify({executedOn:{host:require("os").hostname(),cpus:require("os").cpus().length,memGb:Math.round(require("os").totalmem()/1e9),workers:+n,capabilities:caps},
 run:{id:run.id,state:run.state,repository:run.repository,sha:run.sha,sourceDigest:run.sourceDigest,planDigest:run.planDigest,wallSeconds:+wall},
 jobs:jobs.map(j=>({key:j.key,state:j.state,attempts:j.attempts,attemptId:j.attemptId,startedAt:j.startedAt,finishedAt:j.finishedAt,reason:j.reason}))},null,2))' "$WORK" "$((t1-t0))" "$caps" "$nworkers" | tee "$WORK/evidence.json"
echo "evidence in $WORK"
