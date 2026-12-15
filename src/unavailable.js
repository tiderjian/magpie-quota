// What a person is told when the service is not there, and how to move it.
//
// Two surfaces say the same thing, in the same words, because both are the
// place a user lands when nothing works:
//
//   * the panel (`page/ui.js`), when `/health` or `/report` does not answer;
//   * the doorway (`page/index.html`), which is magpie's sandboxed frame and
//     only navigates — it shows this text while it tries, so a dead service is
//     a sentence rather than a blank frame.
//
// This file is deliberately boring: pure strings, no imports, no DOM, no
// network. It is served to the browser as `/src/unavailable.js` (so the panel
// can import it) and imported by the tests as a module, which is the only way
// the text a user reads can be asserted without a browser.
//
// The one rule it must never break: an unreachable service is "no data", not
// zero. Nothing here prints a number that could be mistaken for a measurement.

export const PLUGIN_NAME = 'magpie-quota';
export const OPTION_NAME = 'port';
export const DOCS = 'docs/INSTALL.md';

/** The one-line fix magpie documents for a page service's port. */
export function optionCommand(port, plugin = PLUGIN_NAME, option = OPTION_NAME) {
  return `magpie plugin options ${plugin} '{"${option}": ${port}}'`;
}

/** Who is holding the port: a question the user can answer in one command. */
export function portCheckCommand(port) {
  return `ss -ltnp 'sport = :${port}'`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function portNumber(port) {
  const n = Number(port);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

/**
 * The panel's "the service does not answer" box.
 *
 * `reason` is whatever the fetch failed with (`HTTP 502`, a network error); it
 * is escaped, never trusted.
 */
export function serviceUnavailableHtml({ port, reason = null, suggestion = null } = {}) {
  const p = portNumber(port);
  const near = portNumber(suggestion) ?? (p ? p + 1 : null);
  const where = p ? `127.0.0.1:${p}` : '127.0.0.1:&lt;port&gt;';
  const lines = [
    '<div class="errorbox">',
    '  <h1>本地服务没有应答</h1>',
    `  <p class="sub">面板由插件的本地服务提供（<code>${where}</code>）。这一页读不到它，`
      + '所以这里没有数字 —— 是「没有数据」，不是 0。</p>',
  ];
  if (reason) lines.push(`  <p>原因：<code>${escapeHtml(reason)}</code></p>`);
  lines.push(
    '  <p>常见原因与改法：</p>',
    '  <ol>',
    `    <li>端口被别的插件占了（社区插件 <code>@magpie-community/page-model-quota</code> 也用过 3477）。`
      + `查一下：<code>${escapeHtml(p ? portCheckCommand(p) : portCheckCommand('<port>'))}</code></li>`,
    `    <li>换一个空闲端口：<code>${escapeHtml(optionCommand(near ?? '<free>'))}</code>，然后重开这一页。</li>`,
    `    <li>magpie 的插件日志里找 <code>[quota]</code> 开头的行：端口被占时它打印 `
      + `<code>${escapeHtml(`port ${p ?? '<port>'} busy: set the plugin option `
        + `{"${OPTION_NAME}": ${near ?? '<free>'}} —— see ${DOCS}`)}</code>。</li>`,
    '  </ol>',
    '  <p><button id="retry">重试</button></p>',
    `  <p class="sub">两种投递形态（magpie web 的反代、桌面窗口的直连）都在 `
      + `<code>${DOCS}</code> 的「两种投递形态」一节里，各有一条验收步骤。</p>`,
    '</div>',
  );
  return lines.join('\n');
}

/**
 * The banner for the one case where the service did move: `portAuto` bound a
 * different port than the option names. It is never silent — the log line, this
 * banner and `/health`'s `port_fallback` all say both numbers, because magpie
 * still reverse-proxies the option's port.
 */
export function portFallbackHtml({ port, requested } = {}) {
  const now = portNumber(port);
  const was = portNumber(requested);
  if (!now || !was || now === was) return '';
  return [
    '<div class="errorbox">',
    '  <h1>服务换了端口</h1>',
    `  <p>插件的 <code>${OPTION_NAME}</code> 选项是 <code>${was}</code>，但它被占用；`
      + `本次监听在 <code>${now}</code>。</p>`,
    `  <p>请把选项改成同一个号，否则 magpie 的页面服务仍会指向 <code>${was}</code>：`
      + `<code>${escapeHtml(optionCommand(now))}</code></p>`,
    `  <p class="sub">关掉自动换端口（默认就是关的）：不要设 <code>MAGPIE_QUOTA_PORT_AUTO</code>`
      + `，也不要传 <code>--port-auto</code>。见 <code>${DOCS}</code>。</p>`,
    '</div>',
  ].join('\n');
}

/** The doorway's notice: short, and it names the port it is about to open. */
export function doorwayNotice({ port, target = '' } = {}) {
  const p = portNumber(port);
  const near = p ? p + 1 : null;
  return {
    status: target ? `正在打开 ${target} …` : '正在打开订阅额度面板…',
    where: p ? `真正的面板由插件的本地服务提供（127.0.0.1:${p}）。` : '真正的面板由插件的本地服务提供。',
    why: '一直打不开？最常见的原因是端口被别的插件占了 —— magpie 的插件日志里会有一行 [quota] port … busy。',
    fix: optionCommand(near ?? '<free>'),
    check: portCheckCommand(p ?? '<port>'),
    // the English shell a browser shows when magpie's own proxy cannot reach
    // the service (internal/gui/pageservice.go): ours may not replace it, so it
    // names it and says what is happening
    shell: '看到英文「The plugin\'s service isn\'t answering yet. Trying again…」是 magpie 的外壳文案：'
      + '插件这边每 1s / 2s / 4s … 自动重试（最多 60s 一次），端口空出来就会自己接上；'
      + '一直不好就换端口（上面那条命令），或让占着端口的旧实例退出。',
    docs: DOCS,
  };
}
