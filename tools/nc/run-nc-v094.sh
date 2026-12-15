#!/bin/sh
# v0.9.4 (SPEC 4bbe76b) — REAL negative controls for the four cases that were
# silently NO-OP in 0.9.3 (review F3 / QA):
#
#   NC-C1, NC-glossary, NC-empty-table, NC-visibility
#
# Root cause of the 0.9.3 false-red: their python anchor `assert` failed after
# A-19 rewrote render.js, but the shell never checked the python exit code, so
# it ran the UNTAMPERED copy and "RED MISS" was reported as if meaningful.
#
# This script hardens that: every tamper step must find its anchor exactly once
# or the whole script EXITS 2 (no silent continuation). Each case copies the
# CURRENT source, tampers a real source file, actually runs the gate, and prints
# the case exit code + the captured failing assertion, proving a TRUE red.
set -u
export PATH=/root/.bun/bin:$PATH
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-0.9.4
# Tampered/base copies MUST live outside the repo — `bun test` discovers any
# *.test.js under out/, which would corrupt the suite (0.8.5 NC made this rule).
BASE=/tmp/nc094-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc094-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

# Hard-fail a tamper whose anchor is not found exactly once: exit 2, no run.
tamper () {
  # $1 = case dir, $2 = file, $3 = python replacement script (stdin here-doc)
  TAMPER="$TAMPER" python3 - "$1/$2" <<'PY'
import sys, os
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
# Each case script defines OLD/NEW/LABEL and is passed via the TAMPER env var.
ns = {}
exec(compile(os.environ['TAMPER'], '<tamper>', 'exec'), ns)
old, new, label = ns['OLD'], ns['NEW'], ns['LABEL']
n = s.count(old)
if n != 1:
    sys.stderr.write(f"ANCHOR FAIL [{label}]: expected exactly 1 occurrence, found {n}\n")
    sys.exit(2)
open(p, 'w', encoding='utf-8').write(s.replace(old, new, 1))
PY
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "TAMPER ABORTED (anchor not found) — exit 2" >&2
    exit 2
  fi
}

check_red () {
  # $1 = label, $2 = log file
  if grep -Eq 'FORBIDDEN SCAN: FAIL|[0-9]+ tests? failed|\(fail\)|AssertionError' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- did NOT go red (negative control failed)"
    RED=$((RED+1))
  fi
}

# baseline must be green for both gates
(cd "$BASE" && bun tools/scan-forbidden.mjs > "$OUT/baseline-scan.log" 2>&1)
echo "baseline scan exit=$?  $(tail -1 "$OUT/baseline-scan.log")"
(cd "$BASE" && bun test tests/v085.test.js tests/v092.test.js tests/v093.test.js > "$OUT/baseline-test.log" 2>&1)
echo "baseline test exit=$?  $(tail -2 "$OUT/baseline-test.log" | head -1)"
if grep -Eq 'FORBIDDEN SCAN: FAIL|[0-9]+ tests? failed|\(fail\)' "$OUT/baseline-scan.log" "$OUT/baseline-test.log"; then
  echo "BASELINE NOT GREEN — negative controls meaningless" >&2
  exit 2
fi

RED=0
INFO_ANCHOR='    + `<div><dt>这是估算</dt><dd>这是估算值，不是精确额度</dd></div>`'

# --- NC-C1: put a banned source word (直读) back into the ⓘ fold ------------
cp -r "$BASE" /tmp/nc094-case-c1
TAMPER="OLD = '''$INFO_ANCHOR'''
NEW = '''    + \`<div><dt>多久读一次</dt><dd>每 65 秒直读一次</dd></div>\`\n''' + OLD
LABEL = 'NC-C1'" tamper /tmp/nc094-case-c1 src/render.js
(cd /tmp/nc094-case-c1 && bun tools/scan-forbidden.mjs > "$OUT/nc-c1.log" 2>&1)
echo "===== NC-C1 exit=$? ====="; check_red NC-C1 "$OUT/nc-c1.log"
echo "  failing assertion:"; grep -E 'FORBIDDEN SCAN: FAIL|"直读"' "$OUT/nc-c1.log" | head -4

# --- NC-glossary: restore the deleted 术语 fold -----------------------------
cp -r "$BASE" /tmp/nc094-case-glossary
TAMPER="OLD = '''$INFO_ANCHOR'''
NEW = '''    + \`<details class=\"gloss\"><summary>术语（表格里那些缩写）</summary>ε</details>\`\n''' + OLD
LABEL = 'NC-glossary'" tamper /tmp/nc094-case-glossary src/render.js
(cd /tmp/nc094-case-glossary && bun tools/scan-forbidden.mjs > "$OUT/nc-glossary.log" 2>&1)
echo "===== NC-glossary exit=$? ====="; check_red NC-glossary "$OUT/nc-glossary.log"
echo "  failing assertion:"; grep -E 'FORBIDDEN SCAN: FAIL|"术语"|"ε"' "$OUT/nc-glossary.log" | head -4

# --- NC-empty-table: render a table header + 共 0 段 in the empty state ------
cp -r "$BASE" /tmp/nc094-case-empty-table
TAMPER='OLD = "  if (!total) return `${grid}${emptyText ? `<p class=\"sub mt-4\">${esc(emptyText)}</p>` : \x27\x27}`;"
NEW = "  if (!total) return \x27<p class=\"sub\">没有可用的明细</p><table class=\"detail-table\"><thead><tr><th>时间</th></tr></thead><tbody></tbody></table><table class=\"detail-total\"><tr><th>合计</th><td>共 0 段</td></tr></table>\x27;"
LABEL = "NC-empty-table"' tamper /tmp/nc094-case-empty-table src/render.js
(cd /tmp/nc094-case-empty-table && bun tools/scan-forbidden.mjs > "$OUT/nc-empty-table-scan.log" 2>&1)
echo "===== NC-empty-table(scan) exit=$? ====="; check_red NC-empty-table-scan "$OUT/nc-empty-table-scan.log"
echo "  failing assertion:"; grep -E 'FORBIDDEN SCAN: FAIL|"没有可用的明细"|"共 0 段"' "$OUT/nc-empty-table-scan.log" | head -4
(cd /tmp/nc094-case-empty-table && bun test tests/v092.test.js > "$OUT/nc-empty-table-test.log" 2>&1)
echo "===== NC-empty-table(v092) exit=$? ====="; check_red NC-empty-table-v092 "$OUT/nc-empty-table-test.log"
echo "  failing assertion:"; grep -E '\(fail\)|tests? failed' "$OUT/nc-empty-table-test.log" | head -4

# --- NC-visibility: dropped counters visible only when v2 has a number ------
cp -r "$BASE" /tmp/nc094-case-visibility
TAMPER='OLD = "    const sourceDropped = droppedLossCount(v1Dropped) > 0 ? v1Dropped\n      : (v2NoNumber ? (v2.dropped || {}) : null);"
NEW = "    const sourceDropped = (v2 && v2.status === \x27ok\x27 && !isNil(v2.quota_month)) ? (v2.dropped || {}) : null; // QA-NC-visibility"
LABEL = "NC-visibility"' tamper /tmp/nc094-case-visibility src/render.js
(cd /tmp/nc094-case-visibility && bun test tests/v085.test.js tests/v093.test.js > "$OUT/nc-visibility.log" 2>&1)
echo "===== NC-visibility exit=$? ====="; check_red NC-visibility "$OUT/nc-visibility.log"
echo "  failing assertion:"; grep -E '\(fail\)|tests? failed' "$OUT/nc-visibility.log" | head -6

echo "===== RESULT ====="
if [ "$RED" -eq 0 ]; then
  echo "ALL FOUR REBUILT NEGATIVE CONTROLS RED (true red, anchors verified)"; exit 0
fi
echo "$RED control(s) failed to go red"; exit 1
