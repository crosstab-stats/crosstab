/**
 * @file project-bundle-output.test.mjs
 * A `.crosstab` carries the results, not just the recipe for them.
 *
 * ## What was wrong
 *
 * The bundle was the one save path that dropped `output`. A project saved to browser
 * storage has always carried it — every block's model, its view, and the SVG last drawn
 * for it — and reopening from storage restores the lot. Opening the same project from a
 * bundle gave an empty Output pane. Found by clearing the pane before the open in the
 * round-trip harness, which is what made the question answerable at all: opening a
 * project does not empty Output, so the blocks still on screen could equally have been
 * restored or merely never removed.
 *
 * Worse than the missing tables: the chart ADJUSTMENTS went too. A dragged title lives
 * in the chart's view, and the view lives in the output — so a shared project opened
 * with every figure back at its default layout, and that is the part nobody can
 * regenerate for you.
 *
 * ## Why both, and not one or the other
 *
 * The obvious objection is that a bundle already carries the log, so the figures could
 * be re-run instead. They cannot always be: a recipient without the plugin that drew a
 * chart has no way to rebuild it. The two answer different questions and ship together —
 *
 *     the log     lets anyone WITH the plugin re-run and keep editing
 *     the output  lets EVERYONE see the figure, plugin or no plugin
 *
 * — and "can a baked chart still be edited?" is already settled: editability is a plugin
 * CAPABILITY, not a property of the output (owner, 2026-08-06). A chart whose kind is
 * missing renders `frozen` — the saved figure, with a line naming what to activate — and
 * that is the finished state rather than a degradation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { exportProjectBundle, importProjectBundle } = await import('../core/project-bundle.js');

/** The least a `datasets` needs to look like for the exporter. */
const datasets = {
  all: () => [{
    id: 1,
    name: 'Wave 1',
    rowCount: 3,
    getVariableMeta: () => [{ name: 'region', type: 'factor', label: 'Region of residence' }],
    getInjectionParquet: async () => new Uint8Array([1, 2, 3]),
    getTransforms: () => [],
  }],
};

/** Output as the results pane models it: a section, a table, and an EDITED chart. */
const OUTPUT = [
  { kind: 'section', title: 'Pie chart', runId: 'run-1' },
  { kind: 'table', runId: 'run-1', table: { caption: 'Region', columns: ['n'], rows: [[3]] } },
  {
    kind: 'chart',
    runId: 'run-1',
    model: { kind: 'pie', categories: [{ key: 'north' }] },
    // The adjustment: the user dragged the title 50 units left.
    view: { palette: 'vivid', layerOffsets: { title: { x: -50, y: 0 } } },
    svg: '<svg><g class="ct-layer ct-layer--title">Region of residence</g></svg>',
    // Stamped at write time, because the registry cannot answer once the provider is gone.
    kindProvider: 'Plots',
  },
];

const snapshot = (over = {}) => ({
  log: [{ id: 'op1', target: 'coll/ds:1', owner: 'core', type: 'addDataset', payload: { id: 1, name: 'Wave 1' } }],
  activeId: 1,
  output: OUTPUT,
  datasetMeta: null,
  ...over,
});

async function roundTrip(snap = snapshot()) {
  const blob = await exportProjectBundle({ datasets, bundle: snap, projectName: 'Study', plugins: [] });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { bytes, imported: importProjectBundle(bytes) };
}

test('THE BUG: the output comes back at all', async () => {
  const { imported } = await roundTrip();
  assert.equal(imported.bundle.output.length, OUTPUT.length);
  assert.deepEqual(imported.bundle.output.map((b) => b.kind), ['section', 'table', 'chart']);
});

test('a table comes back with its numbers, not just its shape', async () => {
  const { imported } = await roundTrip();
  const table = imported.bundle.output.find((b) => b.kind === 'table');
  assert.equal(table.table.caption, 'Region');
  assert.deepEqual(table.table.rows, [[3]]);
});

test('THE PART NOBODY CAN REGENERATE: the chart keeps its adjustment', async () => {
  const { imported } = await roundTrip();
  const chart = imported.bundle.output.find((b) => b.kind === 'chart');
  assert.deepEqual(chart.view.layerOffsets, { title: { x: -50, y: 0 } });
  assert.equal(chart.view.palette, 'vivid');
});

test('the drawn figure travels, so a recipient without the plugin still sees it', async () => {
  const { imported } = await roundTrip();
  const chart = imported.bundle.output.find((b) => b.kind === 'chart');
  assert.match(chart.svg, /<svg/, 'the saved SVG is what `frozen` mode renders');
  assert.equal(chart.kindProvider, 'Plots', 'and what names the plugin to activate');
  assert.ok(chart.model, 'the model rides along too, so it goes live the moment the kind exists');
});

test('the recipe is still in there — this ADDS to the log, it does not replace it', async () => {
  const { bytes, imported } = await roundTrip();
  assert.ok(imported.bundle.log.length, 'the faithful-clone log must survive');
  const text = new TextDecoder().decode(bytes);
  assert.match(text, /addDataset/, 'and the ops are still readable in the archive');
});

test('a bundle written before this imports as empty output, not as a crash', async () => {
  // Every bundle anyone has already exported has no `output` key at all.
  const { imported } = await roundTrip(snapshot({ output: undefined }));
  assert.deepEqual(imported.bundle.output, []);
});

test('a manifest whose output is not a list is ignored rather than trusted', async () => {
  // `openBundle` hands this straight to `applyOutput`; a string or an object there would
  // reach `restoreModel` and take the Output pane down with it.
  const { imported } = await roundTrip(snapshot({ output: 'not a list' }));
  assert.deepEqual(imported.bundle.output, []);
});

test('the README says the figures are in there twice, and why', async () => {
  // The bundle explains itself to someone who opens it without CrossTab — and the one
  // genuinely surprising thing about it is now that charts are stored two ways.
  const { bytes } = await roundTrip();
  // Whitespace-normalised: the README is hard-wrapped, so a phrase can land across a
  // line break. The first version of this searched the raw bytes and failed because
  // "saved figure" happened to straddle one — the test being brittle, not the prose
  // being wrong.
  const text = new TextDecoder().decode(bytes).replace(/\s+/g, ' ');
  assert.match(text, /plugin/i);
  assert.match(text, /saved figure/i, 'a reader should learn what happens without the plugin');
  assert.match(text, /twice over/i, 'and why the figures are stored two ways');
});
