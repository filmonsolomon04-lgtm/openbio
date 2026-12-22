#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
WS="$HOME/Projects/openbio-workspace"
PW_FILE="$WS/.openbio-password"
API="http://127.0.0.1:4444"
NODE_AND_BUN_PATH="$PATH"

mkdir -p "$WS"
if [ ! -f "$PW_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$PW_FILE"
fi
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

TMP="$(mktemp -d "${TMPDIR:-/tmp}/doc1-check.XXXXXX")"
RUN_NONCE="$(date +%s%N)"
SCRATCH="$WS/.openbio-doc-check-$RUN_NONCE"
OUTSIDE="$TMP/outside"
mkdir -p "$SCRATCH/docs" "$OUTSIDE"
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
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

# Fixtures.
printf '# Stage 1 Fixture\n\nNonce: %s\n' "$RUN_NONCE" > "$SCRATCH/docs/notes.md"
printf 'plain text fixture\n' > "$SCRATCH/docs/data.txt"
printf '%%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%%%EOF\n' > "$SCRATCH/docs/paper.pdf"
printf '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n' > "$SCRATCH/docs/vector.svg"
printf '<html><body>no</body></html>\n' > "$SCRATCH/docs/page.html"
printf 'hidden\n' > "$SCRATCH/docs/ignore.bin"
printf '# outside\n' > "$OUTSIDE/outside.md"
ln -s "$OUTSIDE/outside.md" "$SCRATCH/escape.md"
ln -s "$OUTSIDE" "$SCRATCH/escape-dir"

# Row 1: unit tests.
if (cd "$REPO/openbio/doc" && bun test doc-service.test.ts) >"$TMP/unit.log" 2>&1; then
  unit_summary=$(tail -n 3 "$TMP/unit.log" | tr '\n' ' ' | sed 's/  */ /g')
  pass "unit tests: bun test openbio/doc/doc-service.test.ts passed (${unit_summary})"
else
  fail "unit tests: bun test openbio/doc/doc-service.test.ts failed ($(tail -n 3 "$TMP/unit.log" | tr '\n' ' '))"
fi

# Start or reuse a server that has the doc routes.
root_probe_code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
  -o /dev/null -w "%{http_code}" "$API/" 2>/dev/null || true)

if [ "$root_probe_code" != "000" ]; then
  probe_code=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" \
    -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
    -o "$TMP/probe_list.json" -w "%{http_code}" \
    "$API/api/openbio/doc/list" 2>/dev/null || true)
  probe_ok=$(python3 - "$TMP/probe_list.json" "$probe_code" <<'PY'
import json
import sys

path, code = sys.argv[1:3]
if code != "200":
    print("0")
    raise SystemExit(0)
try:
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
except Exception:
    print("0")
    raise SystemExit(0)
print("1" if isinstance(data, dict) and isinstance(data.get("files"), list) else "0")
PY
)
  if [ "$probe_ok" != "1" ]; then
    fail "port 4444 already serves an OpenBio server without the updated /api/openbio/doc/list route (HTTP ${probe_code:-000}); restart that pre-existing server before running this check"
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
      -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
      -o /dev/null -w "%{http_code}" "$API/api/openbio/doc/list" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      server_up=1
      break
    fi
    sleep 0.25
  done
  if [ "$server_up" -ne 1 ]; then
    fail "started openbio/serve.ts on 127.0.0.1:4444 for doc API check (server did not become ready; $(tail -n 2 "$TMP/serve.log" 2>/dev/null | tr '\n' ' '))"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
fi

# Row 2: auth and CSRF guards.
no_auth_code=$(curl -sS --max-time 10 --noproxy '*' \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/no_auth.json" -w "%{http_code}" \
  "$API/api/openbio/doc/list" 2>/dev/null || true)
no_csrf_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/no_csrf.json" -w "%{http_code}" \
  "$API/api/openbio/doc/list" 2>/dev/null || true)
wrong_csrf_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 0" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/wrong_csrf.json" -w "%{http_code}" \
  "$API/api/openbio/doc/list" 2>/dev/null || true)
if [ "$no_auth_code" = "401" ] && [ "$no_csrf_code" = "403" ] && [ "$wrong_csrf_code" = "403" ]; then
  pass "auth & CSRF guard: missing Basic Auth=401, missing X-OpenBio-Doc=403, wrong X-OpenBio-Doc=403"
else
  fail "auth & CSRF guard: missing Basic Auth=401, missing X-OpenBio-Doc=403, wrong X-OpenBio-Doc=403 (no_auth=${no_auth_code:-none}, no_csrf=${no_csrf_code:-none}, wrong_csrf=${wrong_csrf_code:-none})"
fi

# Row 3: list and read fixture.
list_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/list.json" -w "%{http_code}" "$API/api/openbio/doc/list" 2>/dev/null || true)
read_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=docs/notes.md" \
  -o "$TMP/read.json" -w "%{http_code}" "$API/api/openbio/doc/read" 2>/dev/null || true)

row3_reason=$(python3 - "$TMP/list.json" "$list_code" "$TMP/read.json" "$read_code" "$RUN_NONCE" <<'PY'
import json
import sys

list_path, list_code, read_path, read_code, nonce = sys.argv[1:6]
errors = []

if list_code != "200":
    errors.append(f"list HTTP {list_code}")
else:
    try:
        with open(list_path, encoding="utf-8") as handle:
            data = json.load(handle)
        files = data.get("files")
        if not isinstance(files, list):
            errors.append("list files missing")
        else:
            by_path = {entry.get("path"): entry for entry in files if isinstance(entry, dict)}
            for expected in ("docs/notes.md", "docs/data.txt", "docs/paper.pdf"):
                if expected not in by_path:
                    errors.append(f"list missing {expected}")
            if by_path.get("docs/notes.md", {}).get("kind") != "markdown":
                errors.append("notes.md kind != markdown")
            if by_path.get("docs/data.txt", {}).get("kind") != "text":
                errors.append("data.txt kind != text")
            if by_path.get("docs/paper.pdf", {}).get("kind") != "pdf":
                errors.append("paper.pdf kind != pdf")
            if "docs/ignore.bin" in by_path:
                errors.append("binary file listed")
    except Exception as error:
        errors.append(f"list invalid JSON: {error}")

if read_code != "200":
    errors.append(f"read HTTP {read_code}")
else:
    try:
        with open(read_path, encoding="utf-8") as handle:
            data = json.load(handle)
        content = str(data.get("content") or "")
        if "Stage 1 Fixture" not in content or nonce not in content:
            errors.append("read content missing fixture text/nonce")
        if data.get("path") != "docs/notes.md" or data.get("kind") != "markdown":
            errors.append(f"read path/kind mismatch: {data.get('path')!r}/{data.get('kind')!r}")
    except Exception as error:
        errors.append(f"read invalid JSON: {error}")

print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row3_reason" = "ok" ]; then
  pass "list & read: GET /doc/list returns fixture files with kinds and skips binaries; GET /doc/read returns expected Markdown fixture"
else
  fail "list & read: GET /doc/list returns fixture files with kinds and skips binaries; GET /doc/read returns expected Markdown fixture (${row3_reason:-no result})"
fi

# Row 4: atomic write, 409 conflict, force succeeds.
python3 - "$TMP/write1.json" "Version one ${RUN_NONCE}\n" "$SCRATCH" <<'PY'
import json
import sys

path, content, directory = sys.argv[1:4]
with open(path, "w", encoding="utf-8") as handle:
    json.dump({"directory": directory, "path": "docs/draft.md", "content": content}, handle)
PY
write1_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" -H "X-OpenBio-Doc: 1" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/write1_resp.json" -w "%{http_code}" \
  --data-binary @"$TMP/write1.json" "$API/api/openbio/doc/write" 2>/dev/null || true)

mtime1=$(python3 - "$TMP/write1_resp.json" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        print(json.load(handle).get("mtimeMs"))
except Exception:
    print("")
PY
)

stale_mtime=$(python3 - "$mtime1" <<'PY'
import sys

try:
    print(float(sys.argv[1]) - 5000)
except Exception:
    print("0")
PY
)

python3 - "$TMP/write2.json" "$SCRATCH" "$stale_mtime" "Version two ${RUN_NONCE}\n" "false" <<'PY'
import json
import sys

path, directory, expected, content, force = sys.argv[1:6]
with open(path, "w", encoding="utf-8") as handle:
    json.dump(
        {
            "directory": directory,
            "path": "docs/draft.md",
            "content": content,
            "expectedMtimeMs": float(expected),
            "force": force == "true",
        },
        handle,
    )
PY
write2_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" -H "X-OpenBio-Doc: 1" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/write2_resp.json" -w "%{http_code}" \
  --data-binary @"$TMP/write2.json" "$API/api/openbio/doc/write" 2>/dev/null || true)

python3 - "$TMP/write3.json" "$SCRATCH" "$stale_mtime" "Version three ${RUN_NONCE}\n" "true" <<'PY'
import json
import sys

path, directory, expected, content, force = sys.argv[1:6]
with open(path, "w", encoding="utf-8") as handle:
    json.dump(
        {
            "directory": directory,
            "path": "docs/draft.md",
            "content": content,
            "expectedMtimeMs": float(expected),
            "force": force == "true",
        },
        handle,
    )
PY
write3_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" -H "X-OpenBio-Doc: 1" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/write3_resp.json" -w "%{http_code}" \
  --data-binary @"$TMP/write3.json" "$API/api/openbio/doc/write" 2>/dev/null || true)

read_written_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=docs/draft.md" \
  -o "$TMP/read_written.json" -w "%{http_code}" "$API/api/openbio/doc/read" 2>/dev/null || true)

row4_reason=$(python3 - "$write1_code" "$write2_code" "$TMP/write2_resp.json" "$write3_code" "$read_written_code" "$TMP/read_written.json" "$RUN_NONCE" <<'PY'
import json
import sys

write1, write2, write2_path, write3, read_code, read_path, nonce = sys.argv[1:8]
errors = []
if write1 != "200":
    errors.append(f"initial write HTTP {write1}")
if write2 != "409":
    errors.append(f"stale write HTTP {write2} (expected 409)")
else:
    try:
        with open(write2_path, encoding="utf-8") as handle:
            body = json.load(handle)
        if body.get("error") != "conflict":
            errors.append(f"conflict error={body.get('error')!r}")
        if not isinstance(body.get("currentMtimeMs"), (int, float)):
            errors.append("conflict missing currentMtimeMs")
    except Exception as error:
        errors.append(f"conflict invalid JSON: {error}")
if write3 != "200":
    errors.append(f"forced write HTTP {write3}")
if read_code != "200":
    errors.append(f"read after write HTTP {read_code}")
else:
    try:
        with open(read_path, encoding="utf-8") as handle:
            content = json.load(handle).get("content", "")
        if f"Version three {nonce}" not in content:
            errors.append("forced write content not persisted")
    except Exception as error:
        errors.append(f"read after write invalid JSON: {error}")

print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row4_reason" = "ok" ]; then
  pass "write & conflict guard: atomic POST /doc/write succeeds, stale expectedMtimeMs returns 409 conflict, force=true overwrites and persists"
else
  fail "write & conflict guard: atomic POST /doc/write succeeds, stale expectedMtimeMs returns 409 conflict, force=true overwrites and persists (${row4_reason:-no result})"
fi

# Row 5: raw PDF streaming and headers.
raw_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=docs/paper.pdf" \
  -D "$TMP/raw.headers" -o "$TMP/raw.pdf" -w "%{http_code}" \
  "$API/api/openbio/doc/raw" 2>/dev/null || true)

row5_reason=$(python3 - "$raw_code" "$TMP/raw.headers" "$TMP/raw.pdf" <<'PY'
import sys

code, headers_path, body_path = sys.argv[1:4]
headers = {}
try:
    with open(headers_path, encoding="latin-1") as handle:
        for line in handle:
            if ":" in line:
                key, value = line.split(":", 1)
                headers[key.strip().lower()] = value.strip()
except OSError:
    pass

errors = []
if code != "200":
    errors.append(f"HTTP {code}")
content_type = headers.get("content-type", "").lower()
if "application/pdf" not in content_type:
    errors.append(f"Content-Type={content_type!r}")
disposition = headers.get("content-disposition", "").lower()
if not disposition.startswith("inline"):
    errors.append(f"Content-Disposition={disposition!r}")
if headers.get("x-content-type-options", "").lower() != "nosniff":
    errors.append(f"X-Content-Type-Options={headers.get('x-content-type-options')!r}")
if "no-store" not in headers.get("cache-control", "").lower():
    errors.append("Cache-Control missing no-store")
try:
    with open(body_path, "rb") as handle:
        body = handle.read()
    if not body.startswith(b"%PDF-1.4"):
        errors.append(f"body prefix={body[:12]!r}")
except OSError as error:
    errors.append(f"body unreadable: {error}")

print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row5_reason" = "ok" ]; then
  pass "raw PDF stream: GET /doc/raw returns valid %PDF-1.4 with Content-Type application/pdf, Content-Disposition inline, X-Content-Type-Options nosniff, Cache-Control no-store"
else
  fail "raw PDF stream: GET /doc/raw returns valid %PDF-1.4 with Content-Type application/pdf, Content-Disposition inline, X-Content-Type-Options nosniff, Cache-Control no-store (${row5_reason:-no result})"
fi

# Row 6: security boundary.
trav_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=../outside.md" \
  -o "$TMP/trav.json" -w "%{http_code}" "$API/api/openbio/doc/read" 2>/dev/null || true)
symlink_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=escape.md" \
  -o "$TMP/symlink.json" -w "%{http_code}" "$API/api/openbio/doc/read" 2>/dev/null || true)
symlink_dir_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=escape-dir/outside.md" \
  -o "$TMP/symlink_dir.json" -w "%{http_code}" "$API/api/openbio/doc/read" 2>/dev/null || true)

guarded_codes=""
for guarded_dir in "$HOME/Projects/ctd-rlvr-foundry" "$HOME/.ssh" "$HOME/.config/opencode"; do
  gcode=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
    -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$guarded_dir" \
    -o /dev/null -w "%{http_code}" "$API/api/openbio/doc/list" 2>/dev/null || true)
  guarded_codes="$guarded_codes $gcode"
done

row6_reason=$(python3 - "$trav_code" "$symlink_code" "$symlink_dir_code" "$guarded_codes" <<'PY'
import sys

trav, symlink, symlink_dir = sys.argv[1:4]
guarded = sys.argv[4].split()
errors = []
if trav not in ("400", "403"):
    errors.append(f"traversal HTTP {trav}")
if symlink not in ("400", "403"):
    errors.append(f"symlink escape HTTP {symlink}")
if symlink_dir not in ("400", "403"):
    errors.append(f"symlink dir escape HTTP {symlink_dir}")
if len(guarded) != 3 or any(code not in ("400", "403") for code in guarded):
    errors.append(f"guarded path codes={guarded}")
print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row6_reason" = "ok" ]; then
  pass "security boundary: ../ traversal, symlink escape, and guarded-path requests (\$HOME/Projects/ctd-rlvr-foundry, \$HOME/.ssh, \$HOME/.config/opencode) all rejected with 403/400"
else
  fail "security boundary: ../ traversal, symlink escape, and guarded-path requests (\$HOME/Projects/ctd-rlvr-foundry, \$HOME/.ssh, \$HOME/.config/opencode) all rejected with 403/400 (${row6_reason:-no result})"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
