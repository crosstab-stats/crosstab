/**
 * @file runtime-hosts.test.mjs
 * #185 — a deployment's own runtime mirror gets cached like the built-in CDN.
 *
 * `runtimeHosts` was accepted and validated for weeks with nothing consuming it: the offline
 * cache lives in `sw.js`, and a service worker cannot import `core/`. So a site that mirrored
 * WebR on its own host set `assets` + `runtimeHosts`, saw both accepted, and still
 * re-downloaded the whole R runtime every session — the one field in the file that silently
 * did nothing.
 *
 * The fix could have gone two ways, and which one was chosen is the thing worth guarding:
 *
 *  - **Rejected:** the worker reads and parses `deploy.json` itself. That means a second
 *    comment-and-trailing-comma-tolerant parser and a second copy of the hostname rule. Two
 *    copies of one rule is precisely what produced the diverged plugin tooltip, the "built-in"
 *    origin label and the double-counted deploy issues, all inside one week.
 *  - **Chosen:** `core/deploy-config.js` stays the only reader, and the page announces the
 *    result over the channel `set-standalone` already uses. The worker persists it in its own
 *    cache, so the announcement has to land once per deployment rather than once per fetch.
 *
 * That choice creates one thing to test that would otherwise be untestable and invisible: the
 * worker keeps a *defensive floor* over the announced list, and **a floor stricter than the
 * validator upstream is a silent drop**. A deployer writing `localhost` or an intranet
 * `mirror` would be accepted by the settings file, warned about nothing, and quietly never
 * cached. So the floor is asserted against the real validator's output, not against a
 * hand-written list of what I imagined it accepts.
 *
 * `sw.js` cannot be imported — it is a classic worker script that touches `self` and `caches`
 * at load — so the region between its `hosts:start` / `hosts:end` markers is extracted and
 * run. Same seam technique as plugin-host.html's import-map aliases, and for the same reason.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseDeployConfig, validateDeployConfig } from '../core/deploy-config.js';

/** The worker's host rules, lifted out of sw.js and made callable. */
function loadHostRules() {
  const src = readFileSync('sw.js', 'utf8');
  const block = src.match(/\/\/ hosts:start[\s\S]*?\/\/ hosts:end/);
  assert.ok(block, 'the hosts:start/end seam is gone from sw.js — restore it or this file is blind');
  return new Function(`${block[0]}
return {
  RUNTIME_HOSTS,
  sanitizeHosts,
  isRuntimeAsset,
  isPackageIndex,
  isBuildStamp,
  announce: (hosts) => { extraRuntimeHosts = sanitizeHosts(hosts); return extraRuntimeHosts; },
};`)();
}

// =============================================================================
// What gets cached
// =============================================================================

test('the built-in CDN hosts are recognised, and unrelated hosts are not', () => {
  const { isRuntimeAsset } = loadHostRules();
  for (const url of [
    'https://webr.r-wasm.org/latest/webr.mjs',
    'https://repo.r-wasm.org/bin/emscripten/contrib/4.4/lavaan_0.6-19.tgz',
    'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm',
    'https://esm.sh/hyparquet@1',
    // Whisper weights (#201). These were the one runtime payload the cache could not
    // hold — not even on first use, because caching is gated by host — so transcription
    // could start offline and then fail fetching its own model.
    'https://huggingface.co/onnx-community/whisper-base/resolve/main/onnx/encoder_model_quantized.onnx',
    'https://cdn-lfs.huggingface.co/repos/ab/cd/model.onnx',
  ]) assert.equal(isRuntimeAsset(url), true, url);

  // The reason this is an allow-list at all: a plugin's own fetches (FRED, Wikipedia) and
  // any other cross-origin DATA must never be silently cached.
  for (const url of [
    'https://api.stlouisfed.org/fred/series?id=GDP',
    'https://en.wikipedia.org/w/api.php',
    'https://mirror.example.edu/webr/webr.mjs',
  ]) assert.equal(isRuntimeAsset(url), false, url);
});

test('an announced mirror is cached; announcing it does not open the door to anything else', () => {
  const { announce, isRuntimeAsset } = loadHostRules();
  announce(['mirror.example.edu']);
  assert.equal(isRuntimeAsset('https://mirror.example.edu/webr/webr.mjs'), true);
  assert.equal(isRuntimeAsset('https://other.example.edu/webr/webr.mjs'), false);
  assert.equal(isRuntimeAsset('https://api.stlouisfed.org/fred/series'), false);
});

test('the built-in hosts cannot be taken away by an announcement', () => {
  // The stock build depends on them, so an empty, broken or hostile announcement must not be
  // able to switch off caching for the CDN.
  const { announce, isRuntimeAsset } = loadHostRules();
  for (const bad of [[], null, 'mirror.example.edu', [{}, 42], ['*']]) {
    announce(bad);
    assert.equal(isRuntimeAsset('https://webr.r-wasm.org/x.wasm'), true, `lost the CDN for ${JSON.stringify(bad)}`);
  }
});

test('an empty announcement clears a mirror that has been removed', () => {
  // Why the page announces on every boot rather than only when it has something to say.
  const { announce, isRuntimeAsset } = loadHostRules();
  announce(['mirror.example.edu']);
  assert.equal(isRuntimeAsset('https://mirror.example.edu/x'), true);
  announce([]);
  assert.equal(isRuntimeAsset('https://mirror.example.edu/x'), false);
});

// =============================================================================
// The floor over the announced list
// =============================================================================

test('the floor normalises rather than guesses', () => {
  const { sanitizeHosts, RUNTIME_HOSTS } = loadHostRules();
  assert.deepEqual(sanitizeHosts(['MIRROR.Example.EDU', ' mirror.example.edu ']), ['mirror.example.edu'],
    'case-folded and deduplicated — a URL hostname is lowercase');
  assert.deepEqual(sanitizeHosts([RUNTIME_HOSTS[0], 'mirror.example.edu']), ['mirror.example.edu'],
    'a built-in is not repeated into the extras');
  assert.deepEqual(sanitizeHosts(null), []);
  assert.deepEqual(sanitizeHosts('mirror.example.edu'), [], 'a bare string is not a list');
  assert.equal(sanitizeHosts(Array.from({ length: 40 }, (_, i) => `h${i}.example.edu`)).length, 20,
    'an allow-list, not a directory');
});

test('the floor refuses what could never be a hostname', () => {
  const { sanitizeHosts } = loadHostRules();
  for (const bad of ['mirror.example.edu:8080', 'mirror.example.edu/webr', 'a b', '', '   ', 'x'.repeat(300)]) {
    assert.deepEqual(sanitizeHosts([bad]), [], `accepted ${JSON.stringify(bad)}`);
  }
});

/**
 * The divergence guard. This is the test the change actually needed.
 *
 * `deploy-config.js` validates `runtimeHosts` and tells the deployer when it drops one. If the
 * worker's floor is *stricter*, a host survives validation with no warning and is then dropped
 * where nobody can see it — the deployer set the field, was told nothing, and their mirror is
 * still downloaded every session. So: everything the real validator keeps must also survive
 * the floor.
 */
test('the worker never drops a host the settings file accepted', () => {
  const { sanitizeHosts } = loadHostRules();
  const candidates = [
    'mirror.example.edu',
    'localhost', // a dev box — single-label, and a regex-based floor would have refused it
    'mirror', // an intranet host, which is also single-label and also legitimate
    'r-mirror.stats.example.ac.uk',
    'xn--80ak6aa92e.com', // punycode
    '10.0.0.7', // an IP is a hostname as far as the cache is concerned
    'a.b',
  ];
  const cfg = validateDeployConfig(parseDeployConfig(JSON.stringify({ runtimeHosts: candidates })));
  assert.deepEqual(cfg.issues, [], 'this test is only meaningful for hosts the validator KEEPS');
  assert.deepEqual(sanitizeHosts(cfg.runtimeHosts), cfg.runtimeHosts,
    'the worker silently dropped a host the deployer was told was fine');
});

// =============================================================================
// The marker family
// =============================================================================

test('the worker’s own bookkeeping keys are not counted as cached assets', () => {
  // There are two of these keys now (the offline opt-in, and the host list), and the first was
  // matched by exact URL in four places. Adding a second that way would have inflated the
  // "N files cached" figure and made the host list look like a downloaded asset.
  const src = readFileSync('sw.js', 'utf8');
  const isMarker = new Function(`${src.match(/const MARKER_PREFIX = [\s\S]*?\n}/)[0]}
return isMarker;`)();
  assert.equal(isMarker('https://crosstab.local/__offline_enabled__'), true);
  assert.equal(isMarker('https://crosstab.local/__runtime_hosts__'), true);
  assert.equal(isMarker('https://webr.r-wasm.org/webr.mjs'), false);
  assert.equal(isMarker('https://example.edu/index.html'), false);
});

test('the page and the worker agree on the marker prefix', () => {
  // They are separate files by necessity — a service worker cannot import core/ — so the one
  // constant they must share is checked rather than assumed.
  const prefixOf = (file) => readFileSync(file, 'utf8').match(/MARKER_PREFIX = '([^']+)'/)?.[1];
  const inWorker = prefixOf('sw.js');
  assert.ok(inWorker, 'sw.js no longer declares MARKER_PREFIX');
  assert.equal(prefixOf('core/offline.js'), inWorker,
    'the page would count the worker’s bookkeeping keys as cached files');
});

// =============================================================================
// What stays FRESH (#231)
// =============================================================================

test('the package index is recognised, in every spelling WebR might ask for', () => {
  // R's available.packages() tries .rds, then .gz, then plain. Miss one spelling and
  // that is the one that stays frozen — which is exactly the bug this fixes, since
  // the live runtime asks for .rds and the vendored build writes plain.
  const { isPackageIndex } = loadHostRules();
  const base = 'https://repo.r-wasm.org/bin/emscripten/contrib/4.6';
  for (const f of ['PACKAGES', 'PACKAGES.gz', 'PACKAGES.rds']) {
    assert.ok(isPackageIndex(`${base}/${f}`), `${f} must be treated as mutable`);
  }
});

test('NEGATIVE CONTROL: version-stamped assets are NOT the index', () => {
  // The whole saving is that tarballs and runtimes keep their cache-first path. If
  // this check were loose, every load would revalidate 271 package files to learn
  // nothing — their URLs carry the version, so their bytes never change.
  const { isPackageIndex } = loadHostRules();
  for (const url of [
    'https://repo.r-wasm.org/bin/emscripten/contrib/4.6/lme4_2.0-6.tgz',
    'https://repo.r-wasm.org/bin/emscripten/contrib/4.6/PACKAGES_oldbackup.tgz',
    'https://webr.r-wasm.org/v0.6.0/webr.mjs',
    'https://cdn.jsdelivr.net/npm/apache-arrow@17.0.0/+esm',
    'https://example.com/PACKAGES.html',
  ]) {
    assert.ok(!isPackageIndex(url), `${url} must stay cache-first`);
  }
});

test('the fetch handler exempts the index from the cache-first tier', () => {
  // The predicate is useless if the tier does not consult it. Read the source: the
  // cache-first branch for cross-origin runtime assets must be guarded by it.
  const src = readFileSync('sw.js', 'utf8');
  // Sliced rather than matched with a regex: the terminator is a closing brace at a
  // known indent, and spelling that as a pattern means escaping a newline inside a
  // literal — which this file got wrong once already and which CLAUDE.md lists as a
  // recurring trap. Indexing is duller and cannot be mis-escaped.
  const start = src.indexOf('if (isGet && !sameOrigin && (offlineEnabled || workOffline || isRuntimeAsset(r.url)))');
  assert.ok(start > 0, 'the cross-origin cache-first tier is still recognisable');
  const tier = [src.slice(start, src.indexOf('\n  }', start) + 4)];
  assert.match(tier[0], /if \(!isPackageIndex\(r\.url\) \|\| blockedByWorkOffline\(r\.url\)\)/,
    'the index must be exempt from cache-first, or R packages can never update');
  assert.match(tier[0], /caches\.match\(r\)/, 'and everything else must still be cache-first');
});

test('...but Work offline takes the index from the cache rather than failing the request', () => {
  // The index exemption exists so R packages can be UPDATED (#231). With the network
  // refused there is nothing to update from, and a doomed request fails an R install
  // that a stale index would have completed. The exemption yields to the switch.
  const src = readFileSync('sw.js', 'utf8');
  const start = src.indexOf('if (isGet && !sameOrigin && (offlineEnabled || workOffline || isRuntimeAsset(r.url)))');
  const tier = src.slice(start, src.indexOf('\n  }', start) + 4);
  assert.match(tier, /\|\| blockedByWorkOffline\(r\.url\)/);
});

// =============================================================================
// Which file speaks for the build (#235, the false "restart" it shipped with)
// =============================================================================

test('only core/app.js is the build stamp', () => {
  // The update announcement compares the served and revalidated copies of this one
  // file. Widen it to any same-origin file and it fires constantly: a plugin's cached
  // copy is from whenever it was last used, so the first load after a deploy
  // legitimately has an older stamp. "Start CrossTab" loads seventeen at once.
  const { isBuildStamp } = loadHostRules();
  for (const url of [
    'https://example.edu/core/app.js',
    'https://example.edu/crosstab/2026-fall/core/app.js',
    'http://localhost:8080/core/app.js',
  ]) assert.equal(isBuildStamp(url), true, url);
});

test('NEGATIVE CONTROL: nothing else is', () => {
  // Each of these was announcing an update before the predicate existed.
  const { isBuildStamp } = loadHostRules();
  for (const url of [
    'https://example.edu/plugins/builtin-anova/index.js',
    'https://example.edu/plugins/builtin-caqdas/index.js',
    'https://example.edu/core/launcher.js',
    'https://example.edu/core/app.js.map',
    'https://example.edu/index.html',
    'https://example.edu/plugin-host.html',
    'https://example.edu/deploy.json',
    'https://repo.r-wasm.org/bin/emscripten/contrib/4.6/lme4_2.0-6.tgz',
    'not a url',
  ]) assert.equal(isBuildStamp(url), false, url);
});

test('the announcement is wired to that predicate, and to NEWER not merely different', () => {
  // The predicate is useless if the trigger does not consult it, and "different" would
  // make a rollback or a clock skew read as an update waiting to be applied — when the
  // only action the message offers is a restart, which would not help.
  const src = readFileSync('sw.js', 'utf8');
  const i = src.indexOf('const served = ');
  assert.ok(i > 0, 'the revalidate comparison is still recognisable');
  const block = src.slice(i, i + 700);
  assert.match(block, /isBuildStamp\(r\.url\)/, 'scoped to the build stamp file');
  assert.match(block, /now > served/, 'strictly newer');
  assert.ok(!/now !== served/.test(block), 'the any-difference test must be gone');
});

// =============================================================================
// A page that is not the app must resolve to itself
// =============================================================================

test('any .html other than the entry point is its own document', () => {
  // The shell fallback answers in-app navigations from cache. It was catching real
  // pages: with the app installed, opening spike/llm-router-spike.html served
  // CrossTab. Anyone with the PWA on their phone got that from any such link.
  const src = readFileSync('sw.js', 'utf8');
  const isOwn = new Function(`${src.match(/const STANDALONE_DOCS[\s\S]*?\n}\n/)[0]}
${src.match(/function isOwnDocument[\s\S]*?\n}\n/)[0]}
return isOwnDocument;`)();
  for (const url of [
    'https://example.edu/crosstab/spike/llm-router-spike.html',
    'https://example.edu/crosstab/oauth-callback.html',
    'https://example.edu/crosstab/plugin-host.html',
    'https://example.edu/testing.html',
  ]) assert.equal(isOwn(url), true, url);
});

test('NEGATIVE CONTROL: in-app URLs still boot from the shell', () => {
  // The whole point of the fallback. Break this and an installed app stops opening
  // offline, which is a far worse bug than the one above.
  const src = readFileSync('sw.js', 'utf8');
  const isOwn = new Function(`${src.match(/const STANDALONE_DOCS[\s\S]*?\n}\n/)[0]}
${src.match(/function isOwnDocument[\s\S]*?\n}\n/)[0]}
return isOwnDocument;`)();
  for (const url of [
    'https://example.edu/crosstab/',
    'https://example.edu/crosstab/index.html',
    'https://example.edu/crosstab/?launch=demo-quant',
    'https://example.edu/crosstab/index.html?launch=demo-qual',
  ]) assert.equal(isOwn(url), false, url);
});

test('the two predicates stay separate', () => {
  // isStandaloneDoc also decides the cache key (ignoreSearch) and whether a response is
  // withheld from the cache because its query carries a sign-in code. Folding the
  // broader rule into it would change both for pages that need neither.
  const src = readFileSync('sw.js', 'utf8');
  assert.match(src, /caches\.match\(r, isStandaloneDoc\(r\.url\)/, 'cache key still uses the narrow one');
  assert.match(src, /isOauthReturn = isStandaloneDoc\(r\.url\)/, 'so does the oauth guard');
  assert.match(src, /&& !isOwnDocument\(r\.url\)/, 'only the navigation rule uses the broad one');
});
