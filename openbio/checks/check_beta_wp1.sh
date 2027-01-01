#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
APP="$REPO/packages/app"
WS="$HOME/Projects/openbio-workspace"
PW_FILE="$WS/.openbio-password"
API="http://127.0.0.1:4444"
UPLOAD_URL="$API/api/openbio/upload"

mkdir -p "$WS"
if [ ! -f "$PW_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$PW_FILE"
fi
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

TMP="$(mktemp -d /tmp/opencode/beta-wp1-check.XXXXXX)"
RUN_NONCE="$(date +%s%N)"
SCRATCH="$WS/openbio-beta-wp1-check-$RUN_NONCE"
OUTSIDE="$TMP/outside"
SAMPLE="$TMP/sample.txt"
SECOND="$TMP/sample-second.txt"
ESCAPE_NAME="wp1_escape_$RUN_NONCE.txt"
ESCAPE_DIR="wp1_escape_dir_$RUN_NONCE"
SERVER_PID=""
SERVER_STARTED=0

cleanup() {
  if [ "$SERVER_STARTED" -eq 1 ] && [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -9 "$SERVER_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_STARTED=0
  fi
  rm -rf "$SCRATCH" 2>/dev/null || true
  rm -rf "$OUTSIDE" 2>/dev/null || true
  rm -f "$WS/$ESCAPE_NAME" 2>/dev/null || true
  rm -rf "$WS/$ESCAPE_DIR" 2>/dev/null || true
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p "$SCRATCH" "$OUTSIDE"
printf 'beta wp1 upload sample %s\n' "$RUN_NONCE" > "$SAMPLE"
printf 'beta wp1 upload second %s\n' "$RUN_NONCE" > "$SECOND"

# Row 1: unit test pass for spaced marker detection/stripping.
row1_log="$TMP/row1-marker.log"
if (
  cd "$APP" &&
    bun test --conditions=solid --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts \
      src/openbio/doc-client.test.ts src/openbio/handoff.test.ts
) >"$row1_log" 2>&1; then
  row1_summary=$(grep -E '[0-9]+ pass' "$row1_log" | tail -n 1 | sed 's/^ *//')
  pass "spaced marker unit tests: [ [READY_FOR_AGENT] ] detection & stripping passed (${row1_summary:-PASS})"
else
  fail "spaced marker unit tests: [ [READY_FOR_AGENT] ] detection & stripping failed"
  tail -n 60 "$row1_log"
fi

# Reuse an updated running server, or start openbio/serve.ts for this check.
root_probe_code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
  -o /dev/null -w "%{http_code}" "$API/" 2>/dev/null || true)

if [ "$root_probe_code" != "000" ]; then
  upload_probe_code=$(curl -sS --max-time 5 --noproxy '*' -u "opencode:$PW" \
    -o "$TMP/upload-probe.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)
  if [ "$upload_probe_code" != "405" ]; then
    fail "port 4444 already serves an OpenBio server without the updated /api/openbio/upload route (HTTP ${upload_probe_code:-000}); restart that pre-existing server before running this check"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
  echo "INFO  using already-running updated OpenBio server on http://127.0.0.1:4444"
else
  echo "INFO  port 4444 is free; starting $REPO/openbio/serve.ts for the check"
  (
    cd "$REPO" && exec env \
      -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
      -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy \
      bun run "$REPO/openbio/serve.ts"
  ) >"$TMP/serve.log" 2>&1 &
  SERVER_PID=$!
  SERVER_STARTED=1

  server_up=0
  for _ in $(seq 1 80); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
    code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
      -o /dev/null -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)
    if [ "$code" = "405" ]; then
      server_up=1
      break
    fi
    sleep 0.25
  done
  if [ "$server_up" -ne 1 ]; then
    fail "started openbio/serve.ts on 127.0.0.1:4444 for upload API check (server did not become ready; $(tail -n 2 "$TMP/serve.log" 2>/dev/null | tr '\n' ' '))"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
fi

# Row 2: upload sample file into temporary workspace subfolder, verify bytes,
# then upload same filename again and verify numbered unique save without overwrite.
code1=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -F "dir=$SCRATCH" -F "subdir=uploads" \
  -F "files=@$SAMPLE;filename=sample.txt" \
  -o "$TMP/upload1.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)
code2=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -F "dir=$SCRATCH" -F "subdir=uploads" \
  -F "files=@$SECOND;filename=sample.txt" \
  -o "$TMP/upload2.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)

row2_reason=$(python3 - "$TMP/upload1.json" "$code1" "$TMP/upload2.json" "$code2" \
  "$SAMPLE" "$SECOND" "$SCRATCH/uploads/sample.txt" "$SCRATCH/uploads/sample (1).txt" <<'PY'
import json
import os
import sys

up1_path, code1, up2_path, code2, sample, second, disk1, disk2 = sys.argv[1:9]
errors = []

def read_json(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except Exception as error:
        errors.append(f"invalid JSON {os.path.basename(path)}: {error}")
        return {}

if code1 != "200":
    errors.append(f"first upload HTTP {code1}")
if code2 != "200":
    errors.append(f"second upload HTTP {code2}")

first = read_json(up1_path)
second_json = read_json(up2_path)
items1 = first.get("uploaded") if isinstance(first, dict) else None
items2 = second_json.get("uploaded") if isinstance(second_json, dict) else None
if not first.get("ok") or not isinstance(items1, list) or len(items1) != 1:
    errors.append(f"first response mismatch: {first}")
elif items1[0].get("savedPath") != "uploads/sample.txt":
    errors.append(f"first savedPath={items1[0].get('savedPath')!r}")
elif items1[0].get("size") != os.path.getsize(sample):
    errors.append(f"first size={items1[0].get('size')!r}")
if not second_json.get("ok") or not isinstance(items2, list) or len(items2) != 1:
    errors.append(f"second response mismatch: {second_json}")
elif items2[0].get("savedPath") != "uploads/sample (1).txt":
    errors.append(f"second savedPath={items2[0].get('savedPath')!r}")
elif items2[0].get("size") != os.path.getsize(second):
    errors.append(f"second size={items2[0].get('size')!r}")

if not os.path.isfile(disk1) or open(disk1, "rb").read() != open(sample, "rb").read():
    errors.append("first saved file bytes differ from sample")
if not os.path.isfile(disk2) or open(disk2, "rb").read() != open(second, "rb").read():
    errors.append("second saved file bytes differ from second sample")

print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row2_reason" = "ok" ]; then
  pass "POST /api/openbio/upload saves sample bytes and preserves existing file via '(1)' variant"
else
  fail "POST /api/openbio/upload saves sample bytes and preserves existing file via '(1)' variant (${row2_reason:-no result})"
fi

# Row 3: traversal, hidden, and outside-root attacks are rejected with JSON 400/403
# and create no file or directory outside the temporary workspace subfolder.
atk_file_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -F "dir=$SCRATCH" -F "subdir=uploads" \
  -F "files=@$SAMPLE;filename=../$ESCAPE_NAME" \
  -o "$TMP/attack-file.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)
atk_subdir_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -F "dir=$SCRATCH" -F "subdir=../$ESCAPE_DIR" \
  -F "files=@$SAMPLE;filename=escape.txt" \
  -o "$TMP/attack-subdir.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)
atk_outside_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -F "dir=$OUTSIDE" -F "files=@$SAMPLE;filename=escape.txt" \
  -o "$TMP/attack-outside.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)
atk_hidden_code=$(curl -sS --max-time 20 --noproxy '*' -u "opencode:$PW" \
  -F "dir=$SCRATCH" -F "subdir=.git" \
  -F "files=@$SAMPLE;filename=escape.txt" \
  -o "$TMP/attack-hidden.json" -w "%{http_code}" "$UPLOAD_URL" 2>/dev/null || true)

row3_reason=$(python3 - "$TMP/attack-file.json" "$atk_file_code" \
  "$TMP/attack-subdir.json" "$atk_subdir_code" \
  "$TMP/attack-outside.json" "$atk_outside_code" \
  "$TMP/attack-hidden.json" "$atk_hidden_code" \
  "$SCRATCH/$ESCAPE_NAME" "$WS/$ESCAPE_NAME" "$WS/$ESCAPE_DIR" "$OUTSIDE/escape.txt" <<'PY'
import json
import os
import sys

paths = sys.argv[1:9]
forbidden_paths = sys.argv[9:13]
errors = []
labels = ["filename traversal", "subdir traversal", "outside root", "hidden .git"]
for index, label in enumerate(labels):
    json_path = paths[index * 2]
    code = paths[index * 2 + 1]
    if code not in ("400", "403"):
        errors.append(f"{label}: HTTP {code}")
    try:
        with open(json_path, encoding="utf-8") as handle:
            body = json.load(handle)
        if not isinstance(body, dict) or body.get("ok") is not False or not body.get("error"):
            errors.append(f"{label}: JSON rejection body mismatch: {body}")
    except Exception as error:
        errors.append(f"{label}: invalid JSON: {error}")
for forbidden in forbidden_paths:
    if os.path.exists(forbidden):
        errors.append(f"escape artifact created: {forbidden}")
print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row3_reason" = "ok" ]; then
  pass "upload security: traversal, outside-root dir, and hidden path rejected with JSON 400/403 and no escape file created"
else
  fail "upload security: traversal, outside-root dir, and hidden path rejected with JSON 400/403 and no escape file created (${row3_reason:-no result})"
fi

# Row 4: unmatched /api/openbio/* routes still return hard JSON 404.
unknown_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -o "$TMP/unknown.json" -w "%{http_code}|%{content_type}" \
  "$API/api/openbio/upload-not-a-route/$RUN_NONCE" 2>/dev/null || true)
row4_reason=$(python3 - "$TMP/unknown.json" "$unknown_code" <<'PY'
import json
import sys

path, raw_code = sys.argv[1:3]
code, _, content_type = raw_code.partition("|")
errors = []
if code != "404":
    errors.append(f"HTTP {code}")
if "application/json" not in content_type:
    errors.append(f"content-type={content_type!r}")
try:
    with open(path, encoding="utf-8") as handle:
        body = json.load(handle)
    if not isinstance(body, dict) or body.get("error") != "not_found":
        errors.append(f"body mismatch: {body}")
except Exception as error:
    errors.append(f"invalid JSON: {error}")
print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row4_reason" = "ok" ]; then
  pass "unmatched /api/openbio/* route still returns JSON 404"
else
  fail "unmatched /api/openbio/* route still returns JSON 404 (${row4_reason:-no result})"
fi

# Row 5: built dist includes the Upload Files UI component cleanly.
row5_reason=$(python3 - "$APP/dist" <<'PY'
import os
import sys

dist = sys.argv[1]
index = os.path.join(dist, "index.html")
if not os.path.isfile(index):
    print("missing packages/app/dist/index.html")
    raise SystemExit(0)
texts = []
for root, _, files in os.walk(dist):
    for name in files:
        if not name.endswith((".js", ".html", ".css")):
            continue
        path = os.path.join(root, name)
        try:
            with open(path, encoding="utf-8", errors="ignore") as handle:
                texts.append((os.path.relpath(path, dist), handle.read()))
        except Exception:
            continue
needles = ["Upload Files", "openbio-upload-files", "openbio-upload-input"]
missing = [needle for needle in needles if not any(needle in text for _, text in texts)]
if missing:
    print("missing from dist: " + ", ".join(missing))
else:
    print("ok")
PY
)
if [ "$row5_reason" = "ok" ]; then
  pass "built packages/app/dist includes the Upload Files UI component cleanly"
else
  fail "built packages/app/dist includes the Upload Files UI component cleanly (${row5_reason:-no result})"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi
exit "$FAIL"
