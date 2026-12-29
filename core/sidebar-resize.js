/**
 * @file core/sidebar-resize.js
 * The sidebar's width, and the handle that changes it.
 *
 * ## Why
 *
 * The sidebar was 240px because a measurement said 240px: the Recent-projects line
 * ("12 Dec 2026 · 12 datasets, 1,234,567 rows", 202px) fits in the 215px that leaves.
 * That measurement is still right and it was never the whole story — a *dataset* name is
 * whatever the user called it, and "WC2022-final-events-statsbomb" has no width a
 * stylesheet can know in advance. Owner, with a screenshot: *"the left sidebar where
 * projects go can often clip the names of datasets."*
 *
 * So the width stops being a constant and becomes a preference. 240px is still the
 * default, because the measurement behind it has not changed.
 *
 * ## Three ways in, as the column grips have
 *
 * Same rule as the data grid's `colgrip` (`core/data-views.js`): a drag handle on its own
 * is a mouse-only affordance, and a gesture needing hardware the device lacks is not
 * shipped here.
 *
 *   drag          the obvious one, via pointer events so a touchscreen counts
 *   double-click  size to the longest name actually on screen ({@link fitSidebarWidth})
 *   keyboard      the handle is a focusable `separator`; ←/→ step, Home/End, Enter fits
 *
 * The handle is reachable by Tab and draws a visible bar when focused — a resize that
 * only announced itself on hover would be the thing this project refuses to ship.
 *
 * ## Where the width lives
 *
 * In a CSS custom property on the root element, not an inline style on the sidebar. Small
 * screen mode re-parents that same element into the Project tab and needs it to fill the
 * pane (`width: auto; flex: 1`), and an inline width would outrank that rule — the
 * display-beats-`[hidden]` trap wearing a different hat. A variable the stylesheet reads
 * leaves the cascade in charge, so the small-screen rule still wins where it should.
 *
 * It persists as a declared setting rather than a bare `localStorage` key, so the Settings
 * screen can show it and reset it; `editedAt` points at the handle, because a number box
 * for a thing you drag would be a second control over one value.
 */

import { defineSetting } from './settings.js';

/**
 * The floor, measured rather than picked.
 *
 * A dataset row is a flex line: the name has `min-width: 0` so it can ellipsise, which
 * also means it is the part that gives way when the row runs out of room. Narrowing the
 * sidebar therefore does not shrink the row evenly — it eats the name and leaves the
 * icons. Measured on a three-dataset project, the busiest row's name box is 61px at the
 * 240px default, 41px at 220, 26px at 200, 6px at 180, and at 160 it is ZERO on every
 * row and the sidebar grows a horizontal scrollbar.
 *
 * 220 is the last width where the name still shows about five characters. A handle that
 * can wind the names out of existence would be a new way to cause the bug it was built
 * to fix.
 */
export const SIDEBAR_MIN = 220;
/** A cap, so a mis-aimed drag cannot leave the workspace a sliver. */
export const SIDEBAR_MAX = 640;
/** The measured default — see the `.proj__ds-meta` note in index.html. */
export const SIDEBAR_DEFAULT = 240;
/** One keyboard press. Matches the grid's Alt+←/→ step. */
export const SIDEBAR_STEP = 16;

/** The property the stylesheet reads. */
const VAR = '--ct-sidebar-w';

/**
 * A width this module will accept, or `undefined` for one it will not.
 *
 * Used as the setting's `coerce`, so it runs on the way out of storage as well as in:
 * a hand-edited `crosstab.sidebar.width` of `"99999"` comes back as the cap rather than
 * as a sidebar nobody can see past, and `"wide"` comes back as the default.
 *
 * @param {number|string} px
 * @returns {number|undefined}
 */
export function clampSidebarWidth(px) {
  // NOT a bare `Number(px)`: it reads null, '', [] and false as zero, which this would
  // then clamp UP to the minimum — so a cleared or half-written storage entry would come
  // back as a deliberate-looking minimum-width sidebar instead of the default.
  const raw = typeof px === 'number' ? px
    : (typeof px === 'string' && px.trim() !== '' ? Number(px) : NaN);
  if (!Number.isFinite(raw)) return undefined;
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(raw)));
}

const widthSetting = defineSetting({
  id: 'layout.sidebarWidth',
  key: 'crosstab.sidebar.width',
  coerce: clampSidebarWidth,
  fallback: SIDEBAR_DEFAULT,
  label: 'Sidebar width',
  group: 'Appearance',
  hint: 'How wide the project sidebar is, in pixels. Only applies to the full layout — '
    + 'on a small screen the sidebar is a tab and fills the pane.',
  editedAt: 'the handle on the sidebar’s right edge',
  // The registry has already stored the number; this is the half that takes effect.
  apply: (px) => applySidebarWidth(px),
});

/** The width in force: the stored preference, or the measured default. */
export function sidebarWidth() {
  return widthSetting.get();
}

/**
 * Put a width on the root element. Does not persist — see {@link setSidebarWidth}.
 *
 * @param {number} px
 * @param {HTMLElement} [root]
 * @returns {number} the width actually applied, after clamping
 */
export function applySidebarWidth(px, root = globalThis.document?.documentElement) {
  const w = clampSidebarWidth(px) ?? SIDEBAR_DEFAULT;
  root?.style?.setProperty(VAR, `${w}px`);
  // Every handle on the page reports the new value; there is one, but reading the DOM
  // rather than holding a reference keeps this callable from the Settings screen's
  // `apply` without the two modules having to know about each other.
  for (const grip of root?.ownerDocument?.querySelectorAll?.('.shell__grip') || []) {
    grip.setAttribute('aria-valuenow', String(w));
  }
  return w;
}

/**
 * Change the width and remember it.
 *
 * @param {number} px
 * @returns {number} the width actually applied
 */
export function setSidebarWidth(px) {
  const w = applySidebarWidth(px);
  widthSetting.set(w);
  return w;
}

/**
 * The width that would fit the longest name on screen.
 *
 * Pure, so the arithmetic is testable without a layout engine. Each item is one row: the
 * natural width of its name, and the `chrome` that row spends on everything else (the
 * icons, the gaps, its own padding). `gutter` is what the sidebar spends outside its rows
 * — its padding, its border, and its scrollbar if it has one.
 *
 * @param {Array<{text: number, chrome: number}>} items
 * @param {number} gutter
 * @returns {number} a clamped width; the default when there is nothing to measure
 */
export function requiredSidebarWidth(items, gutter = 0) {
  const widest = Math.max(0, ...items.map((i) => (Number(i.text) || 0) + (Number(i.chrome) || 0)));
  if (!widest) return SIDEBAR_DEFAULT;
  // A pixel of slack: a name measured at exactly its box width still ellipsises on some
  // subpixel roundings, and one pixel is cheaper than an ellipsis on a column you just
  // asked to fit. Measured end to end on a real project the probe comes out ~3px
  // generous overall (it fitted to 297px where 294px was the last width that clipped) —
  // erring wide, which is the right direction for this one.
  return clampSidebarWidth(Math.ceil(widest + gutter) + 1) ?? SIDEBAR_DEFAULT;
}

/**
 * Measure the sidebar and return the width that would fit it.
 *
 * NOT `scrollWidth` on the row: a row is a flex container whose name child is the thing
 * that clips, and the row reports its own width back. The name child is measured instead,
 * and even that is measured in a probe rather than read off the clipped element — the
 * data grid's `#fitColumn` carries the same warning after "fitting" a 120px column to
 * 121px. A probe is the only place the text is allowed to be as wide as it likes.
 *
 * Only what is on screen, which is also what you are looking at when you ask: the
 * Recent-projects list is capped and the dataset list is the current project's.
 *
 * @param {HTMLElement} sidebar
 * @returns {number}
 */
export function fitSidebarWidth(sidebar) {
  const doc = sidebar?.ownerDocument;
  if (!doc) return SIDEBAR_DEFAULT;
  const names = [...sidebar.querySelectorAll('.proj__ds-name')];
  if (!names.length) return SIDEBAR_DEFAULT;

  const probe = doc.createElement('span');
  probe.style.cssText = 'position:absolute; visibility:hidden; white-space:pre; left:-9999px; top:0;';
  doc.body.append(probe);
  const items = [];
  try {
    for (const name of names) {
      const row = name.closest('.proj__ds') || name.parentElement;
      if (!row) continue;
      const cs = getComputedStyle(name);
      probe.style.font = cs.font;
      // `font` shorthand does not carry letter-spacing, and the uppercase labels in here
      // set it. Omitting it under-measures every row that has any.
      probe.style.letterSpacing = cs.letterSpacing;
      probe.textContent = name.textContent || '';
      const text = probe.getBoundingClientRect().width;
      // What the row spends on everything that is not the name. Read from the rendered
      // row rather than re-derived from the stylesheet, so a row carrying an extra icon
      // (a memo, a remove button) is measured as the row it actually is.
      const chrome = row.getBoundingClientRect().width - name.getBoundingClientRect().width;
      items.push({ text, chrome: Math.max(0, chrome) });
    }
  } finally {
    probe.remove();
  }
  // Outside the rows: the sidebar's own padding, its border, and its scrollbar.
  const cs = getComputedStyle(sidebar);
  const padding = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  const frame = sidebar.offsetWidth - sidebar.clientWidth; // border + scrollbar
  return requiredSidebarWidth(items, padding + frame);
}

/**
 * Create the handle and put it beside the sidebar.
 *
 * Inserted after the sidebar in the DOM rather than written into `index.html`, so the
 * markup carries no element that only means something once this module has run. It also
 * keeps `arrangeShell` correct for free: that function puts the sidebar back as
 * `main.firstChild`, which lands it ahead of a handle already sitting there.
 *
 * @param {HTMLElement} sidebar
 * @returns {?HTMLElement} the handle, or null if there is nowhere to put it
 */
export function mountSidebarResizer(sidebar) {
  const parent = sidebar?.parentElement;
  if (!parent) return null;
  applySidebarWidth(sidebarWidth(), sidebar.ownerDocument.documentElement);

  const grip = sidebar.ownerDocument.createElement('div');
  grip.className = 'shell__grip';
  grip.id = 'sidebar-grip';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'vertical');
  grip.setAttribute('aria-controls', sidebar.id || '');
  grip.setAttribute('aria-label', 'Sidebar width');
  grip.setAttribute('aria-valuemin', String(SIDEBAR_MIN));
  grip.setAttribute('aria-valuemax', String(SIDEBAR_MAX));
  grip.setAttribute('aria-valuenow', String(sidebarWidth()));
  sidebar.after(grip);

  grip.addEventListener('pointerdown', (e) => {
    // A secondary button is the context menu, not a drag.
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebar.getBoundingClientRect().width;
    grip.setPointerCapture(e.pointerId);
    // Live on the root, persisted once on release: a write per pointermove would be
    // dozens of `localStorage` round trips for one gesture.
    const move = (ev) => applySidebarWidth(startW + (ev.clientX - startX));
    const up = (ev) => {
      grip.releasePointerCapture?.(ev.pointerId);
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      setSidebarWidth(sidebar.getBoundingClientRect().width);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });

  grip.addEventListener('dblclick', (e) => {
    e.preventDefault();
    setSidebarWidth(fitSidebarWidth(sidebar));
  });

  grip.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const w = sidebar.getBoundingClientRect().width;
    const step = e.shiftKey ? SIDEBAR_STEP * 4 : SIDEBAR_STEP;
    let next;
    if (e.key === 'ArrowLeft') next = w - step;
    else if (e.key === 'ArrowRight') next = w + step;
    else if (e.key === 'Home') next = SIDEBAR_MIN;
    else if (e.key === 'End') next = SIDEBAR_MAX;
    else if (e.key === 'Enter' || e.key === ' ') next = fitSidebarWidth(sidebar);
    else return;
    e.preventDefault();
    setSidebarWidth(next);
  });

  return grip;
}
