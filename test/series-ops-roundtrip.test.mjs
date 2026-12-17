/**
 * @file test/series-ops-roundtrip.test.mjs
 * Lag / lead / difference / trend — the recipe, the script round trip, and the exports.
 *
 * The chain under test is recipe → CrossTab script text → recipe → SQL, plus recipe →
 * Stata / SPSS / R. Before this existed a window function reached `script-export` as raw
 * SQL, hit `bail()` on `OVER`, and degraded to a comment — so a `.do` file exported from a
 * project with a lagged variable quietly did not contain the lag.
 *
 * The case that matters throughout is **panel data**. Every assertion about
 * `partitionBy` is an assertion about not reading one unit's last value as the next
 * unit's first, which is a wrong number with no error attached.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seriesExpr, seriesWord, seriesFromWord, SERIES_KINDS } from '../core/series-ops.js';
import { parse, serialize } from '../core/crosstab-syntax.js';
import { scriptToStata, scriptToSpss, scriptToR } from '../core/script-export.js';

const LAG = { kind: 'lag', source: 'gdp', orderBy: 'year', partitionBy: null, direction: 'lag', mode: 'abs', periods: 1 };
const PANEL_LAG = { ...LAG, partitionBy: 'country' };
const GROWTH = { kind: 'diff', source: 'gdp', orderBy: 'year', partitionBy: 'country', direction: 'lag', mode: 'pct', periods: 1 };
const TREND = { kind: 'trend', source: null, orderBy: 'year', partitionBy: 'country', direction: 'lag', mode: 'abs', periods: 1 };

// --- the SQL ------------------------------------------------------------------

test('a lag without a unit has no PARTITION BY, and with one has it', () => {
  assert.equal(seriesExpr(LAG), 'lag("gdp", 1) OVER (ORDER BY "year")');
  assert.equal(seriesExpr(PANEL_LAG), 'lag("gdp", 1) OVER (PARTITION BY "country" ORDER BY "year")');
});

test('a lead uses lead(), not a negative lag', () => {
  const e = seriesExpr({ ...LAG, direction: 'lead' });
  assert.match(e, /^lead\("gdp", 1\)/);
  assert.ok(!e.includes('-1'));
});

test('growth divides by the LAGGED value, not the current one', () => {
  // (x - x[-1]) / x[-1]. Dividing by x instead is the classic off-by-one here and
  // produces a plausible-looking number that is not a growth rate.
  const e = seriesExpr(GROWTH);
  assert.equal(e, '("gdp" - lag("gdp", 1) OVER (PARTITION BY "country" ORDER BY "year")) / lag("gdp", 1) OVER (PARTITION BY "country" ORDER BY "year")');
});

test('a trend needs no source variable', () => {
  assert.equal(seriesExpr(TREND), 'row_number() OVER (PARTITION BY "country" ORDER BY "year")');
});

test('a quoted name survives into the SQL', () => {
  const e = seriesExpr({ ...LAG, source: 'real gdp', orderBy: 'fiscal year' });
  assert.match(e, /lag\("real gdp", 1\) OVER \(ORDER BY "fiscal year"\)/);
});

test('periods is clamped to a sane integer', () => {
  for (const [given, want] of [[0, 1], [-3, 1], [2.4, 2], [undefined, 1], ['3', 3]]) {
    assert.match(seriesExpr({ ...LAG, periods: given }), new RegExp(`lag\\("gdp", ${want}\\)`), `periods=${given}`);
  }
});

// --- the word <-> shape mapping ------------------------------------------------

test('every script word maps back to a shape, and back to itself', () => {
  for (const w of SERIES_KINDS) {
    const shape = seriesFromWord(w);
    assert.ok(shape, `${w} has no shape`);
    assert.equal(seriesWord({ ...shape, kind: shape.kind }), w);
  }
  assert.equal(seriesFromWord('nonsense'), null);
});

// --- the script round trip ------------------------------------------------------

/**
 * Through the PUBLIC surface in both directions: `serialize` writes the op log out as
 * script text and `parse` reads text back into ops. Reaching for the private
 * `opToLines`/`parseLine` would test a seam the app never crosses.
 */
const emit = (series, name = 'v') => {
  const text = serialize([{ type: 'computeVar', name, varType: 'numeric', expr: seriesExpr(series), series }]);
  return text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
};
const roundTrip = (series, name = 'v') => {
  const line = emit(series, name);
  const back = parse(line).transforms?.[0] ?? parse(line).ops?.[0] ?? parse(line)[0];
  return { line, back };
};

test('a series op is written as its recipe and read back identically', () => {
  for (const s of [LAG, PANEL_LAG, GROWTH, TREND, { ...LAG, direction: 'lead', periods: 4 }]) {
    const { line, back } = roundTrip(s);
    assert.match(line, /^series /, line);
    assert.equal(back.type, 'computeVar');
    assert.equal(back.series.kind, s.kind, line);
    assert.equal(back.series.partitionBy, s.partitionBy, line);
    assert.equal(back.series.periods, s.periods, line);
    // The SQL is derived from the recipe at both ends, so it must come back the same.
    assert.equal(back.expr, seriesExpr(s), line);
  }
});

test('the written line reads like the recipe, not like SQL', () => {
  assert.equal(roundTrip(PANEL_LAG, 'gdp_lag1').line, 'series gdp_lag1 = lag(gdp, 1) by year within country');
  assert.equal(roundTrip(TREND, 't').line, 'series t = trend() by year within country');
  assert.equal(roundTrip(GROWTH, 'g').line, 'series g = growth(gdp, 1) by year within country');
});

test('a plain compute is still written as compute', () => {
  const text = serialize([{ type: 'computeVar', name: 'k', varType: 'numeric', expr: 'income / 1000' }]);
  assert.match(text, /^compute k = income \/ 1000$/m);
});

test('a malformed series line is refused with a usable message', () => {
  // `parse` COLLECTS errors rather than throwing — one bad line must not cost the rest
  // of the script — so the refusal shows up as an entry in `errors`, not an exception.
  for (const bad of ['series x = lag(gdp, 1)', 'series x = wobble(gdp, 1) by year']) {
    const out = parse(bad);
    assert.equal(out.transforms.length, 0, `${bad} should produce no op`);
    assert.equal(out.errors.length, 1, bad);
    assert.match(out.errors[0].message, /series:/, bad);
    // The message has to show the shape, not just say "invalid".
    assert.match(out.errors[0].message, /by TIME|needs a variable/, bad);
  }
});

test('a good series line parses with no errors at all', () => {
  const out = parse('series gdp_lag1 = lag(gdp, 2) by year within country');
  assert.deepEqual(out.errors, []);
  assert.equal(out.transforms.length, 1);
  assert.equal(out.transforms[0].series.periods, 2);
  assert.equal(out.transforms[0].series.partitionBy, 'country');
});

// --- the exports ----------------------------------------------------------------

const exported = (series, name = 'gdp_lag1') => {
  const line = emit(series, name);
  return {
    stata: scriptToStata(line).text,
    spss: scriptToSpss(line).text,
    r: scriptToR(line).text,
  };
};

test('Stata gets a time-series operator, and the tsset/xtset it needs first', () => {
  const plain = exported(LAG);
  assert.match(plain.stata, /tsset year/);
  assert.match(plain.stata, /generate gdp_lag1 = L1\.gdp/);

  // A panel needs xtset, not tsset: L. without a panel declaration lags across units.
  const panel = exported(PANEL_LAG);
  assert.match(panel.stata, /xtset country year/);
  assert.ok(!/\btsset\b/.test(panel.stata), 'a panel must not be tsset');
});

test('SPSS sorts first and blanks the unit boundary by hand', () => {
  const panel = exported(PANEL_LAG);
  assert.match(panel.spss, /SORT CASES BY country year\./);
  assert.match(panel.spss, /COMPUTE gdp_lag1 = LAG\(gdp, 1\)\./);
  // LAG() knows nothing about units, so the first row of each unit has to be cleared or
  // it holds the previous unit's last value.
  assert.match(panel.spss, /IF \(country <> LAG\(country, 1\)\) gdp_lag1 = \$SYSMIS\./);
});

test('SPSS refuses a lead rather than exporting a lag in its place', () => {
  const out = scriptToSpss(roundTrip({ ...LAG, direction: 'lead' }, 'f').line);
  // Untranslatable statements become comments; the point is that it does NOT silently
  // emit LAG() for something the user asked to look forwards.
  assert.ok(!/COMPUTE f = LAG/.test(out.text), 'a lead must not become a lag');
  assert.match(out.text, /LEAD/i);
});

test('R shifts explicitly and sorts first, per unit when there is one', () => {
  const plain = exported(LAG);
  // stats::lag() does NOT shift a vector — it changes a ts attribute. An export that
  // used it would run, produce the original column, and be wrong.
  assert.ok(!/stats::lag|[^a-z]lag\(/.test(plain.r), `R export must not use lag(): ${plain.r}`);
  assert.match(plain.r, /order\(year\)/);
  assert.match(plain.r, /rep\(NA, 1\), head\(/);

  const panel = exported(PANEL_LAG);
  assert.match(panel.r, /order\(country, year\)/);
  assert.match(panel.r, /ave\(d\$gdp, d\$country/);
});

test('a trend exports as a per-unit counter in all three', () => {
  const out = exported(TREND, 't');
  assert.match(out.stata, /by country: generate t = _n/);
  assert.match(out.r, /ave\(seq_len\(nrow\(d\)\), d\$country/);
  // SPSS has no by-group counter, so it is built with a running LAG.
  assert.match(out.spss, /COMPUTE t = LAG\(t\) \+ 1\./);
});

test('a growth rate divides by the lag in every dialect', () => {
  const out = exported(GROWTH, 'g');
  assert.match(out.stata, /\(gdp - L1\.gdp\) \/ L1\.gdp/);
  assert.match(out.spss, /\(gdp - LAG\(gdp, 1\)\) \/ LAG\(gdp, 1\)/);
  assert.match(out.r, /\(d\$gdp - d\$\.prev\) \/ d\$\.prev/);
});

test('nothing in any export is a skipped statement', () => {
  for (const s of [LAG, PANEL_LAG, GROWTH, TREND]) {
    const line = emit(s);
    for (const [dialect, fn] of [['stata', scriptToStata], ['r', scriptToR]]) {
      const out = fn(line);
      assert.equal(out.stats.skipped, 0, `${dialect} skipped ${JSON.stringify(s)}`);
      assert.equal(out.stats.translated, 1, `${dialect} did not translate ${JSON.stringify(s)}`);
    }
  }
});
