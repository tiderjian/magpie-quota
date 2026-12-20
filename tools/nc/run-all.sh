#!/bin/sh
# Run every negative-control suite and fail if ANY case is a RED MISS.
#
# Why this exists: each NC tampers a source file and expects a gate to go red,
# so every NC carries a source anchor. Refactors silently break those anchors,
# and a broken anchor reads as "the gate is fine" unless someone looks. QA found
# five stale anchors (NC-C1, NC-visibility, NC-layer, NC-empty-table, NC-codes)
# only after the code had shipped through two review rounds. This runner makes
# the whole suite one command, and a RED MISS is a hard failure.
#
#   sh tools/nc/run-all.sh          # all suites, summary at the end
set -u
export PATH=/root/.bun/bin:$PATH
DIR=$(cd "$(dirname "$0")" && pwd)
MISS=0
FAILED=""
CASES=0
# 评审 §11.2：删掉整个用例文件也会 PASS，所以用例总数必须钉死
EXPECT_CASES=${EXPECT_CASES:-34}
for f in run-nc.sh run-nc-v090.sh run-nc-v091.sh run-nc-v092.sh run-nc-v093.sh run-nc-v094.sh run-nc-v144.sh; do
  echo "########## $f"
  if ! sh "$DIR/$f" > "/tmp/nc-$f.log" 2>&1; then
    MISS=$((MISS + 1)); FAILED="$FAILED $f"
    grep -E 'RED  MISS|ANCHOR|FAILED to go red|FAILED' "/tmp/nc-$f.log" | head -8
  fi
  N=$(grep -cE 'RED  OK' "/tmp/nc-$f.log"); CASES=$((CASES + N))
  echo "  cases red: $N"
done
if [ "$MISS" -ne 0 ]; then
  echo "NC SUITE: FAIL — $MISS suite(s) with a miss:$FAILED" >&2
  exit 1
fi
if [ "$CASES" -ne "$EXPECT_CASES" ]; then
  echo "NC SUITE: FAIL — $CASES cases red, expected $EXPECT_CASES (a case was deleted or never ran)" >&2
  exit 1
fi
echo "NC SUITE: PASS ($CASES cases verified red, no stale anchors)"
