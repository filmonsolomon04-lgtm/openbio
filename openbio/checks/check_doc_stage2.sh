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
TMP="$(mktemp -d "${TMPDIR:-/tmp}/doc2-check.XXXXXX")"

cleanup() {
  rm -rf "$TMP" 2>/dev/null || true
}
trap cleanup EXIT

# Row 1: DOC1 backend API check.
row1_log="$TMP/row1.log"
if (cd "$REPO" && ./openbio/checks/check_doc_stage1.sh) >"$row1_log" 2>&1; then
  pass "DOC1 backend API check: ./openbio/checks/check_doc_stage1.sh passed"
else
  fail "DOC1 backend API check: ./openbio/checks/check_doc_stage1.sh failed"
  tail -n 40 "$row1_log"
fi

# Row 2: DOC2 unit tests.
row2_log="$TMP/row2.log"
if (
  cd "$APP" &&
    bun test \
      --conditions=solid \
      --preload ../ui/test/solid-jsx.ts \
      --preload ./happydom.ts \
      src/openbio/handoff.test.ts \
      src/openbio/doc-client.test.ts
) >"$row2_log" 2>&1; then
  row2_summary=$(grep -E '[0-9]+ pass' "$row2_log" | tail -n 1 | sed 's/^ *//')
  pass "DOC3.1 unit tests: handoff.test.ts + doc-client.test.ts passed (${row2_summary:-PASS})"
else
  fail "DOC3.1 unit tests: handoff.test.ts + doc-client.test.ts failed"
  tail -n 60 "$row2_log"
fi

# Row 3: root typecheck.
row3_log="$TMP/row3.log"
if (cd "$REPO" && bun run typecheck) >"$row3_log" 2>&1; then
  row3_summary=$(grep -E 'Tasks:|successful' "$row3_log" | tail -n 2 | tr '\n' ' ' | sed 's/  */ /g')
  pass "root bun run typecheck passed (${row3_summary:-30/30})"
else
  fail "root bun run typecheck failed"
  tail -n 60 "$row3_log"
fi

# Row 4: Playwright E2E.
row4_log="$TMP/row4.log"
E2E_PORT="${PLAYWRIGHT_PORT:-3000}"
if (
  cd "$APP" &&
    PLAYWRIGHT_PORT="$E2E_PORT" PLAYWRIGHT_WORKERS=1 \
      bun run test:e2e e2e/openbio/doc-workbench.spec.ts
) >"$row4_log" 2>&1; then
  row4_summary=$(grep -E '[0-9]+ passed' "$row4_log" | tail -n 1 | sed 's/^ *//')
  pass "Playwright E2E doc-workbench.spec.ts passed on port $E2E_PORT (${row4_summary:-1 passed})"
else
  fail "Playwright E2E doc-workbench.spec.ts failed on port $E2E_PORT"
  tail -n 100 "$row4_log"
fi

# Row 5: production dist build and doc feature external-URL scan.
row5_build_log="$TMP/row5_build.log"
if (cd "$APP" && bun run build) >"$row5_build_log" 2>&1; then
  row5_reason=$(python3 - "$REPO" <<'PY'
import re
import sys
from pathlib import Path

repo = Path(sys.argv[1])
dist = repo / "packages" / "app" / "dist"
errors = []
markers = [
    "openbio-doc-workbench",
    "openbio-doc-toggle-btn",
    "openbio-doc-tabbar",
    "openbio-doc-browse-btn",
    "openbio-doc-collapse-btn",
    "openbio-doc-chat-isolated-badge",
    "openbio-doc-tab-close",
    "openbio-doc-pdf-frame",
    "X-OpenBio-Doc",
    "/api/openbio/doc",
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

    if path.suffix == ".js" and "/api/openbio/doc" in text:
        windows = [
            ("/api/openbio/doc", 1500, 20000),
            ("openbio-doc-workbench", 25000, 25000),
            ("openbio-doc-tabbar", 20000, 25000),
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
    if path.suffix == ".css" and "openbio-doc-workbench" in text:
        anchor = text.find("openbio-doc-workbench")
        region = text[max(0, anchor - 1000):min(len(text), anchor + 60000)]
        region = re.sub(r"/\*[\s\S]*?\*/", "", region)
        for match in re.finditer(r"https?://[^\s\"'<>`)]+", region):
            external.append(f"{path.relative_to(dist)}: {match.group(0)[:90]}")

missing = [marker for marker, present in found.items() if not present]
if missing:
    errors.append("dist missing DOC3 markers: " + ", ".join(missing))
if external:
    errors.append("external URLs in DOC3 dist feature code: " + "; ".join(external[:3]))

if errors:
    print("; ".join(errors[:5]))
else:
    print(f"ok|{scanned} dist assets scanned; all DOC3 markers present; 0 external URLs in doc workbench code")
PY
)
  if [ "${row5_reason#ok|}" != "$row5_reason" ]; then
    pass "production packages/app/dist build & external-URL scan: ${row5_reason#ok|}"
  else
    fail "production packages/app/dist build & external-URL scan: 0 external URLs in DOC3 feature code (${row5_reason:-no result})"
  fi
else
  fail "production packages/app/dist build failed"
  tail -n 60 "$row5_build_log"
fi

if [ "$FAIL" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$FAIL"
