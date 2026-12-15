#!/bin/sh
# Real negative controls for v0.9.2 / SPEC dfae54f (A-19 ⑪⑫).
# Every case: copy CURRENT source -> TAMPER A REAL SOURCE FILE -> actually run
# `bun tools/scan-forbidden.mjs` and `bun test tests/v092.test.js` -> capture RAW
# output. A simulated flag flip does NOT count; the tamper must make a GREEN
# gate RED. Tampered copies live in /tmp, never under the repo's out/.
#
#   NC-empty-table  — restore the empty table body (「没有可用的明细」 + 合计
#                     「共 0 段」) into detailTable -> scan (没有可用的明细 /
#                     共 0 段) + tests/v092.test.js go RED.  [the required case]
#   NC-info-audit   — put a 完整性/completeness_evidence row back into the ⓘ
#                     fold -> scan + v092 guard go RED.
#   NC-dup-notice   — restore the duplicate 「还在积累，暂时给不出数字」 first-
#                     screen conclusion -> v092 guard goes RED.
#
set -u
export PATH=/root/.bun/bin:$PATH
# 评审 §11.2：绝对路径会让导出树/CI 里跑的是 live 树，结论与被测提交无关
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-0.9.2
BASE=/tmp/nc092-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc092-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

RED=0
check_red () {
  if grep -Eq 'FORBIDDEN SCAN: FAIL|[0-9]+ tests? failed|\(fail\)|^error:|ⓘ must be exactly' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- negative control did NOT go red!"
    RED=$((RED+1))
  fi
}

echo "===== BASELINE (untampered, scan + v092 guard) ====="
cd "$BASE" && bun tools/scan-forbidden.mjs > "$OUT/baseline-scan.log" 2>&1
bs=$?
cd "$BASE" && bun test tests/v092.test.js > "$OUT/baseline-test.log" 2>&1
bt=$?
echo "baseline scan exit=$bs test exit=$bt"
tail -2 "$OUT/baseline-scan.log"; tail -3 "$OUT/baseline-test.log"
if [ "$bs" -ne 0 ] || [ "$bt" -ne 0 ]; then
  echo "BASELINE IS NOT GREEN — negative controls would be meaningless" >&2
  exit 2
fi

# --- NC-empty-table: restore the empty table body ---------------------------
cp -r "$BASE" /tmp/nc092-case-empty-table
python3 - /tmp/nc092-case-empty-table/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
anchor='  if (!total) return `${grid}${emptyText ? `<p class="sub mt-4">${esc(emptyText)}</p>` : \'\'}`;'
assert s.count(anchor)==1, 'empty-table guard anchor not found'
s=s.replace(anchor,
  "  if (!total) return '<p class=\"sub\">没有可用的明细</p><table class=\"detail-table\">"
  "<thead><tr><th>时间</th></tr></thead><tbody></tbody></table>"
  "<table class=\"detail-total\"><tr><th>合计</th><td>共 0 段</td></tr></table>';",1)
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc092-case-empty-table && bun tools/scan-forbidden.mjs > "$OUT/nc-empty-table-scan.log" 2>&1)
(cd /tmp/nc092-case-empty-table && bun test tests/v092.test.js > "$OUT/nc-empty-table-test.log" 2>&1)
check_red "NC-empty-table (scan)" "$OUT/nc-empty-table-scan.log"
check_red "NC-empty-table (v092 guard)" "$OUT/nc-empty-table-test.log"

# --- NC-info-audit: put a completeness audit row back into ⓘ ---------------
cp -r "$BASE" /tmp/nc092-case-info-audit
python3 - /tmp/nc092-case-info-audit/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
anchor="    + `<div><dt>这是估算</dt><dd>这是估算值，不是精确额度</dd></div>`"
assert s.count(anchor)==1, 'info row anchor not found'
s=s.replace(anchor,
  "    + `<div><dt>完整性</dt><dd>completeness_evidence（offset 分页）</dd></div>`\n"+anchor,1)
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc092-case-info-audit && bun tools/scan-forbidden.mjs > "$OUT/nc-info-audit-scan.log" 2>&1)
(cd /tmp/nc092-case-info-audit && bun test tests/v092.test.js > "$OUT/nc-info-audit-test.log" 2>&1)
check_red "NC-info-audit (scan)" "$OUT/nc-info-audit-scan.log"
check_red "NC-info-audit (v092 guard)" "$OUT/nc-info-audit-test.log"

# --- NC-dup-notice: restore the duplicate accumulating conclusion ----------
cp -r "$BASE" /tmp/nc092-case-dup-notice
python3 - /tmp/nc092-case-dup-notice/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
# v1.1.0 moved the sentence out of the accumulating card: it is only rendered
# when `!accumulating`, so setting its text alone changes nothing. The control
# has to restore BOTH halves of the old behaviour — the text and the condition.
anchor = "  const sentence = accumulating\n    ? ''"
assert s.count(anchor)==1, 'sentence anchor not found'
s = s.replace(anchor, "  const sentence = accumulating\n    ? '还在积累，暂时给不出数字'", 1)
cond = '${noNumber && !accumulating && sentence ?'
assert s.count(cond)==1, 'sentence render condition anchor not found'
s = s.replace(cond, '${noNumber && sentence ?', 1)
open(p,'w',encoding='utf-8').write(s)
PY
# A-19 moved this guard out of v092: the duplicate sentence is now pinned by
# d59_guard.test.js and epoch_window.test.js (the test file changed, not the rule).
(cd /tmp/nc092-case-dup-notice && bun test tests/d59_guard.test.js tests/epoch_window.test.js > "$OUT/nc-dup-notice-test.log" 2>&1)
check_red "NC-dup-notice (v092 guard)" "$OUT/nc-dup-notice-test.log"

echo "===== RESULT ====="
if [ "$RED" -eq 0 ]; then
  echo "ALL NEGATIVE CONTROLS RED (as required). Raw logs: $OUT"
  exit 0
fi
echo "$RED negative control(s) FAILED to go red" >&2
exit 1
