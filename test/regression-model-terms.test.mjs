/**
 * @file test/regression-model-terms.test.mjs
 * Linear Regression — the extra model terms, and the Beta column (Chapter 7 parity).
 *
 * Squared and interaction terms are built in JS and spliced into the formula string, so
 * the formula IS the thing to assert on. These tests run the real builder and read the
 * emitted R, which is where a wrong term shape (`I(x^2)` vs `x^2`, missing backticks on a
 * name with a space, a factor squared) would actually show up.
 *
 * The statistics behind the columns were verified separately in the browser: parameter
 * recovery on a planted quadratic and interaction (exper² −0.013 against a true −0.012,
 * educ × female 0.772 against 0.8), and Beta against a standardised refit
 * (`lm(scale(y) ~ 0 + scale(X))`) to a maximum absolute difference of 1.67e-15.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { manifest, run } from '../plugins/builtin-regression/index.js';
import { fakeWebr } from './webr-fake.mjs';
import { isCategorical, isQuantitative } from '../core/var-role.js';

/**
 * `categorical` is derived with the HOST's own predicate rather than hand-set, because
 * that flag is what decides whether a term is wrapped in `factor()`. Hard-coding it once
 * hid a wrong expectation here: a `type: 'string'` variable is categorical, and a fixture
 * that said otherwise tested a world the app does not have.
 */
const META = [
  { name: 'wage', type: 'numeric', label: 'Hourly wage' },
  { name: 'educ', type: 'numeric', label: 'Years of education' },
  { name: 'exper', type: 'numeric' },
  { name: 'region', type: 'string', label: 'Region' },
  { name: 'odd name', type: 'numeric' },
].map((m) => ({ ...m, categorical: isCategorical(m), quantitative: isQuantitative(m) }));

/**
 * Minimal R result: enough named fields that rendering does not throw.
 *
 * webR's `toJs()` nests EACH ELEMENT in its own array — `values: [[a], [b], [c]]`, not
 * `values: [[a, b, c]]`. Writing it the second way makes a three-element vector unpack as
 * one element, which renders a table with no rows and no error. These two helpers exist so
 * that shape is stated once; compare `test/logistic-r-result.fixture.json`, which is a
 * recording of the real thing.
 */
const dbl = (...v) => ({ type: ['double'], values: v.map((x) => [x]) });
const chr = (...v) => ({ type: ['character'], values: v.map((x) => [x]) });

const FIELDS = {
  terms: chr('(Intercept)', '`educ`'),
  estimate: dbl(1, 2),
  se: dbl(0.1, 0.2),
  t: dbl(10, 10),
  p: dbl(0.001, 0.001),
  ciLo: dbl(0.8, 1.6),
  ciHi: dbl(1.2, 2.4),
  // The intercept has no Beta; NA is how R returns that.
  beta: dbl(null, 0.5),
  aic: dbl(100),
  bic: dbl(110),
  vifNames: chr('`educ`'),
  vif: dbl(1.1),
  r2: dbl(0.8),
  adjr2: dbl(0.79),
  sigma: dbl(1.5),
  ssReg: dbl(80),
  ssRes: dbl(20),
  dfReg: dbl(2),
  dfResid: dbl(97),
  fstat: dbl(194),
  fdf1: dbl(2),
  fdf2: dbl(97),
  fp: dbl(0.0001),
  n: dbl(100),
  swW: dbl(0.99),
  swP: dbl(0.5),
  dw: dbl(2),
  nInf: dbl(0),
  maxCook: dbl(0.1),
  thr: dbl(0.04),
  fitted: dbl(1, 2),
  resid: dbl(0.1, -0.1),
  qqx: dbl(-1, 1),
  qqy: dbl(-1, 1),
  qqSlope: dbl(1),
  qqInt: dbl(0),
};

const RESULT = {
  type: ['list'],
  names: Object.keys(FIELDS),
  values: Object.values(FIELDS),
};

async function invoke(inputs) {
  const out = { rCode: '', tables: [], texts: [], charts: [], errors: [] };
  const app = {
    data: { getVariableMeta: async () => META },
    webr: fakeWebr({
      run: async (code) => {
        out.rCode = code;
        return { result: RESULT };
      },
    }),
    results: {
      appendTable: async (t, o) => { out.tables.push({ ...t, caption: o?.caption ?? '' }); },
      appendText: async (s) => { out.texts.push(s); },
      appendChart: async (m) => { out.charts.push(m); },
      appendError: async (s) => { out.errors.push(s); },
    },
  };
  await run(app, { dv: 'wage', ivs: ['educ', 'exper'], ...inputs });
  return out;
}

const formulaOf = (rCode) => (/as\.formula\("(.+?)"\)/.exec(rCode) || [, ''])[1];

test('the dialog offers squared and interaction terms, both optional', () => {
  const inputs = manifest.menu[0].inputs;
  for (const name of ['squared', 'interact']) {
    const spec = inputs.find((i) => i.name === name);
    assert.ok(spec, `${name} input is missing`);
    assert.equal(spec.kind, 'variables');
    assert.equal(spec.multiple, true);
    assert.equal(spec.optional, true);
  }
});

test('with neither input the formula is unchanged', async () => {
  const f = formulaOf((await invoke({})).rCode);
  assert.equal(f, '.dv ~ \`educ\` + \`exper\`');
});

test('a squared term is added as I(x^2), alongside x and not instead of it', async () => {
  const f = formulaOf((await invoke({ squared: ['exper'] })).rCode);
  // x must still be there: a quadratic without its linear term forces the curve through
  // a vertex at zero, which is a different and almost never intended model.
  assert.match(f, /\`exper\`/);
  assert.match(f, /I\(\`exper\`\^2\)/);
});

test('interactions are every PAIR among the chosen variables, not a single product', async () => {
  const f = formulaOf((await invoke({
    ivs: ['educ', 'exper', 'region'],
    interact: ['educ', 'exper', 'region'],
  })).rCode);
  assert.match(f, /\`educ\`:\`exper\`/);
  assert.match(f, /\`educ\`:factor\(\`region\`\)/);
  assert.match(f, /\`exper\`:factor\(\`region\`\)/);
  // Three variables make three pairs, not three terms and not six.
  assert.equal((f.match(/:/g) || []).length, 3);
});

test('one variable cannot make an interaction, and says so', async () => {
  const out = await invoke({ interact: ['educ'] });
  assert.ok(!formulaOf(out.rCode).includes(':'), 'no interaction term with a single pick');
  assert.ok(out.texts.some((t) => /interaction needs two/.test(t)));
});

test('a categorical cannot be squared, and a non-predictor cannot be added', async () => {
  const out = await invoke({ ivs: ['educ', 'region'], squared: ['region', 'exper'] });
  const f = formulaOf(out.rCode);
  // `region` is a factor: its dummies are 0/1 and square to themselves, so I(region^2)
  // would be a duplicate column. `exper` is a real variable but not in this model.
  assert.ok(!f.includes('^2'), 'no squared term survived');
  const said = out.texts.join(' ');
  assert.match(said, /nothing to square/);
  assert.match(said, /not a predictor/);
});

test('extra terms are counted in the Model Summary caption, and only when present', async () => {
  const bare = await invoke({});
  assert.ok(!/extra term/.test(bare.tables[0].caption));

  const one = await invoke({ squared: ['exper'] });
  assert.match(one.tables[0].caption, /\(1 extra term\)/);

  const two = await invoke({ squared: ['exper', 'educ'] });
  assert.match(two.tables[0].caption, /\(2 extra terms\)/);
});

test('Coefficients carries Beta, blank on the intercept', async () => {
  const out = await invoke({});
  const coef = out.tables.find((t) => t.caption === 'Coefficients');
  assert.deepEqual(coef.columns, ['', 'B', 'Std. Error', 'Beta', 't', 'Sig.', '95% CI', 'VIF']);
  // A standardised regression passes through the origin, so the constant has no Beta.
  assert.equal(coef.rows[0][3], '');
  assert.equal(coef.rows[1][3], '0.500');
});

test('Model Summary carries AIC and BIC', async () => {
  const out = await invoke({});
  assert.deepEqual(out.tables[0].columns, [
    'R', 'R Square', 'Adj. R Square', 'Std. Error of the Estimate', 'AIC', 'BIC', 'N',
  ]);
  assert.equal(out.tables[0].rows[0][4], '100.00');
  assert.equal(out.tables[0].rows[0][5], '110.00');
});

test('a name with a space survives into a squared term still quoted', async () => {
  const f = formulaOf((await invoke({ ivs: ['odd name'], squared: ['odd name'] })).rCode);
  // Without the backticks R parses this as two symbols and the whole formula breaks.
  assert.match(f, /I\(\`odd name\`\^2\)/);
});
