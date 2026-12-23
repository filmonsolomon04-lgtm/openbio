#!/usr/bin/env bash
set -u

export PATH="$HOME/.nvm/versions/node/v22.23.2/bin:$HOME/.opencode/bin:$HOME/.bun/bin:$PATH"

if [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$HOME/.cache/ms-playwright" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright"
fi

pass() { printf "PASS  %s\n" "$1"; }
fail() { printf "FAIL  %s\n" "$1"; FAIL=1; }
FAIL=0

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$CHECK_DIR/../.." && pwd)"
APP="$REPO/packages/app"
WS="$HOME/Projects/openbio-workspace"
PW_FILE="$WS/.openbio-password"
API="http://127.0.0.1:4444"

mkdir -p "$WS"
if [ ! -f "$PW_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '=+/' | head -c 24 > "$PW_FILE"
fi
PW=$(cat "$PW_FILE" 2>/dev/null || echo "")

TMP="$(mktemp -d "${TMPDIR:-/tmp}/audit4-check.XXXXXX")"
RUN_NONCE="$(date +%s%N)"
SCRATCH="$WS/.openbio-audit-check-$RUN_NONCE"
AUDIT_DIR="$TMP/audit-store"
mkdir -p "$SCRATCH/docs" "$AUDIT_DIR"
printf 'updated content\n' > "$SCRATCH/docs/change.md"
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

# Row 1: backend audit ledger unit tests (including tamper detection).
row1_log="$TMP/row1.log"
if (cd "$REPO/openbio/audit" && bun test audit-service.test.ts) >"$row1_log" 2>&1; then
  unit_summary=$(tail -n 3 "$row1_log" | tr '\n' ' ' | sed 's/  */ /g')
  pass "audit ledger unit tests: bun test openbio/audit/audit-service.test.ts passed (${unit_summary})"
else
  fail "audit ledger unit tests: bun test openbio/audit/audit-service.test.ts failed ($(tail -n 3 "$row1_log" | tr '\n' ' '))"
fi

# Row 2: live HTTP check against serve.ts with isolated OPENBIO_AUDIT_DIR.
root_probe_code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
  -o /dev/null -w "%{http_code}" "$API/" 2>/dev/null || true)

if [ "$root_probe_code" != "000" ]; then
  probe_code=$(curl -s --max-time 5 --noproxy '*' -u "opencode:$PW" \
    -H "X-OpenBio-Audit: 1" -G --data-urlencode "directory=$SCRATCH" \
    -o "$TMP/probe_audit.json" -w "%{http_code}" \
    "$API/api/openbio/audit/list" 2>/dev/null || true)
  probe_ok=$(python3 - "$TMP/probe_audit.json" "$probe_code" <<'PY'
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
print("1" if isinstance(data, dict) and isinstance(data.get("entries"), list) and isinstance(data.get("integrity"), dict) else "0")
PY
)
  if [ "$probe_ok" != "1" ]; then
    fail "port 4444 already serves an OpenBio server without the audit routes; run this check with port 4444 free"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
  echo "INFO  using already-running audit-capable OpenBio server on http://127.0.0.1:4444"
else
  echo "INFO  port 4444 is free; starting $REPO/openbio/serve.ts for the audit check"
  (
    cd "$REPO" && exec env \
      -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
      -u ALL_PROXY -u all_proxy -u NO_PROXY -u no_proxy \
      OPENBIO_AUDIT_DIR="$AUDIT_DIR" \
      bun run "$REPO/openbio/serve.ts"
  ) >"$TMP/serve.log" 2>&1 &
  SERVER_PID=$!
  SERVER_STARTED=1

  server_up=0
  for _ in $(seq 1 80); do
    if ! kill -0 "$SERVER_PID" 2>/dev/null; then break; fi
    code=$(curl -s --max-time 2 --noproxy '*' -u "opencode:$PW" \
      -H "X-OpenBio-Audit: 1" -G --data-urlencode "directory=$SCRATCH" \
      -o /dev/null -w "%{http_code}" "$API/api/openbio/audit/list" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      server_up=1
      break
    fi
    sleep 0.25
  done
  if [ "$server_up" -ne 1 ]; then
    fail "started openbio/serve.ts on 127.0.0.1:4444 for audit API check (server did not become ready; $(tail -n 2 "$TMP/serve.log" 2>/dev/null | tr '\n' ' '))"
    printf 'OVERALL: FAIL\n'
    exit 1
  fi
fi

no_auth_code=$(curl -sS --max-time 10 --noproxy '*' \
  -H "X-OpenBio-Audit: 1" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/no_auth.json" -w "%{http_code}" \
  "$API/api/openbio/audit/list" 2>/dev/null || true)
no_header_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/no_header.json" -w "%{http_code}" \
  "$API/api/openbio/audit/list" 2>/dev/null || true)
delete_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Audit: 1" -X DELETE \
  -o "$TMP/delete.json" -w "%{http_code}" \
  "$API/api/openbio/audit/record" 2>/dev/null || true)
put_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Audit: 1" -H "Content-Type: application/json" -X PUT \
  -d '{}' -o "$TMP/put.json" -w "%{http_code}" \
  "$API/api/openbio/audit/record" 2>/dev/null || true)
guarded_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Audit: 1" -G --data-urlencode "directory=$HOME/Projects/ctd-rlvr-foundry" \
  -o "$TMP/guarded.json" -w "%{http_code}" \
  "$API/api/openbio/audit/list" 2>/dev/null || true)

python3 - "$SCRATCH" "$TMP/record.json" <<'PY'
import json
import sys
workspace, output = sys.argv[1:3]
payload = {
    "directory": workspace,
    "sessionId": "ses_audit_http",
    "messageId": "msg_audit_http_1",
    "approvedBy": "QA Reviewer",
    "executedBy": "Agent (build)",
    "reviewedBy": ["Nadia (QA / QC)"],
    "reasonForChange": "HTTP audit record",
    "changes": [
        {
            "file": "docs/change.md",
            "status": "modified",
            "before": "old content\n",
            "after": "new content\n",
            "additions": 1,
            "deletions": 1,
            "diff": "--- a/docs/change.md\n+++ b/docs/change.md\n@@ -1 +1 @@\n-old content\n+new content",
        }
    ],
}
with open(output, "w", encoding="utf-8") as handle:
    json.dump(payload, handle)
PY

record_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" -H "X-OpenBio-Audit: 1" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/record_resp.json" -w "%{http_code}" \
  --data-binary @"$TMP/record.json" "$API/api/openbio/audit/record" 2>/dev/null || true)
dup_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "Content-Type: application/json" -H "X-OpenBio-Audit: 1" \
  -H "Origin: http://127.0.0.1:4444" \
  -o "$TMP/dup_resp.json" -w "%{http_code}" \
  --data-binary @"$TMP/record.json" "$API/api/openbio/audit/record" 2>/dev/null || true)
list_code=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Audit: 1" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/list_resp.json" -w "%{http_code}" \
  "$API/api/openbio/audit/list" 2>/dev/null || true)
list_probe=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Audit: 1" -G --data-urlencode "directory=$SCRATCH" \
  -o "$TMP/list_probe.json" -w "%{http_code} %{content_type}" \
  "$API/api/openbio/audit/list" 2>/dev/null || true)
unknown_probe=$(curl -sS --max-time 10 --noproxy '*' -u "opencode:$PW" \
  -H "X-OpenBio-Audit: 1" \
  -o "$TMP/audit_unknown.json" -w "%{http_code} %{content_type}" \
  "$API/api/openbio/audit/nonexistent" 2>/dev/null || true)

row2_reason=$(python3 - "$TMP" "$no_auth_code" "$no_header_code" "$delete_code" "$put_code" "$guarded_code" "$record_code" "$dup_code" "$list_code" "$AUDIT_DIR" "$SCRATCH" "$list_probe" "$unknown_probe" "$SERVER_STARTED" <<'PY'
import json
import os
import sys

tmp, no_auth, no_header, delete_code, put_code, guarded, record_code, dup_code, list_code, audit_dir, workspace, list_probe, unknown_probe, server_started = sys.argv[1:]
errors = []

def load(name):
    try:
        with open(os.path.join(tmp, name), encoding="utf-8") as handle:
            return json.load(handle)
    except Exception as error:
        errors.append(f"{name} invalid JSON: {error}")
        return {}

if no_auth != "401":
    errors.append(f"no auth HTTP {no_auth}")
if no_header != "403":
    errors.append(f"no X-OpenBio-Audit HTTP {no_header}")
if delete_code != "405":
    errors.append(f"DELETE HTTP {delete_code}")
if put_code != "405":
    errors.append(f"PUT HTTP {put_code}")
if guarded != "403":
    errors.append(f"guarded path HTTP {guarded}")

append_message = "Audit trail is strictly append-only and cannot be modified or deleted."
for name in ("delete.json", "put.json"):
    body = load(name)
    if body.get("error") != "append_only" or body.get("message") != append_message:
        errors.append(f"{name} append_only contract mismatch")

if record_code != "200":
    errors.append(f"POST record HTTP {record_code}")
else:
    body = load("record_resp.json")
    if body.get("recorded") is not True or body.get("duplicate") is not False:
        errors.append("first record response mismatch")
    integrity = body.get("integrity") or {}
    if integrity.get("valid") is not True or integrity.get("checkedCount") != 1:
        errors.append(f"first record integrity mismatch: {integrity}")
    entry = body.get("entry") or {}
    if entry.get("sequence") != 1 or entry.get("prevEntryHash") != "GENESIS":
        errors.append("first entry sequence/genesis mismatch")
    change = (entry.get("changes") or [{}])[0]
    if change.get("path") != "docs/change.md" or change.get("status") != "modified":
        errors.append("recorded change mismatch")

if dup_code != "200":
    errors.append(f"duplicate POST HTTP {dup_code}")
else:
    body = load("dup_resp.json")
    if body.get("recorded") is not False or body.get("duplicate") is not True:
        errors.append("duplicate response mismatch")

if list_code != "200":
    errors.append(f"GET list HTTP {list_code}")
else:
    body = load("list_resp.json")
    entries = body.get("entries")
    integrity = body.get("integrity") or {}
    if not isinstance(entries, list) or len(entries) != 1:
        errors.append(f"list entries mismatch: {len(entries) if isinstance(entries, list) else 'invalid'}")
    if integrity.get("valid") is not True or integrity.get("checkedCount") != 1:
        errors.append(f"list integrity mismatch: {integrity}")
    if isinstance(entries, list) and entries and entries[0].get("reasonForChange") != "HTTP audit record":
        errors.append("list reason mismatch")

def check_json_probe(label, probe, expected_code, body_name):
    parts = (probe or "").split()
    code = parts[0] if parts else ""
    ctype = " ".join(parts[1:]).lower() if len(parts) > 1 else ""
    if code != str(expected_code):
        errors.append(f"{label} HTTP {code or '000'}")
    if "application/json" not in ctype:
        errors.append(f"{label} content-type {ctype or 'missing'}")
    try:
        with open(os.path.join(tmp, body_name), encoding="utf-8") as handle:
            raw = handle.read()
    except Exception as error:
        errors.append(f"{label} body unreadable: {error}")
        return None
    if "<!doctype html" in raw.lower() or "<html" in raw.lower():
        errors.append(f"{label} returned HTML instead of JSON")
    try:
        parsed = json.loads(raw)
    except Exception as error:
        errors.append(f"{label} invalid JSON: {error}")
        return None
    if not isinstance(parsed, dict):
        errors.append(f"{label} JSON body is not an object")
    return parsed

list_probe_body = check_json_probe("audit/list", list_probe, 200, "list_probe.json")
if isinstance(list_probe_body, dict) and not isinstance(list_probe_body.get("entries"), list):
    errors.append("audit/list probe missing entries")
unknown_body = check_json_probe("audit/nonexistent", unknown_probe, 404, "audit_unknown.json")
if isinstance(unknown_body, dict) and unknown_body.get("error") != "not_found":
    errors.append("audit/nonexistent error mismatch")

if server_started == "1":
    ledger_files = []
    for root, _, files in os.walk(audit_dir):
        for name in files:
            if name.endswith(".jsonl"):
                ledger_files.append(os.path.join(root, name))
    if len(ledger_files) != 1:
        errors.append(f"expected 1 ledger file in isolated audit dir, found {len(ledger_files)}")
workspace_ledgers = []
for root, _, files in os.walk(workspace):
    for name in files:
        if name.endswith(".jsonl"):
            workspace_ledgers.append(os.path.join(root, name))
if workspace_ledgers:
    errors.append("ledger written inside project workspace")

print("ok" if not errors else "; ".join(errors[:6]))
PY
)
if [ "$row2_reason" = "ok" ]; then
  pass "live audit HTTP API: 401 no auth, 403 no X-OpenBio-Audit/guarded path, 405 DELETE/PUT append_only, POST/duplicate/GET chain valid, audit/list and unknown audit route JSON-only (404 JSON, never HTML), isolated store outside workspace"
else
  fail "live audit HTTP API: 401 no auth, 403 no X-OpenBio-Audit/guarded path, 405 DELETE/PUT append_only, POST/duplicate/GET chain valid, audit/list and unknown audit route JSON-only (404 JSON, never HTML), isolated store outside workspace (${row2_reason:-no result})"
fi

# Row 3: frontend unit tests.
row3_log="$TMP/row3.log"
if (
  cd "$APP" &&
    bun test --conditions=solid --preload ../ui/test/solid-jsx.ts --preload ./happydom.ts \
      src/openbio/audit-client.test.ts
) >"$row3_log" 2>&1; then
  row3_summary=$(grep -E '[0-9]+ pass' "$row3_log" | tail -n 1 | sed 's/^ *//')
  pass "audit client unit tests: audit-client.test.ts passed (${row3_summary:-PASS})"
else
  fail "audit client unit tests: audit-client.test.ts failed"
  tail -n 60 "$row3_log"
fi

# Row 4: root typecheck.
row4_log="$TMP/row4.log"
if (cd "$REPO" && bun run typecheck) >"$row4_log" 2>&1; then
  row4_summary=$(grep -E 'Tasks:|successful' "$row4_log" | tail -n 2 | tr '\n' ' ' | sed 's/  */ /g')
  pass "root bun run typecheck passed (${row4_summary:-30/30})"
else
  fail "root bun run typecheck failed"
  tail -n 60 "$row4_log"
fi

# Row 5: Playwright E2E.
row5_log="$TMP/row5.log"
E2E_PORT="${PLAYWRIGHT_PORT:-3000}"
if (
  cd "$APP" &&
    PLAYWRIGHT_PORT="$E2E_PORT" PLAYWRIGHT_WORKERS=1 \
      bun run test:e2e e2e/openbio/audit-trail.spec.ts
) >"$row5_log" 2>&1; then
  row5_summary=$(grep -E '[0-9]+ passed' "$row5_log" | tail -n 1 | sed 's/^ *//')
  pass "Playwright E2E audit-trail.spec.ts passed on port $E2E_PORT (${row5_summary:-1 passed})"
else
  fail "Playwright E2E audit-trail.spec.ts failed on port $E2E_PORT"
  tail -n 100 "$row5_log"
fi

# Row 6: production dist build and external-URL scan.
row6_build_log="$TMP/row6_build.log"
if (cd "$APP" && bun run build) >"$row6_build_log" 2>&1; then
  row6_reason=$(python3 - "$REPO" <<'PY'
import re
import sys
from pathlib import Path

repo = Path(sys.argv[1])
dist = repo / "packages" / "app" / "dist"
errors = []
markers = [
    "openbio-audit-panel",
    "openbio-audit-toggle-btn",
    "openbio-audit-integrity",
    "openbio-audit-export-md",
    "openbio-audit-export-csv",
    "openbio-audit-entry",
    "X-OpenBio-Audit",
    "/api/openbio/audit",
]

if not (dist / "index.html").is_file():
    errors.append("packages/app/dist/index.html missing")

found = {marker: False for marker in markers}
scanned = 0
external = []
for path in sorted(dist.rglob("*")):
    if not path.is_file() or path.suffix not in {".js", ".css", ".html"}:
        continue
    scanned += 1
    text = path.read_text(encoding="utf-8", errors="ignore")
    for marker in markers:
        if marker in text:
            found[marker] = True

    if path.suffix == ".js" and "/api/openbio/audit" in text:
        windows = [
            ("/api/openbio/audit", 2500, 30000),
            ("openbio-audit-panel", 25000, 25000),
            ("openbio-audit-toggle-btn", 25000, 25000),
        ]
        for anchor_text, back, forward in windows:
            anchor = text.find(anchor_text)
            if anchor < 0:
                continue
            region = text[max(0, anchor - back):min(len(text), anchor + forward)]
            region = re.sub(r"/\*[\s\S]*?\*/", "", region)
            for match in re.finditer(r"https?://[^\s\"'<>`)]+", region):
                value = match.group(0).rstrip(".,;")
                if value == "https://github.com/markedjs/marked":
                    continue
                external.append(f"{path.relative_to(dist)}: {value[:90]}")
    if path.suffix == ".css" and "openbio-audit-panel" in text:
        anchor = text.find("openbio-audit-panel")
        region = text[max(0, anchor - 1000):min(len(text), anchor + 50000)]
        region = re.sub(r"/\*[\s\S]*?\*/", "", region)
        for match in re.finditer(r"https?://[^\s\"'<>`)]+", region):
            external.append(f"{path.relative_to(dist)}: {match.group(0)[:90]}")

missing = [marker for marker, present in found.items() if not present]
if missing:
    errors.append("dist missing DOC4 markers: " + ", ".join(missing))
if external:
    errors.append("external URLs in DOC4 dist feature code: " + "; ".join(external[:3]))

if errors:
    print("; ".join(errors[:5]))
else:
    print(f"ok|{scanned} dist assets scanned; all DOC4 markers present; 0 external URLs in audit feature code")
PY
)
  if [ "${row6_reason#ok|}" != "$row6_reason" ]; then
    pass "production packages/app/dist build & external-URL scan: ${row6_reason#ok|}"
  else
    fail "production packages/app/dist build & external-URL scan: 0 external URLs in DOC4 feature code (${row6_reason:-no result})"
  fi
else
  fail "production packages/app/dist build failed"
  tail -n 60 "$row6_build_log"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
