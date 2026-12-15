#!/usr/bin/env bash
# One-time release from the office mapping fix. Only the app is recreated.
set -Eeuo pipefail
umask 077
repo=/srv/metrotech/erf
baseline=fc9c4608682037d920c8053668e843dd04b08694
feature=cafb16a0dc2afad053a78f3e917c304ebf6e5944
release=${1:?Supply a pinned release SHA}
compose_project=erf
default_image=erf-app
app=metrotech-erf-app
db=metrotech-erf-db
stop(){ echo "STOP: $*" >&2; exit 1; }
[[ $(hostname -s) = metrotech && $(id -un) = deploy ]] || stop 'Use deploy@metrotech.'
cd "$repo"
exec 9>"$HOME/.ems-cash-release.lock"
flock -n 9 || stop 'Another EMS deployment is running.'
[[ $(git branch --show-current) = production-erf ]] || stop 'Unexpected local branch.'
[[ $(git rev-parse HEAD) = "$baseline" ]] || stop "Expected $baseline, found $(git rev-parse HEAD)"
git diff --quiet && git diff --cached --quiet || stop 'Tracked files changed.'
[[ "$release" =~ ^[0-9a-f]{40}$ && $(git rev-parse "$release^") = "$feature" ]] || stop 'Wrong release.'
[[ $(git diff --name-only "$feature" "$release") = scripts/release-cash/deploy-payments.sh ]] || stop 'Unexpected release changes.'
git diff --quiet "$baseline" "$release" -- package.json package-lock.json Dockerfile docker-compose.prod.yml || stop 'Dependencies or Compose changed.'
[[ $(docker inspect -f '{{.State.Running}}' "$app") = true && $(docker inspect -f '{{.State.Health.Status}}' "$db") = healthy ]] || stop 'App or DB not healthy.'
for file in src/db.js src/server.js src/cash-sheet-sync.js public/ems.js package.json; do
  expected=$(git show "$baseline:$file" | sha256sum | cut -d' ' -f1)
  actual=$(docker exec "$app" sha256sum "/app/$file" | cut -d' ' -f1)
  [[ $expected = "$actual" ]] || stop "Live $file differs from baseline."
done
run=$(mktemp -d "$HOME/ems-payments-release.XXXXXX")
echo "Private release directory: $run"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
rollback_image="erf-app:before-payments-$stamp"
candidate_image="erf-app:payments-$stamp"
old_image=$(docker inspect -f '{{.Image}}' "$app")
db_image=$(docker inspect -f '{{.Image}}' "$db")
docker image tag "$old_image" "$rollback_image"
docker inspect "$app" > "$run/app-before.json"
docker inspect "$db" > "$run/db-before.json"
mkdir "$run/context" "$run/pdfs" "$run/signatures"
git archive "$release" public src sql scripts | tar -x -C "$run/context"
cp -a "$run/context/scripts/release-cash" "$run/tooling"
source "$run/tooling/cutover-common.sh"
cat > "$run/context/Dockerfile" <<BUILD
FROM $rollback_image
WORKDIR /app
COPY public/ ./public/
COPY src/ ./src/
COPY sql/ ./sql/
COPY scripts/ ./scripts/
BUILD
docker build --network none -t "$candidate_image" "$run/context"
new_image=$(docker image inspect -f '{{.Id}}' "$candidate_image")
docker run --rm --network none --entrypoint node "$candidate_image" --input-type=module -e '
  await import("./src/payment-proof.js");await import("./src/db.js");
  await import("./src/drafts.js");await import("./src/documents.js");'
docker run --rm --network none -v "$run:/release" --entrypoint node "$candidate_image" \
  scripts/release-cash/cutover-check.js prepare "$new_image" "$(id -u):$(id -g)"
for variant in candidate rollback; do
  dc "$variant" config --format json > "$run/$variant.resolved.json"
  helper config "/release/$variant.resolved.json"
done
google_override="$repo/docker-compose.google-backup.json"
if [[ -f $google_override ]]; then
  cp -p "$google_override" "$run/google-override-before.json"
  python3 - "$google_override" "$new_image" "$run/google-next.json" <<'PY'
import json,sys
from pathlib import Path
data=json.loads(Path(sys.argv[1]).read_text())
data['services']['app']['image']=sys.argv[2]
Path(sys.argv[3]).write_text(json.dumps(data,indent=2)+'\n')
PY
fi
sql="$run/context/sql/migrations/021-request-payments.sql"
psql_in(){
  docker exec -i -e "PGOPTIONS=-c lock_timeout=5s -c statement_timeout=120s" "$1" sh -c \
    'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atq'
}
[[ $(psql_in "$db" <<'SQL'
SELECT to_regclass('public.request_payments') IS NULL
 AND to_regclass('public.erf_payment_destinations') IS NULL
 AND to_regclass('public.cash_entries') IS NOT NULL
 AND pg_try_advisory_lock(77123022);
SQL
) = t ]] || stop 'Check for an existing payment migration or active Sheets backup.'
health
clone="ems-payment-check-$stamp-$$"
net="$clone-net"
frozen=false
replacing=false
net_created=false
clone_created=false
resume_previous(){
  if $replacing; then
    if docker inspect "$app" >/dev/null 2>&1; then disconnect_proxy; fi
    dc rollback up --no-start --no-deps --no-build --pull never --force-recreate app
    disconnect_proxy
    docker inspect "$app" > "$run/app-restored.json"
    helper container /release/app-restored.json "$old_image"
  fi
  docker start "$app" >/dev/null
  health
  docker image tag "$old_image" "$default_image"
  if [[ -f "$run/google-override-before.json" ]]; then
    cp -p "$run/google-override-before.json" "$google_override"
  fi
  if [[ $(git rev-parse HEAD) = "$release" ]]; then git reset --keep "$baseline"; fi
  connect_proxy
  echo 'PREVIOUS_APP_RESUMED: any new empty tables retained. No production database restore.'
}
cleanup(){
  local code=$?
  trap - EXIT INT TERM
  set +e
  if ((code != 0)); then
    echo "DEPLOY_STOPPED: retain $run"
    if $frozen; then
      (set -e; resume_previous)
      if (( $? != 0 )); then echo 'ROLLBACK_NEEDS_REVIEW: do not retry blindly.'; fi
    fi
  fi
  if $clone_created; then docker rm -fv "$clone" >/dev/null || echo "Check test container $clone"; fi
  if $net_created; then docker network rm "$net" >/dev/null || echo "Check test network $net"; fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
docker network create --internal "$net" >/dev/null
net_created=true
docker run -d --name "$clone" --network "$net" --network-alias db --memory 512m --cpus 1 \
  --env-file "$run/db.env" "$db_image" >/dev/null
clone_created=true
ready=false
for attempt in {1..60}; do
  if docker exec "$clone" sh -c 'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null; then
    ready=true; break
  fi
  sleep 1
done
$ready || stop 'Restore sandbox unavailable.'
[[ $(docker inspect -f '{{.Image}}' "$app") = "$old_image" ]] || stop 'App changed during build.'
[[ $(psql_in "$db" <<< 'select pg_try_advisory_lock(77123022);') = t ]] || stop 'Cash backup running; retry after it finishes.'
echo 'Maintenance starting. Pausing EMS only.'
frozen=true
disconnect_proxy
docker stop --time 45 "$app" >/dev/null
helper capture-all /release/before.json
document_helper files /release/files-before.json
docker exec "$db" sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$run/production.dump"
test -s "$run/production.dump"
sha256sum "$run/production.dump" > "$run/production.dump.sha256"
docker cp "$app:/data/pdfs/." "$run/pdfs/"
docker cp "$app:/data/signatures/." "$run/signatures/"
document_helper check-backup-files /release/files-before.json
docker exec -i "$clone" sh -c 'exec pg_restore --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$run/production.dump"
psql_in "$clone" < "$sql"
# Compare every old table except transient sessions. Only two empty tables may appear.
docker run --rm --network "$net" --env-file "$run/runtime.env" -e POSTGRES_HOST=db -e POSTGRES_PORT=5432 \
  -v "$run:/release" --entrypoint node "$candidate_image" --input-type=module -e '
    import {readFile,writeFile} from "node:fs/promises";
    import assert from "node:assert/strict";
    import {createHash} from "node:crypto";
    import {pool,getRequestDetail} from "./src/db.js";
    const expected=JSON.parse(await readFile("/release/before.json","utf8"));
    for(const key of ["erf_payment_destinations","request_payments"]){
      assert(!expected[key]);expected[key]={count:"0",digest:createHash("md5").update("[]").digest("hex")};
    }
    await writeFile("/release/expected.json",JSON.stringify(expected),{mode:0o600});
    try{
      const records=await pool.query("select distinct on (form_type,status) id,status from requests order by form_type,status,updated_at desc");
      for(const row of records.rows){
        const {request}=await getRequestDetail(row.id);
        assert.equal(request.payment_status,row.status==="APPROVED"?"UNVERIFIED":null);
      }
    }finally{await pool.end()}'
docker run --rm --network "$net" --env-file "$run/runtime.env" -e POSTGRES_HOST=db -e POSTGRES_PORT=5432 \
  -v "$run:/release:ro" --entrypoint node "$candidate_image" scripts/release-cash/cutover-check.js check-all /release/expected.json
echo 'BACKUP_RESTORE_AND_PAYMENT_MIGRATION_VERIFIED'
helper check-all /release/before.json
psql_in "$db" < "$sql"
helper check-all /release/expected.json
echo 'PAYMENT_MIGRATION_OK'
replacing=true
dc candidate up --no-start --no-deps --no-build --pull never --force-recreate app
disconnect_proxy
docker inspect "$app" > "$run/app-created.json"
helper container /release/app-created.json "$new_image"
docker start "$app" >/dev/null
health
docker inspect "$db" > "$run/db-after.json"
helper database-container /release/db-after.json
helper check-all /release/expected.json
document_helper check-files /release/files-before.json
git merge --ff-only "$release"
docker image tag "$new_image" "$default_image"
if [[ -f "$run/google-next.json" ]]; then
  cp "$run/google-next.json" "$google_override.next-$stamp"
  mv "$google_override.next-$stamp" "$google_override"
fi
connect_proxy
frozen=false
cat "$run/health.json"
printf '\nEMS_PAYMENTS_LIVE_OK\nCommit: %s\nBackup: %s\nPrevious image: %s\n' "$release" "$run" "$rollback_image"
echo 'Do not roll back after new payments without reconciling transactions first.'

