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
 * standard error and the log-likelihood, to all printed digits.
 *
 * **`lme4` Poisson does not**: SE 0.0733 here against 0.0736 on desktop, 0.43%, which
 * moves the third decimal of the SE and the second of z.
 *
 * ## What causes it — measured, after a first explanation that was wrong
 *
 * The first version of this file blamed a major version gap, "WebR pins lme4 1.1-37
 * against desktop 2.1.0". That was read off the wrong contrib path (R 4.4 rather than
 * 4.6) and never checked, because the browser redacts a dotted version string as a
 * suspected token. **WebR runs R 4.6.0 with lme4 2.0-6** — the same R, one minor
 * version behind.
 *
 * Installing lme4 2.0-6 from a dated Posit binary snapshot settles it. On the same
 * machine, same R, same data:
 *
 * | | est | se | z |
 * |---|---|---|---|
 * | desktop lme4 2.0-6 | 0.324629105940 | 0.073292451559 | 4.429229737 |
 * | **WebR lme4 2.0-6** | **0.324629105940** | **0.073292451559** | **4.429229737** |
 * | desktop lme4 2.1.0 | 0.324629230257 | 0.073610062612 | 4.410120284 |
 *
 * **WebR and desktop are identical to twelve digits at the same version.** There is no
 * platform difference: emscripten and MSVC agree bit for bit. The whole gap is lme4
 * 2.0-6 → 2.1.0, which converges to a slightly different point (theta 0.3902374 against
 * 0.3902448, logLik differing at the fifth decimal) and changed the standard error by
 * 0.43% — disproportionately more than the fit moved, so the variance-covariance
 * computation changed too.
 *
 * It will disappear when the WebR repo ships lme4 2.1.0. Until then a user comparing
 * against a current desktop R sees the third decimal move, and that is the reason.
 *
 * ## The general rule this establishes
 *
 * Checked across five packages, WebR against desktop on R 4.6.0:
 *
 *  - **Same version, pure R** (`ordinal`, `mclogit`) — exact.
 *  - **Same version, compiled C** (`strucchange` 1.6-0 both sides) — agrees to ~1e-8,
 *    which is float noise from two compilers and is invisible at display precision.
 *  - **Different version** (`lme4`, `segmented`) — whatever the authors changed.
 *    `segmented` 2.2-2 against 2.3.0 happens to change nothing observable; lme4
 *    2.0-6 against 2.1.0 changes a standard error by 0.43%.
 *
 * So the platform is not a source of error worth worrying about. The package version
 * is, and it is worth checking before diagnosing anything as a CrossTab bug.
 *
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

/** The same R through `app.webr.run`, 2026-12-27 — R 4.6.0, lme4 2.0-6, ordinal 2026.7.26, mclogit 0.9.15. */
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
  // Confirmed directly since: at lme4 2.0-6 on both sides, even Poisson is identical.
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

/**
 * lme4 2.0-6 on DESKTOP — installed from the Posit snapshot of 2026-10-15, which is the
 * version WebR ships. Same machine, same R 4.6.0, same fixture as everything above.
 */
const DESKTOP_SAME_VERSION = { est: 0.324629105940, se: 0.073292451559, z: 4.429229737 };

test('at the SAME lme4 version, WebR and desktop are identical', () => {
  // The test that replaced a guess. The gap is not the platform — emscripten and MSVC
  // agree to twelve digits — it is lme4 2.0-6 against 2.1.0, and it will go away when
  // the WebR repo ships 2.1.0.
  assert.equal(at(WEBR.poisson.est, 12), DESKTOP_SAME_VERSION.est);
  assert.equal(at(WEBR.poisson.se, 12), DESKTOP_SAME_VERSION.se);
  assert.equal(at(WEBR.poisson.z, 9), DESKTOP_SAME_VERSION.z);

  // NEGATIVE CONTROL: the two DESKTOP versions of lme4 differ from each other by the
  // same amount WebR appeared to differ from desktop. Without this the equality above
  // could just mean the fixture is insensitive.
  assert.notEqual(at(DESKTOP_SAME_VERSION.se, 3), at(DESKTOP.poisson.se, 3),
    'lme4 2.0-6 and 2.1.0 really do disagree at display precision');
  assert.ok(rel(DESKTOP_SAME_VERSION.se, DESKTOP.poisson.se) > 1e-3,
    'and by the same ~0.4% the cross-platform comparison showed');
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
  // Same version gap, far smaller effect — so lme4 2.1.0 changed something specific to
  // the Poisson family rather than to GLMM standard errors in general.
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
