/**
 * @file column-geometry.test.mjs
 * The arithmetic under draggable column edges.
 *
 * The data grid is virtualised horizontally as well as vertically, and that used to rest
 * on every column being exactly 120px: the first visible column was `scrollLeft / 120`,
 * the spacers were `index * 120`, the table's width was `count * 120`. Making columns
 * resizable replaces all of it with a prefix sum, and a mistake in a prefix sum does not
 * look like a mistake — it looks like a column drawn in the wrong place, or a band of
 * blank cells where the data is, or a horizontal scrollbar that runs out early.
 *
 * So the geometry is pure and tested here, and `data-views.js` only has to ask it
 * questions. The uniform case is tested too, because it must keep answering exactly what
 * the old division answered — this change has to be invisible until someone drags.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { columnGeometry, clampWidth, DEFAULT_COL_W, MIN_COL_W, MAX_COL_W } =
  await import('../core/column-geometry.js');

const NAMES = ['a', 'b', 'c', 'd', 'e'];

test('with nothing resized it is the old uniform grid, exactly', () => {
  const g = columnGeometry(NAMES);
  assert.equal(g.total, NAMES.length * DEFAULT_COL_W);
  for (let i = 0; i < NAMES.length; i++) {
    assert.equal(g.offset(i), i * DEFAULT_COL_W, 'the left edge is where division put it');
    assert.equal(g.width(i), DEFAULT_COL_W);
  }
  // And `firstAt` agrees with `Math.floor(x / 120)` across the whole range.
  for (let x = 0; x < NAMES.length * DEFAULT_COL_W; x += 7) {
    assert.equal(g.firstAt(x), Math.floor(x / DEFAULT_COL_W), `x=${x}`);
  }
});

test('a resized column moves every column after it, and only those', () => {
  const g = columnGeometry(NAMES, new Map([['b', 300]]));
  assert.equal(g.offset(0), 0);
  assert.equal(g.offset(1), 120, 'a is untouched');
  assert.equal(g.width(1), 300);
  assert.equal(g.offset(2), 420, 'c starts after the widened b');
  assert.equal(g.total, 120 + 300 + 120 * 3);
});

test('firstAt lands on the column that actually contains the pixel', () => {
  const g = columnGeometry(NAMES, new Map([['a', 50], ['b', 200]])); // edges 0,50,250,370,490,610
  assert.equal(g.firstAt(0), 0);
  assert.equal(g.firstAt(49), 0);
  assert.equal(g.firstAt(50), 1, 'the boundary belongs to the column it opens');
  assert.equal(g.firstAt(249), 1);
  assert.equal(g.firstAt(250), 2);
  assert.equal(g.firstAt(609), 4);
});

test('lastAt is exclusive, so slice(firstAt, lastAt) is what to draw', () => {
  const g = columnGeometry(NAMES); // 120 each
  // A 300px viewport at 0 shows a, b and part of c.
  assert.equal(g.firstAt(0), 0);
  assert.equal(g.lastAt(0, 300), 3);
  assert.deepEqual(NAMES.slice(g.firstAt(0), g.lastAt(0, 300)), ['a', 'b', 'c']);
  // Exactly on a boundary: 240px shows a and b and nothing of c.
  assert.equal(g.lastAt(0, 240), 2);
  // Scrolled along.
  assert.deepEqual(NAMES.slice(g.firstAt(130), g.lastAt(130, 240)), ['b', 'c', 'd']);
});

test('the spacers add up to the whole table, always', () => {
  // This is the invariant that keeps the scrollbar honest: left spacer + drawn columns
  // + right spacer must equal the total, for every scroll position and every width mix.
  const widths = new Map([['a', 40], ['c', 400], ['e', 75]]);
  const g = columnGeometry(NAMES, widths);
  for (let x = 0; x <= g.total + 50; x += 13) {
    for (const viewW of [100, 333, 1000]) {
      const s = g.firstAt(x);
      const e = g.lastAt(x, viewW);
      const drawn = g.offset(e) - g.offset(s);
      assert.equal(g.offset(s) + drawn + (g.total - g.offset(e)), g.total, `x=${x} w=${viewW}`);
      assert.ok(s <= e, 'the window cannot run backwards');
    }
  }
});

test('an empty grid has no geometry and does not throw', () => {
  const g = columnGeometry([]);
  assert.equal(g.count, 0);
  assert.equal(g.total, 0);
  assert.equal(g.firstAt(500), 0);
  assert.equal(g.lastAt(500, 300), 0);
  assert.equal(g.width(0), 0);
});

test('a scroll position past the end still renders something', () => {
  // Rubber-banding, or a stale scrollLeft after columns were hidden by the filter.
  // Answering `n` here would draw an empty grid, which reads as data loss.
  const g = columnGeometry(NAMES);
  assert.equal(g.firstAt(99999), NAMES.length - 1);
  assert.ok(g.lastAt(99999, 300) > g.firstAt(99999));
});

test('a width that cannot be drawn falls back instead of poisoning every offset', () => {
  // One NaN in a prefix sum makes every column after it NaN, and the grid disappears.
  for (const bad of [NaN, Infinity, -Infinity, null, 'wide', {}, undefined]) {
    assert.equal(clampWidth(bad), DEFAULT_COL_W, `${String(bad)}`);
  }
  const g = columnGeometry(NAMES, new Map([['b', NaN], ['c', 'x']]));
  assert.equal(g.total, NAMES.length * DEFAULT_COL_W);
  assert.ok(Number.isFinite(g.offset(4)));
});

test('widths are clamped to something grabbable and something sane', () => {
  assert.equal(clampWidth(0), MIN_COL_W, 'a zero-width column could never be grabbed again');
  assert.equal(clampWidth(-200), MIN_COL_W);
  assert.equal(clampWidth(99999), MAX_COL_W);
  assert.equal(clampWidth(137.6), 138, 'whole pixels — a fractional offset blurs every border');
});

test('a plain object works as well as a Map, and an unknown name is just a default', () => {
  const g = columnGeometry(NAMES, { b: 200, zzz: 999 });
  assert.equal(g.width(1), 200);
  assert.equal(g.total, 120 * 4 + 200, 'the name that is not a column contributes nothing');
});

// =============================================================================
// The drag itself, as far as a test without a layout engine can reach it.
//
// These are source guards, and they are here because the bug they describe survived
// shipping: the column resize only ever worked for ONE pointermove. `#render` does
// `thead.replaceChildren(...)`, the grip is a child of the `<th>` it rebuilds, so the
// first move destroyed the element holding the pointer capture. Measured in Chrome on a
// 4,407-row dataset: a 300px drag moved the column 30px and the grip saw exactly one
// move event. Reported as "it's not letting me adjust them by more than a pixel or two".
//
// Nothing under `node --test` can catch that — there is no layout, no pointer capture
// and no `thead` — so what is guarded instead is the SHAPE that made it possible: a
// pointermove that re-renders. The browser check is in docs/TESTING.md.
// =============================================================================

const SRC = readFileSync('core/data-views.js', 'utf8');
/** A doc comment explaining a call is not the call. */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

/** The drag handler, sliced between two stable anchors in the same file. */
function dragHandlerSource() {
  const code = stripComments(SRC);
  const from = code.indexOf('#resizeHandle(name) {');
  const to = code.indexOf('#liveWidth(name, px, names) {');
  assert.ok(from >= 0, '#resizeHandle should still exist');
  assert.ok(to > from, '#liveWidth should follow it');
  return code.slice(from, to);
}

test('a pointermove resizes IN PLACE — it must never re-render the header', () => {
  const handler = dragHandlerSource();
  assert.match(handler, /const move = \(ev\) => \{[\s\S]*?this\.#liveWidth\(/,
    'the move handler goes through #liveWidth');
  assert.ok(!/const move = \(ev\) => this\.#setWidth\(/.test(handler),
    'the move handler must not call #setWidth — that is the version that re-rendered');
  // #render appears once in here, in the pointerup path. More than one means a move
  // path grew one back.
  assert.equal((handler.match(/this\.#render\(/g) || []).length, 1,
    'exactly one render in the whole gesture, on release');
});

test('the release render is skipped when nothing moved, so a double-click survives', () => {
  // Two press-release pairs make a double-click. Rendering on the first release
  // replaces the header asynchronously, after a DuckDB read, and the second press can
  // land on a different element — so `dblclick` never fires and fit-to-width silently
  // does nothing. Seen in Chrome the moment the release render was added.
  const handler = dragHandlerSource();
  assert.match(handler, /if \(moved\) void this\.#render\(true\)/);
  assert.match(handler, /moved = true/, 'something has to set the flag');
});

test('#liveWidth keeps the scroll extent in step with the drag', () => {
  // Widening a column without growing the table means the right-hand columns cannot be
  // scrolled to: the extent is the table's width, not the sum of what is rendered.
  const code = stripComments(SRC);
  const body = code.slice(code.indexOf('#liveWidth(name, px, names) {'));
  const end = body.indexOf('\n  }');
  const live = body.slice(0, end);
  assert.match(live, /columnGeometry\(names, this\.colWidths\)/);
  assert.match(live, /this\.table\.style\.width = `\$\{GUT_W \+ geo\.total\}px`/);
  assert.match(live, /sizeCell\(cell, w\)/, 'every rendered cell of the column follows');
  assert.ok(!/#render\(/.test(live), '#liveWidth must not render — that is its whole point');
});
