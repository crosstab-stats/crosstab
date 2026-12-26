/**
 * @file chart-radar.test.mjs
 * #212 — radar as a MARK on `categorical`, gated on the model declaring its categories
 * commensurable.
 *
 * ## What the gate is for
 *
 * A radar puts every category on one ring. That is honest only when the categories are
 * measured on a SHARED scale — k entities across N parallel measures. Per-axis
 * normalisation is what most radar tools do and it is the reason the form has its
 * reputation: it gives incomparable quantities a common silhouette, so the shape reads
 * as a finding when it is an artefact of the scaling.
 *
 * The host cannot infer commensurability — "do these measures share a scale" is a fact
 * about the data known to whoever built the model — so the producer declares it, exactly
 * as `counts`, `rowRefs` and `assetRefs` are declared elsewhere. These tests pin the gate
 * in both directions, because a gate that never closes is not a gate.
 *
 * ## What is deliberately NOT offered the mark
 *
 * Covered here as real cases rather than hypotheticals, because each was checked against
 * the plugin's own R rather than its axis title:
 *
 *  - An ORDERED x axis (a scree plot's components, a trajectory's occasions). A radar
 *    wraps the sequence into a ring and makes the last point adjacent to the first,
 *    destroying the one thing those figures exist to show.
 *  - `builtin-cluster`'s profiles. The axis title says "z-scored input" but the centres
 *    come from `aggregate(d, ...)` on the UNSCALED frame, so they are always in each
 *    variable's own units.
 *  - `builtin-mixture`'s LPA "Profile means", which are means in each indicator's units —
 *    unlike its LCA sibling, whose values are probabilities and so share 0–1 by
 *    construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

await import('./chart-kinds-harness.mjs');

const { defaultView, renderChart, chartUiSpec } = await import('../core/charts/runtime.js');

const { stripComments } = await import('../core/plugin-modules.js');

// COMMENT-STRIPPED, and this file is the reason the rule exists in CLAUDE.md. The three
// plugins below each carry a comment explaining why they do or do not set `profile: true`
// — and those comments say the words. Read raw, the cluster assertion matched the comment
// saying cluster must never set it, and the mixture count found two flags where one is
// set and the other is only described. Both failed first time round, exactly as predicted.
const CLUSTER_SRC = stripComments(await readFile('plugins/builtin-cluster/index.js', 'utf8'));
const MANOVA_SRC = stripComments(await readFile('plugins/builtin-manova/index.js', 'utf8'));
const MIXTURE_SRC = stripComments(await readFile('plugins/builtin-mixture/index.js', 'utf8'));

/** A profile model: 2 entities across 4 measures on one scale. */
const profileModel = (extra = {}) => ({
  kind: 'categorical',
  title: 'Profile',
  profile: true,
  categories: [
    { key: 'a', label: 'Spatial' }, { key: 'b', label: 'Receiving' },
    { key: 'c', label: 'Passing' }, { key: 'd', label: 'Duels' },
  ],
  series: [
    { key: 's1', label: 'Player 1', values: [3.2, 2.75, 3.2, 3] },
    { key: 's2', label: 'Player 2', values: [3, 3.5, 2, 3] },
  ],
  axes: { x: { title: 'Characteristic' }, y: { title: 'Rating' } },
  ...extra,
});

const marks = (model) => {
  const spec = chartUiSpec(model);
  const ctl = (spec.controls || []).find((c) => c.id === 'mark');
  assert.ok(ctl, 'the categorical kind always has a mark control');
  return (ctl.options || []).map(([value]) => value);
};

// =============================================================================
// The gate
// =============================================================================

test('a profile model is offered the radar mark', () => {
  assert.deepEqual(marks(profileModel()), ['bar', 'line', 'radar']);
});

test('NEGATIVE CONTROL: a model that does not declare `profile` is not', () => {
  // Without this the gate could be wide open and every test above would still pass.
  const plain = profileModel();
  delete plain.profile;
  assert.deepEqual(marks(plain), ['bar', 'line']);
  assert.deepEqual(marks({ ...plain, profile: false }), ['bar', 'line']);
});

test('the fill toggle appears only for a profile, and only under the radar mark', () => {
  const spec = chartUiSpec(profileModel());
  const fill = (spec.controls || []).find((c) => c.id === 'radarFill');
  assert.ok(fill, 'a profile model offers the fill toggle');
  assert.deepEqual(fill.visibleWhen, { control: 'mark', equals: 'radar' },
    'it is meaningless under bars or lines, so it hides rather than sitting there inert');
  const plain = profileModel();
  delete plain.profile;
  assert.ok(!(chartUiSpec(plain).controls || []).some((c) => c.id === 'radarFill'));
});

test('bars stay the default — the radar is an alternative view, never a replacement', () => {
  assert.equal(defaultView(profileModel()).mark, 'bar');
});

// =============================================================================
// The drawing
// =============================================================================

const radarOf = (model = profileModel(), view = {}) =>
  renderChart(model, { ...defaultView(model), mark: 'radar', ...view });

test('the radar draws one closed polygon per series', () => {
  const svg = radarOf();
  // Stroked series polygons: fill="none" with a real stroke width.
  const outlines = [...svg.matchAll(/<polygon[^>]*fill="none"[^>]*stroke-width="2\.5"/g)];
  assert.equal(outlines.length, 2, 'one outline per series');
});

test('NEGATIVE CONTROL: the line mark draws no polygons at all', () => {
  // Working and broken must differ. If `mark: 'radar'` silently fell through to the
  // cartesian branch, every assertion above about polygons would fail — and this pins
  // the other side, that the cartesian branch has not grown them.
  const line = renderChart(profileModel(), { ...defaultView(profileModel()), mark: 'line' });
  assert.ok(!/<polygon/.test(line), 'the line mark is polylines and circles');
  assert.ok(/<polyline/.test(line), 'and it still draws its lines');
  assert.ok(/<polygon/.test(radarOf()), 'while the radar is polygons');
});

test('every spoke shares ONE scale, which is the whole point of the gate', () => {
  // Two series whose maxima differ per measure. On a shared scale the largest value in
  // the model sits on the outer ring and nothing else does; under per-axis scaling each
  // spoke would have its own maximum touching the edge.
  const m = profileModel();
  m.series = [
    { key: 's1', label: 'A', values: [10, 1, 1, 1] },
    { key: 's2', label: 'B', values: [1, 1, 1, 1] },
  ];
  const svg = radarOf(m);
  // Matched without assuming attribute ORDER — `points` is emitted first, so a pattern
  // that looked for it after `stroke-width` found nothing and the test "passed" on an
  // empty list until the geometry was printed.
  const outlines = [...svg.matchAll(/<polygon\b[^>]*\/>/g)]
    .filter((t) => /fill="none"/.test(t[0]) && /stroke-width="2\.5"/.test(t[0]))
    .map((t) => /points="([^"]+)"/.exec(t[0])[1].split(' ').map((p) => p.split(',').map(Number)));
  assert.equal(outlines.length, 2, 'one outline per series');
  // Series B is flat at 1 on every spoke, so all four of its vertices are equidistant
  // from the centre. Under per-axis scaling they would not be.
  const centre = [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="[\d.]+" y2="[\d.]+" stroke="[^"]*" stroke-width="1"\/>/g)]
    .map((x) => [Number(x[1]), Number(x[2])]);
  assert.ok(centre.length >= 4, 'the spokes all start at the centre');
  const [cx, cy] = centre[centre.length - 1];
  const radii = outlines[1].map(([x, y]) => Math.hypot(x - cx, y - cy));
  const spread = Math.max(...radii) - Math.min(...radii);
  assert.ok(spread < 0.5, `a flat series must be a regular polygon, spread was ${spread}`);
});

test('a single series is filled by default; several are outline-only', () => {
  const one = profileModel();
  one.series = [one.series[0]];
  assert.match(radarOf(one), /fill-opacity="0\.15"/, 'one profile reads better filled');
  assert.ok(!/fill-opacity="0\.15"/.test(radarOf()),
    'overlapping fills occlude each other, and area overstates the quantity');
  assert.match(radarOf(profileModel(), { radarFill: true }), /fill-opacity="0\.15"/,
    'the user can still ask for it');
});

test('the rings are labelled — an unlabelled radar is a shape, not a measurement', () => {
  const svg = radarOf();
  // niceTicks over 0..3.5 gives round numbers; at least the top of the scale is printed.
  assert.match(svg, />4</, 'the outer ring carries its value');
  assert.match(svg, />0</, 'and so does the centre');
});

test('every category is drawn as a spoke label', () => {
  const svg = radarOf();
  for (const label of ['Spatial', 'Receiving', 'Passing', 'Duels']) {
    assert.ok(svg.includes(label), `${label} is missing from the radar`);
  }
});

test('the legend survives the mark switch, so identity is never colour-alone', () => {
  const svg = radarOf();
  assert.ok(svg.includes('Player 1') && svg.includes('Player 2'));
});

test('the title is still the top layer', () => {
  assert.match(radarOf(), /Profile/);
});

// =============================================================================
// Which built-ins opt in — asserted against the plugins, not against a list here
// =============================================================================

test('MANOVA declares its standardized profile commensurable', () => {
  assert.match(MANOVA_SRC, /profile: true/,
    'the group profile is z-scored, so one ring is honest');
});

test('mixture declares the LCA class profile, and NOT the LPA means', () => {
  // The distinction is the test: probabilities share 0–1 by construction; indicator
  // means do not. One `profile: true` in the file, and it is the LCA one.
  const flags = MIXTURE_SRC.match(/profile: true/g) || [];
  assert.equal(flags.length, 1, 'exactly one of the two mixture profiles opts in');
  const lca = MIXTURE_SRC.indexOf("title: 'Class profiles'");
  const lpa = MIXTURE_SRC.indexOf("title: 'Profile means'");
  const flag = MIXTURE_SRC.indexOf('profile: true');
  assert.ok(lca > 0 && lpa > 0 && flag > lca && flag < lpa,
    'the flag sits in the LCA chart, not the LPA one');
});

test('cluster does NOT, because its centres are never standardized', () => {
  // The trap this pins: the chart's own axis title says "z-scored input", which reads
  // like commensurability. The R aggregates the UNSCALED frame, so the plotted centres
  // are in original units either way — `standardize` changes what k-means optimises,
  // not what is drawn. Both profiles in the file must stay out.
  assert.ok(!/profile: true/.test(CLUSTER_SRC),
    'a radar here would share one ring between variables with no shared scale');
  assert.match(CLUSTER_SRC, /aggregate\(d, by = list\(\.cluster/,
    'if the centres ever start coming from the scaled matrix, revisit the line above');
});
