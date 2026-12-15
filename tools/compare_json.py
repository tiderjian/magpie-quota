#!/usr/bin/env python3
"""Deep-compare two estimator reports (Python reference vs the JS port).

JSON cannot carry Python's int/float distinction, so equality is asked of the
*values*: strings, keys, array order and nullness must be identical, integers
must be exactly equal, and floats must be equal to within `--rtol`. Every
mismatch is printed with its JSON path, and the exit code is non-zero when
there is any — a "close enough" run is still a failed golden test.

    compare_json.py py-report.json js-report.json [--rtol 1e-12] [--max 40]
"""

from __future__ import annotations

import argparse
import json
import math
import sys

SKIP_KEYS = {
    # these name the implementation, not the estimate
    "tool_version",
}


def is_num(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def compare(a, b, path, out, rtol, max_out):
    if len(out) >= max_out:
        return
    if type(a) is not type(b) and not (is_num(a) and is_num(b)):
        # JSON round-trips ints as ints and floats as floats; a mismatch is a
        # structural difference (e.g. null where a number belongs)
        out.append((path, "type", type(a).__name__, type(b).__name__))
        return
    if isinstance(a, dict):
        ka, kb = set(a), set(b)
        for k in sorted(ka - kb):
            out.append((f"{path}.{k}", "missing in js", summarize(a[k]), None))
        for k in sorted(kb - ka):
            out.append((f"{path}.{k}", "extra in js", None, summarize(b[k])))
        for k in sorted(ka & kb):
            if k in SKIP_KEYS:
                continue
            compare(a[k], b[k], f"{path}.{k}", out, rtol, max_out)
        return
    if isinstance(a, list):
        if len(a) != len(b):
            out.append((path, "length", len(a), len(b)))
        for i, (x, y) in enumerate(zip(a, b)):
            compare(x, y, f"{path}[{i}]", out, rtol, max_out)
        return
    if is_num(a) and is_num(b):
        if isinstance(a, int) and isinstance(b, int):
            if a != b:
                out.append((path, "int", a, b))
            return
        if a == b:
            return
        diff = abs(a - b)
        scale = max(abs(a), abs(b), 1.0)
        if diff / scale <= rtol:
            return
        out.append((path, f"float (rel {diff / scale:.3g})", a, b))
        return
    if a != b:
        out.append((path, "value", summarize(a), summarize(b)))


def summarize(v):
    s = json.dumps(v, ensure_ascii=False)
    return s if len(s) <= 120 else s[:117] + "..."


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("py")
    p.add_argument("js")
    p.add_argument("--rtol", type=float, default=1e-12)
    p.add_argument("--max", type=int, default=40)
    args = p.parse_args()
    with open(args.py, encoding="utf-8") as f:
        py = json.load(f)
    with open(args.js, encoding="utf-8") as f:
        js = json.load(f)

    out = []
    compare(py, js, "$", out, args.rtol, args.max)
    print(f"python : {args.py}")
    print(f"js     : {args.js}")
    if not out:
        print(f"IDENTICAL: no structural or numeric difference (rtol {args.rtol:g})")
        return 0
    print(f"DIFFERENCES: {len(out)}{' (capped)' if len(out) >= args.max else ''}")
    for path, kind, a, b in out:
        print(f"  {path}: {kind}\n    py: {a}\n    js: {b}")
    return 1


if __name__ == "__main__":
    sys.exit(main())
