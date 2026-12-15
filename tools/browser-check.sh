#!/bin/sh
# A-19 ⑮ (v0.9.3) — REAL browser load of the panel's module chain.
#
#   sh tools/browser-check.sh
#
# `bun test` alone missed the 0.9.2 P0: bun tolerates a duplicate top-level
# function declaration, V8 (Chromium) throws SyntaxError and the whole page
# white-screens. This gate loads the SAME module the panel loads
# (`page/ui.js -> ./src/render.js`) in a real headless Chromium, parses it with
# V8, renders a real report into <main id="app">, and asserts that content
# actually appeared. If the import chain throws, #app stays at its sentinel and
# the check fails.
#
# No network, no gateway, no credentials — the report is the committed golden
# fixture. Output is the visible-text summary + PASS/FAIL.

set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO"

CHROME=${CHROME:-$(command -v chromium || command -v google-chrome || command -v chromium-browser || true)}
if [ -z "$CHROME" ]; then
  echo "BROWSER-CHECK: FAIL — no chromium/chrome found; set CHROME=/path/to/chrome" >&2
  exit 2
fi
echo "browser: $CHROME ($($CHROME --version 2>&1 | head -1))"

# The probe imports the REAL render module (same specifier the panel uses) and
# the REAL golden report, renders into #app, and sets a data attribute with the
# visible card count. It lives at the repo root so relative imports resolve.
cat > .browser-check.html <<'HTML'
<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>browser check</title></head>
<body><main id="app" class="app"><p class="loading">SENTINEL_NOT_RENDERED</p></main>
<script type="module">
import { renderReport } from './src/render.js';
import report from './golden/report-python.json' with { type: 'json' };
const app = document.getElementById('app');
try {
  const html = renderReport({ report, caveats: [] }, { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') });
  app.innerHTML = html;
  const cards = app.querySelectorAll('div.card.acct').length;
  const detailFolds = app.querySelectorAll('details.tech[data-layer="3"]').length;
  app.setAttribute('data-result', 'RENDER_OK');
  app.setAttribute('data-cards', String(cards));
  app.setAttribute('data-details', String(detailFolds));
} catch (e) {
  app.setAttribute('data-result', 'RENDER_THREW');
  app.textContent = 'RENDER_THREW: ' + (e && e.message ? e.message : e);
}
</script></body></html>
HTML

OUT=$(mktemp)
ERR=$(mktemp)
timeout 60 "$CHROME" --headless --no-sandbox --disable-gpu --disable-dev-shm-usage \
  --allow-file-access-from-files --virtual-time-budget=5000 \
  --dump-dom "file://$REPO/.browser-check.html" >"$OUT" 2>"$ERR" || true

rm -f .browser-check.html

echo "--- visible summary (#app text, first 20 lines) ---"
# Pull the rendered #app content out and strip tags for the report.
python3 - "$OUT" <<'PY'
import re, sys, html
dom = open(sys.argv[1], encoding='utf-8', errors='replace').read()
m = re.search(r'<main id="app"[^>]*>(.*?)</main>', dom, re.S)
if not m:
    print('NO #app FOUND IN DOM'); raise SystemExit
open_tag = re.search(r'<main id="app"([^>]*)>', dom, re.S).group(1)
res = re.search(r'data-result="([^"]*)"', open_tag)
cards = re.search(r'data-cards="([^"]*)"', open_tag)
details = re.search(r'data-details="([^"]*)"', open_tag)
text = re.sub(r'<[^>]+>', ' ', m.group(1))
text = html.unescape(re.sub(r'\s+', ' ', text)).strip()
for line in text.split('\n')[:20]:
    print('  ', line[:160])
print('RESULT=%s CARDS=%s DETAIL_FOLDS=%s' % (
    res.group(1) if res else 'MISSING',
    cards.group(1) if cards else 'MISSING',
    details.group(1) if details else 'MISSING'))
PY

# Assert the real browser rendered the module chain.
grep -q 'data-result="RENDER_OK"' "$OUT" || {
  echo "BROWSER-CHECK: FAIL — module chain did not render (import SyntaxError or throw)." >&2
  echo "--- chrome stderr (filtered) ---" >&2
  grep -iE 'syntaxerror|already been declared|uncaught|module' "$ERR" | head -10 >&2 || true
  rm -f "$OUT" "$ERR"
  exit 1
}
grep -q 'data-cards="0"' "$OUT" && {
  echo "BROWSER-CHECK: FAIL — rendered but zero cards." >&2; rm -f "$OUT" "$ERR"; exit 1
}
grep -q 'SENTINEL_NOT_RENDERED' "$OUT" && {
  echo "BROWSER-CHECK: FAIL — #app still at sentinel (script never ran)." >&2; rm -f "$OUT" "$ERR"; exit 1
}
rm -f "$OUT" "$ERR"
echo "BROWSER-CHECK: PASS (real Chromium parsed the module chain and rendered cards)"
