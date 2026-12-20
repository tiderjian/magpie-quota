// The page's read-only API, on 127.0.0.1.
//
// The page runs in a sandboxed frame with `connect-src 'none'`, so it cannot
// reach magpie or the network at all: every number it shows comes from this
// service, over one origin it was navigated to (`magpie.service` in magpie web,
// `127.0.0.1:<port>` in the desktop window). It is a plain Bun server: no
// framework, no route table beyond the handful below.
//
// GET-only, a Host check against DNS rebinding, and `no-store` on every answer.
// The API never carries a key, a header, a label or a raw row.
//
// It does send `Access-Control-Allow-Origin: null`, and that is load-bearing:
// magpie runs a page in a frame sandboxed to `allow-scripts`, so the document's
// origin is **opaque** — it serialises to `null`. A `<script type="module">` is
// always fetched in CORS mode, so the browser sends `Origin: null` and refuses
// the script unless the answer names that origin:
//
//   Access to script … from origin 'null' has been blocked by CORS policy:
//   No 'Access-Control-Allow-Origin' header is present
//
// …which is exactly what the real host showed once the paths were relative: a
// 200 for app.js and a blank panel anyway. `null` rather than `*` is deliberate:
// it matches the sandboxed frame (and the desktop window's, also opaque) and
// still refuses a page on a normal site, whose `Origin` is its own name. The one
// other population that can send `Origin: null` is a local file page; what it
// would read is this machine's own read-only numbers, with no key in them.

import { caveatFor, caveatList } from './caveats.js';
import { dataFreshness } from './freshness.js';
import { epochPlaceholder } from './reportbuild.js';
import { PROTO_VERSION } from './version.js';
import {
  DEFAULT_PORT, DOCS, OPTION_NAME, PortBusyError, busyLogLines, isAddressInUse,
  optionCommand, suggestFreePort,
} from './port.js';
import { readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE_DIR = join(HERE, '..', 'page');
const STATIC = new Map([
  ['/app.js', { file: join(PAGE_DIR, 'ui.js'), type: 'text/javascript; charset=utf-8' }],
  ['/style.css', { file: join(PAGE_DIR, 'style.css'), type: 'text/css; charset=utf-8' }],
  ['/app.css', { file: join(PAGE_DIR, 'app.css'), type: 'text/css; charset=utf-8' }],
  ['/icon.svg', { file: join(PAGE_DIR, 'icon.svg'), type: 'image/svg+xml' }],
  ['/src/render.js', { file: join(HERE, 'render.js'), type: 'text/javascript; charset=utf-8' }],
  // the panel's module graph: render.js imports these three, so a browser needs
  // them under the same prefix (tests/paths.test.js crawls the graph)
  ['/src/humanize.js', { file: join(HERE, 'humanize.js'), type: 'text/javascript; charset=utf-8' }],
  ['/src/config.js', { file: join(HERE, 'config.js'), type: 'text/javascript; charset=utf-8' }],
  ['/src/unavailable.js', { file: join(HERE, 'unavailable.js'), type: 'text/javascript; charset=utf-8' }],
  ['/src/time.js', { file: join(HERE, 'time.js'), type: 'text/javascript; charset=utf-8' }],
]);

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** The sandboxed frame's origin is `null`; a module script or a fetch needs this. */
const CORS_ORIGIN = 'null';

function cors(headers) {
  return { ...headers, 'access-control-allow-origin': CORS_ORIGIN, vary: 'origin' };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: cors({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }),
  });
}

function hostOf(req) {
  const h = req.headers.get('host') || '';
  const bare = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
  return bare.toLowerCase();
}

// `'self'` alone is not enough, twice over:
//
//   * the page's frame is sandboxed, so its document has an opaque origin and a
//     bare `'self'` matches nothing — WebKit refused every fetch of the panel
//     for that reason (magpie #4198). The service's own origin is therefore
//     named explicitly in every directive, and in `magpie web` magpie's proxy
//     appends the proxy's own root after each `'self'` (serviceSelf in
//     internal/gui/pageservice.go), which covers the reverse-proxied form.
//   * in the desktop window the frame navigates straight to this origin, with
//     no proxy to rewrite anything: what this header says is all the browser
//     has, so scripts, styles and fetches all name the origin they come from.
//
// `frame-ancestors` names magpie's window too: `wails://localhost` on macOS and
// Linux, `http://wails.localhost` on Windows (Wails v3, see
// internal/gui/pluginpage_window_test.go). A bare `'self'` there blocked the
// panel in the desktop window, whose parent origin is the window's, not this
// service's. In `magpie web` the ancestor is the GUI origin and the proxy
// rewrites this `'self'` to name it. Every other ancestor is refused: a panel of
// local numbers is not for whatever site happens to be open to frame.
const FRAME_ANCESTORS = "frame-ancestors 'self' wails: http://wails.localhost "
  + 'http://wails.localhost:*';

function pagePolicy(port) {
  const self = [`'self'`, `http://127.0.0.1:${port}`, `http://localhost:${port}`].join(' ');
  return [
    `default-src ${self}`,
    `script-src ${self}`,
    `style-src ${self} 'unsafe-inline'`,
    `img-src ${self} data:`,
    `font-src ${self}`,
    `connect-src ${self}`,
    FRAME_ANCESTORS,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

/**
 * The policy for everything that is not the panel document (SPEC C-11).
 *
 * The contract says *all* responses carry a CSP and `frame-ancestors`
 * (`docs/CONTRACT.md` §5), and until v0.4.0 this file honoured that only for
 * `/` — `/health`, `/summary`, `/report` and every `/src/*.js` went out bare.
 * Nobody frames a JSON answer, but "which responses have a policy" is not a
 * distinction a reader should have to reconstruct: the panel loads these same
 * modules, and a response with no policy at all is indistinguishable from one
 * nobody thought about.
 */
function dataPolicy() {
  return [
    "default-src 'none'",
    FRAME_ANCESTORS,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}

export class QuotaService {
  constructor({ store, collector, cache, port = DEFAULT_PORT, hostname = '127.0.0.1',
    pagePort = null, log = () => {}, version = '0.1.0', portAuto = false,
    // SPEC A-7: `/health` must answer with the values in force — pagination,
    // the gateway zone it resolved, whether burst/live are actually on. A null
    // says "this service was started without a runtime to describe", never a
    // fabricated default.
    runtime = null,
    // SPEC A-11: the epoch in force, in microseconds. `/health` answers with it
    // (start + age + what the store still holds per era); the report's own
    // `epoch` block comes from `buildReport`, which is built against the same
    // value.
    dataSinceUs = null } = {}) {
    this.store = store;
    this.collector = collector;
    this.cache = cache;
    this.dataSinceUs = dataSinceUs === null || dataSinceUs === undefined
      ? null : Number(dataSinceUs);
    this.port = Number(port);
    // the port the plugin option (or the CLI) asked for: what magpie's page
    // service points at, and what a fallback has to be reported against
    this.requestedPort = this.port;
    this.portAuto = Boolean(portAuto);
    this.portFallback = false;
    this.hostname = hostname;
    this.pagePort = pagePort || this.port;
    this.log = log;
    this.version = version;
    this.runtime = typeof runtime === 'function' ? runtime : null;
    this.server = null;
  }

  _report() {
    return this.cache.get();
  }

  summary() {
    const loaded = this._report();
    const report = loaded.report;
    const meta = report.meta;
    return {
      collected_at: meta.collected_at,
      built_at: loaded.built_at,
      snapshot_complete: meta.snapshot_complete,
      gateway: meta.source,
      counts: meta.counts,
      coverage: meta.coverage,
      tokens_basis: meta.tokens_basis,
      // D-57 (v0.5.7): the v2 small-interval numbers travel with the summary
      // too, so an API reader (and the offline preview) sees the single-interval
      // result without having to open /report. Never a rewrite of v1's numbers.
      v2: report.v2 ?? null,
      accounts: report.monthly.map((m) => ({
        pin: m.pin,
        status: m.status,
        quota_month: m.quota_month,
        band: [m.quota_month_low, m.quota_month_high],
        basis_window: m.basis_window,
        confidence: m.confidence,
        reference_only: m.reference_only,
        normalisation_assumed: m.normalisation_assumed,
        consistency: m.consistency,
        reasons: m.reasons,
        // A-11: this account's own progress against the gate
        epoch: m.epoch ?? null,
        // a reviewer's note beside the number, never a different number
        caveat: caveatFor(m.pin),
      })),
      caveats: caveatList(),
      diagnostics: report.diagnostics,
      // SPEC A-11 / D-49 #7: the epoch is part of the summary, not a footnote of
      // the report — "why is there no number yet" must be answerable from the
      // endpoint the panel reads, as a field. `report.epoch` is the aggregate;
      // each account's own progress is in `accounts[].epoch`.
      epoch: report.epoch ?? loaded.epoch ?? null,
      // D-42 #4: `/summary` answers the freshness question the same way the
      // panel's first line and `/health` do — one computation, three readers.
      freshness: dataFreshness({ store: this.store, collector: this.collector }),
      // D-44 #2: and whether the pull is still running. Same counter as
      // `/health.collection` and the panel's first line.
      collection: this.runtime ? this.runtime().collection : null,
    };
  }

  health() {
    const nowMs = Date.now();
    const now = nowMs * 1000; // microseconds: every block below is in µs except the cache
    const accounts = this.store.accounts();
    const samples = this.store.sampleStats();
    const lastCycle = this.store.lastRun('cycle');
    let reportInfo = null;
    try {
      const loaded = this.cache.cached && nowMs - this.cache.cached.built_at_ms < this.cache.maxAgeMs
        ? this.cache.cached.value : null;
      reportInfo = loaded ? { built_at: loaded.built_at, collected_at: loaded.report.meta.collected_at } : null;
    } catch {
      reportInfo = null;
    }
    return {
      ok: true,
      plugin: 'magpie-quota',
      version: this.version,
      // SPEC A-7: what this process is really doing — the effective values,
      // read off the collector and the sampler, not the ones requested
      runtime: this.runtime ? this.runtime() : null,
      // SPEC A-1 / ADR-0002 D-38 #4, D-39 #2: the second half of the version
      // pair. It used to be `null`, so the running product could not answer
      // "which reference implementation is this port reproducing?" from itself;
      // a field that is always null is a field that is missing. It carries
      // `PROTO_VERSION` — the same value the report's `meta.tool_version` and
      // `golden/provenance.json` name. `version` above is this package's.
      tool_version: PROTO_VERSION,
      // which port this process is actually on, and whether that is the one the
      // plugin option names (`port_fallback` is the only case where it is not)
      port: this.port,
      requested_port: this.requestedPort,
      port_fallback: this.portFallback,
      port_auto: this.portAuto,
      data_dir: this.store.dir,
      db_bytes: safeSize(this.store.path),
      gateway: { origin: this.store.getMeta('gateway.base'), version: this.store.getMeta('gateway.version') },
      rows: this.store.rowCount(),
      accounts: accounts.length,
      samples: samples.n,
      samples_first: samples.first_us,
      samples_last: samples.last_us,
      // SPEC A-11: what the epoch is, and what each era still holds in the
      // store. A-27 / D-72: rows older than 30 days are pruned, so the pre-epoch
      // rows that remain are the ones inside the retention window.
      epoch: this.dataSinceUs === null || this.dataSinceUs === undefined
        ? null : epochPlaceholder(this.dataSinceUs, now),
      epoch_store: this.store.epochAudit ? this.store.epochAudit() : null,
      // A-27 / D-72: what the 30-day retention pass last did — rule, horizon,
      // removed (the rows the tables really lost) and at, plus the per-table
      // counts. Written by the collector at the end of every cycle.
      retention: this.store.retention ? this.store.retention() : null,
      last_cycle: lastCycle ? {
        at_us: lastCycle.ended_us, ok: Boolean(lastCycle.ok), detail: lastCycle.detail,
      } : null,
      last_error: this.cache.lastError,
      report: reportInfo,
      // D-42 #4: "data stopped at X (N minutes ago)", with the threshold that
      // decides it, so nobody has to infer freshness from a build timestamp.
      freshness: dataFreshness({ store: this.store, collector: this.collector }),
      // D-44 #2: "interrupted, backing off, next try in N" — a field, not an
      // inference from a `last_cycle` that used to freeze on the last success.
      collection: this.runtime ? this.runtime().collection : null,
      keys: 'no key is stored: the collector holds one in memory only, and the '
        + 'loopback gateway needs none',
    };
  }

  _page() {
    const html = readFileSync(join(PAGE_DIR, 'ui.html'), 'utf8');
    const csp = pagePolicy(this.pagePort);
    return new Response(html, {
      headers: cors({
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': csp,
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      }),
    });
  }

  /**
   * Every response leaves through here, so the policy is applied in one place.
   *
   * SPEC C-11: CSP + `frame-ancestors` (including `wails:`) on *every* answer —
   * page, module, JSON, 403, 404, 405, 500 — and the two headers that make a
   * sniffed content type impossible. The page keeps its own policy (it is the
   * only document that may load anything); everything else is `default-src
   * 'none'`.
   */
  async handle(req) {
    const res = await this._route(req);
    const headers = new Headers(res.headers);
    if (!headers.has('content-security-policy')) {
      headers.set('content-security-policy', dataPolicy());
    }
    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  async _route(req) {
    const url = new URL(req.url);
    if (!LOCAL_HOSTS.has(hostOf(req))) {
      return json({ error: 'host not allowed' }, 403);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json({ error: 'read-only service: GET only' }, 405);
    }
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/' || path === '/ui.html') return this._page();
      if (STATIC.has(path)) {
        const asset = STATIC.get(path);
        return new Response(readFileSync(asset.file), {
          // a module script is fetched in CORS mode from an opaque origin: a 200
          // without this header is still a blocked script
          headers: cors({
            'content-type': asset.type,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          }),
        });
      }
      if (path === '/health') {
        const h = this.health();
        return json(h);
      }
      if (path === '/summary') return json(this.summary());
      if (path === '/report') return json(this._report());
      if (path === '/accounts') {
        const loaded = this._report();
        return json({
          collected_at: loaded.report.meta.collected_at,
          accounts: loaded.report.accounts,
          monthly: loaded.report.monthly,
        });
      }
      if (path === '/models') {
        const loaded = this._report();
        return json({ collected_at: loaded.report.meta.collected_at, models: loaded.report.models });
      }
      if (path === '/intervals') {
        const loaded = this._report();
        const windows = loaded.report.windows.map((w) => ({
          pin: w.pin, name: w.name, start: w.start, start_source: w.start_source,
          resets_at: w.resets_at, used_pct: w.used_pct, f: w.f,
          tokens_io: w.tokens_io, calls: w.calls, status: w.status,
          reasons: w.reasons, whole: w.whole, whole_low: w.whole_low,
          whole_high: w.whole_high, interval: w.interval,
          consistency: w.interval ? (w.interval.consistency ?? null) : null,
          stability: w.interval ? (w.interval.stability ?? null) : null,
        }));
        return json({ collected_at: loaded.report.meta.collected_at, windows });
      }
      return json({ error: 'not found', path }, 404);
    } catch (e) {
      this.log(`GET ${path}: ${e && e.stack ? e.stack : e}`);
      return json({ error: String(e && e.message ? e.message : e) }, 500);
    }
  }

  _bind(port) {
    this.server = Bun.serve({
      hostname: this.hostname,
      port,
      fetch: (req) => this.handle(req),
      error: (e) => json({ error: String(e && e.message ? e.message : e) }, 500),
    });
    this.port = this.server.port;
    this.pagePort = this.server.port;
    // `port: 0` asks the OS for one: there is nothing to fall back *from*
    if (this.requestedPort === 0) this.requestedPort = this.server.port;
    return this;
  }

  /**
   * Bind the port, and when it is taken, say who has it and what to do.
   *
   * A taken port is not an errno in a log nobody reads: it is the one sentence
   * that carries the fix (`port 3497 busy: set the plugin option {"port": 3500}
   * —— see docs/INSTALL.md`), the command under it, and — with `portAuto` — the
   * port actually bound, said out loud in the log, in `/health`
   * (`port_fallback`) and in the panel's banner.
   *
   * Without `portAuto` it does not move: magpie's page service proxies the port
   * the option names (plugin.ServiceSpec.ServicePort), so a service on another
   * port is a page magpie answers 502 for — the silence this version removes.
   */
  start({ quiet = false } = {}) {
    try {
      return this._bind(this.port);
    } catch (e) {
      if (!isAddressInUse(e)) throw e;
      const candidate = suggestFreePort({
        hostname: this.hostname, from: this.port + 1, skip: [this.port],
      });
      if (this.portAuto && candidate) {
        this._bind(candidate);
        this.portFallback = true;
        this.log(`port ${this.requestedPort} busy: bound ${candidate} instead (port_fallback)`
          + ` —— the ${OPTION_NAME} option still says ${this.requestedPort}, so magpie's page service`
          + ` still points there; fix: ${optionCommand(candidate)}`);
        return this;
      }
      const err = new PortBusyError({ requested: this.requestedPort, candidate });
      // a retry says so in one line of its own; the full diagnosis once is enough
      if (quiet) throw err;
      for (const line of busyLogLines(err)) this.log(line);
      this.log(`  not moving on its own: magpie's page service points at the ${OPTION_NAME} option,`
        + ` so a port it does not name is a page it cannot reach (${DOCS});`
        + ` MAGPIE_QUOTA_PORT_AUTO=1 / --port-auto opts into a move`);
      throw err;
    }
  }

  stop() {
    if (this.server) this.server.stop(true);
    this.server = null;
  }
}

function safeSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}
