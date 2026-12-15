#!/bin/sh
# Real negative controls for v0.9.0 / SPEC 167a89c (A-19).
# Every case: copy the CURRENT source -> TAMPER A REAL SOURCE FILE -> actually
# run `bun test` -> capture RAW output. A simulated flag flip does NOT count.
# Tampered copies live in /tmp, never under the repo's out/.
#
#   NC-layer  — move the 统计明细 table from layer 3 to layer 1 (open card)
#               -> the A-14 guards in v090.test.js / d59_guard.test.js go RED.
#   NC-codes  — replace the ONE human line with a per-English-code list
#               -> the forbidden-term zero-hit guard in v090.test.js goes RED.
#
# A case is a REAL negative control only if the baseline is green and the
# tampered run is RED (exit != 0). The script prints PASS/FAIL for each.
set -u
export PATH=/root/.bun/bin:$PATH
# 评审 §11.2：绝对路径会让导出树/CI 里跑的是 live 树，结论与被测提交无关
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-0.9.0
BASE=/tmp/nc090-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc090-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

RED=0
check_red () {
  if grep -Eq '[0-9]+ tests? failed|\(fail\)|^error:' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- negative control did NOT go red!"
    RED=$((RED+1))
  fi
}

echo "===== BASELINE (untampered, v090 + A-14 guards) ====="
cd "$BASE" && bun test tests/v090.test.js tests/d59_guard.test.js > "$OUT/baseline.log" 2>&1
echo "baseline exit=$?"; tail -4 "$OUT/baseline.log"
if grep -Eq '[0-9]+ tests? failed|\(fail\)' "$OUT/baseline.log"; then
  echo "BASELINE IS NOT GREEN — negative controls would be meaningless" >&2
  exit 2
fi

# --- NC-layer: move the 统计明细 fold's content into the open card (layer 1) -
cp -r "$BASE" /tmp/nc090-case-layer
python3 - /tmp/nc090-case-layer/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
# Remove the layer-3 `<details ... data-layer="3">` wrapper but KEEP its content:
# the summary+table now sit in the OPEN part of the v2 card (layer 1/2).
old='''    <details class="collapse collapse-arrow tech" data-layer="3">
      <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary>'''
new='''    <div class="collapse collapse-arrow tech">
      <summary class="mb-4 border-b border-base-300 py-2.5 text-sm font-semibold">统计明细</summary> <!-- NEGATIVE CONTROL NC-layer: no data-layer=3 -->'''
assert s.count(old)==1, 'NC-layer anchor not found'
s=s.replace(old,new,1)
# the matching close for this fold is the last </details> before card close;
# turn the specific sequence after 账号×模型 table into </div>
old2='''</tbody></table></div>
    </details>
    </div>
  </div>`;'''
new2='''</tbody></table></div>
    </div>
    </div>
  </div>`;'''
assert s.count(old2)==1, 'NC-layer close anchor not found'
s=s.replace(old2,new2,1)
open(p,'w',encoding='utf-8').write(s)
PY
echo "===== NC-layer (统计明细 moved out of data-layer=3) ====="
cd /tmp/nc090-case-layer && bun test tests/v090.test.js tests/d59_guard.test.js > "$OUT/nc-layer.log" 2>&1
echo "nc-layer exit=$?"; check_red NC-layer "$OUT/nc-layer.log"; grep -E '\(fail\)|tests? failed' "$OUT/nc-layer.log" | head -12

# --- NC-codes: per-English-code list instead of the one human line ----------
cp -r "$BASE" /tmp/nc090-case-codes
python3 - /tmp/nc090-case-codes/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old='''  return `<p class="sub${cls ? ` ${cls}` : ''}">另有 ${esc(n)} 段数据不完整，未计入</p>`;'''
new='''  // NEGATIVE CONTROL NC-codes: enumerate the raw English codes again (A-19 ⑤ regression)
  const keys = Object.keys(d).filter((k) => Number(d[k]) > 0).sort();
  return `<p class="sub">丢弃：${keys.map((k) => `<code>${esc(k)} × ${esc(d[k])}</code>`).join('，')}</p>`;'''
assert s.count(old)==1, 'NC-codes anchor not found'
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
PY
echo "===== NC-codes (English reason codes back in the UI) ====="
cd /tmp/nc090-case-codes && bun test tests/v090.test.js > "$OUT/nc-codes.log" 2>&1
echo "nc-codes exit=$?"; check_red NC-codes "$OUT/nc-codes.log"; grep -E '\(fail\)|tests? failed' "$OUT/nc-codes.log" | head -12

echo "===== summary ====="
echo "negative controls that FAILED to go red: $RED"
for f in baseline nc-layer nc-codes; do
  echo "$f: $OUT/$f.log ($(wc -c < "$OUT/$f.log") bytes)"
done
if [ "$RED" -ne 0 ]; then exit 1; fi
echo "ALL 2 NEGATIVE CONTROLS RED"
