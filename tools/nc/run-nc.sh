#!/bin/sh
# Real negative controls for v0.8.5 / SPEC 403da9f (10 original + 2 new).
# Every case: copy of the CURRENT source -> TAMPER A REAL SOURCE FILE ->
# actually run `bun test` -> capture RAW output. A "simulated red" (in-memory
# flag flip) does NOT count. Tampered copies live in /tmp (NEVER under the
# repo's out/, or the full suite would pick them up); only raw logs are kept
# in out/nc-0.8.2/ for the reviewer.
#
#   NC-1      — revert transition pairing to FIXED GRID (pair every adjacent
#               sample) -> estimate_v2 pairing + NC-2a numeric guards RED.
#   NC-2      — pair same-left adjacent samples -> pairing + NC-2a numeric RED.
#   NC-3      — price a MIXED-MODEL interval -> mixed-model guard RED.
#   NC-C1     — put the hardcoded "65 秒" back into the v2 card phrase ->
#               C1 cadence tests RED (120/1800/no-field cases).
#   NC-span   — drop the span>6h term from lowSample -> span-threshold RED.
#   NC-samerun — make sameValueRunMax always return 1 -> run guards RED.
#   NC-gap    — remove the sampling_gap hard guard (the continue) -> the gap
#               drop tests in v082.go RED (NEW in v0.8.2).
#   NC-median — revert the badge gate from span_MAX back to span_median -> the
#               max-vs-median badge test in v082.go RED (NEW in v0.8.2).
#   NC-allgap (NEW v0.8.4) — "any gap anywhere drops ALL intervals" -> the
#               clean-intervals-survive test in v084.test.js RED.
#   NC-leftedge (NEW v0.8.4) — scan the gap window inclusive of the left
#               endpoint (`qa >= a0`) -> the pairing-boundary test RED.
#   NC-visibility (NEW v0.8.5) — restrict dropped visibility to `status==='ok'`
#               only (the 0.8.4 regression) -> the (b)/(c)/accumulating
#               no-number-cause tests in v085.test.js RED.
#   NC-layer (NEW v0.8.5) — print the dropped summary in layer 1 instead of
#               the data-layer=3 fold -> the A-14 guard in v085.test.js RED.
#
# A case is a REAL negative control only if: baseline is green for that file
# and the tampered run is RED (exit != 0). The script prints PASS/FAIL for each.
set -u
export PATH=/root/.bun/bin:$PATH
# 评审 §11.2：绝对路径会让导出树/CI 里跑的是 live 树，结论与被测提交无关
REPO=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$REPO/out/nc-0.8.5
BASE=/tmp/nc085-base
mkdir -p "$OUT"
rm -rf "$BASE" /tmp/nc085-case-*
mkdir -p "$BASE"
(cd "$REPO" && tar --exclude=.git --exclude=out --exclude=node_modules -cf - .) | (cd "$BASE" && tar -xf -)

RED=0
check_red () {
  # $1 = label, $2 = log file
  if grep -Eq '[0-9]+ tests? failed|^error:|\(fail\)' "$2"; then
    echo "  RED  OK   $1"
  else
    echo "  RED  MISS $1  <-- negative control did NOT go red!"
    RED=$((RED+1))
  fi
}

echo "===== BASELINE (untampered source, v081 + v082 + v084 + v085 + estimate_v2) ====="
cd "$BASE" && bun test tests/v081.test.js tests/v082.test.js tests/v084.test.js tests/v085.test.js tests/estimate_v2.test.js > "$OUT/baseline.log" 2>&1
echo "baseline exit=$?"; tail -4 "$OUT/baseline.log"
if grep -Eq '[0-9]+ tests? failed|\(fail\)' "$OUT/baseline.log"; then
  echo "BASELINE IS NOT GREEN — negative controls would be meaningless" >&2
  exit 2
fi

# --- NC-1: fixed grid — every adjacent sample becomes a transition ---------
cp -r "$BASE" /tmp/nc085-case-1
python3 - /tmp/nc085-case-1/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="""  const transitions = [];
  for (let i = 1; i < points.length; i += 1) {
    if (Number(points[i].left) !== Number(points[i - 1].left)) transitions.push(points[i]);
  }"""
new="""  const transitions = [];
  // NEGATIVE CONTROL NC-1: fixed grid — pair every adjacent sample.
  for (let i = 1; i < points.length; i += 1) transitions.push(points[i]);"""
assert s.count(old)==1, 'NC-1 anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-1 (fixed grid) ====="
cd /tmp/nc085-case-1 && bun test tests/v081.test.js tests/estimate_v2.test.js > "$OUT/nc-1.log" 2>&1
echo "nc-1 exit=$?"; check_red NC-1 "$OUT/nc-1.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-1.log" | head -12

# --- NC-2: same-left adjacent samples ALSO pair ----------------------------
cp -r "$BASE" /tmp/nc085-case-2
python3 - /tmp/nc085-case-2/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="if (Number(points[i].left) !== Number(points[i - 1].left)) transitions.push(points[i]);"
new="if (Number(points[i].left) === Number(points[i - 1].left)) transitions.push(points[i]); // NEGATIVE CONTROL NC-2"
assert s.count(old)==1, 'NC-2 anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-2 (same-left pairs; numeric guard must go RED) ====="
cd /tmp/nc085-case-2 && bun test tests/v081.test.js tests/estimate_v2.test.js > "$OUT/nc-2.log" 2>&1
echo "nc-2 exit=$?"; check_red NC-2 "$OUT/nc-2.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-2.log" | head -12

# --- NC-3: a mixed-model interval is priced -------------------------------
cp -r "$BASE" /tmp/nc085-case-3
python3 - /tmp/nc085-case-3/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="if (models.length > 1) { dropped.mixed_model += 1; continue; }"
new="if (false) { dropped.mixed_model += 1; continue; } // NEGATIVE CONTROL NC-3"
assert s.count(old)==1, 'NC-3 anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-3 (mixed model priced) ====="
cd /tmp/nc085-case-3 && bun test tests/estimate_v2.test.js > "$OUT/nc-3.log" 2>&1
echo "nc-3 exit=$?"; check_red NC-3 "$OUT/nc-3.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-3.log" | head -12

# --- NC-C1: hardcode the cadence phrase back to "65 秒" --------------------
cp -r "$BASE" /tmp/nc085-case-c1
python3 - /tmp/nc085-case-c1/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
# A-19 (v0.9.0) removed the cadence sentence from the v2 card entirely, so the
# old tamper (hardcoding 「65 秒直读」 in the ⓘ fold) no longer touches a card the
# guard looks at. The guard is now "the v2 card prints no cadence/source
# mechanism", so the control puts that sentence BACK into the v2 fold.
old='${v2DetailHtml(acc, options.tzOffsetMinutes)}'
new='<p class="sub">每 65 秒直读一次 <!-- NEGATIVE CONTROL NC-C1 --></p>${v2DetailHtml(acc, options.tzOffsetMinutes)}'
assert s.count(old)==1, 'NC-C1 anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-C1 (hardcoded 65 秒 back) ====="
cd /tmp/nc085-case-c1 && bun test tests/v081.test.js > "$OUT/nc-c1.log" 2>&1
echo "nc-c1 exit=$?"; check_red NC-C1 "$OUT/nc-c1.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-c1.log" | head -12

# --- NC-span: remove the span>6h term from lowSample -----------------------
cp -r "$BASE" /tmp/nc085-case-span
python3 - /tmp/nc085-case-span/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="  return n < LOW_SAMPLE_INTERVALS || sumDelta < LOW_SAMPLE_SUM_DELTA || longSpan;"
new="  return n < LOW_SAMPLE_INTERVALS || sumDelta < LOW_SAMPLE_SUM_DELTA; // NEGATIVE CONTROL NC-span"
assert s.count(old)==1, 'NC-span anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-span (span gate removed) ====="
cd /tmp/nc085-case-span && bun test tests/v081.test.js tests/v082.test.js > "$OUT/nc-span.log" 2>&1
echo "nc-span exit=$?"; check_red NC-span "$OUT/nc-span.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-span.log" | head -12

# --- NC-samerun: sameValueRunMax always 1 ---------------------------------
cp -r "$BASE" /tmp/nc085-case-samerun
python3 - /tmp/nc085-case-samerun/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="""  let best = 0;
  let run = 0;
  let prev = null;
  let have = false;
  for (const p of (Array.isArray(points) ? points : [])) {"""
new="""  let best = 0;
  let run = 0;
  let prev = null;
  let have = false;
  return 1; // NEGATIVE CONTROL NC-samerun: never count the run
  for (const p of (Array.isArray(points) ? points : [])) {"""
assert s.count(old)==1, 'NC-samerun anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-samerun (always 1) ====="
cd /tmp/nc085-case-samerun && bun test tests/v081.test.js > "$OUT/nc-samerun.log" 2>&1
echo "nc-samerun exit=$?"; check_red NC-samerun "$OUT/nc-samerun.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-samerun.log" | head -12

# --- NC-gap (NEW v0.8.2): remove the sampling_gap hard guard ---------------
cp -r "$BASE" /tmp/nc085-case-gap
python3 - /tmp/nc085-case-gap/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="    if (hasGap) { dropped.sampling_gap += 1; continue; }"
new="    if (false) { dropped.sampling_gap += 1; continue; } // NEGATIVE CONTROL NC-gap: guard removed"
assert s.count(old)==1, 'NC-gap anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-gap (sampling_gap hard guard removed) ====="
cd /tmp/nc085-case-gap && bun test tests/v082.test.js > "$OUT/nc-gap.log" 2>&1
echo "nc-gap exit=$?"; check_red NC-gap "$OUT/nc-gap.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-gap.log" | head -12

# --- NC-median (NEW v0.8.2): badge keyed off median again -------------------
cp -r "$BASE" /tmp/nc085-case-median
python3 - /tmp/nc085-case-median/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="    acc.low_sample = lowSample(intervals.length, acc.sum_delta, acc.span_max_seconds);"
new="    acc.low_sample = lowSample(intervals.length, acc.sum_delta, acc.span_median_seconds); // NEGATIVE CONTROL NC-median"
assert s.count(old)==1, 'NC-median anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-median (badge keyed off median, not max) ====="
cd /tmp/nc085-case-median && bun test tests/v082.test.js > "$OUT/nc-median.log" 2>&1
echo "nc-median exit=$?"; check_red NC-median "$OUT/nc-median.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-median.log" | head -12

# --- NC-allgap (NEW v0.8.4): "any gap anywhere drops every interval" --------
cp -r "$BASE" /tmp/nc085-case-allgap
python3 - /tmp/nc085-case-allgap/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="    if (hasGap) { dropped.sampling_gap += 1; continue; }"
new="""    // NEGATIVE CONTROL NC-allgap: a gap anywhere drops ALL intervals
    const anyGap = points.some((q) => q.gap_before);
    if (anyGap) { dropped.sampling_gap += 1; continue; }"""
assert s.count(old)==1, 'NC-allgap anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-allgap (drop everything once any gap exists) ====="
cd /tmp/nc085-case-allgap && bun test tests/v084.test.js > "$OUT/nc-allgap.log" 2>&1
echo "nc-allgap exit=$?"; check_red NC-allgap "$OUT/nc-allgap.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-allgap.log" | head -12

# --- NC-leftedge (NEW v0.8.4): inclusive-left gap scan ----------------------
cp -r "$BASE" /tmp/nc085-case-leftedge
python3 - /tmp/nc085-case-leftedge/src/estimate-v2.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="      if (qa > a0 && qa <= a1 && q.gap_before) { hasGap = true; break; }"
new="      if (qa >= a0 && qa <= a1 && q.gap_before) { hasGap = true; break; } // NEGATIVE CONTROL NC-leftedge"
assert s.count(old)==1, 'NC-leftedge anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-leftedge (gap scan inclusive of left endpoint) ====="
cd /tmp/nc085-case-leftedge && bun test tests/v084.test.js > "$OUT/nc-leftedge.log" 2>&1
echo "nc-leftedge exit=$?"; check_red NC-leftedge "$OUT/nc-leftedge.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-leftedge.log" | head -12

# --- NC-visibility (NEW v0.8.5): restrict to status==='ok' (the 0.8.4 bug) --
cp -r "$BASE" /tmp/nc085-case-visibility
python3 - /tmp/nc085-case-visibility/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old="""    const sourceDropped = droppedLossCount(v1Dropped) > 0 ? v1Dropped
      : (v2NoNumber ? (v2.dropped || {}) : null);"""
new="""    // NEGATIVE CONTROL NC-visibility: only a v2 card WITH a number renders the
    // dropped counters (the exact v0.8.4 regression: silent when the fold is
    // hidden behind a number the reader already trusts)
    const sourceDropped = (v2 && v2.status === 'ok' && !isNil(v2.quota_month))
      ? (v2.dropped || {}) : null;"""
assert s.count(old)==1, 'NC-visibility anchor not found'
open(p,'w',encoding='utf-8').write(s.replace(old,new))
PY
echo "===== NC-visibility (ok-only dropped visibility, 0.8.4 regression) ====="
cd /tmp/nc085-case-visibility && bun test tests/v085.test.js > "$OUT/nc-visibility.log" 2>&1
echo "nc-visibility exit=$?"; check_red NC-visibility "$OUT/nc-visibility.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-visibility.log" | head -12

# --- NC-layer (NEW v0.8.5): put the dropped line in layer 1, not layer 3 -----
cp -r "$BASE" /tmp/nc085-case-layer
python3 - /tmp/nc085-case-layer/src/render.js <<'PY'
import sys
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
old1="      ${noNumberBlock}\n"
assert s.count(old1)==1, 'NC-layer anchor1 not found'
s=s.replace(old1,'',1)
old2='<p class="acct-says sub">${esc(sentence)}</p>'
new2='<p class="acct-says sub">${esc(sentence)}</p>${options.droppedHtml || \'\'} <!-- NEGATIVE CONTROL NC-layer -->'
assert s.count(old2)==1, 'NC-layer anchor2 not found'
s=s.replace(old2,new2,1)
open(p,'w',encoding='utf-8').write(s)
PY
echo "===== NC-layer (dropped summary moved to layer 1) ====="
cd /tmp/nc085-case-layer && bun test tests/v085.test.js > "$OUT/nc-layer.log" 2>&1
echo "nc-layer exit=$?"; check_red NC-layer "$OUT/nc-layer.log"; grep -E '\(fail\)|tests? failed|pass$|fail$' "$OUT/nc-layer.log" | head -12

echo "===== summary ====="
echo "negative controls that FAILED to go red: $RED"
for f in baseline nc-1 nc-2 nc-3 nc-c1 nc-span nc-samerun nc-gap nc-median nc-allgap nc-leftedge nc-visibility nc-layer; do
  echo "$f: $OUT/$f.log ($(wc -c < "$OUT/$f.log") bytes)"
done
if [ "$RED" -ne 0 ]; then exit 1; fi
echo "ALL 12 NEGATIVE CONTROLS RED"
