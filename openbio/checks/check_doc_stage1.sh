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
mkdir -p "$SCRATCH/docs" "$SCRATCH/archive" "$OUTSIDE"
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

# Fixtures: PDFs with and without companion sources, plus non-PDF files that must not be listed.
printf '%%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%%%EOF\n' > "$SCRATCH/docs/paper.pdf"
printf '# Paper source\n\nNonce %s\n' "$RUN_NONCE" > "$SCRATCH/docs/paper.md"
printf '%%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%%%EOF\n' > "$SCRATCH/docs/briefing.pdf"
printf '{"section":"CMC"}\n' > "$SCRATCH/docs/briefing.json"
printf '%%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%%%EOF\n' > "$SCRATCH/docs/plain.pdf"
printf '%%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%%%EOF\n' > "$SCRATCH/archive/legacy.pdf"
printf '%%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%%%EOF\n' > "$SCRATCH/docs/archived_source_only.pdf"
printf '# Archived source should not attach to active PDFs\n' > "$SCRATCH/archive/archived_source_only.md"
printf '# Notes should not be listed\n' > "$SCRATCH/docs/notes.md"
printf 'plain text fixture\n' > "$SCRATCH/docs/data.txt"
printf '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n' > "$SCRATCH/docs/vector.svg"
printf '<html><body>no</body></html>\n' > "$SCRATCH/docs/page.html"
printf 'hidden\n' > "$SCRATCH/docs/ignore.bin"
printf '%%PDF-1.4\noutside\n%%%%EOF\n' > "$OUTSIDE/outside.pdf"
ln -s "$OUTSIDE/outside.pdf" "$SCRATCH/escape.pdf"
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
files = data.get("files") if isinstance(data, dict) else None
pdf_only = isinstance(files, list) and all(isinstance(item, dict) and item.get("kind") == "pdf" and str(item.get("path", "")).lower().endswith(".pdf") for item in files)
print("1" if pdf_only else "0")
PY
)
  if [ "$probe_ok" != "1" ]; then
    fail "port 4444 already serves an OpenBio server without the updated PDF-only /api/openbio/doc/list route (HTTP ${probe_code:-000}); restart that pre-existing server before running this check"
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

# Row 3: PDF-only listing with companion source detection.
list_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/list.json" -w "%{http_code}" "$API/api/openbio/doc/list" 2>/dev/null || true)

row3_reason=$(python3 - "$TMP/list.json" "$list_code" <<'PY'
import json
import sys

list_path, list_code = sys.argv[1:3]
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
            paths = [entry.get("path") for entry in files if isinstance(entry, dict)]
            archived_paths = [entry.get("path") for entry in files if isinstance(entry, dict) and entry.get("archived") is True]
            expected_active = ["docs/archived_source_only.pdf", "docs/briefing.pdf", "docs/paper.pdf", "docs/plain.pdf"]
            expected_archived = ["archive/legacy.pdf"]
            if sorted(paths) != sorted(expected_active + expected_archived):
                errors.append(f"PDF-only paths mismatch: {paths}")
            if archived_paths != expected_archived:
                errors.append(f"archived flags mismatch: {archived_paths}")
            if paths[: len(expected_active)] != expected_active:
                errors.append(f"active PDFs not listed before archived: {paths}")
            by_path = {entry.get("path"): entry for entry in files if isinstance(entry, dict)}
            for path, entry in by_path.items():
                if entry.get("kind") != "pdf" or entry.get("ext") != ".pdf":
                    errors.append(f"{path} kind/ext not pdf")
                if not isinstance(entry.get("archived"), bool):
                    errors.append(f"{path} archived flag missing")
                if entry.get("archived") != path.startswith("archive/"):
                    errors.append(f"{path} archived flag inaccurate")
            if by_path.get("docs/paper.pdf", {}).get("companionSourcePath") != "docs/paper.md":
                errors.append("paper.pdf companionSourcePath != docs/paper.md")
            if by_path.get("docs/briefing.pdf", {}).get("companionSourcePath") != "docs/briefing.json":
                errors.append("briefing.pdf companionSourcePath != docs/briefing.json")
            if "companionSourcePath" in by_path.get("docs/plain.pdf", {}):
                errors.append("plain.pdf should not have a companion source")
            if "companionSourcePath" in by_path.get("docs/archived_source_only.pdf", {}):
                errors.append("active PDF linked to archived companion source")
            for forbidden in ("docs/notes.md", "docs/data.txt", "docs/vector.svg", "docs/page.html", "docs/ignore.bin"):
                if forbidden in by_path:
                    errors.append(f"non-PDF listed: {forbidden}")
    except Exception as error:
        errors.append(f"list invalid JSON: {error}")

print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row3_reason" = "ok" ]; then
  pass "PDF-only listing & companion source detection: GET /doc/list returns only PDFs with companionSourcePath for .md/.json sources"
else
  fail "PDF-only listing & companion source detection: GET /doc/list returns only PDFs with companionSourcePath for .md/.json sources (${row3_reason:-no result})"
fi

# Row 4: server-enforced read-only on /doc/read and /doc/write.
read_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=docs/paper.md" \
  -o "$TMP/read_disabled.json" -w "%{http_code}" "$API/api/openbio/doc/read" 2>/dev/null || true)
printf '{"directory":"%s","path":"docs/paper.md","content":"changed"}' "$SCRATCH" > "$TMP/write_disabled.json"
write_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" -H "X-OpenBio-Doc: 1" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/write_disabled_resp.json" -w "%{http_code}" \
  --data-binary @"$TMP/write_disabled.json" "$API/api/openbio/doc/write" 2>/dev/null || true)

row4_reason=$(python3 - "$read_code" "$TMP/read_disabled.json" "$write_code" "$TMP/write_disabled_resp.json" <<'PY'
import json
import sys

read_code, read_path, write_code, write_path = sys.argv[1:5]
expected = "Document viewer is strictly read-only; edits must be executed by Agent."
errors = []
for label, code, path in (("read", read_code, read_path), ("write", write_code, write_path)):
    if code != "405":
        errors.append(f"{label} HTTP {code}")
        continue
    try:
        with open(path, encoding="utf-8") as handle:
            body = json.load(handle)
        if body.get("error") != "read_only":
            errors.append(f"{label} error={body.get('error')!r}")
        if body.get("message") != expected:
            errors.append(f"{label} message mismatch")
    except Exception as error:
        errors.append(f"{label} invalid JSON: {error}")
print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row4_reason" = "ok" ]; then
  pass "server-enforced read-only: GET /doc/read=405 and POST /doc/write=405 with error=read_only and Agent-edits message"
else
  fail "server-enforced read-only: GET /doc/read=405 and POST /doc/write=405 with error=read_only and Agent-edits message (${row4_reason:-no result})"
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
if "application/pdf" not in headers.get("content-type", "").lower():
    errors.append(f"Content-Type={headers.get('content-type')!r}")
if not headers.get("content-disposition", "").lower().startswith("inline"):
    errors.append(f"Content-Disposition={headers.get('content-disposition')!r}")
if headers.get("x-content-type-options", "").lower() != "nosniff":
    errors.append(f"X-Content-Type-Options={headers.get('x-content-type-options')!r}")
if "no-store" not in headers.get("cache-control", "").lower():
    errors.append("Cache-Control missing no-store")
try:
    float(headers.get("x-openbio-doc-mtime", ""))
except ValueError:
    errors.append(f"X-OpenBio-Doc-Mtime={headers.get('x-openbio-doc-mtime')!r}")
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
  pass "raw PDF stream: GET /doc/raw returns valid %PDF-1.4 with application/pdf, inline disposition, nosniff, no-store, X-OpenBio-Doc-Mtime"
else
  fail "raw PDF stream: GET /doc/raw returns valid %PDF-1.4 with application/pdf, inline disposition, nosniff, no-store, X-OpenBio-Doc-Mtime (${row5_reason:-no result})"
fi

# Row 6: security boundary.
trav_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=../outside.pdf" \
  -o "$TMP/trav.json" -w "%{http_code}" "$API/api/openbio/doc/raw" 2>/dev/null || true)
symlink_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=escape.pdf" \
  -o "$TMP/symlink.json" -w "%{http_code}" "$API/api/openbio/doc/raw" 2>/dev/null || true)
symlink_dir_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Doc: 1" -G --data-urlencode "directory=$SCRATCH" \
  --data-urlencode "path=escape-dir/outside.pdf" \
  -o "$TMP/symlink_dir.json" -w "%{http_code}" "$API/api/openbio/doc/raw" 2>/dev/null || true)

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
