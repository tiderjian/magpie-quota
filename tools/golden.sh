#!/bin/sh
# Dual-implementation golden run: the Python prototype vs this JS port, one snapshot.
#
#   sh tools/golden.sh                  # compare against the committed baseline
#   sh tools/golden.sh --update         # move the baseline to this PROTO_COMMIT
#   PROTO_COMMIT=<sha> sh tools/golden.sh --update   # a newer prototype, same JS
#
# Both halves are hermetic:
#
#   * the Python half is a clean export of one commit (`git archive`, never the
#     prototype's working tree — it is a live repo and a half-applied change
#     there must not move this baseline), run in `python:3.12` so the baseline
#     does not depend on the host's interpreter or site-packages;
#   * the JS half runs in `oven/bun:1` (the host has no node/bun).
#
# Exit 0 means the two reports are equal — every key, string, integer and float
# (rtol 0). The JS side is never adjusted to fit: to move a baseline you change
# the pinned commit (`--update`), and the four headline numbers are re-recorded
# from the new Python output, not edited in a test.
#
# Nothing here talks to a gateway: the input is a committed snapshot whose
# sha256 is checked before anything is computed.

set -eu

REPO=$(cd "$(dirname "$0")/.." && pwd)
PROTO=${PROTO:-$REPO/../proto}
FIXTURE=${MAGPIE_FIXTURE:-$PROTO/fixtures/synthetic-20260615/snapshot.json}
OUT=${OUT:-$REPO/out/golden}
BUN_IMAGE=${BUN_IMAGE:-oven/bun:1}
PYTHON_IMAGE=${PYTHON_IMAGE:-python:3.12-slim}
EXPECT_SHA=c2df31d3e86d009511f784e0a9cd4327c4b5d76781c74bbf89088693dcc6a0a5
PROTO_COMMIT=${PROTO_COMMIT:-4e9274c}
EXPECT_VERSION=${EXPECT_VERSION:-0.4.3.1}
# SPEC A-11: the epoch filter is a no-op for data it predates, so the harness
# names one *before* the fixture and the comparison still holds. Passing it
# explicitly (rather than leaving the option out) is the point: the flag path is
# exercised on every golden run, and the four headline numbers are the proof that
# a pre-epoch epoch changes nothing.
DATA_SINCE=${DATA_SINCE:-2020-01-01T00:00:00Z}
UPDATE=no
for arg in "$@"; do
  case "$arg" in
    --update) UPDATE=yes ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

mkdir -p "$OUT"

if [ ! -f "$FIXTURE" ]; then
  echo "fixture not found: $FIXTURE" >&2
  echo "clone the prototype next door (../proto) or set MAGPIE_FIXTURE" >&2
  exit 2
fi

got=$(sha256sum "$FIXTURE" | cut -d' ' -f1)
if [ "$got" != "$EXPECT_SHA" ]; then
  echo "fixture sha256 $got != expected $EXPECT_SHA" >&2
  echo "the golden numbers are only meaningful for this exact snapshot" >&2
  exit 2
fi

# --- the Python half: an export of exactly one commit, in python:3.12 ---------
TREE="$OUT/py-tree"
rm -rf "$TREE"
mkdir -p "$TREE"
git -C "$PROTO" archive "$PROTO_COMMIT" | tar -x -C "$TREE"
if [ ! -f "$TREE/fixtures/synthetic-20260615/snapshot.json" ]; then
  mkdir -p "$TREE/fixtures/synthetic-20260615"
  cp "$FIXTURE" "$TREE/fixtures/synthetic-20260615/snapshot.json"
fi

echo "== python (proto export of $PROTO_COMMIT, $PYTHON_IMAGE)"
docker run --rm -v "$TREE":/py -w /py "$PYTHON_IMAGE" sh -c "
  set -e
  v=\$(PYTHONPATH=/py python -c 'import mqproto; print(mqproto.__version__)')
  if [ \"\$v\" != '$EXPECT_VERSION' ]; then
    echo \"the exported prototype is v\$v, this baseline is pinned to v$EXPECT_VERSION\" >&2
    exit 2
  fi
  python -c 'import sys; print(sys.version.split()[0])' > /tmp/pyver 2>/dev/null || true
  PYTHONPATH=/py python -m mqproto run --snapshot /py/fixtures/synthetic-20260615/snapshot.json \
    --json --out-dir /tmp/py
" > "$OUT/py.json"
echo "   $(wc -c < "$OUT/py.json") bytes"

# --- the JS half: the same snapshot through this port ------------------------
echo "== js (bun in $BUN_IMAGE)"
docker run --rm -v "$(dirname "$REPO")":/w -w /w/plugin "$BUN_IMAGE" \
  bun src/cli.mjs estimate --snapshot "/w/$(realpath --relative-to="$(dirname "$REPO")" "$FIXTURE")" \
  --data-since "$DATA_SINCE" --json \
  > "$OUT/js.json"
echo "   $(wc -c < "$OUT/js.json") bytes"

echo "== compare (rtol 0)"
if python3 "$REPO/tools/compare_json.py" "$OUT/py.json" "$OUT/js.json" --rtol 0; then
  echo "GOLDEN PASS: the JS port reproduces the Python report exactly"
else
  echo "GOLDEN FAIL: see the paths above" >&2
  echo "the JS side is not adjusted to fit; move the baseline with --update instead" >&2
  exit 1
fi

echo "== headline numbers (both implementations)"
python3 - "$OUT/js.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
for m in r["monthly"]:
    if m["status"] == "ok":
        print(f"   {m['pin']:<22} {m['quota_month']:>18} "
              f"[{m['quota_month_low']} .. {m['quota_month_high']}] {m['basis_window']}")
    else:
        print(f"   {m['pin']:<22} {'not estimable':>18} {','.join(m['reasons'])}")
PY

# --- record the baseline: the report, its provenance, and the headline numbers --
#
# D-39 #2: the provenance records **both** halves of the version pair — the JS
# port that produced `out/js.json` (this repository, its commit and its package
# version) and the Python reference implementation the expected report came from.
# One number cannot answer "what is running": 0.4.4/0.4.3.1 is a deliberate pair.
# The plugin commit is only known when this is a git checkout; an exported tarball
# records it as `unknown` rather than inventing one.
if [ "$UPDATE" = yes ]; then
  cp "$OUT/py.json" "$REPO/golden/report-python.json"
  PLUGIN_VERSION=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' \
    "$REPO/package.json")
  PLUGIN_COMMIT=$(git -C "$REPO" rev-parse --short HEAD 2>/dev/null || echo unknown)
  if [ "$(git -C "$REPO" status --porcelain 2>/dev/null | head -c 1)" != "" ]; then
    PLUGIN_COMMIT="$PLUGIN_COMMIT-dirty"
  fi
  # D-33: the SPEC baseline is a fact of the code, not a note in a changelog.
  # Read the pin from src/version.js so provenance and the running build cannot
  # disagree; version_pair.test.js asserts the two are equal.
  SPEC_COMMIT=$(sed -n "s/^export const SPEC_COMMIT = '\([^']*\)';.*/\1/p" "$REPO/src/version.js" | head -1)
  if [ -z "$SPEC_COMMIT" ]; then
    echo "SPEC_COMMIT not found in src/version.js" >&2; exit 2
  fi
  python3 - "$OUT/py.json" "$REPO/golden/report-python.json" "$PROTO_COMMIT" \
    "$EXPECT_VERSION" "$PYTHON_IMAGE" "$EXPECT_SHA" "$PLUGIN_VERSION" "$PLUGIN_COMMIT" \
    "$SPEC_COMMIT" > "$REPO/golden/provenance.json" <<'PY'
import hashlib, json, sys
py, golden, commit, version, image, snap_sha, plugin_version, plugin_commit, spec_commit = sys.argv[1:10]
r = json.load(open(py))
data = open(golden, "rb").read()
out = {
    "reference": {
        "repo": "mqproto (Python prototype)",
        "commit": commit,
        "version": version,
        "style": "git archive of the commit, run in the image named below",
        "image": image,
        "command": ("python -m mqproto run --snapshot /py/fixtures/synthetic-20260615/snapshot.json "
                    "--json --out-dir /tmp/py"),
    },
    # the other half of the pair (D-39 #2): which JS port produced out/js.json
    "plugin": {
        "repo": "magpie-quota (this repository)",
        "version": plugin_version,
        "commit": plugin_commit,
        "spec_commit": spec_commit,
    },
    "snapshot": {
        "path": "fixtures/synthetic-20260615/snapshot.json",
        "sha256": snap_sha,
        "collected_at": r.get("meta", {}).get("collected_at"),
    },
    "report": {
        "file": "golden/report-python.json",
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "tool_version": r.get("meta", {}).get("tool_version"),
    },
    # recorded so the test never hard-codes a number: it asserts the JS output
    # matches what this baseline actually produced
    "headline": {
        m["pin"]: m["quota_month"] for m in r.get("monthly", []) if m["status"] == "ok"
    },
}
print(json.dumps(out, indent=2, ensure_ascii=False))
PY
  echo "   baseline recorded: golden/report-python.json + golden/provenance.json (proto $PROTO_COMMIT)"
fi
