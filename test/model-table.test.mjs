/**
 * @file test/model-table.test.mjs
 * Edit ▸ Compare models — the table a paper prints, built from declared estimates.
 *
 * This is the piece an econometrics text leans on hardest: nearly every published table
 * in one puts two to four models in columns. The risks worth testing are all about
 * ALIGNMENT rather than arithmetic — a term that one model does not estimate, a constant
 * that belongs at the bottom, fit statistics that differ between an OLS and a logit — and
 * each of them produces a table that looks perfectly reasonable while saying the wrong
 * thing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildComparison, declaredModels, starsFor, starLegend, STAR_SCHEMES } from '../core/model-table.js';

const OLS = {
  label: 'OLS',
  dv: 'wage',
  terms: ['educ', 'exper', '(Constant)'],
  est: [1.2, 0.5, 4.0],
  se: [0.1, 0.05, 1.0],
  p: [0.0001, 0.03, 0.002],
  n: 400,
  stats: [{ label: 'R²', value: 0.83 }],
};
const TSLS = {
  label: 'TSLS',
  dv: 'wage',
  terms: ['educ', '(Constant)'],
  est: [2.4, 1.0],
  se: [0.4, 1.4],
  p: [0.0004, 0.48],
  n: 400,
  stats: [{ label: 'R²', value: 0.61 }],
};

// --- stars --------------------------------------------------------------------

test('each scheme stars at its OWN thresholds', () => {
  // p = .03 is two stars under economics (< .05) and one under psychology (< .05 but
  // not < .01). Sharing one threshold table between fields is the bug this prevents.
  assert.equal(starsFor(0.03, 'econ'), '**');
  assert.equal(starsFor(0.03, 'psych'), '*');
  assert.equal(starsFor(0.08, 'econ'), '*');
  assert.equal(starsFor(0.08, 'psych'), '');
  assert.equal(starsFor(0.0001, 'econ'), '***');
  assert.equal(starsFor(0.0001, 'psych'), '***');
});

test('no stars means no stars, and no legend either', () => {
  assert.equal(starsFor(0.0001, 'none'), '');
  assert.equal(starLegend('none'), '');
});

test('a missing p-value earns no star rather than the top one', () => {
  // The failure mode is a comparison operator against NaN silently taking a branch.
  for (const scheme of Object.keys(STAR_SCHEMES)) {
    assert.equal(starsFor(NaN, scheme), '', scheme);
    assert.equal(starsFor(undefined, scheme), '', scheme);
    assert.equal(starsFor(null, scheme), '', scheme);
  }
});

test('the legend names the thresholds actually in force', () => {
  assert.equal(starLegend('econ'), '* p < .1; ** p < .05; *** p < .01');
  assert.equal(starLegend('psych'), '* p < .05; ** p < .01; *** p < .001');
});

// --- alignment ------------------------------------------------------------------

test('terms line up by name across models', () => {
  const t = buildComparison([OLS, TSLS], { scheme: 'econ' });
  assert.deepEqual(t.columns, ['', 'OLS', 'TSLS']);
  const educ = t.rows.find((r) => r[0] === 'educ');
  assert.deepEqual(educ[1], ['1.200***', '(0.100)']);
  assert.deepEqual(educ[2], ['2.400***', '(0.400)']);
});

test('a term a model does not estimate is BLANK, not zero and not a dash', () => {
  const t = buildComparison([OLS, TSLS]);
  const exper = t.rows.find((r) => r[0] === 'exper');
  // "not in this model" and "estimated at zero" must not look alike.
  assert.equal(exper[2], '');
  assert.notEqual(exper[2], '0.000');
});

test('the constant goes last, whatever order it was declared in', () => {
  const t = buildComparison([OLS, TSLS]);
  assert.equal(t.rows[t.rows.findIndex((r) => r[0] === '(Constant)') - 1][0], 'exper');
  const first = buildComparison([{ ...OLS, terms: ['(Intercept)', 'educ'], est: [4, 1.2], se: [1, 0.1], p: [0.002, 0.0001] }]);
  assert.equal(first.rows[0][0], 'educ');
  assert.equal(first.rows[1][0], '(Intercept)');
});

test('term order otherwise follows first appearance, across models', () => {
  const extra = { ...TSLS, terms: ['age', 'educ'], est: [0.1, 2.4], se: [0.01, 0.4], p: [0.2, 0.001] };
  const t = buildComparison([OLS, extra]);
  // educ, exper from the first model; then age, which only the second has.
  assert.deepEqual(t.rows.slice(0, 3).map((r) => r[0]), ['educ', 'exper', 'age']);
});

// --- the bottom panel -------------------------------------------------------------

test('N comes first below the coefficients, then each statistic once', () => {
  const t = buildComparison([OLS, TSLS]);
  const labels = t.rows.map((r) => r[0]);
  assert.equal(labels[labels.indexOf('N') + 1], 'R²');
  assert.equal(labels.filter((l) => l === 'R²').length, 1);
});

test('models reporting DIFFERENT statistics each get their own row', () => {
  const logit = {
    label: 'Logit', dv: 'wage', terms: ['educ'], est: [0.4], se: [0.1], p: [0.001], n: 400,
    stats: [{ label: 'Nagelkerke R²', value: 0.33 }],
  };
  const t = buildComparison([OLS, logit]);
  const r2 = t.rows.find((r) => r[0] === 'R²');
  const nag = t.rows.find((r) => r[0] === 'Nagelkerke R²');
  assert.ok(r2 && nag, 'both statistics must appear');
  // Each is blank for the model that does not report it — an OLS has no Nagelkerke and
  // filling it in from the other column would be a fabrication.
  assert.equal(r2[2], '');
  assert.equal(nag[1], '');
  assert.equal(nag[2], '0.330');
});

test('a model with no N and no stats still renders its coefficients', () => {
  const bare = { label: 'Bare', terms: ['educ'], est: [1.0], se: [0.2], p: [0.01] };
  const t = buildComparison([bare, OLS]);
  // One star, not two: p = .01 is not LESS THAN .01 (see the boundary test below).
  assert.deepEqual(t.rows.find((r) => r[0] === 'educ')[1], ['1.000*', '(0.200)']);
  assert.equal(t.rows.find((r) => r[0] === 'N')[1], '');
});

test('a p-value exactly ON a threshold takes the weaker star', () => {
  // Strict `<`, which is the convention every table legend states ("p < .05") and the
  // one every stats package uses. A `<=` here would quietly promote every boundary
  // value by one star, and no single table would look wrong.
  assert.equal(starsFor(0.05, 'psych'), '');
  assert.equal(starsFor(0.01, 'psych'), '*');
  assert.equal(starsFor(0.001, 'psych'), '**');
  assert.equal(starsFor(0.1, 'econ'), '');
  assert.equal(starsFor(0.05, 'econ'), '*');
  assert.equal(starsFor(0.01, 'econ'), '**');
});

// --- formatting -------------------------------------------------------------------

test('decimal places apply to estimates, errors and statistics alike', () => {
  const t = buildComparison([OLS], { dp: 1, scheme: 'none' });
  assert.deepEqual(t.rows.find((r) => r[0] === 'educ')[1], ['1.2', '(0.1)']);
  assert.equal(t.rows.find((r) => r[0] === 'R²')[1], '0.8');
});

test('an estimate with no standard error is a plain cell, not an empty bracket', () => {
  const noSe = { label: 'M', terms: ['educ'], est: [1.2], p: [0.01] };
  assert.equal(buildComparison([noSe], { scheme: 'none' }).rows[0][1], '1.200');
});

test('the supplied column labels win over the models own', () => {
  const t = buildComparison([OLS, TSLS], { labels: ['(1)', '(2)'] });
  assert.deepEqual(t.columns, ['', '(1)', '(2)']);
  // A blank label falls back rather than producing a nameless column.
  assert.deepEqual(buildComparison([OLS, TSLS], { labels: ['', ''] }).columns, ['', 'OLS', 'TSLS']);
});

// --- picking the models out of a results model -----------------------------------

test('a CHART is not a model, however much its block looks like one', () => {
  // The bug this pins: a chart block carries `model` too — its chart model — so a
  // filter on the key alone offered every scatter plot as a candidate regression.
  // Caught by running the app, not by reading the code.
  const blocks = [
    { kind: 'section', title: 'Linear' },
    { kind: 'table', table: { caption: 'Model Summary' } },
    { kind: 'table', table: { caption: 'Coefficients' }, model: OLS },
    { kind: 'chart', model: { kind: 'scatter', title: 'Q–Q plot', axes: {}, points: [] } },
    { kind: 'chart', model: { kind: 'categorical', title: 'Bars', categories: [], series: [] } },
    { kind: 'table', table: { caption: '2SLS Coefficients' }, model: TSLS },
  ];
  const found = declaredModels(blocks);
  assert.deepEqual(found.map((m) => m.label), ['OLS', 'TSLS']);
});

test('a table whose model has no terms is not offered', () => {
  const blocks = [
    { kind: 'table', table: { caption: 'Empty' }, model: { label: 'X', terms: [] } },
    { kind: 'table', table: { caption: 'Broken' }, model: { label: 'Y' } },
    { kind: 'table', table: { caption: 'Good' }, model: OLS },
  ];
  assert.deepEqual(declaredModels(blocks).map((m) => m.label), ['OLS']);
});

test('the caption comes along, so the picker can say which run a model was', () => {
  const blocks = [{ kind: 'table', table: { caption: '2SLS Coefficients — dependent: wage' }, model: TSLS }];
  assert.match(declaredModels(blocks)[0].caption, /2SLS Coefficients/);
});

test('an empty or absent results model yields nothing rather than throwing', () => {
  assert.deepEqual(declaredModels([]), []);
  assert.deepEqual(declaredModels(undefined), []);
  assert.deepEqual(declaredModels([null, undefined, {}]), []);
});
