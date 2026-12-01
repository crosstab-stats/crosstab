/**
 * @file chart-view-log.test.mjs
 * A chart's hand-made adjustments, as ops.
 *
 * ## What was wrong
 *
 * Dragging a chart's title writes `view.layerOffsets`, and that lived only inside the
 * results model — saved as the project's `output` blob. Enough to survive reopening a
 * project; nothing else. An exported `.crosstab` was searched and does not contain the
 * string `layerOffsets` anywhere, though it does contain `runAnalysis`: the recipe
 * travelled and the aesthetic judgement did not. Ctrl+Z reached straight past a nudge to
 * the last transform, and two co-authors editing one figure had no merge rule at all.
 *
 * Same defect as the project name (#149 A3) and the active plugin set (#157), same fix:
 * make it ops. The owner's call on where they show up (2026-12-01):
 *
 *   *"if we should expose them in History view is not something I'm comfortable with at
 *   this moment — spammy History view is less useful."*
 *
 * So these tests pin the fold, which is what makes the ops worth having: patches rather
 * than whole views, last-writer-wins PER KEY so two edits to one chart compose, and an
 * explicit reset that erases rather than merges.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  chartTarget, isChartViewOp, chartViewOpsOf, viewPatch, foldChartViews,
  applyChartViews, chartOrdinal, TRACKED_KEYS,
} = await import('../core/chart-view-log.js');

/** An op as the log stores it. `hlc` ordering is the log's job; order here is array order. */
const op = (target, payload, id = `op${Math.random().toString(36).slice(2, 8)}`) =>
  ({ id, owner: 'core', type: 'setChartView', target, payload });

const BASE = {
  layerOffsets: undefined,
  colors: {},
  palette: 'vivid',
  seriesOrder: ['a', 'b'],
  title: 'Region of residence',
};

// --- what gets written ---------------------------------------------------------------

test('a patch carries only what differs from the defaults', () => {
  const view = { ...BASE, layerOffsets: { title: { x: -50, y: 0 } } };
  assert.deepEqual(viewPatch(view, BASE), { layerOffsets: { title: { x: -50, y: 0 } } });
});

test('an untouched chart writes nothing', () => {
  // Otherwise every chart in the project logs its whole default view on first render,
  // and pins defaults that should keep following the kind if it is improved.
  assert.deepEqual(viewPatch({ ...BASE }, BASE), {});
});

test('a title dragged back to centre is not a patch', () => {
  // `layerOffsets: {}` is how the drag code spells "reset" — it must read as default,
  // or a reset would be recorded as a change away from default and never settle.
  assert.deepEqual(viewPatch({ ...BASE, layerOffsets: {} }, BASE), {});
});

test('every kind of chart edit is tracked, not just the drag', () => {
  // The drag was the reported case; colours, order and size live in the same view and
  // had exactly the same problem. Fixing one and not the others would be the same bug
  // again next week.
  for (const k of ['colors', 'palette', 'seriesOrder', 'title', 'width']) {
    assert.ok(TRACKED_KEYS.includes(k), `${k} must survive a round trip too`);
  }
  const edited = { ...BASE, colors: { a: '#ff0000' }, palette: 'grayscale' };
  assert.deepEqual(viewPatch(edited, BASE), { colors: { a: '#ff0000' }, palette: 'grayscale' });
});

test('a patch is a detached copy, so later edits do not rewrite history', () => {
  const live = { ...BASE, layerOffsets: { title: { x: -5, y: 0 } } };
  const patch = viewPatch(live, BASE);
  live.layerOffsets.title.x = -999;
  assert.equal(patch.layerOffsets.title.x, -5, 'the op must hold what was true when it was written');
});

// --- the fold ------------------------------------------------------------------------

test('last writer wins, per chart', () => {
  const t = chartTarget('run1', 0);
  const folded = foldChartViews([
    op(t, { layerOffsets: { title: { x: -10, y: 0 } } }),
    op(t, { layerOffsets: { title: { x: -50, y: 0 } } }),
  ]);
  assert.deepEqual(folded.get(t), { layerOffsets: { title: { x: -50, y: 0 } } });
});

test('THE REASON IT IS PER KEY: two different edits to one chart compose', () => {
  // Recolouring a series and then moving its legend must not undo the recolour — and
  // between two peers, each must keep the half the other did not touch.
  const t = chartTarget('run1', 0);
  const folded = foldChartViews([
    op(t, { colors: { a: '#ff0000' } }),
    op(t, { layerOffsets: { legend: { x: 20, y: 5 } } }),
  ]);
  assert.deepEqual(folded.get(t), {
    colors: { a: '#ff0000' },
    layerOffsets: { legend: { x: 20, y: 5 } },
  });
});

test('a null value is an explicit reset — it erases rather than merging under', () => {
  const t = chartTarget('run1', 0);
  const folded = foldChartViews([
    op(t, { layerOffsets: { title: { x: -50, y: 0 } }, colors: { a: '#f00' } }),
    op(t, { layerOffsets: null }),
  ]);
  assert.deepEqual(folded.get(t), { colors: { a: '#f00' } }, 'reset the position, keep the colour');
});

test('two charts from ONE run are told apart', () => {
  // A single analysis can emit several figures; the run is the only durable name either
  // has, so the ordinal is what keeps them separate.
  const a = chartTarget('run1', 0);
  const b = chartTarget('run1', 1);
  const folded = foldChartViews([op(a, { palette: 'vivid' }), op(b, { palette: 'grayscale' })]);
  assert.equal(folded.get(a).palette, 'vivid');
  assert.equal(folded.get(b).palette, 'grayscale');
});

test('an undone nudge folds away without this knowing what undo is', () => {
  const t = chartTarget('run1', 0);
  const moved = op(t, { layerOffsets: { title: { x: -50, y: 0 } } }, 'op-moved');
  const undo = { id: 'op-undo', owner: 'core', type: 'undo', target: t, payload: { opId: 'op-moved' } };
  const folded = foldChartViews([moved, undo]);
  assert.ok(!folded.get(t) || !folded.get(t).layerOffsets, 'an undone op must not survive the fold');
});

test('foreign ops are ignored, so the tier cannot be confused with another', () => {
  assert.ok(isChartViewOp(op(chartTarget('r', 0), {})));
  assert.ok(!isChartViewOp({ owner: 'core', type: 'runAnalysis', target: 'analysis:r1', payload: {} }));
  assert.ok(!isChartViewOp({ owner: 'core', type: 'setChartView', target: 'ds:1/col', payload: {} }));
  assert.ok(!isChartViewOp({ owner: 'plugin', type: 'setChartView', target: 'chart:r:0', payload: {} }));
  assert.equal(chartViewOpsOf([op(chartTarget('r', 0), {}), { type: 'load', target: 'ds:1' }]).length, 1);
});

// --- applying it back ----------------------------------------------------------------

const chart = (runId) => ({ kind: 'chart', runId, view: { palette: 'vivid' } });

test('a folded patch lands on the right chart', () => {
  const model = [{ kind: 'section', runId: 'r1' }, chart('r1'), chart('r1'), chart('r2')];
  const folded = foldChartViews([
    op(chartTarget('r1', 1), { layerOffsets: { title: { x: -50, y: 0 } } }),
    op(chartTarget('r2', 0), { palette: 'grayscale' }),
  ]);
  assert.equal(applyChartViews(model, folded), 2);
  assert.equal(model[1].view.layerOffsets, undefined, 'the first chart of r1 is untouched');
  assert.deepEqual(model[2].view.layerOffsets, { title: { x: -50, y: 0 } });
  assert.equal(model[3].view.palette, 'grayscale');
  assert.equal(model[2].view.palette, 'vivid', 'a patch merges into the view, it does not replace it');
});

test('a chart with no run is skipped rather than guessed at', () => {
  const model = [{ kind: 'chart', view: {} }];
  assert.equal(applyChartViews(model, foldChartViews([op(chartTarget('r1', 0), { palette: 'x' })])), 0);
});

test('a patch for a chart that is no longer there is harmless', () => {
  const model = [chart('r1')];
  assert.equal(applyChartViews(model, foldChartViews([op(chartTarget('gone', 0), { palette: 'x' })])), 0);
});

test('ordinals are counted over the model, so they cannot drift', () => {
  const a = chart('r1');
  const b = chart('r1');
  const model = [{ kind: 'section', runId: 'r1' }, a, { kind: 'table', runId: 'r1' }, b];
  assert.equal(chartOrdinal(model, a), 0);
  assert.equal(chartOrdinal(model, b), 1, 'a table between them does not count as a chart');
});

test('nothing folded means nothing touched', () => {
  const model = [chart('r1')];
  assert.equal(applyChartViews(model, new Map()), 0);
  assert.equal(applyChartViews(model, null), 0);
});

// --- naming it in the Undo menu -------------------------------------------------------
//
// This tier has no History row to borrow a name from — being absent from History is the
// whole point — so it has to name itself. Before this existed the Edit menu read
// "Redo: setChartView", which is the op type leaking into the interface.

const { describeChartViewOp } = await import('../core/chart-view-log.js');

test('a moved layer is named by the layer, in words a person uses', () => {
  assert.equal(describeChartViewOp(op('t', { layerOffsets: { title: { x: -50, y: 0 } } })), 'move the title');
  assert.equal(describeChartViewOp(op('t', { layerOffsets: { legend: { x: 1, y: 2 } } })), 'move the legend');
  // `plot` is the internal name for the figure itself; nobody calls it that.
  assert.equal(describeChartViewOp(op('t', { layerOffsets: { plot: { x: 1, y: 2 } } })), 'move the chart');
});

test('other edits are named too, not lumped together', () => {
  assert.equal(describeChartViewOp(op('t', { colors: { a: '#f00' } })), 'chart colours');
  assert.equal(describeChartViewOp(op('t', { seriesOrder: ['b', 'a'] })), 'series order');
  assert.equal(describeChartViewOp(op('t', { width: 400 })), 'chart size');
});

test('no op type ever reaches the menu, whatever the patch looks like', () => {
  // The failure this guards is specific: a label that reads "setChartView".
  for (const patch of [{}, null, undefined, { layerOffsets: {} }, { a: 1, b: 2 }, { unknownKey: 1 }]) {
    const label = describeChartViewOp(op('t', patch));
    assert.ok(label && !/setChartView/.test(label), `"${label}" must not name the op type`);
    assert.match(label, /^[a-z]/, 'reads as a phrase in "Undo: …", so it starts lower-case');
  }
});
