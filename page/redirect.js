// The magpie page is only a doorway: the panel itself is served by the plugin's
// own service, because this frame is sandboxed with `connect-src 'none'` and
// can therefore read nothing at all — no quota, no network, not even
// 127.0.0.1 by fetch.
//
// So the frame navigates itself to the service, in one of two shapes:
//
//   * `magpie web`: `magpie.service` — an absolute address under magpie's own
//     origin (`/_magpie/plugin/<token>/_magpie/service/`), reverse-proxied to
//     127.0.0.1:<port> by internal/gui/pageservice.go. The browser's 127.0.0.1
//     is the viewer's computer, not the server's.
//   * the desktop window: no `magpie.service`, so `http://127.0.0.1:<port>/`
//     directly (the port from the plugin option, else this default).
//
// Both shapes need relative addresses inside the panel, which is why nothing
// here or in `ui.html` starts with a slash.
//
// The notice is filled before navigating, and the navigation waits a moment:
// when the service is down, this frame keeps showing it (WebKit leaves a frame
// that navigated to a refused address on its old document, with no error), so
// the sentence — port, why, one-line fix — is the state the user sees.

(function () {
  // Must equal package.json's `magpie.page.service.port` and src/port.js
  // DEFAULT_PORT: with no option set, this is where the panel is. The
  // 0.2.5 default was 3477, which a community plugin already held.
  const DEFAULT_PORT = 3497;
  const DOCS = 'docs/INSTALL.md';

  /** The doorway's text, as data, so a test can read it without a browser. */
  function buildNotice({ port = DEFAULT_PORT, target = '' } = {}) {
    const p = Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
    return {
      status: target ? `正在打开 ${target} …` : '正在打开订阅额度面板…',
      where: `真正的面板由插件的本地服务提供（127.0.0.1:${p}）。`,
      why: '一直打不开？最常见的原因是端口被别的插件占了 —— magpie 的插件日志里会有一行 [quota] port … busy，'
        + '里面写着该换成哪个端口。',
      fix: `magpie plugin options magpie-quota '{"port": ${p + 1}}'`,
      check: `ss -ltnp 'sport = :${p}'`,
      // magpie's own 502 page is English and is not ours to change; name it so
      // a user recognizes what they are looking at
      shell: '看到英文「The plugin\'s service isn\'t answering yet. Trying again…」是 magpie 的外壳文案：'
        + '插件那边会自己重试（1s / 2s / 4s … 最多 60s 一次），端口空出来就接上了。',
      docs: DOCS,
    };
  }

  const api = { DEFAULT_PORT, DOCS, buildNotice };
  if (typeof globalThis !== 'undefined') globalThis.__quotaDoorway = api;
  // imported by tests/paths.test.js, where there is no DOM
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  const fill = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };

  (async () => {
    let port = DEFAULT_PORT;
    let target = '';
    try {
      if (window.magpie) {
        if (magpie.ready) await magpie.ready;
        if (magpie.options && magpie.options.get) {
          const opts = await magpie.options.get();
          const p = Number(opts && opts.port);
          if (Number.isInteger(p) && p > 0 && p < 65536) port = p;
        }
        if (typeof magpie.service === 'string' && magpie.service) target = magpie.service;
      }
    } catch (e) {
      // an older magpie has no options for a page: the default port still works
    }
    if (!target) target = `http://127.0.0.1:${port}/`;
    const notice = buildNotice({ port, target });
    fill('msg', notice.status);
    fill('where', notice.where);
    fill('why', notice.why);
    fill('fix', notice.fix);
    fill('check', notice.check);
    fill('shell', notice.shell);
    fill('docs', notice.docs);
    setTimeout(() => { location.replace(target); }, 1200);
  })();
})();
