#!/usr/bin/env bash
# main에 CI를 통과한 새 커밋이 있으면 서버의 finder를 그 버전으로 바꾼다(DEPLOY.md의 "자동 배포").
# 서버가 공개 저장소에서 직접 받아 오므로 GitHub에 서버 키를 맡기지 않는다.
# systemd 타이머(finder-deploy.timer)가 몇 분마다 root로 실행한다.
set -euo pipefail

DIR=${FINDER_DIR:-/root/finder}
REPO=${FINDER_REPO:-sogwon/finder}
STATE=${STATE_DIRECTORY:-/var/lib/finder-deploy}
HEALTH_TRIES=${HEALTH_TRIES:-30}

log() { echo "finder-deploy: $*"; }

mkdir -p "$STATE"
exec 9>"$STATE/lock"
flock -n 9 || { log "다른 배포가 진행 중입니다"; exit 0; }
cd "$DIR"

if [ "$(git symbolic-ref --short -q HEAD || true)" != main ] || [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  log "main 브랜치가 아니거나 서버에서 고친 파일이 있어 배포하지 않습니다. git status를 확인하세요"
  exit 1
fi

git fetch -q origin main || { log "GitHub에서 받아 오지 못했습니다. 다음에 다시 확인합니다"; exit 0; }
target=$(git rev-parse FETCH_HEAD)
# 되돌릴 커밋. 지난 배포가 도중에 끊겼으면 in-progress에 적힌 커밋(되돌릴 이미지와 짝)을 그대로 쓴다.
current=$(cat "$STATE/in-progress" 2>/dev/null || git rev-parse HEAD)
[ "$target" != "$current" ] || [ -e "$STATE/in-progress" ] || exit 0
# 한 번 실패한 커밋은 다시 시도하지 않는다. 다시 해 보려면 failed 파일을 지운다.
[ "$target" != "$(cat "$STATE/failed" 2>/dev/null || true)" ] || exit 0
git merge-base --is-ancestor HEAD "$target" || { log "main의 이력이 바뀌어 배포하지 않습니다"; exit 1; }

# main에 push되어 실행된 ci 워크플로가 성공한 커밋만 배포한다(풀 리퀘스트의 실행은 인정하지 않는다).
url="https://api.github.com/repos/$REPO/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$target"
runs=$(curl -fsS --max-time 20 "$url") || { log "CI 결과를 읽지 못했습니다. 다음에 다시 확인합니다"; exit 0; }
passed=$(python3 -c '
import json, sys
runs = [r for r in json.load(sys.stdin)["workflow_runs"] if r["head_sha"] == sys.argv[1]]
print("yes" if runs and runs[0]["conclusion"] == "success" else "no")' "$target" <<<"$runs") || passed=no
[ "$passed" = yes ] || { log "${target:0:7}: CI가 아직 통과하지 않았습니다"; exit 0; }

container=$(docker compose ps -q finder)
[ -n "$container" ] || { log "실행 중인 finder가 없어 배포하지 않습니다"; exit 1; }
image=$(docker inspect -f '{{.Config.Image}}' "$container")
rollback="${image%%:*}:rollback"
# 끊긴 배포를 이어서 할 때는 되돌릴 이미지가 이미 표시되어 있으므로 덮어쓰지 않는다.
if [ ! -e "$STATE/in-progress" ]; then
  docker tag "$(docker inspect -f '{{.Image}}' "$container")" "$rollback"
  echo "$current" > "$STATE/in-progress"
fi

healthy() {
  local i
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    docker compose exec -T finder wget -q -T 5 -O /dev/null http://127.0.0.1:3000/ 2>/dev/null && return 0
    sleep "${HEALTH_WAIT:-2}"
  done
  return 1
}

log "${current:0:7} → ${target:0:7} 배포를 시작합니다"
if git merge -q --ff-only "$target" && docker compose build -q finder && docker compose up -d && healthy; then
  rm -f "$STATE/in-progress" "$STATE/failed"
  log "${target:0:7} 배포를 마쳤습니다"
  exit 0
fi

log "${target:0:7} 배포에 실패해 ${current:0:7}(으)로 되돌립니다"
if git reset -q --hard "$current" && docker tag "$rollback" "$image" && docker compose up -d --no-build && healthy; then
  rm -f "$STATE/in-progress"
  log "되돌렸습니다. 새 커밋이 올라오면 다시 배포합니다"
else
  log "되돌리지 못했습니다. 서버에서 docker compose ps와 docker compose logs finder를 확인하세요"
fi
echo "$target" > "$STATE/failed"
exit 1
