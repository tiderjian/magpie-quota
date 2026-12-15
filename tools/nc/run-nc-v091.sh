#!/bin/sh
# Real negative controls for v0.9.1 / SPEC 10b36fe (A-19 ⑨⑩).
# Every case: copy CURRENT source -> TAMPER A REAL SOURCE FILE -> actually run
# `bun tools/scan-forbidden.mjs` (and the v091 guard) -> capture RAW output.
# A simulated flag flip does NOT count; the tamper must make a GREEN gate RED.
# Tampered copies live in /tmp, never under the repo's out/.
#
#   NC-glossary  — put the 「术语（表格里那些缩写）」 fold back into render.js
#                  -> the whole-page forbidden scan goes RED (术语).
#   NC-v1tech    — put a v1 technical row (边界精度（ε）) back into the card
#                  -> the whole-page forbidden scan goes RED (边界精度/ε).
#   NC-title     — change a 统计明细 fold title back to 技术细节
#                  -> the scan (技术细节) + tests/v091.test.js go RED.
#
set -u
export PATH=/root/.bun/bin:$PATH
# 评审 §11.2：绝对路径会让导出树/CI 里跑的是 live 树，结论与被测提交无关
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-0.9.1
BASE=/tmp/nc091-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc091-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

RED=0
check_red () {
  if grep -Eq 'FORBIDDEN SCAN: FAIL|[0-9]+ tests? failed|\(fail\)|^error:' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- negative control did NOT go red!"
    RED=$((RED+1))
  fi
}

echo "===== BASELINE (untampered, whole-page scan + v091 guard) ====="
cd "$BASE" && bun tools/scan-forbidden.mjs > "$OUT/baseline-scan.log" 2>&1
bs=$?
cd "$BASE" && bun test tests/v091.test.js > "$OUT/baseline-test.log" 2>&1
bt=$?
echo "baseline scan exit=$bs test exit=$bt"
tail -2 "$OUT/baseline-scan.log"; tail -3 "$OUT/baseline-test.log"
if [ "$bs" -ne 0 ] || [ "$bt" -ne 0 ]; then
  echo "BASELINE IS NOT GREEN — negative controls would be meaningless" >&2
  exit 2
fi

# --- NC-glossary: restore the deleted 术语 fold ------------------------------
cp -r "$BASE" /tmp/nc091-case-glossary
python3 - /tmp/nc091-case-glossary/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
anchor="    + `<div><dt>这是估算</dt><dd>这是估算值，不是精确额度</dd></div>`"
assert s.count(anchor)==1, 'glossary anchor not found'
# Insert a real 术语 fold into the rendered info body (valid template literal).
s=s.replace(anchor,
  anchor + "\n    + `<details class=\"gloss\"><summary>术语（表格里那些缩写）</summary><li>ε</li></details>`",1)
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc091-case-glossary && bun tools/scan-forbidden.mjs > "$OUT/nc-glossary.log" 2>&1)
check_red "NC-glossary (术语 fold restored)" "$OUT/nc-glossary.log"

# --- NC-v1tech: restore a v1 technical row ----------------------------------
cp -r "$BASE" /tmp/nc091-case-v1tech
python3 - /tmp/nc091-case-v1tech/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
anchor="      ${noNumberBlock}"
assert s.count(anchor)==1, 'v1 tech anchor not found'
s=s.replace(anchor,
  "      <div class=\"note\">NC: 边界精度（ε）= 21.7 秒</div>\n"+anchor,1)
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc091-case-v1tech && bun tools/scan-forbidden.mjs > "$OUT/nc-v1tech.log" 2>&1)
check_red "NC-v1tech (边界精度/ε row restored)" "$OUT/nc-v1tech.log"

# --- NC-title: change a 统计明细 title back to 技术细节 ----------------------
cp -r "$BASE" /tmp/nc091-case-title
python3 - /tmp/nc091-case-title/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
import re
pat = re.compile(r'<summary[^>]*>统计明细</summary>')
assert len(pat.findall(s)) >= 1, 'title anchor not found'
s = pat.sub('<summary>技术细节</summary>', s, count=1)
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc091-case-title && bun tools/scan-forbidden.mjs > "$OUT/nc-title.log" 2>&1)
(cd /tmp/nc091-case-title && bun test tests/v091.test.js > "$OUT/nc-title-test.log" 2>&1)
check_red "NC-title (统计明细 -> 技术细节)" "$OUT/nc-title.log"
check_red "NC-title v091 guard" "$OUT/nc-title-test.log"

echo "===== RESULT ====="
if [ "$RED" -eq 0 ]; then
  echo "ALL NEGATIVE CONTROLS RED (as required). Raw logs: $OUT"
  exit 0
fi
echo "$RED negative control(s) FAILED to go red" >&2
exit 1
