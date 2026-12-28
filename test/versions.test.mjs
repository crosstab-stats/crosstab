/**
 * @file versions.test.mjs
 * #234 — the version list, which exists because versions were being INFERRED.
 *
 * Two wrong conclusions in one week came from reading a version off something adjacent
 * to the thing that was running. So the tests here are mostly about what the report is
 * forbidden to say: a version it has not read, and a difference it has not measured.
 *
 * `collectVersions` and `showVersions` touch the DOM, `fetch`, and WebR, so the parts
 * tested here are the two pure functions the whole feature's honesty rests on —
 * `packageLine` (one package's state, in words) and `versionsText` (the paste). The
 * dialog itself is verified in the browser; `docs/TESTING.md` carries the steps.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { packageLine, versionsText } from '../core/versions.js';

/** A report with every field filled, as the basis for the text assertions. */
const full = () => ({
  build: '27 Dec 2026, 14:02',
  install: '',
  assetMode: 'CDN (jsDelivr + r-wasm.org)',
  runtimes: [{ label: 'WebR (R engine)', version: '0.6.0' }, { label: 'Apache Arrow', version: '17.0.0' }],
  rEngine: 'R version 4.6.0 (2026-04-10)',
  rNote: '',
  packages: [
    { name: 'lme4', installed: '2.0-6', available: '2.0-6', declared: true },
    { name: 'ordinal', installed: null, available: '2023.12-4.1', declared: true },
  ],
  dependencies: [{ name: 'Matrix', installed: '1.7-1', available: '1.7-1', declared: false }],
  indexRead: true,
});

// =============================================================================
// One package, in words
// =============================================================================

test('an installed package reports the version that is installed', () => {
  assert.equal(packageLine({ installed: '2.0-6', available: '2.0-6' }), '2.0-6');
});

test('a package nobody has pulled yet never claims to be installed', () => {
  // The whole point. "lme4 2.0-6" for a package that has never been fetched is the
  // specific lie this feature was built to stop — it reads as a measurement.
  const line = packageLine({ installed: null, available: '2.0-6' });
  assert.match(line, /not installed yet/);
  assert.match(line, /2\.0-6/, 'but it still says what you would get');
});

test('with no index and nothing installed it says so and guesses nothing', () => {
  assert.equal(packageLine({ installed: null, available: null }), 'not installed yet');
});

test('a stale install is named as a DIFFERENCE, not as two numbers', () => {
  // This is the row that answers "why did my numbers change?", and it is invisible
  // everywhere else in the app: R installs a package once per session and is never told
  // the repo has moved. Printing both versions and leaving the reader to compare them
  // would hide the one fact worth surfacing.
  const line = packageLine({ installed: '1.1-37', available: '2.0-6' });
  assert.match(line, /^1\.1-37/, 'the installed version leads — that is what ran');
  assert.match(line, /repo now offers 2\.0-6/);
  assert.match(line, /new session/, 'and what will happen about it');
});

test('NEGATIVE CONTROL: equal versions are not reported as a difference', () => {
  // Without this, a `packageLine` that always appended "the repo now offers …" would
  // pass every assertion above.
  assert.ok(!packageLine({ installed: '2.0-6', available: '2.0-6' }).includes('repo'));
});

// =============================================================================
// The paste
// =============================================================================

test('the text carries every section a support request needs', () => {
  const t = versionsText(full());
  for (const must of [
    '27 Dec 2026, 14:02', // app build
    'CDN (jsDelivr', // where the runtimes came from
    'WebR (R engine): 0.6.0',
    'R version 4.6.0', // what R itself reported
    'lme4: 2.0-6',
    'ordinal: not installed yet',
    'Matrix: 1.7-1', // a dependency nobody declared
  ]) assert.ok(t.includes(must), `missing from the paste: ${must}`);
});

test('one fact per line, and no alignment to survive a paste', () => {
  // It is pasted into GitHub, email and chat, each of which reflows. A table would
  // arrive as a smear; this is checked rather than assumed because the temptation to
  // pad the names into columns is permanent.
  const t = versionsText(full());
  assert.ok(!t.includes('|'), 'no table pipes');
  assert.ok(!/ {3}\S/.test(t.replace(/^ {2}/gm, '')), 'no column padding');
  assert.ok(t.split('\n').every((l) => l.length < 120), 'nothing that wraps in an issue box');
});

test('an R engine that has not started says so instead of naming a version', () => {
  const r = { ...full(), rEngine: null, rNote: 'The R engine has not started yet — it loads when an analysis first needs it.' };
  const t = versionsText(r);
  assert.match(t, /R: not started/);
  assert.match(t, /has not started yet/);
  assert.ok(!t.includes('R version 4.6.0'), 'and does not quote the R it would have loaded');
});

test('an unreachable package repo is stated, not silently absent', () => {
  // The difference between "ordinal is not installed" and "ordinal is not installed and
  // I could not find out what you would get" is the difference between a complete
  // report and a misleading one.
  const t = versionsText({ ...full(), indexRead: false });
  assert.match(t, /could not be reached/);
  // And it is NOT claimed when the index was read.
  assert.ok(!versionsText(full()).includes('could not be reached'));
  // Nor when it was never ASKED. `null` is a third state on purpose: nothing declared,
  // or no offline manager in this context, is not a network failure, and the first
  // run of this screen printed one that had not happened.
  assert.ok(!versionsText({ ...full(), indexRead: null }).includes('could not be reached'));
});

test('an empty project still produces a usable report', () => {
  // Nothing enabled, nothing installed, nothing reachable — the state a brand-new
  // install is in, and the one a confused user is most likely to be reporting from.
  const t = versionsText({
    build: 'unknown',
    install: '',
    assetMode: 'CDN (jsDelivr + r-wasm.org)',
    runtimes: [{ label: 'WebR (R engine)', version: '0.6.0' }],
    rEngine: null,
    rNote: 'The R engine has not started yet.',
    packages: [],
    dependencies: [],
    indexRead: null,
  });
  assert.match(t, /App build: unknown/);
  assert.match(t, /\(none\)/, 'an empty package list says it is empty');
  assert.ok(t.split('\n').length > 6, 'and the rest of the report is still there');
});

test('a self-hosted deployment names itself', () => {
  // A report from a department's own build that does not say so sends the reader
  // hunting for a bug in a build nobody shipped — same reasoning as the bug report's
  // Install line, and the version list is now the thing people paste instead.
  assert.match(versionsText({ ...full(), install: 'Example University' }), /Install: Example University/);
});

// =============================================================================
// What the module is allowed to read
// =============================================================================

test('the report never starts the R engine to answer a question about it', () => {
  // `WebRManager#run` loads WebR on demand. Calling it unguarded would make opening a
  // read-only screen pull tens of megabytes — and would then report versions that exist
  // BECAUSE the screen was opened, which is a different fact from the one asked for.
  //
  // Comment-stripped: the paragraph above explains the guard and would match a plain
  // text search for it, which is how this class of check has gone green on nothing
  // before.
  const code = readFileSync('core/versions.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.match(code, /if \(!webr\?\.isReady\) return out;/,
    'readRState must bail before touching run() when the runtime is not up');
  assert.ok(code.indexOf('isReady') < code.indexOf('webr.run('),
    'the guard must come before the call, not after it');
  assert.ok(!code.includes('preload()'), 'and nothing here may start the runtime');
});

// =============================================================================
// ML backends (#234, added for the on-device model question)
// =============================================================================

test('the ML section is printed when probed, and absent when not', () => {
  const withMl = versionsText({ ...full(), ml: ['WebGPU: nvidia (lovelace), max buffer 2048 MB', 'WebNN: not available — navigator.ml is absent'] });
  assert.match(withMl, /Machine learning backends:/);
  assert.match(withMl, /WebGPU: nvidia/);
  // A probe that failed leaves the list empty, and an empty section is worse than none:
  // a heading with nothing under it reads as "no backends", which is a different claim.
  assert.ok(!versionsText(full()).includes('Machine learning backends'));
});

test('a backend is never reported as present without having been constructed', () => {
  // The distinction the probe exists for: `navigator.ml` can exist while `npu` refuses,
  // so each device type is probed by creating a context and the refusal is kept verbatim.
  const code = readFileSync('core/ml-backends.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.match(code, /navigator\.ml\.createContext\(\{ deviceType \}\)/,
    'each device type must be probed by construction, not by feature-detecting navigator.ml');
  assert.match(code, /for \(const deviceType of \['cpu', 'gpu', 'npu'\]\)/);
  assert.ok(!/available: true[\s\S]{0,80}navigator\.ml\b/.test(code),
    'the presence of the API must not by itself mark a device available');
});

test('the recommendation ranks NPU > GPU > WASM, and says threads', async () => {
  const { recommendDevice } = await import('../core/ml-backends.js');
  assert.equal(recommendDevice({ webnn: { devices: { npu: 'available' } }, webgpu: { available: true }, wasm: {} }), 'webnn-npu');
  assert.equal(recommendDevice({ webnn: { devices: {} }, webgpu: { available: true }, wasm: {} }), 'webgpu');
  assert.equal(recommendDevice({ webnn: {}, webgpu: {}, wasm: { threads: true } }), 'wasm (threaded)');
  assert.equal(recommendDevice({ webnn: {}, webgpu: {}, wasm: { threads: false } }), 'wasm (single-threaded)');
});

test('the SharedArrayBuffer-without-isolation trap is reported, not hidden', async () => {
  // The most common cause of an unexpectedly slow device: the constructor exists, so a
  // naive check says "threads", but without cross-origin isolation there are none.
  const { mlBackendLines } = await import('../core/ml-backends.js');
  const lines = mlBackendLines({
    webgpu: { available: false, why: 'test' },
    webnn: { available: false, why: 'test' },
    wasm: { simd: true, sharedArrayBuffer: true, crossOriginIsolated: false, threads: false, cores: 4, deviceMemoryGB: null },
    recommended: 'wasm (single-threaded)',
  }).join('\n');
  assert.match(lines, /threads no/);
  assert.match(lines, /SharedArrayBuffer present but not isolated/);
  assert.match(lines, /device memory not reported/, 'unknown is said, not guessed');
});
