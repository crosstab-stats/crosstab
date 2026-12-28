/**
 * @file vendor-assets-parity.test.mjs
 * The air-gap mirror must vendor the SAME versions the CDN build loads.
 *
 * `core/assets.js` names the runtime URLs for the default (CDN) mode;
 * `scripts/vendor-assets.mjs` holds its own constants for what to download into
 * `./vendor/`. They are two copies of the same four version numbers, held together by
 * a comment that says "keep these in sync".
 *
 * ## Why that is worth a test rather than a comment
 *
 * The failure is silent and lands only in the deployment nobody is watching. Bump
 * DuckDB in `assets.js`, forget the script, and every CDN user is on the new build
 * while every air-gapped build silently ships the old one — same app code, different
 * engine, and no way for the person running it to tell. An air-gapped site is by
 * definition one that cannot phone home about a mismatch.
 *
 * They were in sync when this was written (checked 2026-12-27, along with verifying
 * that WebR really does resolve installs from the plain `PACKAGES` index the script
 * writes — it does). This keeps them that way.
 *
 * The R minor is deliberately NOT compared to anything: nothing in `assets.js`
 * declares it, because in CDN mode WebR picks its own contrib path. It is checked
 * against the value the running runtime reports, which is recorded here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const VENDOR = readFileSync('scripts/vendor-assets.mjs', 'utf8');
const ASSETS = readFileSync('core/assets.js', 'utf8');

/** `const NAME = '…'` from the vendor script. */
const constOf = (name) => {
  const m = new RegExp(`const ${name} = '([^']+)'`).exec(VENDOR);
  assert.ok(m, `${name} is still a literal const in vendor-assets.mjs`);
  return m[1];
};

test('every vendored runtime version is the one the CDN build loads', () => {
  // Each pair: the vendor constant, and a pattern that must appear in the CDN URL.
  const pairs = [
    ['DUCKDB_VERSION', (v) => `@duckdb/duckdb-wasm@${v}/`],
    ['ARROW_VERSION', (v) => `apache-arrow@${v}/`],
    ['HYPARQUET_VERSION', (v) => `hyparquet-writer@${v}/`],
  ];
  for (const [name, toUrl] of pairs) {
    const v = constOf(name);
    assert.ok(ASSETS.includes(toUrl(v)),
      `${name} is ${v} in the vendor script, but core/assets.js does not load ${toUrl(v)}`);
  }
});

test('the vendored WebR is the WebR the CDN build loads', () => {
  // Added after the vendor script was found pulling 'latest' (0.6.1) while assets.js
  // pinned v0.6.0 — so an air-gapped build ran a different R runtime from the hosted
  // one, silently, on the deployment least able to notice. The npm version and the
  // webr.r-wasm.org path version are the same number.
  const v = constOf('WEBR_VERSION');
  assert.ok(ASSETS.includes(`webr.r-wasm.org/v${v}/`),
    `vendor pins webr ${v}, but core/assets.js does not load /v${v}/`);
  assert.ok(!VENDOR.includes("fetchNpmPackage('webr', 'latest'"),
    "webr must be pinned, not 'latest' — that is how the two drifted apart");
});

test('the transcription model and library versions match too', () => {
  // Added later than the other three (#201) and therefore the likeliest to drift:
  // transcription is the one asset group a casual air-gap test would not exercise.
  const lib = constOf('TRANSFORMERS_VERSION');
  assert.ok(ASSETS.includes(`@huggingface/transformers@${lib}`),
    `transformers ${lib} in the vendor script is not what assets.js loads`);
});

test('NEGATIVE CONTROL: the comparison can fail', () => {
  // Three assertions above are all "a string appears in a file", which passes
  // trivially if the string is empty or the file is misread. Prove both sides are
  // real and that a wrong version would be caught.
  const v = constOf('DUCKDB_VERSION');
  assert.ok(v.length > 3 && /\d/.test(v), `read a real version, got "${v}"`);
  assert.ok(ASSETS.length > 1000, 'assets.js was actually read');
  assert.ok(!ASSETS.includes('@duckdb/duckdb-wasm@0.0.0-not-a-version/'),
    'a version that is not pinned must not appear to match');
});

test('the R minor the mirror uses is recorded with how it was checked', () => {
  // Nothing in assets.js declares this — in CDN mode WebR chooses its own contrib
  // path — so the only defence is that the value was verified against the runtime and
  // that the next person is told how. 4.6 was confirmed by reading R.version from the
  // running WebR, not from release notes, which proved wrong once already.
  const m = /const R_VERSION_DIR = '([^']+)'/.exec(VENDOR);
  assert.ok(m, 'R_VERSION_DIR is still a literal');
  assert.equal(m[1], '4.6');
  assert.match(VENDOR, /WebR 0\.6\.0 → R 4\.6\.0/, 'and the comment names the pinned WebR');
  assert.match(VENDOR, /confirmed from the running\s*\n?\/\/ runtime/,
    'and says it was checked against the runtime rather than the notes');
});

test('the mirror writes the index WebR actually reads', () => {
  // Verified behaviourally on 2026-12-27: a repo containing ONLY a plain PACKAGES file
  // and a .tgz installed successfully in the app's WebR, so R's available.packages()
  // falls back from .rds to plain text. If this ever stops being true, the air-gapped
  // build breaks in the one place nobody can observe it, so the claim is pinned to the
  // line that makes it.
  assert.match(VENDOR, /writeFileSync\(join\(outDir, 'PACKAGES'\)/);
  assert.match(VENDOR, /WebR reads plain PACKAGES/);
});
