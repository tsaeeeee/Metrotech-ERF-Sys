#!/usr/bin/env bash
# Dashboard card order only. Build from the live image and preserve production mounts.
set -Eeuo pipefail
umask 077
repo=/srv/metrotech/erf
baseline=8e4438cede78030dcacc25e007a6988001edf6ce
feature=58860bebbc74305d6e53b5ec439757084b3fbff0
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
[[ $(git diff --name-only "$feature" "$release") = scripts/release-cash/deploy-dashboard.sh ]] || stop 'Unexpected release changes.'
[[ $(git diff --name-only "$baseline" "$feature") = public/app.js ]] || stop 'Unexpected application changes.'
[[ $(docker inspect -f '{{.State.Running}}' "$app") = true && $(docker inspect -f '{{.State.Health.Status}}' "$db") = healthy ]] || stop 'App or DB not healthy.'
file=public/app.js
expected=$(git show "$baseline:$file" | sha256sum | cut -d' ' -f1)
actual=$(docker exec "$app" sha256sum "/app/$file" | cut -d' ' -f1)
[[ $expected = "$actual" ]] || stop "Live $file differs from baseline."
run=$(mktemp -d "$HOME/ems-dashboard-release.XXXXXX")
echo "Private release directory: $run"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
rollback_image="erf-app:before-dashboard-$stamp"
candidate_image="erf-app:dashboard-$stamp"
old_image=$(docker inspect -f '{{.Image}}' "$app")
docker image tag "$old_image" "$rollback_image"
docker inspect "$app" > "$run/app-before.json"
docker inspect "$db" > "$run/db-before.json"
mkdir "$run/context"
git archive "$release" scripts/release-cash | tar -x -C "$run"
mv "$run/scripts/release-cash" "$run/tooling"
git show "$feature:public/app.js" > "$run/context/app.js"
source "$run/tooling/cutover-common.sh"
cat > "$run/context/Dockerfile" <<BUILD
FROM $rollback_image
WORKDIR /app
COPY --chmod=0644 app.js ./public/app.js
BUILD
docker build --network none -t "$candidate_image" "$run/context"
new_image=$(docker image inspect -f '{{.Id}}' "$candidate_image")
docker run --rm --network none --entrypoint node "$candidate_image" --check /app/public/app.js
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
health
[[ $(docker inspect -f '{{.Image}}' "$app") = "$old_image" ]] || stop 'App changed during build.'
frozen=false
resume_previous(){
  if docker inspect "$app" >/dev/null 2>&1; then disconnect_proxy; fi
  dc rollback up --no-start --no-deps --no-build --pull never --force-recreate app
  disconnect_proxy
  docker inspect "$app" > "$run/app-restored.json"
  helper container /release/app-restored.json "$old_image"
  docker start "$app" >/dev/null
  health
  docker image tag "$old_image" "$default_image"
  if [[ -f "$run/google-override-before.json" ]]; then
    cp -p "$run/google-override-before.json" "$google_override"
  fi
  if [[ $(git rev-parse HEAD) = "$release" ]]; then git reset --keep "$baseline"; fi
  connect_proxy
  echo 'PREVIOUS_APP_RESUMED'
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
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
echo 'Replacing EMS app only.'
frozen=true
dc candidate up --no-start --no-deps --no-build --pull never --force-recreate app
disconnect_proxy
docker inspect "$app" > "$run/app-created.json"
helper container /release/app-created.json "$new_image"
docker start "$app" >/dev/null
health
docker inspect "$db" > "$run/db-after.json"
helper database-container /release/db-after.json
expected=$(sha256sum "$run/context/app.js" | cut -d' ' -f1)
actual=$(docker exec "$app" sha256sum /app/public/app.js | cut -d' ' -f1)
[[ $expected = "$actual" ]] || stop 'Dashboard hash mismatch.'
git merge --ff-only "$release"
docker image tag "$new_image" "$default_image"
if [[ -f "$run/google-next.json" ]]; then
  cp "$run/google-next.json" "$google_override.next-$stamp"
  mv "$google_override.next-$stamp" "$google_override"
fi
connect_proxy
frozen=false
cat "$run/health.json"
printf '\nEMS_DASHBOARD_LIVE_OK\nCommit: %s\nDeployment files: %s\nPrevious image: %s\n' "$release" "$run" "$rollback_image"
