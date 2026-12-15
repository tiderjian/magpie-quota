// Rendering: one JSON document and one human summary, from one report object.
// A port of mqproto/report.py.
//
// The JSON is the contract the golden test compares (parsed values, not bytes:
// JSON has no int/float distinction, so 98.0 and 98 are the same number here
// and in Python's json.load). The text form carries the same facts in the same
// order; it is not byte-compared against Python's.

import { humanTokens, pyFixed as pf, pyG, pyPercent as pp } from './time.js';

function fmtNumber(v) {
  if (typeof v === 'number') {
    if (Number.isInteger(v) && Math.abs(v) < 1e16) return String(v);
    if (Object.is(v, -0)) return '-0.0';
    const s = String(v);
    const m = /^(-?\d+(?:\.\d+)?)e([+-])(\d+)$/.exec(s);
    if (m) return `${m[1]}e${m[2]}${m[3].padStart(2, '0')}`;
    return s;
  }
  return null;
}

function enc(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return fmtNumber(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(enc).join(', ')}]`;
  throw new Error(`cannot encode ${typeof v}`);
}

function dump(value, indent, level) {
  const pad = ' '.repeat(indent * level);
  const padIn = ' '.repeat(indent * (level + 1));
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((x) => x === null || typeof x !== 'object')) {
      return `[${value.map(enc).join(', ')}]`;
    }
    return `[\n${value.map((x) => padIn + dump(x, indent, level + 1)).join(',\n')}\n${pad}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return '{}';
    return `{\n${keys.map((k) => `${padIn}${JSON.stringify(k)}: ${dump(value[k], indent, level + 1)}`).join(',\n')}\n${pad}}`;
  }
  return enc(value);
}

/** Deterministic JSON: sorted keys, two-space indent, trailing newline. */
export function toJson(report) {
  return `${dump(report, 2, 0)}\n`;
}

function pct(x, n = 1) {
  return x === null || x === undefined ? '?' : pp(x, n);
}

function attributionLine(att) {
  if (!att) return '?';
  const tok = att.tokens_total_by_pin_source || {};
  let total = 0;
  for (const v of Object.values(tok)) total += v;
  if (!total) total = 1;
  const order = Object.entries(tok).sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1));
  const bits = order.map(([k, v]) => `${k} ${pp(v / total, 1)}`);
  if (att.inferred_share) bits.push('(label/sole = inferred, not observed)');
  return bits.join(', ');
}

function intervalLine(iv) {
  if (!iv) return 'no interval estimate';
  const dropped = iv.dropped || {};
  const dropBits = Object.keys(dropped).sort().filter((k) => dropped[k]).map((k) => `${k} ${dropped[k]}`);
  const band = `[${humanTokens(iv.band_low)} .. ${humanTokens(iv.band_high)}]`;
  const gates = iv.gates || {};
  const bad = Object.keys(gates).sort().filter((k) => !gates[k]);
  let head = `n=${iv.n} ΣΔ=${pct((iv.sum_delta || 0) * 100)} ΣT=${humanTokens(iv.sum_tokens)} `
    + `ε=${iv.boundary_epsilon_seconds}s`;
  const cls = iv.classes || {};
  const longC = cls.long || {};
  if (longC.n) {
    head += `  (long edges included: n=${longC.n} ΣΔ=${pct((longC.sum_delta || 0) * 100)} `
      + `ΣT=${humanTokens(longC.sum_tokens)})`;
  }
  if (iv.whole === null || iv.whole === undefined) {
    if (iv.usable === false) {
      // G4: a window whose own gates failed has no usable batch; printing its
      // numbers beside "not estimable" invites them to be read as a result
      return `${head} → no estimate (window unusable: ${(iv.reasons || ['?']).join(', ')})`;
    }
    return `${head} → no estimate (${(iv.reasons || ['?']).join(', ')})`;
  }
  let tail = ` → ${humanTokens(iv.whole)} ${band}`;
  if (iv.scope === 'current_instance') tail += `  (current instance only: ${iv.current_instance})`;
  if (bad.length) tail += `  !! gates failed: ${bad.join(', ')}`;
  // everything below hangs off one parenthesis so the line cannot end with an
  // unclosed group (the cap note used to be added outside it)
  const details = [];
  if (iv.flat_tokens_trailing) {
    details.push(`flat tail ${humanTokens(iv.flat_tokens_trailing)} carried by no edge`);
  }
  if (iv.flat_tokens_carried) details.push(`flat carried ${humanTokens(iv.flat_tokens_carried)}`);
  if (iv.cap_suspect_cleared) {
    details.push(`${iv.cap_suspect_cleared} big step(s) checked: tokens ordinary, kept as consumption`);
  }
  const cap = iv.cap_changed || {};
  if (cap.rise || cap.cut) {
    // D-20: a reading that rose (or fell too far to be consumption) is a scale
    // change. Its tokens are not entered, and the line says so.
    let note = `cap_changed rise ${cap.rise || 0} cut ${cap.cut || 0}: `
      + `${humanTokens(iv.cap_tokens_uncounted)} tokens not entered`;
    if (iv.flat_tokens_dropped_at_cap_change) {
      note += `, ${humanTokens(iv.flat_tokens_dropped_at_cap_change)} flat tokens discarded at the scale change`;
    }
    details.push(note);
  } else if ((iv.dropped || {}).cap_rise || (iv.dropped || {}).cap_cut) {
    // the counters are line-wide, the code is scoped: say which is which, or
    // "cap_rise 2" beside a number that saw none reads as if it did
    const d = iv.dropped;
    details.push(`elsewhere in this line: cap_rise ${d.cap_rise || 0} cap_cut ${d.cap_cut || 0}, `
      + 'none inside this instance');
  }
  if (iv.delta_unexplained) details.push(`Δ unexpl. ${pct((iv.delta_unexplained || 0) * 100)}`);
  const headPart = dropBits.length ? `  (dropped: ${dropBits.join(', ')}` : '';
  if (details.length) {
    tail += (headPart || '  (') + details.map((d) => `; ${d}`).join('') + ')';
  } else if (headPart) {
    tail += `${headPart})`;
  }
  return head + tail;
}

function instancesLine(iv) {
  if (!iv) return null;
  const series = iv.instance_series || [];
  if (!series.length) return null;
  const cur = iv.current_instance;
  const bits = series.map((g) => `${g.instance === cur ? '*' : ' '}${g.instance} n=${g.n} ${humanTokens(g.whole)}`);
  const band = iv.band_source || {};
  const inst = band.instances || [null, null];
  if (inst[0] !== null && inst[0] !== undefined) {
    return `instances (* = current)  : ${bits.join(' | ')}   band = max(boundary, instances)`
      + ` [${humanTokens(inst[0])} .. ${humanTokens(inst[1])}]`;
  }
  return `instances (* = current)  : ${bits.join(' | ')}`;
}

/** The human summary (same facts and order as the Python tool's report.txt). */
export function toText(report) {
  const meta = report.meta;
  const cnt = meta.counts;
  const diags = report.diagnostics || [];
  const cfg = meta.config || {};
  const lines = [];
  lines.push(`Magpie subscription quota — sidecar prototype v${meta.tool_version} (read-only)`);
  lines.push('primary method: edge intervals (ADR-0002); whole-window T/f is a consistency note, '
    + 'stability is the check (D-14)');
  lines.push(`snapshot collected : ${meta.collected_at}`);
  lines.push(`gateway version    : ${(meta.source || {}).version}`);
  const req = meta.request || {};
  const rng = req.range || {};
  const cov = meta.coverage || {};
  lines.push(`usage range asked  : ${rng.from} .. ${rng.to}`);
  lines.push(`rows in log        : ${cov.rows_min_t || '?'} .. ${cov.rows_max_t || '?'}`);
  const tailGap = cov.tail_gap_seconds;
  lines.push('log tail vs collect: '
    + (tailGap === null || tailGap === undefined ? '?' : `${pf(tailGap, 0)}s before collected_at`)
    + '  (each window gates on its own tolerance: '
    + `${cfg.coverage_short_end_fraction} of its length, per-window value in `
    + 'windows[].coverage_tail_tolerance_seconds)');
  if (req.pagination) {
    lines.push(`pagination         : ${req.pagination}`
      + (req.reconciled_by ? `, reconciled_by=${req.reconciled_by}` : '')
      + (req.feed_end_reached ? ', change feed read to its end' : ''));
  }
  if (req.completeness_evidence || req.pagination === 'keyset') {
    // D1 / C5 / F1: say which evidence exists on **both** pagination paths. A
    // gateway without `total` cannot corroborate the count, and the default
    // (offset) pull now records its own evidence instead of leaving the field
    // empty.
    const covr = req.period_coverage || {};
    const frac = typeof covr.covered_fraction === 'number' ? covr.covered_fraction : null;
    let line = `completeness      : ${req.completeness_evidence || 'cursor_only'}`;
    if (frac !== null) {
      // F2: this is (last row - first row) / period. It is not a completeness
      // claim: a gap at the head and a gap at the tail look identical in it, and
      // a hole in the middle does not show at all.
      line += `, the first and last rows span ${pp(frac, 0)} of the requested period `
        + '(that span cannot tell a gap at the head from one at the tail, and a hole in the '
        + 'middle is invisible)';
    }
    if (req.coverage_short) line += ' -- DEGRADED: the rows do not span the period asked for';
    if (req.tombstones_seen) line += ', tombstones seen';
    else if (req.pagination === 'keyset') {
      line += ', no tombstones (a deleted row could not be told apart from a row that was never '
        + 'read)';
    } else {
      line += ', offset pages carry no tombstones (this path cannot see a deletion)';
    }
    lines.push(line);
  }
  const deduped = cnt.rows_deduped || 0;
  lines.push(`rows               : ${cnt.rows} loaded${deduped ? ` (${deduped} duplicate k dropped)` : ''}`
    + `, ${cnt.rows_used} used, ${cnt.rows_attributed} attributed`
    + ` (pages ${req.pages}, fetch-deduped ${req.rows_deduped || 0}:`
    + ` ${req.dup_same_page || 0} same-page, ${req.dup_cross_page || 0} cross-page)`);
  lines.push(`attribution        : ${Object.entries(cnt.rows_by_pin_source || {}).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (!meta.snapshot_complete) {
    lines.push('snapshot integrity : **NOT RECONCILED** — no window is estimated');
  } else {
    // B-1 (v0.5.3): the equation is printed, not just asserted. A window that
    // starts at the epoch is asked for from the minute the epoch falls in, so
    // the gateway's count can include rows the era filter sets aside; naming
    // them is what makes `kept + excluded == total` checkable by the reader.
    const excluded = req.excluded_before_epoch;
    lines.push(`snapshot integrity : rows_fetched ${req.rows_fetched} / rows_kept ${req.rows_kept}`
      + (excluded ? ` / excluded_before_epoch ${excluded}` : '')
      + ` / dup_same_page ${req.dup_same_page} / total_reported ${req.total_reported} — reconciled`
      + (excluded
        ? ` (${req.rows_kept} + ${excluded} = ${req.total_reported}: the ${excluded} rows before`
          + ' the epoch count in the reconciliation and stay out of the estimate)'
        : ''));
  }
  if (report.epoch) {
    const e = report.epoch;
    lines.push(`data epoch         : ${e.start ?? '?'} (${pp((Number(e.age_seconds) || 0) / 86400, 2)} days ago)`
      + `, intervals ${e.intervals}, points ${pf(e.points, 1)}, ready ${e.ready ? 'yes' : 'no'}`);
    if (e.era_tokens_total !== null && e.era_tokens_total !== undefined) {
      lines.push(`epoch tokens       : ${e.era_tokens_total} in the store (all_rows_in_store)`
        + ` / ${e.sum_tokens} behind the valid intervals (valid_intervals)`
        + ' — different sets, not two readings of one number');
    }
  }
  lines.push(`tokens basis       : ${meta.tokens_basis} `
    + '(in + out + cache_read + cache_write; reasoning stays inside out, D-24)');
  if (meta.alt_tokens_basis) {
    lines.push(`alt tokens basis   : ${meta.alt_tokens_basis} `
      + '(every account and model carries it as alt_basis)');
  }
  lines.push(`accounts           : ${cnt.accounts} total, ${cnt.accounts_estimable} estimable `
    + `(${cnt.accounts_reference_only || 0} reference-only), ${cnt.windows} windows (${cnt.windows_ok} ok, `
    + `${cnt.windows_interval_ok || 0} with an interval estimate)`);
  lines.push('');

  const winsByPin = new Map();
  for (const w of report.windows || []) {
    if (!winsByPin.has(w.pin)) winsByPin.set(w.pin, []);
    winsByPin.get(w.pin).push(w);
  }
  const modelsByPin = new Map();
  for (const m of report.models || []) {
    if (!modelsByPin.has(m.pin)) modelsByPin.set(m.pin, []);
    modelsByPin.get(m.pin).push(m);
  }
  const acctByPin = new Map((report.accounts || []).map((a) => [a.pin, a]));

  for (const monthly of report.monthly || []) {
    const pin = monthly.pin;
    const a = acctByPin.get(pin) || {};
    let head = `== ${pin}  [${a.provider} · ${a.kind}]`;
    head += monthly.status === 'ok' ? '  ESTIMABLE' : '  NOT ESTIMABLE';
    lines.push(head);
    if (monthly.status === 'ok') {
      const mark = monthly.reference_only ? '~' : '';
      const label = monthly.reference_only ? '  ← 参考值' : '';
      lines.push(`   monthly quota  : ${mark}${humanTokens(monthly.quota_month)} tokens`
        + `  [${humanTokens(monthly.quota_month_low)} .. ${humanTokens(monthly.quota_month_high)}]`
        + `  (${monthly.confidence_kind || monthly.confidence})${label}`);
      if (monthly.conflict_sources && monthly.conflict_sources.length) {
        // D-22: `confidence=conflict` used to stand for three different kinds of
        // conflict at once; the sources are named instead.
        lines.push(`   conflict source: ${monthly.conflict_sources.join(', ')}`);
      }
      const src = monthly.source_window;
      lines.push(`   method         : interval on ${src}`
        + ` (x${pyG(monthly.source_mult)})  ${intervalLine(monthly.interval)}`);
      const instLine = instancesLine(monthly.interval);
      if (instLine) lines.push(`   ${instLine}`);
      const wm = monthly.window_method || {};
      if (wm.quota_month !== null && wm.quota_month !== undefined) {
        const con = monthly.consistency || {};
        lines.push(`   consistency    : interval on ${monthly.source_window} ${humanTokens(monthly.quota_month)}`
          + ` vs whole-window T/f of ${wm.window} ${humanTokens(wm.quota_month)}`
          + ` [${humanTokens(wm.quota_month_low)} .. ${humanTokens(wm.quota_month_high)}]`
          + ` → ${String(con.verdict).toUpperCase()} (ratio ${con.ratio})`
          + '  — 两法同源，只说明一致，不作独立证据；不一致时出 consistency_conflict 报警（D-21）');
      }
      const stab = monthly.stability || {};
      if (stab.verdict) {
        let halves = '';
        if (stab.first && stab.second) {
          halves = ` (first half ${humanTokens(stab.first.rate)}/Δ n=${stab.first.n}`
            + ` vs second half ${humanTokens(stab.second.rate)}/Δ n=${stab.second.n})`;
        }
        lines.push(`   stability      : ${String(stab.verdict).toUpperCase()}${halves}`
          + (stab.ratio ? ` ratio ${stab.ratio}` : '')
          + (stab.reason ? `  — ${stab.reason}` : '')
          + (stab.split_at ? `  [split ${stab.split_at}]` : ''));
      }
      lines.push(`   basis window   : ${monthly.basis_window}`
        + `  (calendar-equiv ${humanTokens(monthly.calendar_equiv)}`
        + ` at x${monthly.calendar_equiv_mult})`
        + (monthly.card_join ? `  join=${monthly.card_join}` : ''));
      if (monthly.basis_note) lines.push(`   口径说明       : ${monthly.basis_note}`);
      const alt = monthly.alt_basis || {};
      if (alt.quota_month !== null && alt.quota_month !== undefined) {
        lines.push(`   旧口径（仅输入+输出）: ${humanTokens(alt.quota_month)}`
          + ` [${humanTokens(alt.quota_month_low)} .. ${humanTokens(alt.quota_month_high)}]`
          + ` — 同一估算器把分子换成 ${alt.basis}，供对照`);
      }
    } else {
      lines.push(`   monthly quota  : not estimable — ${(monthly.reasons || []).join(', ')}`);
      if (monthly.source_window) {
        lines.push(`   headline window: ${monthly.source_window}`
          + ` (longest declared: ${(monthly.declared_windows || []).join(', ') || '-'})`
          + `  ${intervalLine(monthly.interval)}`);
        const instLine = instancesLine(monthly.interval);
        if (instLine) lines.push(`   ${instLine}`);
      }
      if (monthly.basis_note) lines.push(`   note           : ${monthly.basis_note}`);
    }
    for (const w of winsByPin.get(pin) || []) {
      const start = w.start || '?';
      const tag = w.status === 'ok' ? 'ok' : w.status;
      const known = w.limit !== null && w.limit !== undefined ? ` limit ${pyG(w.limit)} ${w.unit || ''}`.trimEnd() : '';
      let outcome;
      if (w.status === 'ok') {
        outcome = `T/f ${humanTokens(w.whole)} [${humanTokens(w.whole_low)} .. ${humanTokens(w.whole_high)}]`
          + (w.saturated ? ' (参考值: 窗口已耗尽)' : '');
      } else {
        outcome = `? ${(w.reasons || []).join(',')}`;
      }
      let extra = '';
      if (w.calls_non_success) {
        const excluded = w.tokens_non_success_io ? `, ${humanTokens(w.tokens_non_success_io)} io excluded` : '';
        extra = ` (+${w.calls_non_success} failed${excluded})`;
      }
      if (w.calls_after_as_of) extra += ` (${w.calls_after_as_of} after read_at excluded)`;
      lines.push(`   - ${String(w.name).padEnd(13)} start ${start} (${w.start_source}`
        + `, resets ${w.resets_at || '?'})`
        + ` used ${pct(w.used_pct, 2)}${known}`
        + ` f=${w.f !== null && w.f !== undefined ? w.f : '-'} [${w.f_source || '-'}]`
        + ` calls ${w.calls}${extra}`
        + ` → ${outcome}`
        + `  [${tag}]`);
      if (w.f_hist !== null && w.f_hist !== undefined) {
        lines.push(`     f mismatch   : history_delta ${w.f_hist} vs card ${w.f_card} — interval widened to contain both`);
      }
      const iv = w.interval;
      if (iv) {
        lines.push(`     interval     : ${intervalLine(iv)}`);
        const con = iv.consistency || {};
        if (con.verdict) {
          lines.push(`     consistency  : interval vs T/f ${con.verdict}`
            + (con.ratio ? ` (ratio ${con.ratio})` : ''));
        }
        const stab = iv.stability || {};
        if (stab.verdict && stab.verdict !== 'stable') {
          lines.push(`     stability    : ${stab.verdict}` + (stab.ratio ? ` (ratio ${stab.ratio})` : ''));
        }
      }
      if (w.status === 'ok') {
        const assumed = w.normalisation_assumed ? '  (normalisation assumed)' : '';
        lines.push(`     tokens_total ${humanTokens(w.tokens_total)}`
          + ` · tokens_io (old basis) ${humanTokens(w.tokens_io)}`
          + ` → month ${humanTokens(w.month_quota)} (x${w.month_mult})`
          + (w.month_quota_calendar ? `+ calendar ${humanTokens(w.month_quota_calendar)}` : '')
          + assumed
          + (monthly.conflict ? '  [CONFLICT]' : ''));
      }
      lines.push(`     attribution  : ${attributionLine(w.attribution)}`);
    }
    if (monthly.conflict) {
      const detail = (monthly.conflict_detail || []).map((c) => `${c.window} ${humanTokens(c.quota_month)}`).join(', ');
      lines.push(`   window conflict: windows disagree >${Math.trunc(meta.config.conflict_threshold * 100)}% → ${detail}`);
    }
    const models = modelsByPin.get(pin) || [];
    if (models.length) {
      lines.push(`   models (${models[0].window}, basis=share, weights default ${cfg.model_weight}; the account quota is the ceiling):`);
      for (const m of models.slice(0, 12)) {
        if (m.status === 'no_samples') {
          lines.push(`     - ${String(m.model).padEnd(34)} no samples in this window`);
          continue;
        }
        const share = m.share_pct !== null ? `${pf(m.share_pct, 2)}%` : '?';
        const month = m.monthly_share !== null ? humanTokens(m.monthly_share) : '?';
        const basis = m.share_basis === 'basis_window' ? '' : ' (informational)';
        let ivm = '';
        const shareLow = m.monthly_share_low;
        if (shareLow !== null && shareLow !== undefined) {
          // D-22: the number is its share of the account quota, and the same
          // value is not printed twice as if it were two methods.
          ivm = `  [${humanTokens(shareLow)} .. ${humanTokens(m.monthly_share_high)}]`
            + ' (band = account band x share)';
        } else if (m.monthly_share_band_withdrawn) {
          ivm = `  (band withdrawn: ${m.monthly_share_band_withdrawn})`;
        }
        let flags = '';
        if ((m.flags || []).includes('model_exceeds_account')) {
          flags = `  ⚠ pure interval ${m.pure_interval_withdrawn ? humanTokens(m.pure_interval_withdrawn) : '?'}`
            + ` > account ${humanTokens(m.account_monthly_quota)} → withdrawn, model_exceeds_account`;
        }
        const xc = m.four_way || {};
        if (xc.verdict === 'conflict') {
          flags += `  ⚠ four-way conflict ${humanTokens(xc.min_value)} .. ${humanTokens(xc.max_value)} (ratio ${xc.ratio})`;
        }
        lines.push(`     - ${String(m.model).padEnd(34)} ${share.padStart(7)}  `
          + `${humanTokens(m.tokens_total || 0).padStart(9)}`
          + ` → share ${month.padStart(9)}/month${basis}${ivm}${flags}`);
      }
      if (models.length > 12) lines.push(`     … ${models.length - 12} more models in report.json`);
    }
    lines.push('');
  }

  const warn = diags.filter((d) => d.level === 'warn' || d.level === 'error');
  lines.push(`diagnostics: ${diags.length} (${warn.length} warn/error)`);
  for (const d of warn.slice(0, 20)) {
    const bits = [d.code, d.pin || '', d.window || '', d.detail || '', d.count ? `x${d.count}` : ''];
    lines.push(`   - ${bits.filter(Boolean).join(' ')}`);
  }
  if (warn.length > 20) lines.push(`   … ${warn.length - 20} more in report.json`);
  lines.push('');
  lines.push('monthly quota = sum(tokens over the window\'s edges) / sum(delta) x rhythm factor.');
  lines.push('every interval number carries a boundary band; a point estimate alone is not a result.');
  lines.push('the whole-window T/f number beside it is a CONSISTENCY note, not a cross-check: both');
  lines.push('numbers come from the same tokens and deltas, so agreement only shows the two paths');
  lines.push('were not mixed up. The check that still discriminates is `stability` (the batch split in');
  lines.push('half); a rate that moved demotes the month to a reference. A consistency gap over the');
  lines.push('threshold is never averaged away and never silently ignored: it raises');
  lines.push('`consistency_conflict` (D-21).');
  lines.push('a reading that rises — or falls too far in one edge to be consumption — is `cap_changed`:');
  lines.push('its tokens are not entered, and no flat tokens are carried across the scale change (D-20).');
  lines.push('model quotas are derived shares of the account quota, not independent quotas; the share');
  lines.push('band is the account band scaled by the share.');
  return `${lines.join('\n')}\n`;
}
