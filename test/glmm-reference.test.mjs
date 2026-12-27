/**
 * @file glmm-reference.test.mjs
 * #224 / #225 — the new mixed models against desktop R.
 *
 * ## What was compared
 *
 * `spike/validate-glmm-R.R` builds one fixture — 20 players × 12 matches, repeated
 * measures with a per-player ability — writes it to `spike/glmm-fixture.csv`, and fits
 * a Poisson GLMM with an exposure offset, an ordinal `clmm` and a multinomial
 * `mblogit`. The identical R then ran through `app.webr.run` in the browser.
 *
 * ## The result, including the part that does not match
 *
 * **`ordinal::clmm` and `mclogit::mblogit` agree exactly** — every coefficient,
 * standard error and the log-likelihood, to all seven printed digits, despite version
 * gaps in both (ordinal 2023.12 against 2026.7, mclogit 0.9.6 against 0.9.15).
 *
 * **`lme4` does not, and the size depends on the family:**
 *
 * | model | estimate | standard error |
 * |---|---|---|
 * | `lmer` (linear) | exact | **exact** |
 * | `glmer` binomial | exact to 7dp | 0.0014% — same to 3dp |
 * | `glmer` **Poisson** | exact to 6dp | **0.43% — DIFFERENT at 3dp** |
 *
 * The Poisson case is visible to a reader: SE 0.0736 on desktop against 0.0733 here,
 * and z 4.41 against 4.43. It is not the optimizer — bobyqa and Nelder_Mead both give
 * the desktop figure — and it is not the offset, since the gap is the same size
 * without one. The point estimates and the variance component agree to six decimals,
 * so the models are fitting the same thing; what changed between lme4 1.1-37 (pinned
 * by WebR) and 2.1.0 is how the standard error comes out of that fit for this family.
 *
 * Neither number is wrong and CrossTab cannot pick the other one: WebR ships 1.1-37.
 * It is recorded here, and in `docs/TESTING.md`, because a user checking CrossTab
 * against a current desktop R will see the third decimal move and deserves to know it
 * is the package version rather than the wrapper.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { stripComments } = await import('../core/plugin-modules.js');
const MULTILEVEL = stripComments(readFileSync('plugins/builtin-multilevel/index.js', 'utf8'));
const ORDINAL = stripComments(readFileSync('plugins/builtin-ordinal/index.js', 'utf8'));

/** Desktop R 4.6.0 — lme4 2.1.0, ordinal 2026.7.26, mclogit 0.9.15. */
const DESKTOP = {
  poisson: { est: 0.324629, se: 0.073610, z: 4.410120, gvar: 0.152291, disp: 0.805163, icc: 0.338106 },
  poissonNoOffset: { est: 0.3613538, se: 0.0737509 },
  overdispersedDisp: 4.730376,
  linear: { est: 1.6681970, se: 0.4049129 },
  logistic: { est: 0.2815418, se: 0.2633265 },
  clmm: { thr: [-0.649148, 0.269097], home: 0.524005, homeSe: 0.250033, logLik: -244.950427 },
  mblogit: { est: [0.248461, -0.572519, -0.290134, 0.177206], se: [0.213639, 0.266638, 0.295510, 0.349008] },
};

/** The same R through `app.webr.run`, 2026-12-27 — lme4 1.1-37, ordinal 2023.12-4.1, mclogit 0.9.6. */
const WEBR = {
  poisson: {
    est: 0.32462910594014416, se: 0.07329245155932708, z: 4.429229736944614,
    gvar: 0.1522852202418855, disp: 0.8051601289193935, icc: 0.3380980779658264,
  },
  poissonNoOffset: { est: 0.36135037661587305, se: 0.07343053207715487 },
  linear: { est: 1.6681969665030896, se: 0.4049129416808926 },
  logistic: { est: 0.281541810490767, se: 0.26332283964182207 },
  clmm: {
    thr: [-0.6491477633124447, 0.2690971661579287],
    home: 0.5240053186092117, homeSe: 0.25003326017350863, logLik: -244.95042740181134,
  },
  mblogit: {
    est: [0.24846146144853876, -0.5725187064164909, -0.2901342457814108, 0.1772055511828498],
    se: [0.21363864440037186, 0.2666383467074267, 0.2955095526900619, 0.3490084016204494],
  },
};

const rel = (a, b) => Math.abs(a - b) / Math.max(1e-12, Math.abs(b));
const at = (x, d) => Number(x.toFixed(d));

// =============================================================================
// The two that match exactly
// =============================================================================

test('ordinal clmm matches desktop R exactly', () => {
  assert.equal(at(WEBR.clmm.home, 6), DESKTOP.clmm.home);
  assert.equal(at(WEBR.clmm.homeSe, 6), DESKTOP.clmm.homeSe);
  assert.equal(at(WEBR.clmm.logLik, 6), DESKTOP.clmm.logLik);
  WEBR.clmm.thr.forEach((t, i) => assert.equal(at(t, 6), DESKTOP.clmm.thr[i], `threshold ${i}`));
});

test('multinomial mblogit matches desktop R exactly', () => {
  WEBR.mblogit.est.forEach((e, i) => assert.equal(at(e, 6), DESKTOP.mblogit.est[i], `est ${i}`));
  WEBR.mblogit.se.forEach((e, i) => assert.equal(at(e, 6), DESKTOP.mblogit.se[i], `se ${i}`));
});

test('the linear mixed model is exact too — so the gap below is lme4 and not WebR', () => {
  // Pinned because it is the control for the Poisson finding. If lmer also drifted,
  // the explanation would be the platform; it does not, so the explanation is narrower.
  assert.equal(at(WEBR.linear.est, 7), DESKTOP.linear.est);
  assert.equal(at(WEBR.linear.se, 7), DESKTOP.linear.se);
});

// =============================================================================
// The one that does not, measured
// =============================================================================

test('Poisson glmer AGREES on the estimate and DIFFERS on the standard error', () => {
  // Estimates and the variance component: the two fits are fitting the same thing.
  assert.equal(at(WEBR.poisson.est, 6), DESKTOP.poisson.est);
  assert.ok(rel(WEBR.poisson.gvar, DESKTOP.poisson.gvar) < 1e-4, 'variance component agrees');
  assert.ok(rel(WEBR.poisson.disp, DESKTOP.poisson.disp) < 1e-5, 'dispersion agrees');
  assert.ok(rel(WEBR.poisson.icc, DESKTOP.poisson.icc) < 1e-4, 'ICC agrees');

  // The standard error does not, and it is visible at the precision CrossTab prints.
  const drift = rel(WEBR.poisson.se, DESKTOP.poisson.se);
  assert.ok(drift > 1e-3, `the gap is real, not rounding: ${drift}`);
  assert.ok(drift < 1e-2, `and bounded at well under 1%: ${drift}`);
  assert.notEqual(at(WEBR.poisson.se, 3), at(DESKTOP.poisson.se, 3), 'it moves the third decimal');
  assert.notEqual(at(WEBR.poisson.z, 2), at(DESKTOP.poisson.z, 2), 'and the second decimal of z');
});

test('the Poisson gap is NOT caused by the offset', () => {
  // Checked because the offset was the obvious suspect and is the thing this plugin
  // added. Without one the gap is the same size, so it belongs to the family.
  const withOffset = rel(WEBR.poisson.se, DESKTOP.poisson.se);
  const without = rel(WEBR.poissonNoOffset.se, DESKTOP.poissonNoOffset.se);
  assert.ok(Math.abs(withOffset - without) < 5e-4,
    `offset and no-offset drift should be the same size: ${withOffset} vs ${without}`);
});

test('binomial glmer is two orders of magnitude closer than Poisson', () => {
  // The shipped logistic mixed model has the same version gap and barely moves, which
  // is what makes "it is the Poisson family" a measurement rather than a guess.
  const bin = rel(WEBR.logistic.se, DESKTOP.logistic.se);
  const poi = rel(WEBR.poisson.se, DESKTOP.poisson.se);
  assert.ok(bin < 1e-4, `binomial drift ${bin} is negligible`);
  assert.ok(poi / bin > 100, `Poisson drifts ${(poi / bin).toFixed(0)}x more`);
  assert.equal(at(WEBR.logistic.se, 3), at(DESKTOP.logistic.se, 3), 'binomial agrees at 3dp');
});

// =============================================================================
// The overdispersion check, which is the point of #229
// =============================================================================

test('NEGATIVE CONTROL: dispersion separates a good fit from an overdispersed one', () => {
  // A checker that never fires is not a checker. The same Poisson model on
  // well-specified data gives 0.81; on negative-binomial data it gives 4.73.
  assert.ok(DESKTOP.poisson.disp < 1.5, 'the well-specified fit must NOT warn');
  assert.ok(DESKTOP.overdispersedDisp > 1.5, 'the overdispersed one must');
  assert.ok(DESKTOP.overdispersedDisp / DESKTOP.poisson.disp > 5, 'and not marginally');
});

// =============================================================================
// The wrappers ask for the right things
// =============================================================================

test('the count model uses Poisson ICC, not the logistic constant', () => {
  // pi^2/3 is the latent variance for a logistic link and is wrong for a log link,
  // where it is log(1 + 1/lambda). Both look equally plausible in a table, which is
  // why this is pinned rather than trusted.
  const fn = /export async function count[\s\S]*?\n}/.exec(MULTILEVEL)[0];
  assert.match(fn, /log\(1 \+ 1 \/ lam\)/, 'the Poisson distribution-specific variance');
  assert.ok(!/pi\^2\) \/ 3/.test(fn), 'and not the logistic one');
});

test('the count model offers an exposure offset and says what it is for', () => {
  const fn = /export async function count[\s\S]*?\n}/.exec(MULTILEVEL)[0];
  assert.match(fn, /offset\(log\(\.off\)\)/, 'a log offset, which is what makes it a rate');
  // Matched loosely on purpose: the sentence is split across concatenated string
  // literals, so anchoring on the whole phrase would be testing where the line wraps.
  assert.match(fn, /ninety minutes/i, 'and explains the consequence of omitting it');
});

test('counts are validated as counts before the fit', () => {
  const fn = /export async function count[\s\S]*?\n}/.exec(MULTILEVEL)[0];
  assert.match(fn, /d\$\.y < 0 \| d\$\.y != round\(d\$\.y\)/, 'negative or fractional is refused');
  assert.match(fn, /\.off <= 0/, 'and a non-positive exposure, which log would send to -Inf');
});

test('both count families are reachable, and Poisson is the default', () => {
  // Read from source rather than importing, so this file needs no sandbox globals.
  assert.match(MULTILEVEL, /value: 'poisson'/);
  assert.match(MULTILEVEL, /value: 'nb'/);
  assert.match(MULTILEVEL, /glmer\.nb\(/, 'negative binomial is a real fit, not a relabel');
});

test('the mixed ordinal and multinomial models call the real packages', () => {
  assert.match(ORDINAL, /ordinal::clmm\(/);
  assert.match(ORDINAL, /mclogit::mblogit\(/);
  assert.match(ORDINAL, /random = ~ 1 \| \.g/, 'with a random intercept, which is the point');
  // mblogit 0.9.15 rejects `verbose`; it was passed and it threw. Kept out.
  assert.ok(!/verbose = FALSE/.test(ORDINAL), 'mblogit has no verbose argument');
});

test('the ordinal mixed model declines a two-category outcome', () => {
  // With two levels it IS a logistic mixed model, and silently fitting something
  // adjacent would be worse than refusing.
  assert.match(ORDINAL, /k < 3/);
  assert.match(ORDINAL, /Logistic mixed model/);
});
