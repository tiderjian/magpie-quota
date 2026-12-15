// Preloaded by `bunfig.toml` before every test file, so `bun test` alone is the
// whole command.
//
// 30 s, not the runner's 5 s: `tests/host_runtime.test.js` starts the real host
// entry (HTTP server, collector, page) and two of its cases wait for a first
// cycle. Alone they take 0.1-0.3 s; with the other 21 files running they have
// been measured at 6.4-6.7 s, which the default 5 s deadline turns into two
// false failures. The longer deadline changes no assertion — only how long a
// hung test may hang before it is reported as hung.

import { setDefaultTimeout } from 'bun:test';

setDefaultTimeout(30_000);
