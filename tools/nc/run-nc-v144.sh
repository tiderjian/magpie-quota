#!/bin/sh
# v1.4.4 (SPEC A-28 / D-73, A-29 / D-74) — real negative controls:
#
#   NC-A28  restore live-list sorting for alias allocation -> a28 tests go red
#   NC-A29  restore the lower bound to dataSince     -> a29 tests go red
#
# Each tamper must hit its anchor exactly once; the baseline must be green
# before the tampered copy is run, otherwise the control means nothing.
set -u
export PATH=/root/.bun/bin:$PATH
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-1.4.4
BASE=/tmp/nc144-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc144-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

tamper () {
  TAMPER="$TAMPER" python3 - "$1/$2" <<'PY'
import sys, os
p = sys.argv[1]
s = open(p, encoding='utf-8').read()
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
  if grep -Eq '[0-9]+ tests? failed|\(fail\)|AssertionError' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- did NOT go red (negative control failed)"
    RED=$((RED+1))
  fi
}

# baseline must be green for both files
(cd "$BASE" && bun test tests/a28_alias_stability.test.js > "$OUT/baseline-a28.log" 2>&1)
echo "baseline a28 exit=$?  $(tail -3 "$OUT/baseline-a28.log" | tr '\n' ' ')"
(cd "$BASE" && bun test tests/a29_window_floor.test.js > "$OUT/baseline-a29.log" 2>&1)
echo "baseline a29 exit=$?  $(tail -3 "$OUT/baseline-a29.log" | tr '\n' ' ')"
if grep -Eq '[0-9]+ tests? failed|\(fail\)' "$OUT/baseline-a28.log" "$OUT/baseline-a29.log"; then
  echo "BASELINE NOT GREEN — negative controls meaningless" >&2
  exit 2
fi

RED=0

# --- NC-A28: allocation goes back to sorting the live account list -------------
cp -r "$BASE" /tmp/nc144-case-a28
TAMPER='OLD = """      const info = this.store.syncAccountAliases(raw, { nowUs: now });
      this.aliaser = new Aliaser(raw, { aliases: info.map });
      this.store.setAccounts(aliasAccounts(raw, info.map).map((a) => ({ ...a, updated_us: now })));"""
NEW = """      const info = this.store.syncAccountAliases(raw, { nowUs: now });
      this.aliaser = new Aliaser(raw);
      this.store.setAccounts(aliasAccounts(raw).map((a) => ({ ...a, updated_us: now })));"""
LABEL = "NC-A28"' tamper /tmp/nc144-case-a28 src/collect.js
(cd /tmp/nc144-case-a28 && bun test tests/a28_alias_stability.test.js > "$OUT/nc-a28.log" 2>&1)
echo "===== NC-A28 exit=$? ====="; check_red NC-A28 "$OUT/nc-a28.log"
echo "  failing assertion:"; grep -E '\(fail\)|Expected:|Received:' "$OUT/nc-a28.log" | head -6

# --- NC-A29: the window lower bound goes back to dataSince --------------------
cp -r "$BASE" /tmp/nc144-case-a29
TAMPER='OLD = """  windowStartUs(nowUs) {
    const floor = floorMinute(Number(nowUs) - RETENTION_SECONDS * 1e6);
    if (this.dataSinceUs === null || this.dataSinceUs === undefined) return floor;
    return Math.max(Number(this.dataSinceUs), floor);
  }"""
NEW = """  windowStartUs(nowUs) {
    const floor = floorMinute(Number(nowUs) - RETENTION_SECONDS * 1e6);
    if (this.dataSinceUs === null || this.dataSinceUs === undefined) return floor;
    return Number(this.dataSinceUs);
  }"""
LABEL = "NC-A29"' tamper /tmp/nc144-case-a29 src/collect.js
(cd /tmp/nc144-case-a29 && bun test tests/a29_window_floor.test.js > "$OUT/nc-a29.log" 2>&1)
echo "===== NC-A29 exit=$? ====="; check_red NC-A29 "$OUT/nc-a29.log"
echo "  failing assertion:"; grep -E '\(fail\)|Expected|Received' "$OUT/nc-a29.log" | head -8

echo "===== RESULT ====="
if [ "$RED" -eq 0 ]; then
  echo "BOTH v1.4.4 NEGATIVE CONTROLS RED (true red, anchors verified)"; exit 0
fi
echo "$RED control(s) failed to go red"; exit 1
