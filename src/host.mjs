// magpie's Bun host entry (package.json `main`).
//
// magpie starts the host when the plugin's page is served, imports this module
// and calls the default export with (PluginInput, options). What we return are
// hooks; the plugin has none — it is a page plus a local read-only service, not
// a provider and not a gateway hook.
//
// `options` is the plugin's option object (`magpie.page.service {port, option}`
// names the port one). SPEC A-7: **everything** a running plugin understands is
// forwarded from here — the port, the gateway's timezone, the pagination mode
// and the burst/live switches — because this is the path that actually runs
// after `magpie plugin install`. v0.4.0 forwarded the port alone, so
// `serve --server-tz-offset +08:00` worked while the same option set on the
// installed plugin was silently dropped and the pull answered
// `server_tz_unknown`. An option name nothing reads is now an error, not a
// shrug: `startPlugin` refuses it by name (see `src/runtime.js`).
//
// A service that cannot bind is not a crash here: `startPlugin` logs the one
// sentence that carries the fix (port, option, docs) and rethrows it marked
// `diagnosed`, so this entry does not add a stack trace on top of a message a
// person is supposed to read. The page shows its own "service not reachable"
// state either way.

import { startPlugin } from './plugin.js';

let started = null;

export default async function magpieQuota(input, options = {}) {
  const log = (msg) => {
    try {
      input?.magpie?.tag ? input.magpie.tag(`quota: ${msg}`) : console.log(`[quota] ${msg}`);
    } catch {
      console.log(`[quota] ${msg}`);
    }
  };
  if (started) return {};
  try {
    // the whole option object goes through, unedited: `startPlugin` validates it
    started = await startPlugin({
      ...options,
      base: options.base ?? null,
      // the host has no key file flag: the key comes from the environment or
      // the gateway's own key file, exactly like the CLI without `--key-file`
      runtimeSource: 'plugin-host',
      log,
    });
    log(`service on http://127.0.0.1:${started.service.port} (page: ${started.service.pagePort})`);
    const rt = started.runtime();
    log(`runtime: pagination=${rt.pagination} server_tz=${rt.server_tz_offset ?? 'unknown'}`
      + ` burst=${rt.burst_enabled} live_by_default=${rt.live_by_default}`
      + ` sustained_live=${rt.sustained_live}`
      + ` sustained_interval=${rt.sustained_interval_seconds}`
      + `${rt.sustained_interval_clamped_from === null
        ? '' : ` (clamped from ${rt.sustained_interval_clamped_from}s)`}`);
  } catch (e) {
    // a failed service must not take the whole plugin (and its page) down with
    // it: the page will show its own "service is down" state
    if (e && e.diagnosed) {
      log(`service did not start: ${e.message}`);
    } else {
      log(`service failed to start: ${e && e.message ? e.message : e}`);
    }
  }
  return {};
}
