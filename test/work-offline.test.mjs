/**
 * @file work-offline.test.mjs
 * "Work offline" (#239) — a switch that refuses the network, and must not be a label.
 *
 * ## Why these particular assertions
 *
 * The feature's whole value is that it is **enforced** rather than advised. A preference
 * each caller had to consult would have as many holes as there are callers, and the
 * label would still say "offline" — which is the shape of promise this project calls
 * theatre. So what is tested is the enforcement, and the two places it could silently
 * stop being true:
 *
 *  1. **The loopback rule is written twice** — once here in `core/work-offline.js`, once
 *     in `sw.js`, because a classic worker script cannot import a module. Two copies of
 *     a rule is where rules drift, so both are run against the same cases. (The
 *     alternative — a build step that inlines it — is a build step, and this repo has
 *     none.)
 *  2. **The worker must actually consult the flag** in each of the places a request can
 *     escape: the two cache-first tiers, the background revalidate, and the network call
 *     itself. Missing one is not a visible bug — it is a quiet leak out of a switch
 *     someone turned on for privacy.
 *
 * What a node test cannot reach is the worker answering a real fetch; that is browser
 * work and is in `docs/TESTING.md`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  enforceable, isLoopback, isWorkOffline, offlineNow, setWorkOffline,
} from '../core/work-offline.js';
import { listSettings } from '../core/settings.js';

const SW = readFileSync('sw.js', 'utf8');
/** Comments are not code — both files explain at length what they do not do. */
const codeOf = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const SW_CODE = codeOf(SW);

/**
 * A `localStorage` stand-in; the suite runs with none.
 *
 * ASYNC, and that is not incidental — the same trap `install-facts.test.mjs` carries a
 * paragraph about. A sync `finally` runs the moment `fn()` hands back its promise, i.e.
 * before the thing under test has written anything, so the second half of an async case
 * silently measured the real (absent) storage and passed for the wrong reason.
 */
async function withStorage(seed, fn) {
  const map = new Map(Object.entries(seed));
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  };
  try { return await fn(map); } finally {
    if (had) globalThis.localStorage = prev;
    else delete globalThis.localStorage;
  }
}

/**
 * Swap `globalThis.navigator` for the duration of `fn`.
 *
 * `defineProperty`, not assignment: in Node `navigator` is an accessor with no setter,
 * so `globalThis.navigator = {...}` throws rather than doing nothing — which at least
 * fails loudly, but fails.
 */
function withNavigator(fake, fn) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: fake, configurable: true, writable: true });
  try { return fn(); } finally {
    if (desc) Object.defineProperty(globalThis, 'navigator', desc);
    else delete globalThis.navigator;
  }
}

// --- the loopback rule, in both copies ----------------------------------------

/**
 * `sw.js`'s own `isLoopback`, lifted out and evaluated.
 *
 * Read from the file rather than reimplemented here, which is the entire point: a test
 * that restated the rule would be a third copy agreeing with itself. `sw.js` cannot be
 * imported (a classic worker script with top-level `self`), so the function is sliced
 * out by its own braces — the same technique `runtime-hosts.test.mjs` uses on this file.
 */
function swLoopback() {
  const at = SW.indexOf('function isLoopback(url) {');
  assert.ok(at > 0, 'sw.js should still define isLoopback');
  const end = SW.indexOf('\n}', at) + 2;
  // eslint-disable-next-line no-new-func
  return new Function(`${SW.slice(at, end)}; return isLoopback;`)();
}

const LOOPBACK = [
  'http://localhost:8080/core/app.js',
  'http://localhost/',
  'https://app.localhost/x.js',
  'http://127.0.0.1:3000/vendor/webr/webr.mjs',
  'http://127.1.2.3/',
  'http://[::1]:8080/',
];
const NOT_LOOPBACK = [
  'https://crosstab-stats.github.io/crosstab/core/app.js',
  'https://repo.r-wasm.org/bin/emscripten/contrib/4.5/PACKAGES',
  'https://cdn.jsdelivr.net/npm/apache-arrow@17.0.0/+esm',
  // Reserved but NOT guaranteed loopback. A switch promising zero network activity
  // must not decide on its own that these stay home.
  'http://myapp.test/',
  'http://192.168.1.5:8080/',
  'http://10.0.0.5/',
  'http://localhost.evil.com/',   // the suffix trap, in the direction that matters
  'http://127.0.0.1.evil.com/',
];

test('loopback is localhost and 127/::1 — and nothing that merely looks like them', () => {
  for (const u of LOOPBACK) assert.equal(isLoopback(u), true, u);
  for (const u of NOT_LOOPBACK) assert.equal(isLoopback(u), false, u);
});

test('the service worker\'s copy of the rule agrees with this one, case for case', () => {
  // Two copies of a rule is where rules drift. If this ever fails the fix is to make
  // them agree, never to relax the case.
  const sw = swLoopback();
  for (const u of [...LOOPBACK, ...NOT_LOOPBACK]) {
    assert.equal(sw(u), isLoopback(u), `sw.js and work-offline.js disagree about ${u}`);
  }
});

test('garbage is not loopback', () => {
  for (const bad of ['', 'not a url', null, undefined, 'javascript:alert(1)']) {
    assert.equal(isLoopback(bad), false, String(bad));
  }
});

// --- the setting ---------------------------------------------------------------

test('the switch is a declared setting, off until someone says otherwise', async () => {
  const spec = listSettings().find((s) => s.id === 'network.workOffline');
  assert.ok(spec, 'network.workOffline should be declared');
  assert.equal(spec.key, 'crosstab.network.offline'); // renaming resets it for everyone
  assert.equal(spec.group, 'Privacy');
  await withStorage({}, () => assert.equal(isWorkOffline(), false));
  await withStorage({ 'crosstab.network.offline': 'on' }, () => assert.equal(isWorkOffline(), true));
  // A hand-edited value that is neither reads as off. Failing OPEN is the right
  // direction for a storage glitch: the alternative is an app that refuses the network
  // and cannot say why.
  await withStorage({ 'crosstab.network.offline': 'yes' }, () => assert.equal(isWorkOffline(), false));
});

test('offlineNow answers either reason, so a caller needs only one question', async () => {
  await withStorage({}, () => withNavigator({ onLine: true },
    () => assert.equal(offlineNow(), false)));
  await withStorage({}, () => withNavigator({ onLine: false },
    () => assert.equal(offlineNow(), true, 'no network')));
  await withStorage({ 'crosstab.network.offline': 'on' }, () => withNavigator({ onLine: true },
    () => assert.equal(offlineNow(), true, 'network present but refused')));
});

test('setting it writes the preference even where no worker can be told', async () => {
  // `announce` resolves false with no `navigator.serviceWorker`, and that must not stop
  // the value being stored — the next launch in a real browser announces it.
  await withStorage({}, async (map) => {
    await setWorkOffline(true);
    assert.equal(map.get('crosstab.network.offline'), 'on');
    await setWorkOffline(false);
    assert.equal(map.get('crosstab.network.offline'), 'off');
  });
});

test('enforceability is reported, not assumed', () => {
  // Without a controlling worker nothing intercepts a fetch and the switch is a label.
  // The UI says so; this is the fact it says it from.
  withNavigator({}, () => assert.equal(enforceable(), false));
  withNavigator({ serviceWorker: {} }, () => assert.equal(enforceable(), false));
  withNavigator({ serviceWorker: { controller: {} } }, () => assert.equal(enforceable(), true));
});

// --- the worker consults it everywhere a request can escape ---------------------

test('every route to the network in sw.js is gated', () => {
  // Four, and they are not interchangeable: two cache-first tiers decide whether a
  // cached copy is used at all, the revalidate is a request made while serving a hit,
  // and the last is the network call itself. Miss one and the switch leaks exactly
  // there, silently.
  assert.match(SW_CODE, /if \(isGet && !sameOrigin && \(offlineEnabled \|\| workOffline \|\|/,
    'tier 2 serves cached runtimes while offline');
  assert.match(SW_CODE, /if \(isGet && sameOrigin && \(standalone \|\| workOffline \|\|/,
    'tier 1 serves the cached shell without a doomed round trip first');
  assert.match(SW_CODE, /if \(blockedByWorkOffline\(r\.url\)\) return hit;/,
    'no background revalidate — it is still a request');
  assert.match(SW_CODE, /if \(blockedByWorkOffline\(r\.url\)\) throw new Error\('work offline/,
    'and the network call itself is refused');
});

test('the refusal reuses the offline paths instead of inventing a second set', () => {
  // It throws where the network would have been, so the existing cache fallback and the
  // navigation fallback to the shell both apply unchanged. A parallel route would be a
  // second set of behaviours to keep in step with the real one.
  const at = SW_CODE.indexOf("throw new Error('work offline");
  const after = SW_CODE.slice(at, at + 400);
  assert.match(after, /catch \(err\)/);
  assert.match(after, /caches\.match\(r\)/, 'falls back to the cache like a real failure');
});

test('the worker remembers the switch across its own death', () => {
  // A service worker is killed and respawned freely. A flag that lived only in a
  // variable would be a promise with a timer on it.
  assert.match(SW_CODE, /WORK_OFFLINE_MARKER = `\$\{MARKER_PREFIX\}work_offline__`/);
  assert.match(SW_CODE, /workOffline = !!\(await c\.match\(WORK_OFFLINE_MARKER\)\)/);
  // NOT or-ed with the current value, unlike the opt-in cache marker: restoring has to
  // be able to restore `false`, which `x = x || stored` cannot express.
  assert.ok(!/workOffline = workOffline \|\|/.test(SW_CODE));
  // And the message handler orders itself against the restore, or a respawn racing an
  // announcement would overwrite the page's answer with the stored one.
  const at = SW_CODE.indexOf("d.type === 'work-offline'");
  assert.ok(at > 0, 'the worker should accept the announcement');
  const body = SW_CODE.slice(at, at + 700);
  assert.match(body, /await restoreSettings\(\);[\s\S]*workOffline = !!d\.value/);
});

// --- the gap the worker cannot close --------------------------------------------

test('live collaboration is refused on the page, because a WebSocket skips the worker', () => {
  // The one honest hole. Neither WebSocket nor WebRTC passes through a fetch handler,
  // so however the worker answers, the rendezvous would still connect. It is stopped
  // where it is started instead.
  const app = codeOf(readFileSync('core/app.js', 'utf8'));
  const at = app.indexOf('const startLive = async () => {');
  assert.ok(at > 0);
  const body = app.slice(at, app.indexOf('activeRoom()', at));
  assert.match(body, /isWorkOffline\(\)/, 'checked before the room is opened');
  assert.match(body, /throw new Error/, 'and said out loud, not returned as false');
});
