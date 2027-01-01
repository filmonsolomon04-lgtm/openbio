#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
DOCKER_DIR="$REPO/openbio/docker"
COMPOSE_FILE="$DOCKER_DIR/docker-compose.yml"

TMP="$(mktemp -d /tmp/opencode/beta-wp2-check.XXXXXX)"
RUN_NONCE="$(date +%s%N)"
WS="$(mktemp -d /tmp/openbio-beta-check.XXXXXX)"
chmod 0777 "$WS"
PW="beta-check-$RUN_NONCE"
export COMPOSE_PROJECT_NAME="openbio-beta-check-$RUN_NONCE"
export OPENBIO_BETA_WORKSPACE="$WS"
export OPENCODE_SERVER_PASSWORD="$PW"
export OPENBIO_PUBLIC_ORIGINS="https://openbio.zahailabs.com"
export CLOUDFLARE_TUNNEL_TOKEN="beta-check-token-not-secret"
API="http://127.0.0.1:4445"
SAMPLE="$TMP/beta-upload-$RUN_NONCE.txt"
EVIL_SAMPLE="$TMP/evil-rejected-$RUN_NONCE.txt"
UI_READY=0
CLEANED=0

cleanup() {
  if [ "$CLEANED" -eq 1 ]; then return; fi
  CLEANED=1
  docker compose -f "$COMPOSE_FILE" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WS" 2>/dev/null || true
}
trap cleanup EXIT

printf 'beta wp2 docker upload sample %s\n' "$RUN_NONCE" > "$SAMPLE"
printf 'beta wp2 evil origin sample %s\n' "$RUN_NONCE" > "$EVIL_SAMPLE"

# Row 1: .env is git-ignored and no secret tokens exist under openbio/docker/.
row1_reason=$(cd "$REPO" && python3 - "$DOCKER_DIR" <<'PY'
import os
import re
import subprocess
import sys

docker_dir = sys.argv[1]
errors = []

ignored = subprocess.run(
    ["git", "check-ignore", "-q", "openbio/docker/.env"],
    cwd=os.path.dirname(os.path.dirname(docker_dir)),
).returncode == 0
if not ignored:
    errors.append("openbio/docker/.env is not git-ignored")

tracked = subprocess.run(
    ["git", "ls-files", "openbio/docker/.env"],
    cwd=os.path.dirname(os.path.dirname(docker_dir)),
    capture_output=True,
    text=True,
).stdout.strip()
if tracked:
    errors.append("openbio/docker/.env is tracked")

token_patterns = [
    re.compile(r"eyJ[A-Za-z0-9_-]{20,}"),
    re.compile(r"CLOUDFLARE_TUNNEL_TOKEN\s*=\s*(?!replace-with-)(?!#)(?!$)[A-Za-z0-9_-]{20,}"),
    re.compile(r"OPENCODE_SERVER_PASSWORD\s*=\s*(?!replace-with-)(?!#)(?![A-Za-z0-9-]*not-secret)(?!$)[A-Za-z0-9_-]{16,}"),
]
for root, _, files in os.walk(docker_dir):
    for name in files:
        if name == ".env":
            continue
        path = os.path.join(root, name)
        try:
            text = open(path, encoding="utf-8", errors="ignore").read()
        except Exception:
            continue
        for pattern in token_patterns:
            if pattern.search(text):
                errors.append(f"secret-looking token in {os.path.relpath(path, docker_dir)}")
                break
print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row1_reason" = "ok" ]; then
  pass "openbio/docker/.env is git-ignored and no secret tokens exist in tracked docker files"
else
  fail "openbio/docker/.env is git-ignored and no secret tokens exist in tracked docker files (${row1_reason:-no result})"
fi

# Row 2: compose config succeeds and mounts none of the guarded host paths.
row2_reason=$(python3 - "$COMPOSE_FILE" "$TMP" <<'PY'
import json
import os
import subprocess
import sys

compose, tmp = sys.argv[1:3]
env = os.environ.copy()
env.update({
    "OPENBIO_BETA_WORKSPACE": os.path.join(tmp, "config-workspace"),
    "OPENCODE_SERVER_PASSWORD": "compose-check-dummy",
    "CLOUDFLARE_TUNNEL_TOKEN": "compose-check-dummy",
    "OPENBIO_PUBLIC_ORIGINS": "https://openbio.zahailabs.com",
})
plain = subprocess.run(
    ["docker", "compose", "-f", compose, "config"],
    capture_output=True,
    text=True,
    env=env,
)
if plain.returncode != 0:
    print(f"docker compose config failed: {plain.stderr.strip()[:300]}")
    raise SystemExit(0)
guarded = ["opendossier", "ctd-rlvr-foundry", "foundry_runs", "/seeds", ".ssh", ".config/opencode", ".local/share/opencode"]
lowered = plain.stdout.lower()
for needle in guarded:
    if needle.lower() in lowered:
        print(f"guarded path token in compose config: {needle}")
        raise SystemExit(0)
as_json = subprocess.run(
    ["docker", "compose", "-f", compose, "config", "--format", "json"],
    capture_output=True,
    text=True,
    env=env,
)
if as_json.returncode != 0:
    print(f"docker compose config --format json failed: {as_json.stderr.strip()[:300]}")
    raise SystemExit(0)
data = json.loads(as_json.stdout)
volumes = (data.get("services") or {}).get("openbio", {}).get("volumes") or []
sources = [item.get("source") for item in volumes if isinstance(item, dict)]
allowed_volume_sources = {
    os.path.join(tmp, "config-workspace"),
    "openbio-beta-store",
    "openbio-beta-voice-cache",
}
if set(sources) != allowed_volume_sources:
    print(f"unexpected openbio volume sources: {sources}")
    raise SystemExit(0)
print("ok")
PY
)
if [ "$row2_reason" = "ok" ]; then
  pass "docker compose config succeeds and mounts none of the guarded host paths"
else
  fail "docker compose config succeeds and mounts none of the guarded host paths (${row2_reason:-no result})"
fi

# Row 3: Docker image builds and starts cleanly against temporary workspace.
build_code=1
if docker compose -f "$COMPOSE_FILE" build openbio >"$TMP/build.log" 2>&1; then
  build_code=0
else
  build_code=$?
fi
if [ "$build_code" -eq 0 ] && docker compose -f "$COMPOSE_FILE" up -d --no-build openbio >"$TMP/up.log" 2>&1; then
  for _ in $(seq 1 120); do
    code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
      -o "$TMP/ui.html" -w "%{http_code}" "$API/" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      UI_READY=1
      break
    fi
    sleep 1
  done
fi
if [ "$build_code" -eq 0 ] && [ "$UI_READY" -eq 1 ]; then
  pass "Docker image builds and starts cleanly against temporary $WS workspace"
else
  fail "Docker image builds and starts cleanly against temporary $WS workspace (build_code=$build_code ui_ready=$UI_READY)"
  tail -n 40 "$TMP/build.log" 2>/dev/null
  tail -n 40 "$TMP/up.log" 2>/dev/null
  docker compose -f "$COMPOSE_FILE" logs --tail=40 openbio 2>/dev/null || true
fi

# Row 4: container runs as non-root and cannot see guarded host paths.
if [ "$UI_READY" -eq 1 ]; then
  uid=$(docker compose -f "$COMPOSE_FILE" exec -T openbio id -u 2>/dev/null | tr -d '[:space:]')
  if [ -n "$uid" ] && [ "$uid" != "0" ] && docker compose -f "$COMPOSE_FILE" exec -T openbio sh -c \
    'test ! -e /home/filmon/.ssh && test ! -e /home/filmon/Projects/ctd-rlvr-foundry && test ! -e /home/filmon/Projects/opendossier && test -d /workspace' \
    >/dev/null 2>&1; then
    pass "container runs as non-root (uid=$uid) and cannot see host .ssh, ctd-rlvr-foundry, or opendossier"
  else
    fail "container runs as non-root (uid=${uid:-none}) and cannot see host .ssh, ctd-rlvr-foundry, or opendossier"
  fi
else
  fail "container runs as non-root and cannot see guarded host paths (container not running)"
fi

# Row 5: UI + JSON 404 + upload Origin checks writing to /workspace.
if [ "$UI_READY" -eq 1 ]; then
  unknown_raw=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
    -o "$TMP/unknown.json" -w "%{http_code}|%{content_type}" \
    "$API/api/openbio/nonexistent" 2>/dev/null || true)
  upload_ok_code=$(curl -sS --max-time 30 --noproxy '*' -u "opencode:$PW" \
    -H "Origin: https://openbio.zahailabs.com" \
    -F "dir=/workspace" \
    -F "files=@$SAMPLE;filename=$(basename "$SAMPLE")" \
    -o "$TMP/upload-ok.json" -w "%{http_code}" \
    "$API/api/openbio/upload" 2>/dev/null || true)
  upload_evil_code=$(curl -sS --max-time 30 --noproxy '*' -u "opencode:$PW" \
    -H "Origin: https://evil.example" \
    -F "dir=/workspace" \
    -F "files=@$EVIL_SAMPLE;filename=$(basename "$EVIL_SAMPLE")" \
    -o "$TMP/upload-evil.json" -w "%{http_code}" \
    "$API/api/openbio/upload" 2>/dev/null || true)

  row5_reason=$(python3 - "$TMP/ui.html" "$TMP/unknown.json" "$unknown_raw" \
    "$TMP/upload-ok.json" "$upload_ok_code" "$TMP/upload-evil.json" "$upload_evil_code" \
    "$SAMPLE" "$WS/$(basename "$SAMPLE")" "$WS/$(basename "$EVIL_SAMPLE")" <<'PY'
import json
import os
import sys

ui_path, unknown_path, unknown_raw, ok_path, ok_code, evil_path, evil_code, sample, disk_ok, disk_evil = sys.argv[1:11]
errors = []

try:
    html = open(ui_path, encoding="utf-8", errors="ignore").read().lower()
    if "<html" not in html and "<!doctype html" not in html:
        errors.append("UI response is not HTML")
except Exception as error:
    errors.append(f"UI html unreadable: {error}")

code, _, content_type = unknown_raw.partition("|")
if code != "404":
    errors.append(f"nonexistent API HTTP {code}")
if "application/json" not in content_type:
    errors.append(f"nonexistent API content-type={content_type!r}")
try:
    body = json.load(open(unknown_path, encoding="utf-8"))
    if not isinstance(body, dict) or body.get("error") != "not_found":
        errors.append(f"nonexistent API body mismatch: {body}")
except Exception as error:
    errors.append(f"nonexistent API invalid JSON: {error}")

if ok_code != "200":
    errors.append(f"public-origin upload HTTP {ok_code}")
try:
    body = json.load(open(ok_path, encoding="utf-8"))
    items = body.get("uploaded") if isinstance(body, dict) else None
    if not body.get("ok") or not isinstance(items, list) or len(items) != 1:
        errors.append(f"public-origin upload body mismatch: {body}")
    elif items[0].get("savedPath") != os.path.basename(sample):
        errors.append(f"savedPath={items[0].get('savedPath')!r}")
    elif items[0].get("size") != os.path.getsize(sample):
        errors.append(f"size={items[0].get('size')!r}")
except Exception as error:
    errors.append(f"public-origin upload invalid JSON: {error}")
if not os.path.isfile(disk_ok) or open(disk_ok, "rb").read() != open(sample, "rb").read():
    errors.append("uploaded file missing or bytes differ in /workspace")

if evil_code != "403":
    errors.append(f"evil-origin upload HTTP {evil_code}")
try:
    body = json.load(open(evil_path, encoding="utf-8"))
    if not isinstance(body, dict) or body.get("ok") is not False:
        errors.append(f"evil-origin upload body mismatch: {body}")
except Exception as error:
    errors.append(f"evil-origin upload invalid JSON: {error}")
if os.path.exists(disk_evil):
    errors.append("evil-origin upload wrote a file")

print("ok" if not errors else "; ".join(errors[:8]))
PY
)
  if [ "$row5_reason" = "ok" ]; then
    pass "Docker UI serves 200, /api/openbio/nonexistent returns JSON 404, public-origin upload writes /workspace and evil Origin gets 403"
  else
    fail "Docker UI serves 200, /api/openbio/nonexistent returns JSON 404, public-origin upload writes /workspace and evil Origin gets 403 (${row5_reason:-no result})"
  fi
else
  fail "Docker UI serves 200, /api/openbio/nonexistent returns JSON 404, public-origin upload writes /workspace and evil Origin gets 403 (UI not ready)"
fi

# Row 6: cleanly tear down container and temporary directories on exit.
cleanup
remaining=$(docker compose -f "$COMPOSE_FILE" ps -aq 2>/dev/null || true)
if [ -z "$remaining" ] && [ ! -e "$WS" ]; then
  pass "test container torn down and temporary workspace removed"
else
  fail "test container torn down and temporary workspace removed (remaining=${remaining:-none} ws_exists=$([ -e "$WS" ] && echo yes || echo no))"
fi
rm -rf "$TMP" 2>/dev/null || true

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi
exit "$FAIL"
