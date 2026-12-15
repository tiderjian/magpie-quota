#!/bin/sh
# Real negative controls for v0.9.3 / SPEC 3b0c393 — the P0 white-screen.
# Each case: copy CURRENT source -> TAMPER A REAL SOURCE FILE -> actually run
# the gate -> require it goes RED. A simulated flag flip does not count.
#
#   NC-dup-fn     — re-inject a second top-level `export function
#                   renderCreditsSection` into src/render.js (the exact 0.9.2
#                   P0). tools/check-syntax.sh + tools/browser-check.sh +
#                   tests/top_level_dup.test.js must ALL go RED.
#   NC-folded-col — put 本段折算 back as a 6th column -> scan stays clean
#                   (the word is not in the banned list) but the v090/v091
#                   guards go RED.
#
set -u
export PATH=/root/.bun/bin:$PATH
NODE_BIN=${NODE_BIN:-node}
# 评审 §11.2：绝对路径会让导出树/CI 里跑的是 live 树，结论与被测提交无关
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-0.9.3
BASE=/tmp/nc093-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc093-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

RED=0
check_red () {
  if grep -Eq 'CHECK-SYNTAX: FAIL|BROWSER-CHECK: FAIL|SyntaxError|already been declared|[0-9]+ tests? failed|\(fail\)|^error:' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- negative control did NOT go red!"
    RED=$((RED+1))
  fi
}

echo "===== BASELINE (untampered, all three gates) ====="
(cd "$BASE" && sh tools/check-syntax.sh > "$OUT/baseline-syntax.log" 2>&1); bs=$?
(cd "$BASE" && sh tools/browser-check.sh > "$OUT/baseline-browser.log" 2>&1); bb=$?
(cd "$BASE" && bun test tests/top_level_dup.test.js > "$OUT/baseline-dup.log" 2>&1); bd=$?
echo "baseline syntax=$bs browser=$bb dup-test=$bd"
tail -1 "$OUT/baseline-syntax.log"; tail -1 "$OUT/baseline-browser.log"; tail -3 "$OUT/baseline-dup.log"
if [ "$bs" -ne 0 ] || [ "$bb" -ne 0 ] || [ "$bd" -ne 0 ]; then
  echo "BASELINE IS NOT GREEN — negative controls would be meaningless" >&2
  exit 2
fi

# --- NC-dup-fn: re-inject the exact 0.9.2 duplicate top-level declaration ----
cp -r "$BASE" /tmp/nc093-case-dup-fn
python3 - /tmp/nc093-case-dup-fn/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
# insert a SECOND top-level export function with a distinct body so it is a
# genuine duplicate binding (V8 SyntaxError), not a syntax typo.
dup = "\nexport function renderCreditsSection(credits) { return ''; }\n"
s = s + dup
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc093-case-dup-fn && sh tools/check-syntax.sh > "$OUT/nc-dup-fn-syntax.log" 2>&1)
(cd /tmp/nc093-case-dup-fn && sh tools/browser-check.sh > "$OUT/nc-dup-fn-browser.log" 2>&1)
(cd /tmp/nc093-case-dup-fn && bun test tests/top_level_dup.test.js > "$OUT/nc-dup-fn-test.log" 2>&1)
check_red "NC-dup-fn (node --check gate)" "$OUT/nc-dup-fn-syntax.log"
check_red "NC-dup-fn (real browser gate)" "$OUT/nc-dup-fn-browser.log"
check_red "NC-dup-fn (static dup test)" "$OUT/nc-dup-fn-test.log"

# --- NC-folded-col: restore the non-additive 本段折算 column ----------------
cp -r "$BASE" /tmp/nc093-case-folded-col
python3 - /tmp/nc093-case-folded-col/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
import re
pat = re.compile(r'<th[^>]*>Token 消耗</th>')
assert len(pat.findall(s)) == 1, '5-col header anchor not found'
s = pat.sub('<th class="py-3 text-right">Token 消耗</th><th class="py-3">本段折算</th>', s, count=1)
open(p,'w',encoding='utf-8').write(s)
PY
(cd /tmp/nc093-case-folded-col && bun test tests/v090.test.js tests/v091.test.js > "$OUT/nc-folded-col-test.log" 2>&1)
check_red "NC-folded-col (v090/v091 guard)" "$OUT/nc-folded-col-test.log"

echo "===== RESULT ====="
if [ "$RED" -eq 0 ]; then
  echo "ALL NEGATIVE CONTROLS RED (as required). Raw logs: $OUT"
  exit 0
fi
echo "$RED negative control(s) FAILED to go red" >&2
exit 1
