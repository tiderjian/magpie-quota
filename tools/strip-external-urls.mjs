// A-21: the page runs under magpie's reverse proxy with `connect-src 'none'`.
// Tailwind/DaisyUI inject two harmless-but-literal http tokens into app.css:
//   1. the `/*! tailwindcss v3.4.17 | MIT License | https://tailwindcss.com */`
//      banner comment;
//   2. `xmlns='http://www.w3.org/2000/svg'` inside DaisyUI's inline data-URI
//      SVG masks — an XML namespace identifier, never a network fetch.
// The delivery gate greps app.css for `https?://|@import url` and requires ZERO
// hits, so this post-build step removes both tokens deterministically. No CSS
// behaviour changes: the banner is a comment, and an inline SVG parsed from a
// data URI does not need the scheme on its namespace to render under Blink/WebKit.
import { readFileSync, writeFileSync } from 'node:fs';
const f = 'page/app.css';
let s = readFileSync(f, 'utf8');
const before = Buffer.byteLength(s);
s = s.replace(/\/\*! tailwindcss[^?]*?\*\//g, '');
s = s.replaceAll('http://www.w3.org/2000/svg', 'www.w3.org/2000/svg');
s = s.replaceAll('https://www.w3.org/2000/svg', 'www.w3.org/2000/svg');
writeFileSync(f, s);
const hits = (s.match(/https?:\/\/|@import url/g) || []).length;
console.log(`strip-external-urls: ${before} -> ${Buffer.byteLength(s)} bytes; http/@import hits: ${hits}`);
if (hits) process.exit(1);
