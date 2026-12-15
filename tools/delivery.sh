#!/bin/sh
# Both delivery shapes, over HTTP, from a real database — and screenshots when a
# browser in this environment can reach loopback.
#
#   sh tools/delivery.sh                 # HTTP evidence (always)
#   BROWSER=1 sh tools/delivery.sh       # …plus out/delivery/*.png
#
# What this answers, for the two ways magpie hands a page to a browser:
#
#   1. `magpie web` — the panel is not on 127.0.0.1: it is reverse-proxied under
#      the GUI's origin (`/_magpie/plugin/<token>/_magpie/service/`), prefix
#      stripped, `serviceSelf` naming the proxy root beside every 'self', and
#      magpie's `sandbox allow-scripts; frame-ancestors 'self'` appended. v0.2.5
#      used root-absolute paths, so `/app.js` resolved to the GUI's own root on
#      the real host and the whole panel died with a CORS error.
#   2. the desktop window — the frame navigates straight to
#      `http://127.0.0.1:<port>/`, and the policy of that document is the only
#      thing a browser has; it must name its own origin (a sandboxed document has
#      an opaque one) and must let magpie's window frame it (`wails://localhost`
#      on macOS and Linux, `http://wails.localhost` on Windows).
#
# Needs: docker (oven/bun:1, the host has no bun), curl, python3, and a
# `collect`ed database at out/live-db (see docs/INSTALL.md).

set -eu

REPO=$(cd "$(dirname "$0")/.." && pwd)
PORT=${PORT:-3497}
GUI_PORT=${GUI_PORT:-3430}
OUT=${OUT:-$REPO/out/delivery}
NAME=magpie-quota-delivery
DB=${DB:-out/live-db}

mkdir -p "$OUT"
rm -f "$OUT/requests.jsonl"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --network host \
  -v "$(dirname "$REPO")":/w -w /w/plugin oven/bun:1 \
  bun tools/delivery.mjs --port "$PORT" --gui-port "$GUI_PORT" \
  --db "/w/$(basename "$REPO")/$DB" --out "/w/$(basename "$REPO")/out/delivery" >/dev/null
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

ready=no
i=0
while [ "$i" -lt 80 ]; do
  if curl -sf -o /dev/null "http://127.0.0.1:$PORT/health" \
    && curl -sf -o /dev/null "http://127.0.0.1:$GUI_PORT/"; then ready=yes; break; fi
  i=$((i + 1))
  sleep 0.5
done
if [ "$ready" != yes ]; then
  echo "the stand-in GUI or the service never came up:" >&2
  docker logs "$NAME" >&2
  exit 2
fi

WEB="http://127.0.0.1:$GUI_PORT/_magpie/plugin/tok/_magpie/service/"
DIRECT="http://127.0.0.1:$PORT/"

echo "== shape 1: magpie web (reverse proxy) — $WEB"
curl -s -D "$OUT/web.headers" "$WEB" -o "$OUT/web.panel.html"
echo "== shape 2: desktop window (direct) — $DIRECT"
curl -s -D "$OUT/desktop.headers" "$DIRECT" -o "$OUT/desktop.panel.html"

python3 - "$WEB" "$DIRECT" "$OUT" <<'PY'
import json, re, sys, urllib.error, urllib.parse, urllib.request

web, direct, out = sys.argv[1:4]


def get(url):
    try:
        with urllib.request.urlopen(url, timeout=10) as res:
            return res.status, res.headers, res.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode('utf-8', 'replace')


def header(headers, name):
    return headers.get(name, '')


print('== the document each shape serves')
for label, base, file in (('web', web, 'web'), ('desktop', direct, 'desktop')):
    status, headers, html = get(base)
    print(f'  {label:<8} status={status} bytes={len(html)} '
          f'type={header(headers, "content-type")}')
    # relative addresses, resolved against the shape's own base
    refs = [m for m in re.findall(r'(?:href|src)="([^"]+)"', html) if not m.startswith('http')]
    print(f'           refs={refs}')
    absolute = [m for m in re.findall(r'(?:href|src)="(/(?!/)[^"]*)"', html)]
    print(f'           root-absolute: {absolute or "none"}')

print('== the module graph each shape serves (resolved against its own base)')
for label, base in (('web', web), ('desktop', direct)):
    status, headers, html = get(base + 'app.js')
    imports = re.findall(r"from\s+'([^']+)'", html)
    print(f'  {label:<8} app.js={status} imports={imports}')
    for spec in imports:
        target = urllib.parse.urljoin(base + 'app.js', spec)
        s, _, body = get(target)
        print(f'           {spec} -> {target.split("/_magpie")[-1] or target} status={s} bytes={len(body)}')
    for path in ('report', 'health'):
        s, _, body = get(base + path)
        try:
            keys = list(json.loads(body).keys())[:6]
        except Exception:
            keys = []
        print(f'           {path} status={s} keys={keys}')

print('== the three headers a blank panel is missing one of (ACAO / CSP / content-type)')
ok = True
for label, base in (('web', web), ('desktop', direct)):
    for path in ('', 'app.js', 'report'):
        status, headers, body = get(base + path)
        acao = header(headers, 'access-control-allow-origin')
        ctype = header(headers, 'content-type')
        csp = header(headers, 'content-security-policy')
        good = acao in ('null', '*') and bool(ctype) and (bool(csp) or path != '')
        ok = ok and good
        print(f'  {label:<8} /{path:<9} status={status} acao={acao or "-"} '
              f'type={ctype.split(";")[0] or "-"} csp={"yes" if csp else "-"} '
              f'{"OK" if good else "MISSING"}')
print('  RESULT:', 'a sandboxed frame can load this (null origin allows CORS)' if ok
      else 'BLANK PANEL: one of the three headers is missing')

print('== the policy each shape sends (frame-ancestors, script-src, connect-src)')
for label, base in (('web', web), ('desktop', direct)):
    _, headers, _ = get(base)
    csp = header(headers, 'content-security-policy')
    for name in ('script-src', 'connect-src', 'frame-ancestors'):
        for directive in csp.split(';'):
            if directive.strip().lower().startswith(name + ' '):
                print(f'  {label:<8} {directive.strip()}')
PY

echo "== the two states a person lands in (written by tools/delivery.mjs)"
ls -1 "$OUT/doorway.html" "$OUT/unavailable.html" | sed 's/^/  /'

if [ "${BROWSER:-0}" = 1 ] && command -v "${CHROME:-chromium}" >/dev/null 2>&1; then
  echo "== screenshots"
  shot() {
    "${CHROME:-chromium}" --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
      --window-size=1320,1640 --virtual-time-budget="$1" \
      --screenshot="$OUT/$2.png" "$3" >/dev/null 2>"$OUT/$2.console.log" || true
    echo "  shot: $2.png <- $3"
  }
  shot 15000 web "$WEB"
  shot 15000 desktop "http://wails.localhost:$GUI_PORT/desktop.html"
  shot 15000 refused "http://127.0.0.1:$GUI_PORT/refused.html"
  shot 8000 doorway "http://127.0.0.1:$GUI_PORT/doorway.html"
  shot 4000 unavailable "http://127.0.0.1:$GUI_PORT/unavailable.html"
else
  echo "== screenshots skipped (BROWSER=1 enables them; this environment's Chromium"
  echo "   cannot open a loopback socket — ERR_ACCESS_DENIED for any local URL)"
fi

echo "== files"
ls -1 "$OUT" | sed 's/^/  /'
