// Switches take no value (SPEC A-7, ADR-0002 D-39 #1).
//
// v0.4.4 changed what `collect --dry-run 5` *does*. The parser hands a trailing
// token to the flag before it as its value, `flag('5')` answered "not true", and
// the command then behaved exactly as if `--dry-run` had not been typed: five
// requests to the gateway (with `--live` beside it, one of them the vendor
// read) and a snapshot written into the database. 0.4.3 read the same line as a
// preview, because the `5` was a positional nothing read. A command whose
// meaning flips from "preview" to "act" is worse than a missing feature: the
// operator is watching a dry run that is not dry.
//
// So there is no value parsing for a switch, not even `--dry-run=true`. A switch
// that is given a value is refused **by name**, with the sentence that says what
// to write instead — the refusal happens while the plan is being built, which is
// before any connection, any store and any request.
//
// The table below is also what keeps the refusal honest per command: the same
// spelling means different things (`--live` exists on `collect` and `sample`,
// `--no-dry-run` only on `sample`), so the hint travels with the command. The
// D-37 guard in `tests/args_guard.test.js` lists the vocabulary; this file says
// which of those names are switches.

/** An argument the CLI cannot honour. Exit code 3 and one sentence, never a stack trace. */
export class CliArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliArgumentError';
    // `diagnosed` is the plugin's marker for "this message is the fix"
    this.diagnosed = true;
  }
}

/** `dryRun` -> `dry-run`: the spelling the operator typed and the message quotes. */
export function kebab(name) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * The switches, per command: `true`/absent only, and the sentence to print when
 * a value is attached. `--burst` is deliberately **not** here — it is a switch
 * *and* an interval by design (`--burst 5` sets both, ADR-0002 D-38 #5), and
 * saying otherwise would break the documented command.
 */
export const BOOLEAN_ARGS = Object.freeze({
  collect: Object.freeze({
    dryRun: 'write `--dry-run` on its own: it is already a preview, and a count is not '
      + 'a thing here — `collect` runs exactly one cycle, and `sample --duration <seconds>` '
      + 'is the command that runs over time',
    live: 'write `--live` on its own — it asks for the vendor read instead of the '
      + 'magpie cache (`kept=1`)',
  }),
  serve: Object.freeze({
    portAuto: 'write `--port-auto` on its own — it lets the service pick a free port',
    noBurst: 'write `--no-burst` on its own; the interval is a separate value: '
      + '`--burst <seconds>`',
    liveByDefault: 'write `--live-by-default` on its own',
    noLiveByDefault: 'write `--no-live-by-default` on its own',
    sustainedLive: 'write `--sustained-live` on its own — the cadence is 65 s (A-17/D-62, v0.8.0)',
    noCollect: 'write `--no-collect` on its own',
  }),
  sample: Object.freeze({
    noBurst: 'write `--no-burst` on its own; the interval is a separate value: '
      + '`--burst <seconds>`',
    live: 'write `--live` on its own',
    noLive: 'write `--no-live` on its own',
    sustainedLive: 'write `--sustained-live` on its own — the cadence is 65 s (A-17/D-62, v0.8.0)',
    noDryRun: 'write `--no-dry-run` on its own — dry run is the default, so a value '
      + 'has nothing to switch; that flag is the only way out of it',
  }),
  estimate: Object.freeze({
    json: 'write `--json` on its own',
  }),
});

/** The switches a command accepts (empty for an unknown command). */
export function switchesOf(cmd) {
  return BOOLEAN_ARGS[cmd] || {};
}

/**
 * Read a switch. Absent, `true` and `false` are the three states a caller may
 * pass; anything else — including the `"5"` a trailing token becomes — is an
 * argument error rather than a silent "off".
 */
export function switchOf(where, name, value) {
  if (value === undefined || value === null || value === true || value === false) {
    return value === true;
  }
  const hint = switchesOf(where)[name] || `write \`--${kebab(name)}\` on its own`;
  throw new CliArgumentError(`${where}: --${kebab(name)} is a switch and takes no value, `
    + `got ${JSON.stringify(value)} — ${hint}`);
}
