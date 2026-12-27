/**
 * @file agreement-icc.test.mjs
 * #215 — ICC in `builtin-agreement`, against desktop R.
 *
 * ## Two tiers, because the code is two things
 *
 * The ICC itself is a **wrapper**: the plugin calls `irr::icc` and reports what comes
 * back. The project rule for a wrapper is exact equality against the real package, and
 * the reference values below were produced by `spike/validate-icc-R.R` on desktop R
 * 4.6.0 with `irr` installed — the same fixture, printed to 15 decimal places.
 *
 * SEM and MDC₉₅ are **hand-rolled**: they are not in `irr`, there is no authority
 * package, so the rule is analytic values. They are checked here against the formulae
 * written out longhand, and the same script prints them so the two cannot drift.
 *
 * ## What this file can and cannot do
 *
 * It asserts the fixture, the arithmetic and the R source the plugin builds. It does NOT
 * run WebR — node has no WebR — so "the plugin produces these numbers in the app" is a
 * browser check, recorded in the #215 TODO entry. What this catches is the R being built
 * wrong, the arguments being passed in the wrong order, or someone re-implementing ICC
 * by hand later.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync('plugins/builtin-agreement/index.js', 'utf8');

/**
 * Desktop R 4.6.0, `irr` 0.84.x, from `spike/validate-icc-R.R`.
 *
 * Six subjects, three raters, fixed on purpose: a random fixture cannot be asserted
 * against, and this one is built so rater C sits about a point high throughout — which
 * is exactly the case where absolute agreement and consistency part company. They do:
 * 0.9095 against 0.9617. A fixture where they agreed would not be testing the `type`
 * argument at all.
 */
const FIXTURE = {
  A: [1.0, 2.0, 3.0, 4.0, 2.5, 3.5],
  B: [1.5, 2.0, 2.5, 4.0, 3.0, 3.0],
  C: [2.0, 3.0, 3.5, 4.0, 3.5, 4.0],
};
const SD_ALL = 0.916443823180533;
const R_REFERENCE = {
  'twoway/agreement/average': { name: 'ICC(A,3)', value: 0.909502262443439, lbound: 0.461442666061289, ubound: 0.986965072797314 },
  'twoway/agreement/single': { name: 'ICC(A,1)', value: 0.770114942528735, lbound: 0.235597543348673, ubound: 0.961649150618609 },
  'twoway/consistency/average': { name: 'ICC(C,3)', value: 0.961722488038277, lbound: 0.837853180165028, ubound: 0.994217159769187 },
  'twoway/consistency/single': { name: 'ICC(C,1)', value: 0.893333333333333, lbound: 0.632679305455132, ubound: 0.982849832662847 },
  'oneway/agreement/average': { name: 'ICC(3)', value: 0.904306220095694, lbound: 0.627642685750968, ubound: 0.985333273349822 },
};

// =============================================================================
// The fixture itself
// =============================================================================

test('the pooled SD matches R, which is what SEM is built from', () => {
  const all = [...FIXTURE.A, ...FIXTURE.B, ...FIXTURE.C];
  const mean = all.reduce((a, b) => a + b, 0) / all.length;
  const sd = Math.sqrt(all.reduce((a, b) => a + (b - mean) ** 2, 0) / (all.length - 1));
  assert.ok(Math.abs(sd - SD_ALL) < 1e-12, `${sd} vs R's ${SD_ALL}`);
});

test('the fixture separates agreement from consistency, or it tests nothing', () => {
  // The guard against a fixture that would pass whatever `type` was passed.
  const agree = R_REFERENCE['twoway/agreement/average'].value;
  const consist = R_REFERENCE['twoway/consistency/average'].value;
  assert.ok(consist - agree > 0.04,
    `consistency ${consist} and agreement ${agree} must differ, or the type argument is untested`);
});

test('every reference interval contains its estimate', () => {
  for (const [k, r] of Object.entries(R_REFERENCE)) {
    assert.ok(r.lbound <= r.value && r.value <= r.ubound, `${k}: ${r.value} outside [${r.lbound}, ${r.ubound}]`);
  }
});

// =============================================================================
// SEM and MDC — analytic, because irr does not provide them
// =============================================================================

const sem = (icc) => SD_ALL * Math.sqrt(Math.max(0, 1 - icc));
const mdc = (icc) => 1.96 * Math.SQRT2 * sem(icc);

test('SEM is SD × √(1 − ICC), matching the R script', () => {
  // From spike/validate-icc-R.R for twoway/agreement/average.
  assert.ok(Math.abs(sem(R_REFERENCE['twoway/agreement/average'].value) - 0.275692346244679) < 1e-12);
  assert.ok(Math.abs(sem(R_REFERENCE['twoway/agreement/single'].value) - 0.439401181088026) < 1e-12);
});

test('MDC₉₅ is 1.96 × √2 × SEM', () => {
  assert.ok(Math.abs(mdc(R_REFERENCE['twoway/agreement/average'].value) - 0.764180195999302) < 1e-12);
  assert.ok(Math.abs(mdc(R_REFERENCE['twoway/agreement/single'].value) - 1.217957934850188) < 1e-12);
});

test('a perfect ICC has no measurement error, and a useless one has all of it', () => {
  // The two ends, which is where a sign error or a flipped subtraction shows up.
  assert.equal(sem(1), 0, 'ICC = 1 → SEM = 0');
  assert.ok(Math.abs(sem(0) - SD_ALL) < 1e-12, 'ICC = 0 → SEM is the whole SD');
});

test('a negative ICC clamps rather than producing NaN', () => {
  // irr returns negative ICCs when between-subject variance is swamped; √(1 − 1.4) is
  // not a number, and a NaN in a results table is worse than a zero with a caveat.
  assert.equal(sem(1.4), 0);
  assert.ok(Number.isFinite(sem(-0.3)));
});

test('the single-rater SEM is LARGER than the average-of-raters SEM', () => {
  // The whole reason the `unit` control exists. If this ever inverts, the plugin is
  // telling people one rater is more reliable than three.
  assert.ok(sem(R_REFERENCE['twoway/agreement/single'].value)
    > sem(R_REFERENCE['twoway/agreement/average'].value));
});

// =============================================================================
// The R the plugin builds
// =============================================================================

test('it calls irr::icc rather than re-implementing it', () => {
  assert.match(SRC, /irr::icc\(d, model = \$\{JSON\.stringify\(model\)\}/);
  assert.match(SRC, /type = \$\{JSON\.stringify\(type\)\}/);
  assert.match(SRC, /unit = \$\{JSON\.stringify\(unit\)\}/);
});

test('the arguments are JSON-stringified, never interpolated raw', () => {
  // These reach R as string literals. A bare `${model}` would make a user-supplied value
  // part of the R source — and `model` comes from a choice list today, which is exactly
  // the kind of thing that stops being true when someone adds a text input.
  const block = SRC.slice(SRC.indexOf('export async function icc'), SRC.indexOf('/** Koo & Li'));
  assert.ok(block.length > 200, 'the icc block moved; this guard needs re-pointing');
  assert.ok(!/model = \$\{model\}|type = \$\{type\}|unit = \$\{unit\}/.test(block));
});

test('SEM uses the pooled SD and says so in the output', () => {
  const block = SRC.slice(SRC.indexOf('export async function icc'), SRC.indexOf('/** Koo & Li'));
  assert.match(block, /sdAll \* sqrt\(max\(0, 1 - fit\$value\)\)/, 'the clamp is in the R too');
  assert.match(block, /1\.96 \* sqrt\(2\) \* sem/);
  // The convention has to be stated: the other one (√within-subject MS) gives a
  // different number and a reader cannot tell which they are looking at.
  assert.match(block, /pooled standard deviation/);
});

test('listwise deletion is explicit, because a partial row would silently shrink n', () => {
  const block = SRC.slice(SRC.indexOf('export async function icc'), SRC.indexOf('/** Koo & Li'));
  assert.match(block, /stats::complete\.cases\(d\)/);
});

test('the benchmark bands are Koo & Li, and cover the whole range', () => {
  assert.match(SRC, /function benchmarkIcc/);
  for (const band of ['Poor', 'Moderate', 'Good', 'Excellent']) {
    assert.ok(SRC.includes(`'${band}'`), `${band} band missing`);
  }
});

test('the reference script ships, so the numbers above can be regenerated', () => {
  // A table of magic constants nobody can reproduce is worse than no table.
  const script = readFileSync('spike/validate-icc-R.R', 'utf8');
  assert.match(script, /irr/);
  assert.match(script, /A = c\(1, 2, 3, 4, 2\.5, 3\.5\)|A = c\(1\.0, 2\.0, 3\.0, 4\.0, 2\.5, 3\.5\)/,
    'the script must hold the SAME fixture as this file');
});
