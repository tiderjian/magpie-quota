#!/bin/sh
# Extract the golden snapshot from the pinned prototype commit, by hash.
#
#   sh tools/fixture.sh          # -> fixture/snapshot.json (git-ignored, 23 MB)
#
# The snapshot is not committed here (23 MB of real usage), but it must be the
# exact bytes the baseline was computed from. So it is taken with `git cat-file`
# from the pinned commit and checked against the sha256 recorded in
# golden/provenance.json — not copied from a working tree that may have moved.
#
# tests/helpers.js looks in fixture/snapshot.json first, so after this the test
# suite needs no sibling checkout at all.
set -eu

REPO=$(cd "$(dirname "$0")/.." && pwd)
PROTO=${PROTO:-$REPO/../proto}
PROTO_COMMIT=${PROTO_COMMIT:-$(python3 -c "import json;print(json.load(open('$REPO/golden/provenance.json'))['reference']['commit'])")}
EXPECT_SHA=$(python3 -c "import json;print(json.load(open('$REPO/golden/provenance.json'))['snapshot']['sha256'])")
PATH_IN_REPO=fixtures/synthetic-20260615/snapshot.json
OUT_DIR=$REPO/fixture
OUT=$OUT_DIR/snapshot.json

mkdir -p "$OUT_DIR"
git -C "$PROTO" cat-file -p "$PROTO_COMMIT:$PATH_IN_REPO" > "$OUT"

got=$(sha256sum "$OUT" | cut -d' ' -f1)
if [ "$got" != "$EXPECT_SHA" ]; then
  echo "snapshot sha256 $got != the baseline's $EXPECT_SHA (proto $PROTO_COMMIT)" >&2
  rm -f "$OUT"
  exit 2
fi
echo "fixture written: $OUT ($(wc -c < "$OUT") bytes, sha256 ok, proto $PROTO_COMMIT)"
