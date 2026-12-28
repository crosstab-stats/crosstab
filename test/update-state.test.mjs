/**
 * @file update-state.test.mjs
 * #235 — the start screen's one updatedness line.
 *
 * The line it replaced said "✓ Up to date" after comparing a single file's
 * `Last-Modified`. That is a true statement about the app shell and was read as a
 * statement about the whole install — including the R packages, which are the part
 * that actually moves between sessions. So most of this file is about the claims the
 * summary is NOT allowed to make, and about precedence, which is a judgement that
 * would otherwise live unexamined inside a DOM-writing method.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { updateSummary } from '../core/update-state.js';
import { parseDeployConfig, validateDeployConfig } from '../core/deploy-config.js';

/** A current, online, nothing-happening device. */
const CURRENT = { online: true, running: 1000, cached: 1000, latest: 1000, checking: false, packages: { phase: 'idle' } };

// =============================================================================
// What may be claimed
// =============================================================================

test('"fully updated" needs the R index to have been re-read, not just the shell', () => {
  // The defect this feature exists to fix. The shell check cannot see R packages at
  // all, so a current shell alone earns the narrower sentence.
  assert.equal(updateSummary({ ...CURRENT, packages: { phase: 'ready' } }).text, '✓ Fully updated');

  // And the narrow sentence must name the GAP, not the half that passed. "App up to
  // date" was the first attempt and reads as a claim about the whole app — the R
  // packages are part of the app by any reading a user would give the word, which
  // makes it the same overclaim in smaller type.
  const narrow = updateSummary(CURRENT).text;
  assert.match(narrow, /R packages not checked/);
  assert.ok(!/^✓ App up to date$/.test(narrow), 'must not read as a claim about the whole app');
});

test('a partial or failed package warm never upgrades the claim', () => {
  // `warmPackages` reports ok:false when any fetch failed, and the launcher maps that
  // back to 'idle' rather than to 'ready' — half a download is not an update.
  for (const phase of ['idle', 'resolving', 'fetching', 'failed', undefined]) {
    assert.notEqual(updateSummary({ ...CURRENT, packages: { phase } }).text, '✓ Fully updated');
  }
});

test('an unreadable comparison says nothing at all', () => {
  // Not "up to date", not "update available". The button is still offered, because a
  // manual check is the one useful thing left.
  const s = updateSummary({ ...CURRENT, latest: null });
  assert.equal(s.state, 'unknown');
  assert.equal(s.text, '');
  assert.equal(s.action, 'check');
  assert.equal(updateSummary({ ...CURRENT, running: null }).state, 'unknown');
});

test('offline says it cannot check rather than that nothing has changed', () => {
  const s = updateSummary({ ...CURRENT, online: false, latest: null });
  assert.equal(s.state, 'offline');
  assert.match(s.text, /can’t check/);
});

// =============================================================================
// The four states the owner named
// =============================================================================

test('a pinned build says so and offers no update button at all', () => {
  // #233. A disabled button would still read as "there is an update control here and
  // it is broken"; a snapshot handed to a class has deliberately switched this off.
  const s = updateSummary({ ...CURRENT, pinned: 'Fall 2026 snapshot', latest: 9999 });
  assert.equal(s.state, 'pinned');
  assert.match(s.text, /Fall 2026 snapshot/);
  assert.match(s.text, /updates off/);
  assert.equal(s.button, null);
  assert.equal(s.action, null);
});

test('an update already on the device asks for a restart, not a download', () => {
  // The standalone stale-while-revalidate path (#231) writes new app code into the
  // cache while the old code keeps running. "Update available" would send the user to
  // fetch something they already have.
  const s = updateSummary({ ...CURRENT, cached: 2000, latest: 2000 });
  assert.equal(s.state, 'restart');
  assert.match(s.text, /Restart to finish/);
  assert.equal(s.action, 'reload');
});

test('a package fetch in progress is reported with its count', () => {
  const s = updateSummary({ ...CURRENT, packages: { phase: 'fetching', done: 7, total: 11 } });
  assert.equal(s.state, 'packages');
  assert.match(s.text, /7\/11/);
});

test('resolving the closure counts as fetching, without inventing a count', () => {
  // The index fetch happens before any total is known. Saying "0/0" would be worse
  // than saying nothing numeric.
  const s = updateSummary({ ...CURRENT, packages: { phase: 'resolving' } });
  assert.equal(s.state, 'packages');
  assert.ok(!/\d/.test(s.text), `invented a count: ${s.text}`);
});

// =============================================================================
// Precedence — the judgement worth pinning
// =============================================================================

test('pinned outranks everything, including an available update', () => {
  const s = updateSummary({ pinned: 'Snapshot', online: false, running: 1, cached: 9, latest: 9, packages: { phase: 'fetching', done: 1, total: 2 } });
  assert.equal(s.state, 'pinned');
});

test('a restart outranks an available update, because it is cheaper and certain', () => {
  // Both are true when a revalidate has landed: the cache is ahead of the running code
  // AND the server is ahead of the running code. Only one of them has anything left
  // that can fail.
  assert.equal(updateSummary({ ...CURRENT, cached: 2000, latest: 3000 }).state, 'restart');
});

test('an available update outranks a package fetch', () => {
  // One needs the user, the other does not.
  const s = updateSummary({ ...CURRENT, latest: 2000, packages: { phase: 'fetching', done: 1, total: 9 } });
  assert.equal(s.state, 'behind');
});

test('NEGATIVE CONTROL: each state is actually reachable', () => {
  // Precedence tests pass trivially if one branch shadows the rest. Prove every state
  // this module can name is produced by some fact set.
  const seen = new Set([
    updateSummary({ ...CURRENT, pinned: 'S' }).state,
    updateSummary({ ...CURRENT, cached: 2000 }).state,
    updateSummary({ ...CURRENT, online: false, latest: null }).state,
    updateSummary({ ...CURRENT, latest: 2000 }).state,
    updateSummary({ ...CURRENT, checking: true }).state,
    updateSummary({ ...CURRENT, packages: { phase: 'fetching', done: 1, total: 2 } }).state,
    updateSummary({ ...CURRENT, latest: null }).state,
    updateSummary(CURRENT).state,
  ]);
  assert.deepEqual([...seen].sort(),
    ['behind', 'checking', 'current', 'offline', 'packages', 'pinned', 'restart', 'unknown']);
});

// =============================================================================
// The pinned flag itself
// =============================================================================

test('deploy.json accepts a pinned label, and `true` for a script with none', () => {
  const read = (v) => validateDeployConfig(parseDeployConfig(JSON.stringify({ pinned: v })));
  assert.equal(read('Fall 2026 snapshot').pinned, 'Fall 2026 snapshot');
  assert.equal(read(true).pinned, 'Pinned build');
  for (const no of [false, '', null]) assert.equal(read(no).pinned, null, `pinned: ${JSON.stringify(no)}`);
});

test('a malformed pinned value is reported, not silently treated as pinned', () => {
  // The failure mode to avoid is a build that stops offering updates because somebody
  // typed the field wrong — silently, on a deployment with no console being watched.
  const cfg = validateDeployConfig(parseDeployConfig(JSON.stringify({ pinned: 42 })));
  assert.equal(cfg.pinned, null);
  assert.deepEqual(cfg.issues.map((i) => i.field), ['pinned']);
});

test('the launcher reads the pinned flag before it asks the network anything', () => {
  // A pinned build phoning home for a version it will not install is pointless at best
  // and, on an air-gapped machine, a request that hangs. Comment-stripped: the
  // paragraph above would match a plain text search for the same words.
  const code = readFileSync('core/launcher.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  const init = code.slice(code.indexOf('async #initUpdateArea'));
  const body = init.slice(0, init.indexOf('\n  }'));
  assert.ok(body.includes('pinnedLabel()'), 'the pinned flag is read here');
  assert.ok(body.indexOf('pinnedLabel()') < body.indexOf('readShell()'),
    'and read BEFORE the network comparison');
  assert.match(body, /if \(this\.#updateFacts\.pinned\) \{[^}]*return;/,
    'and a pinned build returns without calling it');
});

// =============================================================================
// The installed-app blind spot (the bug this shipped with)
// =============================================================================

test('the worker\u2019s own report is enough to ask for a restart', () => {
  // On an installed app every read the PAGE can make goes through the cache, so once
  // the background revalidate lands, `runningBuildStamp()` and `cachedBuildTime()`
  // agree — on the NEW build — while the code executing is still the old one. The
  // launcher said "Fully updated" on a device a deploy behind, with the previous
  // build's plugin catalog still in place. Only the worker knows, so only the worker
  // can say.
  const s = updateSummary({ ...CURRENT, shellUpdated: true, packages: { phase: 'ready' } });
  assert.equal(s.state, 'restart');
  assert.equal(s.action, 'reload');
});

test('the worker\u2019s report outranks every other current-looking state', () => {
  // It has to beat "Fully updated" specifically: that is the wrong answer it replaced.
  for (const extra of [{ packages: { phase: 'ready' } }, { packages: { phase: 'fetching', done: 1, total: 2 } }, { latest: 2000 }]) {
    assert.equal(updateSummary({ ...CURRENT, ...extra, shellUpdated: true }).state, 'restart');
  }
  // ...but not a pinned build, which does not take updates at all.
  assert.equal(updateSummary({ ...CURRENT, shellUpdated: true, pinned: 'Snapshot' }).state, 'pinned');
});

test('NEGATIVE CONTROL: without the report, the stamp comparison still decides', () => {
  // The stamp path is kept for the tab case (no message in flight), so it must not
  // have been replaced by the flag.
  assert.equal(updateSummary({ ...CURRENT, cached: 2000 }).state, 'restart');
  assert.equal(updateSummary({ ...CURRENT, shellUpdated: false }).state, 'current');
});

test('the worker announces a shell update, and only on a real change', () => {
  const sw = readFileSync('sw.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.match(sw, /async function announceShellUpdate\(\)/);
  assert.match(sw, /postMessage\(\{ type: 'shell-updated' \}\)/);
  // The comparison, not an unconditional ping: a revalidate runs on every cache-first
  // serve. Scoped to the build-stamp file and to a strictly NEWER stamp — the first
  // version compared any same-origin file for any difference, which made starting a
  // project (seventeen plugin sources, each with a cached copy from whenever it was
  // last used) announce an update that did not exist. See test/runtime-hosts.test.mjs
  // for the predicate itself.
  assert.match(sw, /isBuildStamp\(r\.url\)/);
  assert.match(sw, /now > served\) void announceShellUpdate\(\);/);
});

test('the page listens from import time, not from when the launcher opens', () => {
  // The revalidate starts during boot; a listener attached when the launcher renders
  // can miss the message entirely, which would reinstate the bug for fast connections.
  const code = readFileSync('core/update-state.js', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.match(code, /navigator\.serviceWorker\?\.addEventListener\?\.\('message'/);
  const listenAt = code.indexOf("addEventListener?.('message'");
  const fnAt = code.indexOf('export function shellUpdatePending');
  assert.ok(listenAt < fnAt, 'the listener is attached at module scope, before any export is called');
});
