#!/usr/bin/env bash
# Image test: the settings file is encrypted at rest, gone from RAM once read, survives a
# move to another node, and a damaged file or a wrong key never blocks the start or deletes data.
#   bash tests/image-test.sh <image>
set -euo pipefail
export MSYS_NO_PATHCONV=1
IMAGE="${1:?usage: image-test.sh <image>}"
PORT="${PORT:-39021}"
VOL="allmflux-test-$$"
NAME="allmflux-test-$$"
KEY_A=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
KEY_B=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
PW="owner-$(head -c 9 /dev/urandom | od -An -tx1 | tr -d ' \n')"
SECRET="sk-ant-api03-TESTONLY$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fails=0
ok() { echo "  ok   $*"; }
bad() { echo "  FAIL $*"; fails=$((fails + 1)); }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; docker volume rm "$VOL" >/dev/null 2>&1 || true; }
trap cleanup EXIT

vol() { docker run --rm -v "$VOL":/s alpine:3.20 sh -c "$1"; }
start() { # start <key> [previous key]
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" -p "$PORT":3001 -v "$VOL":/app/server/storage \
    -e ANYTHINGLLM_FLUX_KEY="$1" ${2:+-e ANYTHINGLLM_FLUX_KEY_PREVIOUS="$2"} \
    -e AUTH_TOKEN="$PW" -e JWT_SECRET=0123456789abcdef0123456789abcdef \
    -e SIG_KEY=0123456789abcdef0123456789abcdef -e SIG_SALT=fedcba9876543210fedcba9876543210 \
    "$IMAGE" >/dev/null
  for _ in $(seq 1 90); do
    docker logs "$NAME" 2>&1 | grep -q 'plain settings removed from RAM' && return 0
    [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" = true ] || return 1
    sleep 2
  done
  return 1
}
token() { curl -s -X POST "http://localhost:$PORT/api/request-token" -H 'Content-Type: application/json' -d "{\"password\":\"$PW\"}" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).token||'')}catch{console.log('')}})"; }
provider() { curl -s "http://localhost:$PORT/api/setup-complete" -H "Authorization: Bearer $1" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const r=JSON.parse(s).results;console.log((r.LLMProvider||'none')+' '+(r.AnthropicApiKey?'key':'nokey'))}catch{console.log('?')}})"; }
plain_in_ram() { docker exec "$NAME" sh -c 'test -e /dev/shm/anythingllm-flux/.env && echo yes || echo no'; }

echo "== 1. first start"
start "$KEY_A" || { docker logs "$NAME" | tail -20; bad "did not start"; exit 1; }
vol 'test -s /s/.env.enc' && ok "encrypted settings written" || bad "no .env.enc"
vol 'grep -q SERVER_PORT /s/.env.enc' && bad "settings file is readable text" || ok "settings file is not plain text"
[ "$(plain_in_ram)" = no ] && ok "plain copy removed from RAM" || bad "plain copy still in /dev/shm"
SRV=$(docker exec "$NAME" sh -c "pgrep -f 'node /app/server/index.js' | head -1")
docker exec "$NAME" sh -c "tr '\0' '\n' </proc/$SRV/environ | grep -q ANYTHINGLLM_FLUX_KEY" && bad "key visible in AnythingLLM's environment" || ok "key not in AnythingLLM's environment"
docker exec "$NAME" sh -c "grep -E '^Max core file size +0 ' /proc/$SRV/limits" >/dev/null && ok "core dumps off" || bad "core dumps not off"

echo "== 2. owner sets a model key in the UI"
T=$(token)
[ -n "$T" ] && ok "owner logs in" || bad "owner login"
[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:$PORT/api/system/update-env" -H 'Content-Type: application/json' -d '{"OpenAiKey":"x"}')" = 401 ] && ok "stranger refused" || bad "stranger not refused"
curl -s -X POST "http://localhost:$PORT/api/system/update-env" -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d "{\"LLMProvider\":\"anthropic\",\"AnthropicApiKey\":\"$SECRET\",\"AnthropicModelPref\":\"claude-sonnet-5-5\"}" >/dev/null
sleep 4
docker logs "$NAME" 2>&1 | grep -q 'settings changed: encrypted' && ok "change encrypted" || bad "change not encrypted"
vol "grep -rqs '$SECRET' /s" && bad "model key found in plain text in the volume" || ok "model key nowhere in plain text in the volume"
[ "$(plain_in_ram)" = no ] && ok "plain copy removed again" || bad "plain copy left in RAM after the change"
vol 'cmp -s /s/.env.enc /s/.env.enc.bak' && ok "backup copy identical" || bad "backup copy missing or different"
docker logs "$NAME" 2>&1 | grep -q "$SECRET" && bad "model key in the logs" || ok "model key not in the logs"

echo "== 3. moved to another node (new container, same volume and spec)"
start "$KEY_A" || bad "did not start after the move"
[ "$(provider "$(token)")" = "anthropic key" ] && ok "settings and model key survived" || bad "settings lost: $(provider "$(token)")"

echo "== 4. main copy damaged: the backup copy has the same, latest settings"
docker rm -f "$NAME" >/dev/null
vol 'printf "AFLX1.garbage" > /s/.env.enc'
start "$KEY_A" && ok "started" || bad "blocked by a damaged file"
docker logs "$NAME" 2>&1 | grep -q 'the backup copy' && ok "opened the backup copy" || bad "did not use the backup copy"
[ "$(provider "$(token)")" = "anthropic key" ] && ok "no change lost" || bad "latest change lost: $(provider "$(token)")"

echo "== 5. wrong key: starts fresh, keeps the old files"
docker rm -f "$NAME" >/dev/null
BEFORE=$(vol 'sha256sum /s/.env.enc | cut -c1-64')
[ -n "$BEFORE" ] || bad "no settings file before the wrong-key start"
start "$KEY_B" && ok "started (not blocked)" || bad "blocked by a wrong key"
vol "ls -a /s | grep -q '.env.enc.unreadable-'" && ok "unreadable settings set aside" || bad "unreadable settings not kept"
KEPT=$(vol 'for f in /s/.env.enc.unreadable-*; do sha256sum "$f"; done | cut -c1-64 | head -1')
[ "$KEPT" = "$BEFORE" ] && ok "set-aside copy is byte-identical" || bad "set-aside copy differs"

echo "== 6. key rotation: back to key A's files under a new key"
docker rm -f "$NAME" >/dev/null
vol 'cd /s && rm -f .env.enc .env.enc.bak && for f in .env.enc.unreadable-*; do case "$f" in *bak*) mv "$f" .env.enc.bak ;; *) mv "$f" .env.enc ;; esac; done'
start "$KEY_B" "$KEY_A" && ok "started with new key + previous key" || bad "rotation start"
docker rm -f "$NAME" >/dev/null
start "$KEY_B" || bad "start with only the new key"
[ "$(provider "$(token)")" = "anthropic key" ] && ok "settings readable with the new key alone" || bad "rotation lost settings"

echo
[ "$fails" -eq 0 ] && echo "PASS" || { echo "FAIL ($fails)"; exit 1; }
