// v1.4.1 (A-25 1b) screenshot + measurement run, driven over CDP.
// Both widths shoot the SAME full panel (header KPI + credit card +
// 401 card); a full-page capture is written whenever the panel is taller
// than the viewport, and the page height is reported.
//
// WHY NOT `chromium --screenshot --window-size=390,844`:
// headless Chrome on this host refuses a window narrower than 500 px —
// `window.innerWidth` stays 500 while the PNG canvas is 390, so the "390px
// screenshot" is really a 500px layout cropped at the right edge. That is how a
// clipped panel can look like a layout bug (and vice versa). This tool sets the
// viewport with `Emulation.setDeviceMetricsOverride`, so the layout really is
// 390 CSS px wide, and reads `scrollWidth` from the same document.
//
// Usage: bun tools/ui-shot-v130.mjs && bun tools/ui-shot-v130-cdp.mjs
// Dev-only: out/ is git-ignored and nothing here is packed.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const PAGE = `file://${process.cwd()}/out/ui-1.4.1-shot.html`;

/**
 * Minimal CDP session over `--remote-debugging-pipe`.
 *
 * NOT WebSockets: this sandbox denies `bind()`, so headless Chrome cannot open
 * its DevTools TCP port (`CreatePlatformSocket() failed: Permission denied`).
 * Pipe transport is fd 3 (commands in) and fd 4 (responses out), NUL-delimited
 * JSON — no socket, no permission needed.
 */
function connectPipe(child) {
  const out = child.stdio[4];
  const inp = child.stdio[3];
  const pending = new Map();
  const events = new Map();
  let id = 0;
  let buf = '';
  let sessionId = null;

  out.on('data', (chunk) => {
    buf += chunk.toString();
    let at;
    while ((at = buf.indexOf('\u0000')) >= 0) {
      const raw = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (!raw) continue;
      const msg = JSON.parse(raw);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message} (${msg.error.code})`));
        else res(msg.result);
      } else if (msg.method && events.has(msg.method)) {
        const res = events.get(msg.method);
        events.delete(msg.method);
        res(msg.params);
      }
    }
  });

  return {
    async attach() {
      const { targetInfos } = await this.send('Target.getTargets');
      const page = targetInfos.find((t) => t.type === 'page');
      const r = await this.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      sessionId = r.sessionId;
      return sessionId;
    },
    send(method, params = {}) {
      id += 1;
      const myId = id;
      const msg = { id: myId, method, params };
      if (sessionId && !method.startsWith('Target.')) msg.sessionId = sessionId;
      return new Promise((res, rej) => {
        pending.set(myId, { res, rej });
        inp.write(`${JSON.stringify(msg)}\u0000`);
      });
    },
    once(event) {
      return new Promise((res) => { events.set(event, res); });
    },
    close: () => child.kill(),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
    '--remote-debugging-pipe', '--user-data-dir=/tmp/magpie-shot-profile',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  const cdp = connectPipe(chrome);
  await cdp.attach();

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const shots = [
    { name: 'desktop', width: 1280, height: 900, page: PAGE },
    { name: 'narrow', width: 390, height: 844, page: PAGE },
  ];
  const report = {};

  for (const s of shots) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: s.width, height: s.height, deviceScaleFactor: 1, mobile: false,
    });
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: s.page });
    await loaded;
    await sleep(300); // native `<details open>` + font metrics settle

    // viewport-sized shot (what a reader sees first)
    const view = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, fromSurface: true });
    writeFileSync(`out/ui-shot-v141-${s.name}.jpg`, Buffer.from(view.data, 'base64'));

    // the same document, measured: the numbers below are the ones quoted
    const measure = await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const app = document.querySelector('.app');
        const body = document.body;
        const inScrollBox = (el) => {
          for (let p = el.parentElement; p && p !== app; p = p.parentElement) {
            const ox = getComputedStyle(p).overflowX;
            if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') return true;
          }
          return false;
        };
        const strays = [];
        app.querySelectorAll('*').forEach((el) => {
          const r = el.getBoundingClientRect();
          if (r.right > window.innerWidth + 1 && !inScrollBox(el)) {
            strays.push(el.tagName + '.' + String(el.className || '').slice(0, 30) + '@' + Math.round(r.right));
          }
        });
        const boxes = [];
        app.querySelectorAll('table').forEach((t) => {
          const box = t.parentElement;
          boxes.push({ table: t.scrollWidth, box: box.clientWidth, scrolls: box.scrollWidth > box.clientWidth });
        });
        return {
          innerWidth: window.innerWidth,
          bodyClient: body.clientWidth,
          bodyScroll: body.scrollWidth,
          docScroll: document.documentElement.scrollWidth,
          overflow: Math.max(body.scrollWidth, document.documentElement.scrollWidth) - window.innerWidth,
          strays: strays.slice(0, 6),
          scrollBoxes: boxes,
          counts: {
            cards: app.querySelectorAll('.collapse.acct').length,
            rows: app.querySelectorAll('.no-number-row').length,
            bars: app.querySelectorAll('.usage-bar').length,
            kpi: app.querySelectorAll('#kpi [data-kpi]').length,
            openFolds: app.querySelectorAll('details.tech[open]').length,
            creditCards: app.querySelectorAll('.credit-card').length,
            readFailedCards: app.querySelectorAll('.read-failed-card').length,
          },
          creditLayer1: (() => {
            const c = app.querySelector('.credit-card .collapse-title');
            return c ? c.textContent.replace(/\\s+/g, ' ').trim() : null;
          })(),
          creditLayer1All: [...app.querySelectorAll('.credit-card .collapse-title')].map((c) =>
            c.textContent.replace(/\\s+/g, ' ').trim()),
          noTokenRowsSentenceCount: (app.textContent.match(/网关内还没有这个账号的 token 流水/g) || []).length,
          readFailedLayer1: (() => {
            const c = app.querySelector('.read-failed-card .collapse-title');
            return c ? c.textContent.replace(/\\s+/g, ' ').trim() : null;
          })(),
          cardRects: [...app.querySelectorAll('.collapse.acct')].map((el) => {
            const r = el.getBoundingClientRect();
            return { id: el.id, top: Math.round(r.top), bottom: Math.round(r.bottom) };
          }),
          pageHeight: document.documentElement.scrollHeight,
          kpiText: (() => {
            const el = app.querySelector('#kpi');
            return el ? el.textContent.replace(/\\s+/g, ' ').trim() : null;
          })(),
          footerText: (() => {
            const el = app.querySelector('footer');
            return el ? el.textContent.replace(/\\s+/g, ' ').trim() : null;
          })(),
          badgeGeometry: ['credit-card', 'read-failed-card'].map((cls) => {
            const card = app.querySelector('.' + cls);
            if (!card) return { cls, found: false };
            const pin = card.querySelector('.acct-name');
            const badge = card.querySelector('.badge');
            const kind = card.querySelector('.acct-kind');
            const r = (el) => el ? { top: Math.round(el.getBoundingClientRect().top), bottom: Math.round(el.getBoundingClientRect().bottom), right: Math.round(el.getBoundingClientRect().right), width: Math.round(el.getBoundingClientRect().width) } : null;
            const pr = pin ? pin.getBoundingClientRect() : null;
            const br = badge ? badge.getBoundingClientRect() : null;
            return {
              cls, found: true,
              pin: r(pin), badge: r(badge), kind: r(kind),
              pinText: pin ? pin.textContent.trim() : null,
              badgeText: badge ? badge.textContent.trim() : null,
              sameLine: pr && br ? (br.top < pr.bottom - 2 && br.bottom > pr.top + 2) : null,
            };
          }),
        };
      })()`,
    });
    report[s.name] = measure.result.value;

    // full page, captured beyond the viewport so the fold + rows are in frame
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: s.width, height: report[s.name].pageHeight, deviceScaleFactor: 1, mobile: false,
    });
    await sleep(150);
    const full = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, fromSurface: true });
    writeFileSync(`out/ui-shot-v141-${s.name}-full.jpg`, Buffer.from(full.data, 'base64'));
  }

  writeFileSync('out/ui-shot-v141-measure.json', `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  await cdp.send('Browser.close').catch(() => {});
  cdp.close();
  chrome.kill();
}

await main();
