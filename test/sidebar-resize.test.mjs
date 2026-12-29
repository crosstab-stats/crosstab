/**
 * @file sidebar-resize.test.mjs
 * The sidebar's width: the arithmetic, the stored preference, and the two cascade traps.
 *
 * What a test can reach here is the pure half — clamping, the fit arithmetic, and the way
 * the width is published. The drag itself is pointer events against a real layout and is
 * verified in the browser, not here.
 *
 * The assertions that earn their place are the two about *how* the width is applied,
 * because both have bitten this codebase before:
 *
 *  - It must go on a CSS variable, never an inline `style.width` on the sidebar. Small
 *    screen mode re-parents that element into the Project tab and sets `width: auto`,
 *    and an inline width outranks any stylesheet rule — the same shape as the
 *    `display`-beats-`[hidden]` bug this project has hit four times.
 *  - The stylesheet must READ that variable with the measured default as its fallback,
 *    so the layout is right on the first paint, before any module has run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN,
  applySidebarWidth, clampSidebarWidth, requiredSidebarWidth, sidebarWidth,
} from '../core/sidebar-resize.js';
import { listSettings } from '../core/settings.js';

const SRC = readFileSync('core/sidebar-resize.js', 'utf8');
const HTML = readFileSync('index.html', 'utf8');
/** Comments are not code: a doc comment explaining why something is absent must not
 *  satisfy an assertion that it is absent. Six separate false passes, one session. */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

/** A `localStorage` stand-in, as `settings-store.test.mjs` uses. */
function withStorage(seed, fn) {
  const map = new Map(Object.entries(seed));
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  };
  try { return fn(map); } finally {
    if (had) globalThis.localStorage = prev;
    else delete globalThis.localStorage;
  }
}

// --- clamping -----------------------------------------------------------------

test('a width is clamped to a range that leaves both columns usable', () => {
  assert.equal(clampSidebarWidth(300), 300);
  assert.equal(clampSidebarWidth(10), SIDEBAR_MIN);
  assert.equal(clampSidebarWidth(99999), SIDEBAR_MAX);
  assert.equal(clampSidebarWidth(240.4), 240);
  assert.equal(clampSidebarWidth(240.6), 241);
});

test('a width that is not a number is REJECTED rather than coerced to one', () => {
  // Rejection matters because this doubles as the setting's `coerce`: undefined means
  // "fall back to the default", while a 0 would mean "a sidebar nobody can see".
  for (const bad of ['wide', '', null, undefined, NaN, Infinity, {}]) {
    assert.equal(clampSidebarWidth(bad), undefined, `${String(bad)} should be rejected`);
  }
});

test('the floor is high enough that a name is still a name', () => {
  // Measured in the browser on a three-dataset project: the busiest row's name box is
  // 41px at 220, 26px at 200, 6px at 180, and 0px with a horizontal scrollbar at 160 --
  // the name is the flex child with `min-width: 0`, so it is what gives way first.
  // Lowering this constant re-creates, by hand, the clipping the handle exists to fix.
  assert.ok(SIDEBAR_MIN >= 220, 'below 220 the dataset names start disappearing');
  assert.ok(SIDEBAR_MIN < SIDEBAR_DEFAULT, 'the default must still be reachable downwards');
  assert.ok(SIDEBAR_DEFAULT < SIDEBAR_MAX);
});

// --- the fit arithmetic -------------------------------------------------------

test('fitting takes the widest row, name plus the chrome beside it', () => {
  const items = [
    { text: 100, chrome: 60 },  // 160
    { text: 220, chrome: 60 },  // 280  <- widest
    { text: 150, chrome: 120 }, // 270
  ];
  // +25 gutter, +1 of slack.
  assert.equal(requiredSidebarWidth(items, 25), 306);
});

test('the widest row is the widest TOTAL, not the longest name', () => {
  // A short name on a row carrying three extra icons can need more width than a long
  // name on a bare one. Measuring the name alone would get this backwards.
  const longName = { text: 200, chrome: 20 };  // 220
  const busyRow = { text: 120, chrome: 140 };  // 260
  assert.equal(requiredSidebarWidth([longName, busyRow], 0), 261);
  assert.equal(requiredSidebarWidth([longName], 0), 221);
});

test('fitting is clamped like any other width, and defaults when there is nothing to fit', () => {
  assert.equal(requiredSidebarWidth([{ text: 4000, chrome: 0 }], 0), SIDEBAR_MAX);
  assert.equal(requiredSidebarWidth([{ text: 10, chrome: 0 }], 0), SIDEBAR_MIN);
  assert.equal(requiredSidebarWidth([], 0), SIDEBAR_DEFAULT);
  assert.equal(requiredSidebarWidth([{ text: 0, chrome: 0 }], 0), SIDEBAR_DEFAULT);
});

// --- the stored preference ----------------------------------------------------

test('the width is a declared setting, routed to the handle rather than a number box', () => {
  const spec = listSettings().find((s) => s.id === 'layout.sidebarWidth');
  assert.ok(spec, 'layout.sidebarWidth should be declared');
  // Renaming this key silently resets the preference for every existing user.
  assert.equal(spec.key, 'crosstab.sidebar.width');
  assert.ok(spec.editedAt, 'the real control is the drag handle, so the screen must route to it');
  assert.ok(!spec.options, 'a continuous width has no option list');
});

test('an unset preference reads as the measured default', () => {
  withStorage({}, () => assert.equal(sidebarWidth(), SIDEBAR_DEFAULT));
});

test('a stored width is read back, and a hand-edited one is clamped on the way out', () => {
  withStorage({ 'crosstab.sidebar.width': '320' }, () => assert.equal(sidebarWidth(), 320));
  withStorage({ 'crosstab.sidebar.width': '99999' }, () => assert.equal(sidebarWidth(), SIDEBAR_MAX));
  withStorage({ 'crosstab.sidebar.width': '3' }, () => assert.equal(sidebarWidth(), SIDEBAR_MIN));
  // Not a number at all: the default, not a collapsed sidebar.
  withStorage({ 'crosstab.sidebar.width': 'wide' }, () => assert.equal(sidebarWidth(), SIDEBAR_DEFAULT));
});

// --- how the width is published ----------------------------------------------

test('applying a width sets the CSS variable and reports it on every handle', () => {
  const props = new Map();
  const grips = [{ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }];
  const root = {
    style: { setProperty: (k, v) => props.set(k, v) },
    ownerDocument: { querySelectorAll: (sel) => (sel === '.shell__grip' ? grips : []) },
  };
  assert.equal(applySidebarWidth(321, root), 321);
  assert.equal(props.get('--ct-sidebar-w'), '321px');
  assert.equal(grips[0].attrs['aria-valuenow'], '321');
  // Out of range in, clamped out — the handle must never report a width that is not in force.
  assert.equal(applySidebarWidth(5000, root), SIDEBAR_MAX);
  assert.equal(props.get('--ct-sidebar-w'), `${SIDEBAR_MAX}px`);
  assert.equal(grips[0].attrs['aria-valuenow'], String(SIDEBAR_MAX));
});

test('the width is NEVER written as an inline style on the sidebar', () => {
  // An inline width outranks `[data-screen="small"] … { width: auto }`, so the sidebar
  // would keep its desktop width inside the Project tab and overflow the phone.
  const code = stripComments(SRC);
  assert.ok(!/\.style\.width\s*=/.test(code), 'no inline width assignment');
  assert.ok(/setProperty\(\s*VAR/.test(code), 'the width goes on the custom property');
});

// --- the stylesheet half ------------------------------------------------------

test('the stylesheet reads the variable, with the measured default as its fallback', () => {
  const css = stripComments(HTML);
  const rule = css.match(/\.sidebar\s*\{[^}]*\}/);
  assert.ok(rule, '.sidebar rule should exist');
  assert.match(rule[0], /width:\s*var\(--ct-sidebar-w,\s*240px\)/);
  assert.match(rule[0], /flex:\s*0 0 var\(--ct-sidebar-w,\s*240px\)/);
  // A second hard-coded width in the same rule would be a metric held in two places.
  assert.ok(!/width:\s*240px/.test(rule[0]), 'no bare 240px left beside the variable');
});

test('the handle is hidden on a small screen, where the sidebar is a full-width tab', () => {
  const css = stripComments(HTML);
  assert.match(css, /\[data-screen="small"\]\s*\.shell__grip\s*\{\s*display:\s*none;?\s*\}/);
});

test('the handle draws a line and offers a target wider than the line', () => {
  const css = stripComments(HTML);
  const rule = css.match(/\.shell__grip\s*\{[^}]*\}/);
  assert.ok(rule, '.shell__grip rule should exist');
  const basis = rule[0].match(/flex:\s*0 0 (\d+)px/);
  assert.ok(basis && Number(basis[1]) >= 6, 'the hit target is at least 6px wide');
  assert.match(rule[0], /touch-action:\s*none/, 'a drag must not scroll the sidebar instead');
  assert.match(rule[0], /cursor:\s*col-resize/);
  // Focus must be visible: the bar is the indicator, since a 2px outline on a 7px
  // element would be wider than the element.
  assert.match(css, /\.shell__grip:focus-visible::after\s*\{[^}]*opacity:\s*1/);
});
