/**
 * @file pinned-build.test.mjs
 * #233 — a pinned snapshot must not move.
 *
 * "Updates off" is three separate pieces of machinery saying no, in three files, and a
 * build where two of them say no is not pinned — it is a build that updates less often.
 * So this file is mostly a census: every path that can reach for newer code, and the
 * guard on it.
 *
 *   1. the launcher's Check for updates button        (core/update-state.js, #235)
 *   2. sw.js's `updatefound` -> reload                 (sw.js, page-side registration)
 *   3. sw.js's focus/visibility `registration.update()` polling
 *   4. app.js's opportunistic `reg.update()` on boot
 *
 * (2) and (3) are wired at SCRIPT LOAD, long before `deploy.json` has been fetched,
 * which is why the pin exists twice — as a `deploy.json` field and as an index.html
 * global. That is the part most likely to rot: somebody adds the field, forgets the
 * global, and the build keeps reloading itself mid-term. The last tests here hold
 * `make-snapshot.mjs` to writing both.
 *
 * Verified behaviourally on 2026-12-27 with the same registration and only the flag
 * changed: pinned, a byte-changed sw.js installed and activated and the page STAYED;
 * unpinned, the identical procedure reloaded the page out from under the evaluation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { updateSummary } from '../core/update-state.js';

/** Comment-stripped source — every claim below is about code, and the prose beside
 *  each guard says the same words the guard does. */
const codeOf = (f) => readFileSync(f, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

// =============================================================================
// The census: every route to newer code is guarded
// =============================================================================

test('the launcher offers no update control at all', () => {
  const s = updateSummary({ pinned: 'Fall 2026', online: true, running: 1, latest: 999 });
  assert.equal(s.state, 'pinned');
  assert.equal(s.button, null, 'not a disabled button — a disabled one still reads as broken');
});

test('sw.js refuses the self-update reload', () => {
  const code = codeOf('sw.js');
  assert.match(code, /const pinnedBuild = !!window\.CROSSTAB_PINNED;/,
    'the flag is read synchronously, at script load');
  const i = code.indexOf("addEventListener('updatefound'");
  assert.ok(i > 0, 'the updatefound handler is still there');
  const handler = code.slice(i, i + 400);
  assert.match(handler, /if \(pinnedBuild\) return;/,
    'a pinned build must not reload itself into a new worker');
});

test('sw.js stops polling for a newer worker', () => {
  // Not merely "checks and ignores". A build that polls for an update it will never
  // take is a request that fails on an air-gapped machine and a line in a network
  // panel somebody will eventually read as a privacy question.
  const code = codeOf('sw.js');
  const i = code.indexOf('const checkForUpdate = ');
  assert.ok(i > 0);
  const block = code.slice(i, i + 400);
  assert.match(block, /if \(!pinnedBuild\) \{/);
  assert.ok(block.indexOf('if (!pinnedBuild)') < block.indexOf("addEventListener('focus'"),
    'the focus listener must be inside the guard, not beside it');
  assert.ok(block.indexOf('if (!pinnedBuild)') < block.lastIndexOf('checkForUpdate();'),
    'and so must the immediate call');
});

test('app.js does not refresh the registration on boot', () => {
  const code = codeOf('core/app.js');
  // `offlineNow()` rather than `navigator.onLine` since #239 — the pin is the part
  // under test, and it has to survive whichever way "is there a network" is asked.
  assert.match(code, /if \(!offlineNow\(\) && !pinnedLabel\(\)\) \{/,
    'the third route to a newer worker');
});

test('NEGATIVE CONTROL: the unpinned build still does all four', () => {
  // Every assertion above is "a guard exists". If the guards were unconditional the
  // file would pass and the stock build would never update again — the opposite
  // failure, and a far worse one.
  const sw = codeOf('sw.js');
  assert.match(sw, /registration\.update\(\)/, 'the stock build still checks');
  assert.match(sw, /window\.location\.reload\(\)/, 'and still reloads');
  assert.match(codeOf('core/app.js'), /reg\?\.update\?\.\(\)/);
  const s = updateSummary({ online: true, running: 1, latest: 999 });
  assert.equal(s.state, 'behind', 'and the launcher still offers the update');
  assert.equal(s.action, 'get');
});

// =============================================================================
// The two flags stay in step
// =============================================================================

test('the snapshot script writes BOTH the global and the deploy.json field', () => {
  // The failure this is for: somebody adds the deploy.json field, forgets the global,
  // and the build keeps reloading itself mid-term while the start screen says
  // "updates off". The two are read at different times and neither covers the other.
  const s = codeOf('scripts/make-snapshot.mjs');
  assert.match(s, /window\.CROSSTAB_PINNED = \$\{JSON\.stringify\(label\)\}/,
    'the synchronous flag, into index.html');
  assert.match(s, /pinned: label/, 'and the label, into deploy.json');
});

test('the global goes BEFORE the script that reads it', () => {
  // A flag set after sw.js has loaded is a flag that was false when it mattered.
  const s = codeOf('scripts/make-snapshot.mjs');
  const i = s.indexOf('function pinIndexHtml');
  const body = s.slice(i, s.indexOf('\n}', i));
  assert.match(body, /html\.slice\(0, m\.index\) \+ tag \+ html\.slice\(m\.index\)/,
    'spliced in front of the <script src=sw.js> match, not after it');
});

test('pinnedLabel reads both sources, and deploy.json wins', () => {
  // Checked as source because the global is read off `globalThis` at call time and
  // `deployConfig()` is module state — exercising both in one process would mean
  // mutating the config singleton, which other tests in this run share.
  const s = codeOf('core/update-state.js');
  const i = s.indexOf('export function pinnedLabel');
  const body = s.slice(i, s.indexOf('\n}', i));
  assert.ok(body.indexOf('deployConfig().pinned') < body.indexOf('globalThis.CROSSTAB_PINNED'),
    'the editable one is consulted first');
  assert.match(body, /flag === true \? 'Pinned build' : null/, 'a bare `true` still pins');
});

// =============================================================================
// What a snapshot contains
// =============================================================================

test('the file list comes from git, not from a hand-written allow-list', () => {
  // The allow-list shipped a snapshot with no plugin-host.html — the sandbox document
  // EVERY plugin is loaded into — so it booted, listed its plugins, and could not run
  // one. An allow-list does not fail safe; it fails in the direction of a build that
  // is missing something.
  const s = codeOf('scripts/make-snapshot.mjs');
  assert.match(s, /ls-files/, 'the build list is what git tracks');
  assert.match(s, /plugin-host\.html'\)\) die\(/, 'and its absence is a refusal, not a warning');
  assert.ok(!/const INCLUDE_DIRS/.test(s), 'the allow-list is gone, not merely supplemented');
});

test('the snapshot refuses to build from a dirty tree', () => {
  // A snapshot of an unknown state is not a snapshot. It is the one thing a dated
  // build cannot be fixed up later.
  const s = codeOf('scripts/make-snapshot.mjs');
  assert.match(s, /if \(dirty\(\) && a\.force !== true\)/);
  assert.match(s, /status', '--porcelain/);
});

test('the package mirror has ONE implementation, shared with the air-gap build', () => {
  // Two copies of a dependency-closure walk is how "base packages are not in the repo"
  // gets got wrong twice, in the two deployments least able to notice.
  assert.match(codeOf('scripts/make-snapshot.mjs'), /import \{ mirrorPackages \} from '\.\/vendor-assets\.mjs'/);
  assert.match(codeOf('scripts/vendor-assets.mjs'), /export async function mirrorPackages\(/);
  // ...and importing it must not vendor 300 MB as a side effect.
  assert.match(codeOf('scripts/vendor-assets.mjs'),
    /if \(process\.argv\[1\] && import\.meta\.url === pathToFileURL\(process\.argv\[1\]\)\.href\) main\(\);/);
});
