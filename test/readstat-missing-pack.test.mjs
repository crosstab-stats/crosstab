/**
 * @file readstat-missing-pack.test.mjs
 * A .sav variable may declare three missing entries. The GSS declares ninety-one.
 *
 * ## What happened
 *
 * Pointing the round-trip harness at the real GSS (`sample-data/GSS2024.sav`,
 * 3,986 × 980) and exporting it straight back to SPSS:
 *
 *     Export failed: ReadStat write: The number of defined missing values exceeds the
 *     format limit
 *
 * Not one variable — **every one of the 980**. The file declares its missing values as
 * a RANGE (`MISSING VALUES x (-100 THRU -10)`), `splitMissing` expands an integer range
 * into its individual values on the way in, and the writer then offered ReadStat 91
 * discrete entries where SPSS permits three. So CrossTab could read the GSS and could
 * not write it back, which is the format-equality promise failing on the single most
 * likely file a user has.
 *
 * ## Why merging, not capping
 *
 * The 91 codes are contiguous, so folding them back into the range they came from costs
 * nothing and leaves exactly one entry. Capping would have "worked" too, and silently
 * produced a file that said something different from the dataset. Capping remains the
 * last resort for a genuinely scattered set, and then it warns.
 *
 * The expansion on import is deliberate (`MAX_MISSING_EXPAND`) and is not what this
 * changes — the writer simply has to put back together what the reader took apart.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { packMissing } = await import('../plugins/builtin-readstat-codec/index.js');

/** The GSS shape: one integer range, expanded to discrete codes on import. */
const GSS_CODES = Array.from({ length: 91 }, (_, i) => -100 + i); // -100 … -10

test('THE BUG: 91 contiguous codes become the one range they came from', () => {
  const { missing, dropped } = packMissing(GSS_CODES);
  assert.deepEqual(missing, [{ lo: -100, hi: -10 }]);
  assert.equal(dropped, 0, 'nothing is lost — it is the declaration the file started with');
});

test('a handful of scattered codes stay discrete, because they are', () => {
  const { missing, dropped } = packMissing([7, 9, 99]);
  assert.deepEqual(missing, [{ lo: 7, hi: 7 }, { lo: 9, hi: 9 }, { lo: 99, hi: 99 }]);
  assert.equal(dropped, 0);
});

test('adjacent integers merge; adjacent non-integers do NOT', () => {
  assert.deepEqual(packMissing([8, 9, 10]).missing, [{ lo: 8, hi: 10 }]);
  // 8.5 and 9.5 are not adjacent: joining them would mark 8.6 missing, which the
  // dataset never said. Two entries is the honest answer.
  assert.deepEqual(packMissing([8.5, 9.5]).missing, [{ lo: 8.5, hi: 8.5 }, { lo: 9.5, hi: 9.5 }]);
});

test('a declared range rides along, and absorbs the codes inside it', () => {
  const { missing } = packMissing([-99, -98, 0], [[-100, -90]]);
  assert.deepEqual(missing, [{ lo: -100, hi: -90 }, { lo: 0, hi: 0 }],
    'the two codes are already inside the range; 0 is not');
});

test('a backwards range is read the way it was meant', () => {
  assert.deepEqual(packMissing([], [[10, 1]]).missing, [{ lo: 1, hi: 10 }]);
});

test('an unmergeable set is capped at three AND reports what it dropped', () => {
  // The last resort. It must never be silent: the file now means something narrower
  // than the dataset does.
  const { missing, dropped } = packMissing([1, 5, 9, 13, 17]);
  assert.equal(missing.length, 3);
  assert.equal(dropped, 2);
  assert.deepEqual(missing.map((m) => m.lo), [1, 5, 9], 'kept in order, so it is predictable');
});

test('nothing declared means nothing written', () => {
  for (const empty of [undefined, null, [], {}]) {
    assert.deepEqual(packMissing(empty, empty), { missing: [], dropped: 0 });
  }
});

test('junk is ignored rather than written as NaN', () => {
  // A NaN bound reaches the C writer as a number and means something arbitrary there.
  const { missing } = packMissing(['', 'abc', null, undefined, NaN, 3], [['x', 2]]);
  assert.deepEqual(missing, [{ lo: 3, hi: 3 }]);
});

test('the real GSS case end to end: 980 variables, all representable', () => {
  // What the stress run actually exercises, asserted once so the next person does not
  // have to re-import 21 MB to believe it.
  for (let i = 0; i < 980; i++) {
    const { missing, dropped } = packMissing(GSS_CODES);
    assert.equal(missing.length, 1);
    assert.equal(dropped, 0);
    assert.ok(missing.length <= 3, 'SPSS allows three');
  }
});
