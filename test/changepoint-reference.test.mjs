/**
 * @file changepoint-reference.test.mjs
 * #220 — `builtin-changepoint` against desktop R, and against itself.
 *
 * ## What was compared, and what came out
 *
 * The plugin WRAPS `segmented` and `strucchange`, so CLAUDE.md asks for exact
 * agreement with the real packages. The comparison ran the *same R code* on desktop R
 * 4.6.0 and in the app's WebR (`spike/validate-changepoint-R.R`, then the same listing
 * through `app.webr.run`), on the same 90-point fixture.
 *
 * **`segmented` agrees to every digit either side prints.** psi 38.466494, SE 1.537825,
 * slopes 0.016041 and 0.359270, R² 0.964371 — identical.
 *
 * **`strucchange` agrees on everything reported and differs in the last bits of the raw
 * doubles**: supF 279.158637 on desktop against 279.158628 in WebR, a relative
 * difference of 3e-8, and the second segment's intercept by 1e-6. The breakpoint index
 * (35), its confidence interval ([34, 36]) and all six BIC values are identical.
 *
 * The cause is not a mystery and not the wrapper — the wrapper was not in the loop, the
 * same source ran on both sides. `segmented` is **pure R**; `strucchange` **ships
 * compiled C** (there is a `libs/` directory in the desktop install and none in
 * segmented's). Emscripten's libm and MSVC's do not round an accumulation loop
 * identically, and 3e-8 is what that looks like. CrossTab prints supF to three
 * decimals, where the two are the same number.
 *
 * ## The fixture, and why it is shaped like this
 *
 * 90 points, one per minute, with the slope changing from 0.05 to 0.35 at x = 40 and
 * fixed-seed noise. It is a match's event rate, because that is what this was built
 * for. It also makes the method choice demonstrable rather than assertable — see the
 * last test, which is the one worth reading.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { stripComments } = await import('../core/plugin-modules.js');
const { manifest, segmented, breaks } = await import('../plugins/builtin-changepoint/index.js');

/** Desktop R 4.6.0 — strucchange 1.6.0, segmented 2.3.0. From spike/validate-changepoint-R.R. */
const DESKTOP = {
  supF: 279.158637,
  supP: 0,
  breakIndex: 35,
  breakCI: [34, 36],
  bic: [431.2691, 314.6299, 320.7300, 330.2496, 338.3064, 354.6923],
  segSlopes: [0.028054, 0.360815],
  psi: 38.466494,
  psiSE: 1.537825,
  slopes: [0.016041, 0.359270],
  r2: 0.964371,
  // NEGATIVE CONTROL — the same noise with no break in it.
  nullSupF: 9.630094,
  nullSupP: 0.112349,
  nullBreaks: 0,
  nullDaviesP: 0.235673,
};

/** The same R, run through `app.webr.run` in the browser on 2026-12-27. */
const WEBR = {
  supF: 279.1586279750612,
  supP: 0,
  breakIndex: 35,
  breakCI: [34, 36],
  bic: [431.26905316681854, 314.6298717678253, 320.7299553029896,
    330.249607570134, 338.306416419434, 354.69232693506603],
  segSlopes: [0.02805369523809525, 0.36081470339105354],
  psi: 38.46649356211675,
  psiSE: 1.537825042949555,
  slopes: [0.016041, 0.35927],
  r2: 0.964370893242485,
  nullSupF: 9.630092038091831,
  nullSupP: 0.11234954970836483,
  nullBreaks: 0,
  nullDaviesP: 0.23567244481179728,
};

const rel = (a, b) => Math.abs(a - b) / Math.max(1e-12, Math.abs(b));

// =============================================================================
// WebR against desktop R
// =============================================================================

test('segmented is pure R and matches desktop EXACTLY at display precision', () => {
  // Pure R means the same arithmetic on both platforms. Anything but equality at six
  // decimals here would be a real difference, not a rounding one.
  assert.equal(Number(WEBR.psi.toFixed(6)), DESKTOP.psi);
  assert.equal(Number(WEBR.psiSE.toFixed(6)), DESKTOP.psiSE);
  assert.equal(Number(WEBR.slopes[0].toFixed(6)), DESKTOP.slopes[0]);
  assert.equal(Number(WEBR.slopes[1].toFixed(6)), DESKTOP.slopes[1]);
  assert.equal(Number(WEBR.r2.toFixed(6)), DESKTOP.r2);
});

test('strucchange differs only in the last bits, and not in anything reported', () => {
  // The integer-valued answers — which break, and the interval around it — must be
  // identical, because those are decisions and not measurements. A one-index drift
  // would be a different finding, not a different rounding.
  assert.equal(WEBR.breakIndex, DESKTOP.breakIndex);
  assert.deepEqual(WEBR.breakCI, DESKTOP.breakCI);
  assert.equal(WEBR.nullBreaks, DESKTOP.nullBreaks);
  // BIC to four decimals, which is more than is ever shown.
  WEBR.bic.forEach((b, i) => assert.equal(Number(b.toFixed(4)), DESKTOP.bic[i], `BIC[${i}]`));
  // The continuous statistics: 3e-8 relative, consistent with a different C compiler.
  assert.ok(rel(WEBR.supF, DESKTOP.supF) < 1e-7, `supF drift ${rel(WEBR.supF, DESKTOP.supF)}`);
  assert.ok(rel(WEBR.nullSupF, DESKTOP.nullSupF) < 1e-6);
  // And at the precision the plugin actually prints, they are the same number.
  assert.equal(WEBR.supF.toFixed(3), DESKTOP.supF.toFixed(3));
});

test('NEGATIVE CONTROL: the fixture pair gives DIFFERENT verdicts', () => {
  // Everything above is vacuous if both series look alike to the method. One has a
  // break and one does not, and the tests must separate them — on both platforms.
  for (const [name, R] of [['desktop', DESKTOP], ['webr', WEBR]]) {
    assert.ok(R.supP < 0.001, `${name}: the break fixture should be significant`);
    assert.ok(R.nullSupP > 0.05, `${name}: the straight line should NOT be`);
    assert.ok(R.nullDaviesP > 0.05, `${name}: Davies should not fire on a straight line`);
    assert.equal(R.nullBreaks, 0, `${name}: BIC should choose no breaks on a straight line`);
  }
});

// =============================================================================
// The method choice, demonstrated rather than asserted
// =============================================================================

test('Bai–Perron is CONFIDENTLY WRONG on a continuous kink — the reason for two methods', () => {
  // This is the finding that shapes the plugin's guidance, so it is pinned rather than
  // left in prose. The fixture bends at exactly 40 and never jumps.
  const TRUE_BREAK = 40;

  // Segmented, which models a bend, contains the truth.
  const lo = DESKTOP.psi - 1.96 * DESKTOP.psiSE;
  const hi = DESKTOP.psi + 1.96 * DESKTOP.psiSE;
  assert.ok(lo < TRUE_BREAK && TRUE_BREAK < hi,
    `segmented's interval [${lo.toFixed(1)}, ${hi.toFixed(1)}] should contain ${TRUE_BREAK}`);

  // Bai–Perron, which models a step, does not — and is NARROW about it. Both halves
  // matter: wrong would be tolerable, wrong and precise is what misleads.
  assert.ok(DESKTOP.breakCI[1] < TRUE_BREAK,
    `Bai-Perron's interval [${DESKTOP.breakCI.join(', ')}] should EXCLUDE ${TRUE_BREAK}`);
  assert.ok(DESKTOP.breakCI[1] - DESKTOP.breakCI[0] <= 2, 'and be narrow enough to be believed');
});

// =============================================================================
// The wrapper asks the real packages for the real things
// =============================================================================

const SRC = stripComments(readFileSync('plugins/builtin-changepoint/index.js', 'utf8'));

test('the test for whether a break exists is computed, not skipped', () => {
  // A location without a test is the failure mode this whole plugin is arranged
  // against, and it would be an easy thing to quietly drop. Comment-stripped, so the
  // paragraphs explaining why these matter cannot be what satisfies the check.
  assert.match(SRC, /davies\.test\(/, "Davies' test for the segmented path");
  assert.match(SRC, /sctest\([^)]*type\s*=\s*"supF"/, 'supF for the breakpoints path');
  assert.match(SRC, /Fstats\(/, 'supF needs the F statistic process');
});

test('both analyses report the test BEFORE the location', () => {
  // Order is the argument. A reader who meets a breakpoint with a tight interval first
  // has already believed it by the time the caveat arrives.
  const pairs = [
    // The segmented caption varies with the family (slope vs rate), so match the stem.
    ['Is there a change in ', 'Where the slope changes'],
    ['Is there a structural break at all', 'Where the breaks are'],
  ];
  for (const [testCaption, locCaption] of pairs) {
    const testIdx = SRC.indexOf(testCaption);
    assert.ok(testIdx > 0, `${testCaption} caption exists`);
    const locIdx = SRC.indexOf(locCaption);
    assert.ok(locIdx > testIdx, `${testCaption}: the test table must be appended before the locations`);
  }
});

test('the autocorrelation warning exists and names the cumulative-total cause', () => {
  // The single commonest way to misuse this is to feed it a running total. The warning
  // has to say what to do, not just that something is wrong.
  assert.match(SRC, /Durbin-Watson/);
  assert.match(SRC, /cumulative total/i);
  assert.match(SRC, /rate per interval|count or the rate/i, 'it must name the fix');
});

test('both menu items declare the packages they load', () => {
  assert.deepEqual([...manifest.rPackages].sort(), ['segmented', 'strucchange']);
  assert.equal(typeof segmented, 'function');
  assert.equal(typeof breaks, 'function');
  const runs = manifest.menu.map((m) => m.run).sort();
  assert.deepEqual(runs, ['breaks', 'segmented']);
});

test('x is optional on both, because a series in row order needs no index', () => {
  for (const item of manifest.menu) {
    const x = item.inputs.find((i) => i.name === 'x');
    assert.ok(x, `${item.run} offers an x`);
    assert.equal(x.optional, true, `${item.run}: x must be optional`);
    const y = item.inputs.find((i) => i.name === 'y');
    assert.ok(!y.optional, `${item.run}: y is required`);
  }
});

test('a non-significant Davies result carries its own warning', () => {
  // Found by running the negative control through the real plugin: on a straight line
  // it printed a change at minute 11.5 with an interval of [-1.8, 24.8] and said
  // nothing, while Davies sat at .236 in a table above it. The Bai-Perron path already
  // warned in the same situation; this one did not, and a location with an interval is
  // persuasive enough on its own that the asymmetry mattered.
  assert.match(SRC, /no evidence that the slope changes at all/);
  assert.match(SRC, /daviesP > 0\.05/, 'and it is gated on the test, not on a guess');
  // The Bai-Perron half, so the pair cannot drift apart again.
  assert.match(SRC, /no evidence of a break/);
  assert.match(SRC, /supP > 0\.05/);
});

test('R embedded in a template literal carries no backslash escapes', () => {
  // The recurring trap in CLAUDE.md, and it bit here: sub("\.$", ...) written in the
  // source arrives at R as sub(".$", ...) because JS eats the escape first, which
  // strips the last character of every column name and matches the wrong one. It is
  // invisible — the file parses, the R parses, and the answer is quietly wrong.
  //
  // The rule this enforces is "write R that needs no backslashes", which is always
  // possible: substring() instead of a regex, fixed = TRUE instead of an escape.
  const BACKSLASH = String.fromCharCode(92); // spelled this way so the guard cannot be
  // defeated by the very escaping it exists to catch — written as a literal, it broke
  // its own file on the first attempt.
  const raw = readFileSync('plugins/builtin-changepoint/index.js', 'utf8');
  const blocks = raw.match(/const rCode = `[\s\S]*?`;/g) || [];
  assert.ok(blocks.length >= 2, 'both analyses build R');
  blocks.forEach((b, i) => {
    // R comments stripped first. CLAUDE.md's rule, earned again right here: the only
    // thing tripping this guard was the R comment INSIDE the block explaining the trap,
    // which quotes the broken escape in order to warn about it. A guard that its own
    // documentation fails is a guard that gets deleted.
    const code = b.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.ok(!code.includes(BACKSLASH), `R block ${i} has a backslash; JS eats it before R sees it`);
    // A stray backtick would end the literal early — the other half of the same trap.
    assert.equal((b.match(/`/g) || []).length, 2, `R block ${i} has an unbalanced backtick`);
  });
});

test('a Poisson fit is reported in Poisson units, not relabelled OLS', () => {
  // Two quiet lies would fit in one table here: a log-link coefficient printed as a
  // "slope", and deviance-explained printed as R². A reader comparing either against a
  // Gaussian run would be misled, and nothing on screen would say so.
  assert.match(SRC, /Deviance explained/, 'not R² for a glm');
  assert.match(SRC, /Rate trend, per unit/, 'the slope column is relabelled');
  assert.match(SRC, /Math\.exp\(sl\)/, 'and exponentiated into a rate multiplier');
  assert.match(SRC, /glm\(y ~ x, family = poisson\(\)\)/, 'a real Poisson glm');
  // Overdispersion is the assumption that actually fails, in the flattering direction.
  assert.match(SRC, /overdispersed/i);
  assert.match(SRC, /deviance \/ df|deviance\/df/i);
});

test('counts are validated as counts before a Poisson fit is attempted', () => {
  // Negative or fractional "counts" mean the series is already a rate — dividing by
  // exposure and then calling it Poisson is the commonest way to get this wrong.
  assert.match(SRC, /a count cannot be negative or fractional/);
});

test('the family input exists and defaults to the safe choice', () => {
  const item = manifest.menu.find((m) => m.run === 'segmented');
  const fam = item.inputs.find((i) => i.name === 'family');
  assert.ok(fam, 'the segmented analysis offers a family');
  assert.equal(fam.default, 'gaussian', 'a measurement is the default; Poisson is opt-in');
  assert.deepEqual(fam.options.map((o) => o.value), ['gaussian', 'poisson']);
});
