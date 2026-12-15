// The service's port: which one was asked for, who else is on it, and how to say
// so in a sentence that carries the fix.
//
// v0.2.5 shipped `port: 3477` as the default, and a real host (<gateway-host>)
// already had 3477 taken by another community plugin
// (@magpie-community/page-model-quota). The bind failed inside magpie's Bun
// host, what came out was an errno, the page drew nothing, and the only way to
// find out was `ss -ltn` by hand. Three things follow:
//
//   * the default is a port nobody in this ecosystem claims (3497, not 3477 or
//     3495);
//   * a bind failure is one line with the plugin option in it, the copy-paste
//     command under it, and — when something answers there — who it is;
//   * moving the port is opt-in (`portAuto`), because magpie's page service
//     points at the port the *option* names (plugin.ServiceSpec.ServicePort:
//     option, else manifest default). A service that quietly moved is a service
//     magpie reverse-proxies to nowhere, which is exactly the silence this
//     version is about.
//
// Nothing here talks to a gateway, reads a credential or writes a file.

import { DOCS, OPTION_NAME, PLUGIN_NAME, optionCommand, portCheckCommand } from './unavailable.js';

// re-exported for the callers that only need "the option" and "the docs"
export { DOCS, OPTION_NAME, PLUGIN_NAME, optionCommand, portCheckCommand };

export const DEFAULT_PORT = 3497;
/** The default until v0.2.5. Kept by name so the docs and the tests can say so. */
export const DEFAULT_PORT_FORMERLY = 3477;
export const PORT_MIN = 1;
export const PORT_MAX = 65535;
/** How far from the requested port a free one is looked for. */
export const PORT_SCAN_LIMIT = 16;

/** A port number (1-65535), or null. Strings of digits count; 0 does not. */
export function portOf(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX ? value : null;
  }
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) {
    const n = Number(value);
    return Number.isInteger(n) && n >= PORT_MIN && n <= PORT_MAX ? n : null;
  }
  return null;
}

/**
 * The port to bind, and — when the value is not a port at all — a line to log.
 *
 * An unreadable option is not a crash: it is the default port plus a sentence,
 * because a page that cannot start is worse than a page on the default.
 */
export function normalizePort(raw, { fallback = DEFAULT_PORT } = {}) {
  if (raw === null || raw === undefined || raw === '') {
    return { port: fallback, raw, problem: null, defaulted: true };
  }
  const port = portOf(raw);
  if (port !== null) return { port, raw, problem: null, defaulted: false };
  return {
    port: fallback,
    raw,
    problem: `${OPTION_NAME} option ${JSON.stringify(raw)} is not a port (${PORT_MIN}-${PORT_MAX}); `
      + `using ${fallback}`,
    defaulted: true,
  };
}

/** Bun's bind failure: `Error: Failed to start server. Is port N in use?` + code. */
export function isAddressInUse(err) {
  if (!err) return false;
  if (err.code === 'EADDRINUSE') return true;
  return /EADDRINUSE|address already in use|is port \d+ in use/i.test(String(err.message || ''));
}

/**
 * Is the port free right now? Answered by binding it and letting it go again.
 *
 * `Bun.serve` binds synchronously and throws when the port is taken, so this is
 * the same question the real start asks — not a `/proc` guess. The window
 * between the probe and the real bind is a race nobody wins on purpose: the
 * real bind is still the authority and reports its own failure.
 */
export function portIsFree(port, { hostname = '127.0.0.1' } = {}) {
  if (portOf(port) === null) return false;
  let server = null;
  try {
    server = Bun.serve({ hostname, port, fetch: () => new Response('', { status: 204 }) });
    return true;
  } catch {
    return false;
  } finally {
    if (server) server.stop(true);
  }
}

/**
 * The first free port at or after `from` (bounded by `limit`), or null.
 *
 * This is what makes the log line actionable: the user gets a number that was
 * free a moment ago instead of a placeholder.
 */
export function suggestFreePort({ hostname = '127.0.0.1', from, limit = PORT_SCAN_LIMIT, skip = [] } = {}) {
  const start = Math.max(PORT_MIN, Math.min(portOf(from) ?? DEFAULT_PORT + 1, PORT_MAX - limit));
  for (let p = start; p < start + limit && p <= PORT_MAX; p += 1) {
    if (skip.includes(p)) continue;
    if (portIsFree(p, { hostname })) return p;
  }
  return null;
}

/** The required line: the port, the option, the docs. One sentence, no errno. */
export function busyMessage({ requested, candidate, option = OPTION_NAME, docs = DOCS } = {}) {
  const json = `{"${option}": ${portOf(candidate) ?? '<free>'}}`;
  return `port ${portOf(requested) ?? '<port>'} busy: set the plugin option ${json} —— see ${docs}`;
}

/**
 * A bind failure that has already been explained.
 *
 * `diagnosed` tells the callers that print stack traces (the host, the CLI)
 * that this one is not a bug report but a message for the user.
 */
export class PortBusyError extends Error {
  constructor({ requested, candidate, option = OPTION_NAME, docs = DOCS } = {}) {
    super(busyMessage({ requested, candidate, option, docs }));
    this.name = 'PortBusyError';
    this.requested = portOf(requested);
    this.candidate = portOf(candidate);
    this.portBusy = true;
    this.diagnosed = true;
  }

  /** The copy-paste fix, when a free port was found. */
  get command() {
    return this.candidate ? optionCommand(this.candidate) : null;
  }
}

/**
 * Who is on the port, in words — best effort, and it never throws.
 *
 * A bind failure means *something* holds the port; asking it `GET /health` says
 * whether it is another instance of this plugin (an old version still running,
 * the usual case after an upgrade) or a different service entirely. A read-only
 * loopback GET, short timeout, no credentials, nothing written.
 */
export async function describeOccupant({ port, hostname = '127.0.0.1', timeoutMs = 700 } = {}) {
  const p = portOf(port);
  if (p === null) return null;
  const host = hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname;
  const url = `http://${host}:${p}/health`;
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    const body = await res.text();
    let json = null;
    try {
      json = JSON.parse(body);
    } catch {
      json = null;
    }
    if (json && json.plugin === PLUGIN_NAME) {
      return `occupant: another magpie-quota service on that port (v${json.version ?? '?'})`
        + ' — an older version is still running; stop it or move this one';
    }
    if (json && typeof json === 'object' && 'ok' in json) {
      return `occupant: a local service that is not magpie-quota (GET /health answered ${res.status})`;
    }
    return `occupant: something answers on that port (GET /health: HTTP ${res.status}, not JSON)`;
  } catch (e) {
    // refused, timed out, or not HTTP: the bind already proved it is taken
    return `occupant: unknown (nothing answered GET /health within ${timeoutMs}ms)`;
  }
}

/** The lines a person reads after a failed bind: the sentence, then the fix. */
export function busyLogLines(err) {
  const lines = [err.message];
  if (err.command) lines.push(`  fix: ${err.command}`);
  lines.push(`  check: ${portCheckCommand(err.requested ?? '<port>')}`);
  return lines;
}
