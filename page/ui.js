// The panel: ask this service for its health and its report, then draw them.
//
// Every address here is relative, and that is load-bearing. In `magpie web` the
// page is not served from 127.0.0.1 but from magpie's reverse proxy
// (`_magpie/service/`, internal/gui/pageservice.go `servePageService`), which
// strips the prefix and forwards the rest to this service. A root-absolute
// `/app.js` — what v0.2.5 shipped — resolved to the GUI's own root on port 3430
// and the whole panel died with a CORS error on a real host (<gateway-host>).
// `tests/paths.test.js` now fails if one comes back.
//
// Two questions, two answers:
//   * `health` — is the service there, and is it on the port the option names?
//   * `report` — the numbers.
// A service that does not answer is a sentence (`unavailable.js`), never a
// spinner and never a zero.

import { renderReport } from './src/render.js';
import { portFallbackHtml, serviceUnavailableHtml } from './src/unavailable.js';

const app = document.getElementById('app');
const state = { timer: null, loading: false };

// The service's port, when this document is served by the service itself (the
// desktop window). Under magpie's proxy the host and port are the GUI's, not the
// service's — saying 3430 there would be a wrong number in a sentence about
// ports, so the caller passes what /health reported instead.
function ownPort() {
  const host = location.hostname;
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  const port = Number(location.port);
  return loopback && Number.isInteger(port) && port > 0 ? port : null;
}

async function getJson(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

function showUnavailable(reason, port = ownPort()) {
  app.innerHTML = serviceUnavailableHtml({ port, reason });
  const retry = document.getElementById('retry');
  if (retry) retry.onclick = () => load(true);
}

async function load(force = false) {
  if (state.loading) return;
  state.loading = true;
  try {
    let health = null;
    try {
      health = await getJson('health');
    } catch (e) {
      showUnavailable(String((e && e.message) || e));
      return;
    }
    let loaded = null;
    try {
      loaded = await getJson('report');
    } catch (e) {
      // the service answers, its report does not: the port is known now
      showUnavailable(String((e && e.message) || e), Number(health.port) || ownPort());
      return;
    }
    const banner = health && health.port_fallback
      ? portFallbackHtml({ port: health.port, requested: health.requested_port })
      : '';
    app.innerHTML = `${banner}${renderReport(loaded, {
      // the panel shows clock time in the reader's own zone; the raw UTC stamp
      // stays in ⓘ so the two are never confused
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
      nowMs: Date.now(),
    })}`;
    const refresh = document.getElementById('refresh');
    if (refresh) refresh.onclick = () => load(true);
    document.title = `订阅额度 · ${loaded.report?.meta?.collected_at || ''}`;
  } catch (e) {
    showUnavailable(String((e && e.message) || e));
  } finally {
    state.loading = false;
  }
}

load();
state.timer = setInterval(() => load(), 60_000);
window.addEventListener('beforeunload', () => clearInterval(state.timer));
