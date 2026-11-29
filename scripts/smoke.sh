#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BASE="http://127.0.0.1:${SERVER_PORT}"
LOG="$ROOT/host.log"
INTERNAL="${DSH_INTERNAL_PORT:-18787}"

rm -rf "$DSH_HOME" "$DSH_WORKSPACE"
mkdir -p "$DSH_HOME" "$DSH_WORKSPACE"

node index.js >"$LOG" 2>&1 &
HOST_PID=$!
cleanup() {
  kill "$HOST_PID" 2>/dev/null || true
  wait "$HOST_PID" 2>/dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 180); do
  if curl -fsS --max-time 2 "$BASE/__host/healthz" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$HOST_PID" 2>/dev/null; then
    echo "host exited early"
    tail -80 "$LOG"
    exit 1
  fi
  sleep 1
done
curl -fsS "$BASE/__host/healthz" | grep -q '"ok":true'
echo "healthz ok"

for _ in $(seq 1 300); do
  grep -q "launch token captured (ok)" "$LOG" && break
  sleep 1
done

for _ in $(seq 1 60); do
  if [ -s "$DSH_HOME/host-token" ]; then break; fi
  sleep 1
done
TOKEN="$(tr -d '\r\n' < "$DSH_HOME/host-token" 2>/dev/null)"
test -n "$TOKEN"
echo "console token captured from host-token file (len ${#TOKEN})"

# The launch token is never printed; read it from the authenticated console API.
for _ in $(seq 1 60); do
  ENTRY="$(curl -s "$BASE/__host/api/status?token=$TOKEN" | sed -n 's/.*"entryUrl":"\([^"]*\)".*/\1/p')"
  if [ -n "$ENTRY" ] && [ "$ENTRY" != "null" ]; then break; fi
  sleep 2
done
test -n "$ENTRY" && [ "$ENTRY" != "null" ]
DSH_TOKEN="$(printf '%s' "$ENTRY" | sed -n 's/.*[?&]token=\([^& ]*\).*/\1/p')"
test -n "$DSH_TOKEN"
echo "dsh token read from console api (len ${#DSH_TOKEN})"

test "$(curl -s -o gate.html -w '%{http_code}' "$BASE/")" = "200"
grep -q 'DSH 云小主机' gate.html
if grep -qF -- "$TOKEN" gate.html; then
  echo "public gate leaks the launch token"
  exit 1
fi
test "$(curl -s "$BASE/__host" | grep -c '需要控制令牌')" -ge 1
test "$(curl -s "$BASE/?token=wrong" | grep -c '令牌无效')" -ge 1
echo "gate page ok (no token leak)"

if grep -qF -- "$DSH_TOKEN" "$LOG"; then
  echo "host.log leaks the launch token"
  exit 1
fi
if grep -qF -- "$TOKEN" "$LOG"; then
  echo "host.log leaks the console token"
  exit 1
fi
echo "host.log masked ok"

# Malformed requests must never kill the gateway.
node scripts/malformed-probe.mjs 127.0.0.1 "$SERVER_PORT"
sleep 1
if ! kill -0 "$HOST_PID" 2>/dev/null; then
  echo "host died on a malformed request"
  tail -40 "$LOG"
  exit 1
fi
curl -fsS "$BASE/__host/healthz" >/dev/null
echo "malformed request resilience ok"

test "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/?token=$DSH_TOKEN")" = "303"
curl -s -c jar -o /dev/null "$BASE/?token=$DSH_TOKEN"
curl -s -b jar -o index.html "$BASE/"
grep -q 'base href="./"' index.html
echo "token exchange + index ok"

# The DSH token must not open the console; only the host token may.
if curl -s "$BASE/__host?token=$DSH_TOKEN" | grep -q 'bstart'; then
  echo "dsh token must not unlock the console"
  exit 1
fi
echo "console auth separated ok"

curl -s "$BASE/__host/api/status?token=$TOKEN" -o status.json
node -e "
const s = require('./status.json');
if (s.memLimitMb !== 25600) throw new Error('memory limit not applied');
if (s.diskLimitMode !== 'auto' || s.diskLimitMb !== 0) throw new Error('disk auto mode not applied');
if (!Array.isArray(s.disks) || s.disks.length === 0) throw new Error('no disk sample');
if (s.disks.some((d) => d.freeMb === null)) throw new Error('freeMb missing');
console.log('status ok:', s.phase, 'internal', s.internalPort, 'disk', s.diskLimitMode, 'freeMb', s.freeMb);
"

mkdir -p "$DSH_HOME/tmp"
dd if=/dev/zero of="$DSH_HOME/tmp/old.bin" bs=1M count=2 status=none
touch -d '3 days ago' "$DSH_HOME/tmp/old.bin"
curl -s -X POST "$BASE/__host/api/cleanup?token=$TOKEN" -o cleanup.json
grep -q '"ok":true' cleanup.json
test ! -e "$DSH_HOME/tmp/old.bin"
echo "cleanup ok"

PROFILE_YAML="$DSH_HOME/profiles/web/pnpm-workspace.yaml"
if [ -f "$PROFILE_YAML" ]; then
  test "$(grep -c '^allowBuilds:' "$PROFILE_YAML")" -le 1
  test "$(grep -c '^dangerouslyAllowAllBuilds:' "$PROFILE_YAML")" -le 1
  grep -q 'dangerouslyAllowAllBuilds: true' "$PROFILE_YAML"
  echo "pnpm build policy ok"
else
  echo "pnpm build policy file missing: $PROFILE_YAML"
  exit 1
fi

node scripts/ws-probe.mjs 127.0.0.1 "$SERVER_PORT"
echo "websocket tunnel ok"

curl -s -X POST "$BASE/__host/api/stop?token=$TOKEN" -o /dev/null
sleep 2
for _ in $(seq 1 20); do
  if ! curl -s --max-time 1 "http://127.0.0.1:$INTERNAL/" >/dev/null 2>&1; then break; fi
  sleep 1
done
if curl -s --max-time 1 "http://127.0.0.1:$INTERNAL/" >/dev/null 2>&1; then
  echo "internal port still up after stop"
  exit 1
fi
curl -s "$BASE/__host/api/status?token=$TOKEN" | node -e "
let d = '';
process.stdin.on('data', (c) => (d += c)).on('end', () => {
  const s = JSON.parse(d);
  if (s.phase !== 'idle') throw new Error('phase after stop: ' + s.phase);
  console.log('stop ok');
});
"
echo "ALL_CI_TESTS_PASSED"
