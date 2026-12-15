// Review annotations that the estimator cannot express yet.
//
// The estimator says what its own evidence supports (reasons, band, stability).
// A reviewer can know more than the data — "this window is saturated", "that
// upper bound came from one dispersed instance" — and until that knowledge is
// in the prototype itself, it lives here as a dated note beside the number,
// never as a different number.
//
// Rules this file must keep:
//   * it never adds, rounds or replaces a value: a card with a note keeps the
//     number the estimator produced;
//   * it never turns an unknown into a number, and an account with no estimate
//     stays 「不可估」;
//   * every entry says where it came from and when, and it goes away when the
//     prototype's own correction lands (`tools/golden.sh --update` moves the
//     baseline; the entry is then deleted, not edited into "looks fine").

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FILE = join(HERE, '..', 'data', 'caveats.json');

let loaded = null;

function data() {
  if (loaded) return loaded;
  try {
    loaded = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch {
    // a missing or broken note file must not take the panel down: no notes is
    // a smaller problem than no page
    loaded = { accounts: {}, source: null, reviewed_at: null };
  }
  return loaded;
}

/** The note for one account, or null. */
export function caveatFor(pin) {
  const entry = data().accounts?.[pin];
  if (!entry) return null;
  return { ...entry, source: data().source || null, reviewed_at: data().reviewed_at || null };
}

/** Every note, in a stable order, for the panel's header. */
export function caveatList() {
  const d = data();
  return Object.entries(d.accounts || {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([pin, entry]) => ({
      pin, ...entry, source: d.source || null, reviewed_at: d.reviewed_at || null,
    }));
}

/** For tests: forget the parsed file. */
export function resetCaveats() {
  loaded = null;
}
