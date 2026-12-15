// Evidence for the two shapes magpie serves a page in, from a real database.
//
// v0.2.6 fixes two things that could only be found on a host: the panel used
// root-absolute addresses (dead panel behind magpie's reverse proxy) and its
// policy refused the window that frames it (dead panel in the desktop window).
// Both are about *how the page is delivered*, so the evidence has to be a
// browser, not a unit test:
//
//   1. `magpie web`: the panel under magpie's own origin, reverse-proxied the way
//      internal/gui/pageservice.go does it — prefix stripped, Host set to the
//      service's, `serviceSelf` naming the proxy root beside every 'self', and
//      magpie's `sandbox allow-scripts; frame-ancestors 'self'` added on top.
//   2. the desktop window: a frame on `http://wails.localhost:<gui>` (Windows'
//      WebKit/WebView2 transport; macOS and Linux use `wails://localhost`, which
//      no headless browser can open) navigating straight to the service.
//   3. a foreign origin framing the same service: must be refused.
//   4. the doorway with the service unreachable (a port that accepts and never
//      answers), and the panel's own "service is not there" box.
//
// Run it with `sh tools/delivery.sh`; Chromium on the host drives it. Nothing
// here talks to a gateway: the numbers come from a `collect`ed database.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { Store } from '../src/store.js';
import { ReportCache } from '../src/reportbuild.js';
import { QuotaService } from '../src/service.js';
import { doorwayNotice, serviceUnavailableHtml } from '../src/unavailable.js';
import { VERSION } from '../src/version.js';

function arg(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const PORT = Number(arg('port', 3497));
const GUI = Number(arg('gui-port', 3430));
const BLACKHOLE = Number(arg('blackhole-port', PORT + 1));
const db = arg('db', 'out/live-db');
const out = arg('out', 'out/delivery');
const page = arg('page', 'page');

mkdirSync(out, { recursive: true });
const requests = join(out, 'requests.jsonl');
appendFileSync(requests, '');

if (!existsSync(join(db, 'quota.db'))) {
  console.error(`no database at ${db}/quota.db — run a collect first (see docs/INSTALL.md)`);
  process.exit(2);
}

const store = new Store(db);
const cache = new ReportCache({ store, collector: null, maxAgeMs: 0 });
const log = (line) => process.stdout.write(`[quota] ${line}\n`);
const service = new QuotaService({ store, collector: null, cache, port: PORT, log, version: VERSION }).start();

// what the browser asked the service for: the proof that the frame executed
const handle = service.handle.bind(service);
service.handle = (req) => {
  const path = new URL(req.url).pathname;
  appendFileSync(requests, `${JSON.stringify({ path, at: Date.now() })}\n`);
  return handle(req);
};

const PREFIX = '/_magpie/plugin/tok/_magpie/service/';

// The two states a person lands in, written out as files: the doorway with the
// service unreachable (the text redirect.js fills, filled here the same way) and
// the panel's own "service is not there" box.
function writeStates() {
  const notice = doorwayNotice({ port: BLACKHOLE, target: `http://127.0.0.1:${BLACKHOLE}/` });
  const doorway = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>订阅额度 · 门页（服务不可达）</title>
<style>body{font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;margin:2rem;color:#222}
#msg{max-width:46rem;font-weight:600}.sub{color:#555;font-size:12.5px}
code{background:rgba(0,0,0,.06);padding:.1em .35em;border-radius:4px}</style></head>
<body>
  <p id="msg">${notice.status}</p>
  <div id="help">
    <p><strong>打不开，或者一直停在这句话上？</strong>${notice.where}</p>
    <p>${notice.why}</p>
    <ul>
      <li>端口被占就换一个（一行命令，详见插件的安装文档）：<code>${notice.fix}</code></li>
      <li>看谁占着这个端口：<code>${notice.check}</code></li>
    </ul>
    <p>${notice.shell}</p>
    <p class="sub">说明文档：<code>${notice.docs}</code>。这个页面只负责跳转；真正的面板由插件的本地服务提供，
      读不到服务时它显示的是「没有数据」，不是 0。</p>
  </div>
</body></html>
`;
  writeFileSync(join(out, 'doorway.html'), doorway);
  writeFileSync(join(out, 'unavailable.html'), `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>服务不可达</title>
<link rel="stylesheet" href="style.css"></head><body><main class="app">${
  serviceUnavailableHtml({ port: service.port, reason: 'health: connection refused' })
}</main></body></html>
`);
}

/** magpie's serviceSelf: name the proxy root beside every 'self'. */
function serviceSelf(policy, self) {
  return policy.split(';').map((directive) => {
    const fields = directive.trim().split(/\s+/);
    if (fields.length < 2) return directive.trim();
    const list = [fields[0]];
    let named = false;
    for (const source of fields.slice(1)) {
      list.push(source);
      if (!named && source.toLowerCase() === "'self'") {
        list.push(...self);
        named = true;
      }
    }
    return list.join(' ');
  }).join('; ');
}

const frame = (origin, title) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;font:13px system-ui}header{padding:6px 10px;background:#222;color:#fff}
iframe{width:1280px;height:1560px;border:0}</style></head>
<body><header>${title} — parent origin ${origin}</header>
<iframe sandbox="allow-scripts" src="http://127.0.0.1:${service.port}/"></iframe></body></html>`;

const doorway = () => {
  const html = readFileSync(join(page, 'index.html'), 'utf8')
    // the bridge is magpie's; here the doorway only needs its options, and the
    // port it is told is one that accepts a connection and never answers —
    // a service that is neither up nor refused
    .replace('<script src="_magpie/bridge.js"></script>',
      `<script>window.magpie = { options: { get: async () => ({ port: ${BLACKHOLE} }) } };</script>`);
  return html.replace('<script src="redirect.js"></script>', '<script src="redirect.js"></script>');
};

const gui = Bun.serve({
  hostname: '0.0.0.0',
  port: GUI,
  fetch: async (req) => {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path.startsWith(PREFIX)) {
      const rest = path.slice(PREFIX.length);
      const upstream = await fetch(`http://127.0.0.1:${service.port}/${rest}${url.search}`);
      const headers = new Headers(upstream.headers);
      headers.delete('set-cookie');
      const own = upstream.headers.get('content-security-policy');
      if (own) {
        headers.set('content-security-policy',
          serviceSelf(own, [`http://${req.headers.get('host')}${PREFIX}`]));
      }
      headers.append('content-security-policy', "sandbox allow-scripts; frame-ancestors 'self'");
      headers.set('referrer-policy', 'no-referrer');
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    if (path === '/desktop.html') {
      // Windows' desktop transport; `wails.localhost` resolves to 127.0.0.1
      return new Response(frame(`http://wails.localhost:${GUI}`, 'desktop window (wails.localhost)'),
        { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (path === '/refused.html') {
      return new Response(frame(`http://127.0.0.1:${GUI}`, 'foreign origin (must be refused)'),
        { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (path === '/doorway.html') {
      return new Response(doorway(), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (path === '/unavailable.html') {
      return new Response(`<!doctype html><html lang="zh"><head><meta charset="utf-8">
<title>服务不可达</title><link rel="stylesheet" href="/style.css"></head>
<body><main class="app">${serviceUnavailableHtml({ port: service.port, reason: 'health: connection refused' })}</main></body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (path === '/redirect.js' || path === '/style.css' || path === '/icon.svg' || path === '/app.js'
      || path === '/src/render.js' || path === '/src/time.js' || path === '/src/unavailable.js') {
      const file = path.startsWith('/src/') ? join('src', path.slice(5)) : join(page, path.slice(1));
      return new Response(readFileSync(file), {
        headers: { 'content-type': path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8' },
      });
    }
    if (path === '/') {
      return new Response([
        `<!doctype html><meta charset="utf-8"><title>delivery shapes</title><ul>`,
        `<li><a href="${PREFIX}">magpie web: the panel under magpie's origin (reverse proxy)</a></li>`,
        `<li><a href="/desktop.html">desktop window: http://wails.localhost:${GUI} framing 127.0.0.1:${service.port}</a></li>`,
        `<li><a href="/refused.html">a foreign origin framing it (must be refused)</a></li>`,
        `<li><a href="/doorway.html">the doorway with the service unreachable</a></li>`,
        `<li><a href="/unavailable.html">the panel's own unreachable box</a></li>`,
        '</ul>',
      ].join('\n'), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return new Response('not found', { status: 404 });
  },
});

// accepts the connection and never answers: a navigation that stays pending, so
// the doorway (or any page) keeps its document — the state WebKit leaves a frame
// on when the address refuses it, reproduced on purpose
const blackhole = createServer((socket) => {
  socket.on('error', () => {});
});
blackhole.listen(BLACKHOLE, '127.0.0.1');

writeStates();

process.stdout.write(`${JSON.stringify({
  ready: true,
  service: `http://127.0.0.1:${service.port}`,
  gui: `http://127.0.0.1:${GUI}`,
  web: `http://127.0.0.1:${GUI}${PREFIX}`,
  desktop: `http://wails.localhost:${GUI}/desktop.html`,
  refused: `http://127.0.0.1:${GUI}/refused.html`,
  doorway: `http://127.0.0.1:${GUI}/doorway.html`,
  unavailable: `http://127.0.0.1:${GUI}/unavailable.html`,
  blackhole: BLACKHOLE,
  requests,
}, null, 2)}\n`);

const bye = () => {
  try {
    blackhole.close();
  } catch {
    // already closed
  }
  gui.stop(true);
  service.stop();
  store.close();
  process.exit(0);
};
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
