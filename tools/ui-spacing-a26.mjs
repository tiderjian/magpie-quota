// A-26 / D-71 spacing evidence, v2 (v1.4.2 final).
//
// The first version of this tool measured only the four v1 cards in the golden
// report — which is exactly how 12px and 0px gaps survived into a "0 fails"
// run: the golden has no v2 card, no 401 card, and the four credit cards were
// dropped because they have no <td>. QA's independent probe caught it. This
// version builds one synthetic-but-real report that contains EVERY card kind
// (v1, v1 without the dropped line, v2 with the 5-column table, 401, credit),
// measures all of them at 1280 and 390, and checks every A-26 lower bound.
//
//   bun tools/ui-spacing-a26.mjs after
//   bun tools/ui-spacing-a26.mjs before     # run in a `git archive` of the old tree
//
// Writes out/a26-spacing-<variant>.json + out/a26-<variant>-<viewport>.jpg.
// Exits non-zero on any violation. Dev-only; out/ is git-ignored.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const CHROME = process.env.CHROME || '/usr/bin/chromium';
const VARIANT = process.argv[2] || 'after';
const PAGE = `file://${process.cwd()}/out/a26-shot-${VARIANT}.html`;
const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

// ---- one real v2 estimate (same construction as tests/v090.test.js) --------
const { estimateV2 } = await import('../src/estimate-v2.js');
const { renderReport } = await import('../src/render.js');
const { loadGolden } = await import('../tests/helpers.js');

function v2Account(count = 4) {
  const lefts = [100];
  for (let k = 1; k <= count + 1; k += 1) { lefts.push(100 - k); lefts.push(100 - k); lefts.push(100 - k); }
  const points = lefts.map((l, i) => ({ at: iso(T0 + i * 60e3), left: l, source: 'live',
    resets_at: '2027-01-01T00:00:00Z', start_source: 'vendor_deduced' }));
  const rows = [];
  for (let i = 0; i < lefts.length - 1; i += 1) {
    rows.push({ t: iso(T0 + (i + 0.5) * 60e3), pin: 'qa-v2/acc-9', model: 'qa-model-x',
      in: 1000 + i, out: 200, cache_read: 33, cache_write: 0, status: 200 });
  }
  const snap = { collected_at: iso(T0 + lefts.length * 60e3), rows,
    history: [{ pin: 'qa-v2/acc-9', lines: [{ name: 'Month', points }] }] };
  const rep = { windows: [{ pin: 'qa-v2/acc-9', name: 'Month', month_mult: 1, month_quota_excluded: null }], monthly: [] };
  return estimateV2(snap, rep, { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];
}

const report = structuredClone(loadGolden());
const v2acc = v2Account(4);
// the reviewer's v142b finding: in the v2 fold the 「另有 N 段」 line sits AFTER
// the detail table, and the golden's four 「另有」 lines all belong to v1 cards,
// so this shape had never been rendered here. Force it into the fixture.
v2acc.dropped = { outside_log: 3 };
report.accounts.push({ pin: 'qa-v2/acc-9', provider: 'qa', kind: 'key', on: true });
report.monthly.push({ pin: 'qa-v2/acc-9', status: 'accumulating', quota_month: null,
  quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
  confidence: 'none', reference_only: true, source_mult: null, basis_window: null });
report.accounts.push({ pin: 'qa-fail/acc-9', provider: 'qa', kind: 'key', on: true });
report.monthly.push({ pin: 'qa-fail/acc-9', status: 'not_estimable', quota_month: null,
  quota_month_low: null, quota_month_high: null, reasons: [], confidence: 'none',
  reference_only: true, source_mult: null, basis_window: null });
report.diagnostics = [...(report.diagnostics || []),
  { code: 'window_failed', level: 'warn', pin: 'qa-fail/acc-9',
    detail: '读取额度卡失败：401 Unauthorized（脱敏夹具）' }];
// a v1 card with a number and NO dropped line: its fold starts with the grid,
// which is the shape where the 折叠条→汇总格 gap collapsed to 12px.
const cleanM = JSON.parse(JSON.stringify(report.monthly.find((m) => m.pin === 'vendor-a/acc-1')));
cleanM.pin = 'qa-v1-clean/acc-9';
if (cleanM.interval) delete cleanM.interval.dropped;
report.accounts.push({ pin: 'qa-v1-clean/acc-9', provider: 'qa', kind: 'key', on: true });
report.monthly.push(cleanM);
// QA recheck found the one shape this tool could not see: a credit card whose
// fold carries NOTES. div.note had no margin, so consecutive notes and the
// closing 口径 sentence sat 0px apart. Add real entries for the credit cards
// (their folds) plus a standalone 积分 fold for a pin that has no card.
report.credits = {
  status: 'ok',
  entries: [
    { pin: 'vendor-e/acc-1', model: 'deepseek-v4.1-flash', status: 'ok',
      tokens_per_credit: 15399, min: 14026, max: 18126, samples: 3, cv: 0.1075,
      limit: 3200, quota_month_tokens: 49276800, window: 'Total credits',
      note: '区间估计，仅供技术审计' },
    { pin: 'vendor-e/acc-1', model: 'glm-5.3', status: 'ok',
      tokens_per_credit: 14200, min: 13100, max: 15300, samples: 3, cv: 0.0612,
      limit: 3200, quota_month_tokens: 45440000, window: 'Total credits',
      note: '区间估计，仅供技术审计' },
    { pin: 'qa-credits/acc-9', model: 'qa-model-x', status: 'ok',
      tokens_per_credit: 18200, min: 16000, max: 20400, samples: 2, cv: 0.121,
      limit: 2500, quota_month_tokens: 45500000, window: 'Total credits',
      note: '样本只有 2 段，仅供参考' },
  ],
  diagnostics: [{ code: 'credits_window_aside', level: 'warn', pin: 'vendor-e/acc-1',
    window: 'Extra credits', detail: '附加窗口不计入换算（脱敏夹具）' }],
};

// the reviewer's other shape: a v1 card with NO number whose interval dropped
// segments — 「还没有读到…」 and 「另有 N 段…」 are then two sibling <p class="sub">
// and nothing separated them.
report.accounts.push({ pin: 'qa-nonum/acc-9', provider: 'qa', kind: 'key', on: true });
report.monthly.push({ pin: 'qa-nonum/acc-9', status: 'not_estimable', quota_month: null,
  quota_month_low: null, quota_month_high: null, reasons: [], confidence: 'none',
  reference_only: true, source_mult: null, basis_window: null,
  interval: { dropped: { outside_log: 12 } }, intervals_detail: [] });

report.v2 = { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
  basis: 'tokens_total', interval_seconds: 65, accounts: [v2acc],
  source_excluded_totals: {}, ready: v2acc.status === 'ok' };

const appCss = readFileSync('page/app.css', 'utf8');
const layoutCss = readFileSync('page/style.css', 'utf8');
const body = renderReport({ report, caveats: [] }, { tzOffsetMinutes: 480, nowMs: T0 });
writeFileSync(`out/a26-shot-${VARIANT}.html`,
  `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>A-26 ${VARIANT}</title>
<style>${appCss}</style><style>${layoutCss}</style></head><body><div class="app">${body}</div>
<script>document.querySelectorAll('input.acct-toggle').forEach((i) => { i.checked = true; });
document.querySelectorAll('details.tech').forEach((d) => { d.open = true; });</script></body></html>`);
console.log('cards in markup: v1', (body.match(/acct v1|acct"/g) || []).length,
  '| v2', (body.match(/v2-card/g) || []).length, '| 401', (body.match(/read-failed-card/g) || []).length,
  '| credit', (body.match(/credit-card/g) || []).length, '| detail tables', (body.match(/detail-table/g) || []).length);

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

const MEASURE = `(() => {
  const px = (v) => Math.round(parseFloat(v) * 10) / 10;
  const R = (el) => el.getBoundingClientRect();
  const pad = (el) => { const s = getComputedStyle(el); return [px(s.paddingTop), px(s.paddingRight), px(s.paddingBottom), px(s.paddingLeft)]; };
  const kindOf = (card) => card.classList.contains('credit-card') ? 'credit'
    : card.classList.contains('read-failed-card') ? 'read-failed'
      : card.classList.contains('v2-card') ? 'v2' : 'v1';
  const out = [];
  for (const card of document.querySelectorAll('div.card.acct')) {
    const cont = card.querySelector('.collapse-content');
    if (!cont) continue;
    const cr = R(card);
    const why = cont.querySelector('[data-layer="2"]');
    const fold = cont.querySelector('details.tech');
    const sum = fold ? fold.querySelector('summary') : null;
    const firstAfter = sum ? sum.nextElementSibling : null;
    const grid = fold ? fold.querySelector('.summary-grid') : null;
    const dtable = fold ? fold.querySelector('table.detail-table') : null;
    const mtable = fold ? [...fold.querySelectorAll('table')].find((t) => t !== dtable) : null;
    const label = fold ? [...fold.children].find((el) => el !== dtable
      && /账号 × 模型/.test(el.textContent) && el.children.length === 0) : null;
    const box = (t) => (t && t.parentElement && getComputedStyle(t.parentElement).overflowX === 'auto')
      ? t.parentElement : null;
    const firstBlock = why || (fold ? fold : null);
    const cellsOf = (t) => t ? { th: t.querySelector('th'), td: t.querySelector('tbody td') } : { th: null, td: null };
    const cells = cellsOf(dtable) .th ? cellsOf(dtable) : cellsOf(mtable);
    const tbl = cells.th ? cells.th.closest('table') : null;
    const tbox = box(tbl);
    const row = {
      id: card.id, kind: kindOf(card),
      insetL: firstBlock ? px(R(firstBlock).left - cr.left) : null,
      insetR: firstBlock ? px(cr.right - R(firstBlock).right) : null,
      gapWhyFold: (why && fold) ? px(R(fold).top - R(why).bottom) : null,
      summaryPad: sum ? [px(getComputedStyle(sum).paddingTop), px(getComputedStyle(sum).paddingBottom)] : null,
      gapHeaderFirst: (sum && firstAfter) ? px(R(firstAfter).top - R(sum).bottom) : null,
      gapWhyHeader: (why && sum) ? px(R(sum).top - R(why).bottom) : null,
      gapGridTable: (grid && dtable) ? px(R(dtable).top - R(grid).bottom) : null,
      gapTableLabel: (label && dtable) ? px(R(label).top - R(dtable).bottom) : null,
      gapLabelTable: (label && mtable) ? px(R(mtable).top - R(label).bottom) : null,
      labelMt: label ? px(getComputedStyle(label).marginTop) : null,
      labelMb: label ? px(getComputedStyle(label).marginBottom) : null,
      thPad: cells.th ? pad(cells.th) : null,
      tdPad: cells.td ? pad(cells.td) : null,
      // the CELL box touches its container; the spec is about the TEXT: add the
      // cell's own left padding (and the 1px container border) to get the real
      // distance from the border to the first glyph.
      cellLeftVsBox: cells.th ? px((R(cells.th).left - R(tbox || tbl).left)
        + parseFloat(getComputedStyle(cells.th).paddingLeft)) : null,
      cellRightVsBox: (() => {
        if (!tbl) return null;
        const list = [...tbl.querySelectorAll('thead th')];
        const last = list[list.length - 1];
        if (!last) return null;
        // a table wider than its scroll box is clipped by design (min-w-[620px]);
        // there the right edge says nothing about padding.
        const scroller = tbox && tbox.scrollWidth > tbox.clientWidth + 1;
        if (scroller) return null;
        return px((R(tbox || tbl).right - R(last).right)
          + parseFloat(getComputedStyle(last).paddingRight));
      })(),
      whyPad: (() => { const f = cont.querySelector('.why-fact'); return f ? pad(f) : null; })(),
      whyGap: (() => { const w = cont.querySelector('.why'); return w ? px(getComputedStyle(w).gap) : null; })(),
      cardRightOverflow: px(R(card).right - document.documentElement.clientWidth),
    };
    out.push(row);
  }
  // Generic sweep: every pair of adjacent blocks inside EVERY layer-3 fold.
  // The named pairs above only cover the shapes I remembered; QA found two 0px
  // gaps between credit notes, which no named pair looked at. Anything that
  // renders as two siblings in a fold has to keep 16px.
  const foldGaps = [];
  // Whole card body, not just the folds: the reviewer found a v1 no-number card
  // where two <p class="sub"> are siblings with 0px. Everything that renders as
  // a sibling block inside a card body is held to the same rule.
  // QA R3: a wrapper such as space-y-4 is a container of its own, and the pair
  // it spaces is invisible to a scan that only looks at folds and card bodies
  // (space-y-0 still reported 0 violations here while QA's probe found 14).
  // Recurse into every space-y container as well.
  for (const f of document.querySelectorAll('[data-layer="3"], .collapse-content, [class*="space-y-"]')) {
    const kids = [...f.children].filter((el) => getComputedStyle(el).display !== 'none'
      && R(el).height > 0);
    for (let i = 1; i < kids.length; i += 1) {
      foldGaps.push({ gap: px(R(kids[i]).top - R(kids[i - 1]).bottom),
        a: (kids[i - 1].textContent || '').trim().slice(0, 14),
        b: (kids[i].textContent || '').trim().slice(0, 14) });
    }
  }

  return { innerWidth: window.innerWidth, foldGaps,
    docScroll: document.documentElement.scrollWidth,
    overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
    pageHeight: document.documentElement.scrollHeight,
    cards: out };
})()`;

function verdict(m) {
  const fails = [];
  const narrow = m.innerWidth <= 640;
  const minInset = narrow ? 12 : 16;
  for (const c of m.cards) {
    const t = `${c.kind}/${c.id}`;
    const need = (v, lo, msg) => { if (v === null) return; if (v < lo) fails.push(`${t}: ${msg} ${v} < ${lo}`); };
    need(c.insetL, minInset, 'inset-left');
    need(c.insetR, minInset, 'inset-right');
    need(c.gapWhyFold, 16, 'why->fold');
    need(c.gapWhyHeader, 16, 'why->fold-header');
    need(c.gapHeaderFirst, 16, 'fold-header->first-block');
    need(c.gapGridTable, 16, 'summary-grid->detail-table');
    need(c.gapTableLabel, 16, 'detail-table->label');
    need(c.gapLabelTable, 8, 'label->model-table');
    need(c.labelMt, 16, 'label margin-top');
    need(c.labelMb, 8, 'label margin-bottom');
    need(c.cellLeftVsBox, 12, 'first cell vs box');
    need(c.cellRightVsBox, 12, 'last cell vs box');
    need(c.whyGap, 12, 'why gap');
    if (c.summaryPad && (c.summaryPad[0] < 8 || c.summaryPad[1] < 8)) fails.push(`${t}: summary padding ${c.summaryPad}`);
    if (c.thPad && (c.thPad[0] < 8 || c.thPad[1] < 12)) fails.push(`${t}: th padding ${c.thPad}`);
    if (c.tdPad && (c.tdPad[0] < 8 || c.tdPad[1] < 12)) fails.push(`${t}: td padding ${c.tdPad}`);
    if (c.whyPad && Math.min(c.whyPad[0], c.whyPad[1], c.whyPad[2], c.whyPad[3]) < 12) fails.push(`${t}: why-fact padding ${c.whyPad}`);
  }
  // A-26 ②: blocks are 16px apart, with two named exceptions the spec spells
  // out — a 小标题 (账号 × 模型) keeping 8px under it, and a label line that
  // ends in 「：」 introducing its value at 4px. 0px is never allowed.
  for (const g of m.foldGaps || []) {
    const pair = /：$/.test(g.a);
    const label = /账号 × 模型/.test(g.a);
    const lo = pair ? 4 : (label ? 8 : 16);
    if (g.gap < lo) fails.push(`fold blocks: "${g.a}" -> "${g.b}" ${g.gap} < ${lo}`);
  }
  return fails;
}

const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
  '--remote-debugging-pipe', '--user-data-dir=/tmp/magpie-a26-profile', 'about:blank'],
{ stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
const cdp = connectPipe(chrome);
await cdp.attach();
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

const all = {};
const fails = [];
for (const [name, width, height] of [['desktop', 1280, 900], ['narrow', 390, 844]]) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const loaded = cdp.once('Page.loadEventFired');
  await cdp.send('Page.navigate', { url: PAGE });
  await loaded;
  await sleep(250);
  const r = await cdp.send('Runtime.evaluate', { returnByValue: true, expression: MEASURE });
  all[name] = r.result.value;
  all[name].fails = verdict(all[name]);
  fails.push(...all[name].fails.map((f) => `[${name}] ${f}`));
  const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 85,
    captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: all[name].pageHeight, scale: 1 } });
  writeFileSync(`out/a26-${VARIANT}-${name}.jpg`, Buffer.from(shot.data, 'base64'));
}
cdp.close();
writeFileSync(`out/a26-spacing-${VARIANT}.json`, JSON.stringify(all, null, 1));
console.log(JSON.stringify({ variant: VARIANT, cards: all.desktop.cards.length,
  kinds: [...new Set(all.desktop.cards.map((c) => c.kind))],
  desktopOverflow: all.desktop.overflow, narrowOverflow: all.narrow.overflow,
  violations: fails.length, fails }, null, 1));
process.exit(fails.length ? 1 : 0);
