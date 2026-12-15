#!/bin/sh
# A-19 ⑮ (v0.9.3) — module-semantics gate.
#
#   sh tools/check-syntax.sh
#
# Why this exists: 0.9.2 shipped a src/render.js with TWO top-level
# `export function renderCreditsSection`. Bun tolerates duplicate function
# declarations (last one wins), so `bun test` / golden / forbidden-scan / the
# negative controls were all GREEN — but V8 throws `SyntaxError: Identifier
# 'renderCreditsSection' has already been declared`, and the real browser went
# WHITE SCREEN (the whole `page/ui.js -> ./src/render.js` import chain failed).
#
# `node --check` parses each file in ES-module semantics (package.json has
# "type": "module"), so a duplicate top-level binding is a hard SyntaxError.
# Every `.js` under src/ and page/ is checked; ANY failure exits non-zero.
#
# This is the checker the delivery report must paste the output of. The pure
# static duplicate-declaration test (no runtime tolerance involved) lives in
# tests/top_level_dup.test.js and runs as part of `bun test`.

set -u

REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO"

# node is the V8 parser this gate depends on. It is NOT bun (bun is the blind
# spot). Prefer an explicit NODE_BIN, else whatever is on PATH.
NODE_BIN=${NODE_BIN:-node}
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "CHECK-SYNTAX: FAIL — '$NODE_BIN' not found on PATH." >&2
  echo "  This gate needs V8's node --check (bun tolerates the duplicate that whitescreens the page)." >&2
  echo "  Install nodejs or set NODE_BIN=/path/to/node." >&2
  exit 2
fi
echo "parser: $NODE_BIN $($NODE_BIN --version 2>&1) (ES module semantics via package.json type=module)"

fail=0
checked=0
for f in src/*.js page/*.js; do
  [ -f "$f" ] || continue
  checked=$((checked + 1))
  if out=$("$NODE_BIN" --check "$f" 2>&1); then
    printf '  OK   %s\n' "$f"
  else
    printf '  FAIL %s\n' "$f" >&2
    printf '%s\n' "$out" >&2
    fail=$((fail + 1))
  fi
done

echo "checked $checked file(s)"
if [ "$fail" -ne 0 ]; then
  echo "CHECK-SYNTAX: FAIL ($fail file(s) have a SyntaxError)" >&2
  exit 1
fi
echo "CHECK-SYNTAX: PASS (all $checked files parse in V8 module semantics)"
