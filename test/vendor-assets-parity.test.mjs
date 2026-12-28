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

/**
 * The app side is no longer a set of URL literals to grep.
 *
 * `core/assets.js` exports one `VERSIONS` map and BUILDS its URLs from it (#234), which
 * is what makes a version answerable at runtime — and incidentally turns "does the CDN
 * URL carry this version?" from a string search into a structural fact. So the app side
 * is read as the map, and a separate test below holds the URLs to being built from it:
 * a hand-written version creeping back into a URL would make `VERSIONS` a third copy
 * rather than the single source, and the version screen would then describe a build that
 * is not the one running — precisely the failure #234 exists to remove.
 */
const appVersions = () => {
  const block = /export const VERSIONS = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(ASSETS);
  assert.ok(block, 'core/assets.js no longer exports a literal VERSIONS map');
  const out = {};
  for (const m of block[1].matchAll(/^\s*([A-Za-z]+):\s*'([^']+)'/gm)) out[m[1]] = m[2];
  return out;
};

test('every vendored runtime version is the one the CDN build loads', () => {
  // Each pair: the vendor constant, and the VERSIONS key it must equal.
  const app = appVersions();
  for (const [name, key] of [
    ['DUCKDB_VERSION', 'duckdb'],
    ['ARROW_VERSION', 'arrow'],
    ['HYPARQUET_VERSION', 'hyparquetWriter'],
  ]) {
    assert.equal(constOf(name), app[key],
      `${name} in the vendor script and VERSIONS.${key} in core/assets.js disagree`);
  }
});

test('the vendored WebR is the WebR the CDN build loads', () => {
  // Added after the vendor script was found pulling 'latest' (0.6.1) while assets.js
  // pinned v0.6.0 — so an air-gapped build ran a different R runtime from the hosted
  // one, silently, on the deployment least able to notice. The npm version and the
  // webr.r-wasm.org path version are the same number.
  assert.equal(constOf('WEBR_VERSION'), appVersions().webr,
    'the vendor script and core/assets.js pin different WebR versions');
  assert.ok(!VENDOR.includes("fetchNpmPackage('webr', 'latest'"),
    "webr must be pinned, not 'latest' — that is how the two drifted apart");
});

test('the transcription model and library versions match too', () => {
  // Added later than the other three (#201) and therefore the likeliest to drift:
  // transcription is the one asset group a casual air-gap test would not exercise.
  assert.equal(constOf('TRANSFORMERS_VERSION'), appVersions().transformers,
    'the vendor script and core/assets.js pin different transformers.js versions');
});

test('the CDN URLs are built from VERSIONS, not written out beside it', () => {
  // The guard that keeps VERSIONS the single source. A hand-written version in a URL
  // would pass every test above — they compare the map to the vendor script, never to
  // the URL — while the app loaded something else and the version screen said otherwise.
  const cdn = ASSETS.slice(ASSETS.indexOf('const CDN'), ASSETS.indexOf('const LOCAL'));
  assert.ok(cdn.length > 500, 'the CDN block was actually found');
  // `name@1.2` — a version immediately after an `@`. Written without a leading `@` on
  // purpose: the first attempt required one and so matched `@duckdb/duckdb-wasm@1.33`
  // while sailing straight past `apache-arrow@17.0.0`, which is the unscoped spelling
  // most of these URLs use. It passed the negative control by not covering it.
  const literal = /[a-z-]@\d+\./.exec(cdn);
  assert.equal(literal, null, `a hand-written version is back in a CDN URL: ${literal?.[0]}`);
  assert.equal(/webr\.r-wasm\.org\/v\d/.test(cdn), false, 'including WebR’s path version');

  // And the versions inside the codec sandbox's allowlist come from the same map. That
  // file held its own copy of the Parquet writer's version — two pins for one library,
  // and only one of them was in this test.
  const codecs = readFileSync('core/codec-service.js', 'utf8');
  assert.match(codecs, /hyparquet-writer@\$\{VERSIONS\.hyparquetWriter\}/);
  assert.match(codecs, /xlsx@\$\{VERSIONS\.xlsx\}/);
});

test('NEGATIVE CONTROL: the comparison can fail', () => {
  // The assertions above are equality against a PARSED map, which would pass trivially
  // if the parse returned nothing and both sides compared `undefined`. Prove it is real.
  const app = appVersions();
  assert.ok(Object.keys(app).length >= 6, `VERSIONS parsed to ${JSON.stringify(app)}`);
  for (const [k, v] of Object.entries(app)) {
    assert.ok(/^\d/.test(v), `VERSIONS.${k} = "${v}" is not a version`);
  }
  assert.ok(ASSETS.length > 1000, 'assets.js was actually read');
  assert.notEqual(constOf('DUCKDB_VERSION'), '0.0.0-not-a-version');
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
