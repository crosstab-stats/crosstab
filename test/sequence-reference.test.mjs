/**
 * @file sequence-reference.test.mjs
 * #226 / #227 — transitions and entropy, against closed form and against R.
 *
 * The tally and the entropies are hand-rolled in JavaScript (`markovchain` is not in
 * the WebR repo, and a cross-tabulation of consecutive pairs is a tally), so CLAUDE.md
 * asks for an authority and a negative control. Three authorities, in descending order
 * of how much they can drift:
 *
 *  1. **Closed form**, where one exists. A uniform distribution over k states has
 *     entropy exactly log2(k); a deterministic chain has conditional entropy exactly
 *     zero. These cannot drift and need no package at all.
 *  2. **base R** — `table()` for the tally, `chisq.test()` for the test. The plugin
 *     asks R for the chi-square rather than re-deriving it, so what is checked here is
 *     that the matrix handed over is the right matrix.
 *  3. **the `entropy` package**, for Shannon on an arbitrary distribution.
 *
 * All from `spike/validate-sequence-R.R`, run on desktop R 4.6.0.
 *
 * ## The failure this is really guarding
 *
 * Not the arithmetic — entropy is four lines. It is `pairsFrom`, where a transition
 * that spans two matches looks exactly like a real one. The fixture has three chains
 * precisely so that crossing them is detectable: 147 within-chain pairs against 149 if
 * the boundaries are ignored, and a chi-square that measurably moves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { pairsFrom, shannon, manifest } = await import('../plugins/builtin-sequence/index.js');

/** Desktop R 4.6.0, from spike/validate-sequence-R.R. */
const R = {
  closed: { u4: 2.0, u3: 1.5849625007, one: 0, half: 1.0, ninety: 0.4689955936 },
  pairs: 147,
  states: ['carry', 'pass', 'shot'],
  counts: [[9, 18, 29], [42, 2, 6], [4, 32, 5]],
  chisq: 99.466272,
  chisqDf: 4,
  minExp: 11.156463,
  hMarginal: 1.5724767444,
  hMax: 1.5849625007,
  hCond: 1.0816200420,
  reduction: 0.4908567023,
  stationary: [0.3800703441, 0.3481857226, 0.2717439333],
  // Ignoring chain boundaries: more pairs, different chi-square.
  pairsIgnoringBoundaries: 149,
  chisqIgnoringBoundaries: 99.076677,
  // Negative controls.
  deterministicHCond: 0,
  independentReduction: 0.001002,
};

/** The same fixture the R script wrote. */
function fixture() {
  const csv = readFileSync('spike/sequence-fixture.csv', 'utf8').replace(/\r/g, '').trim();
  const lines = csv.split('\n').slice(1);
  const chains = []; const states = [];
  for (const l of lines) {
    const [c, e] = l.split(',').map((x) => x.replace(/"/g, '').trim());
    chains.push(c); states.push(e);
  }
  return { states, chains, order: null };
}

const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;

/** Conditional entropy, the way the plugin computes it — weighted mean of row entropies. */
function conditional(pairs, states) {
  const idx = new Map(states.map((s, i) => [s, i]));
  const k = states.length;
  const m = Array.from({ length: k }, () => new Array(k).fill(0));
  for (const [a, b] of pairs) m[idx.get(a)][idx.get(b)] += 1;
  const tot = pairs.length;
  let h = 0;
  for (let i = 0; i < k; i++) {
    const rs = m[i].reduce((x, y) => x + y, 0);
    if (rs > 0) h += (rs / tot) * shannon(m[i]);
  }
  return { h, m };
}

// =============================================================================
// 1. Closed form — the checks that cannot drift
// =============================================================================

test('Shannon entropy matches its closed form exactly', () => {
  assert.ok(near(shannon([5, 5, 5, 5]), R.closed.u4, 1e-12), 'uniform over 4 is exactly 2 bits');
  assert.ok(near(shannon([7, 7, 7]), R.closed.u3), 'uniform over 3 is log2(3)');
  assert.equal(shannon([9]), R.closed.one, 'one state is exactly zero, not -0 or NaN');
  assert.ok(near(shannon([3, 3]), R.closed.half, 1e-12), 'a coin is exactly 1 bit');
  assert.ok(near(shannon([90, 10]), R.closed.ninety), 'and an arbitrary split matches R');
});

test('empty and degenerate counts do not produce NaN', () => {
  // Zero counts are real: a state that exists in the coding scheme and never occurred
  // contributes nothing, and 0*log(0) has to be handled rather than propagated.
  assert.equal(shannon([]), 0);
  assert.equal(shannon([0, 0, 0]), 0);
  assert.ok(near(shannon([5, 0, 5]), 1.0, 1e-12), 'an unobserved state adds nothing');
  assert.ok(Number.isFinite(shannon([1, 0])));
});

// =============================================================================
// 2. The fixture, against base R and the entropy package
// =============================================================================

test('the transition tally matches base R table() exactly', () => {
  const fx = fixture();
  const { pairs, states } = pairsFrom(fx);
  assert.deepEqual(states, R.states, 'states, alphabetical, as R has them');
  assert.equal(pairs.length, R.pairs, 'within-chain pairs');
  const { m } = conditional(pairs, states);
  assert.deepEqual(m, R.counts, 'every cell of the transition matrix');
});

test('marginal and conditional entropy match R to ten decimals', () => {
  const fx = fixture();
  const { pairs, states } = pairsFrom(fx);
  const counts = states.map((s) => fx.states.filter((x) => x === s).length);
  assert.ok(near(shannon(counts), R.hMarginal), `H ${shannon(counts)} vs ${R.hMarginal}`);
  const { h } = conditional(pairs, states);
  assert.ok(near(h, R.hCond), `H(next|current) ${h} vs ${R.hCond}`);
  assert.ok(near(shannon(counts) - h, R.reduction), 'and the reduction between them');
  assert.ok(near(shannon(counts) / Math.log2(states.length), R.hMarginal / R.hMax), 'H/Hmax');
});

// =============================================================================
// 3. NEGATIVE CONTROLS
// =============================================================================

test('NEGATIVE CONTROL: a deterministic chain has EXACTLY zero conditional entropy', () => {
  // If the previous state always determines the next, there is nothing left to learn.
  // Any implementation that mixes up rows and columns, or weights wrongly, fails here.
  const det = [];
  for (let i = 0; i < 40; i++) det.push('a', 'b', 'c');
  const { pairs, states } = pairsFrom({ states: det, chains: null, order: null });
  const { h } = conditional(pairs, states);
  assert.equal(h, R.deterministicHCond, 'exactly zero, not approximately');
  // …while the marginal entropy is a full log2(3), so the two are genuinely different
  // quantities and the test is not passing because both are zero.
  assert.ok(near(shannon([40, 40, 40]), R.closed.u3), 'the marginal is NOT zero');
});

test('NEGATIVE CONTROL: independent draws reduce entropy by ~nothing', () => {
  // The other end. Knowing the last event of an independent sequence tells you
  // nothing, so H(next|current) must come back essentially equal to H.
  let seed = 5;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const ind = Array.from({ length: 4000 }, () => 'abc'[Math.floor(rnd() * 3)]);
  const { pairs, states } = pairsFrom({ states: ind, chains: null, order: null });
  const counts = states.map((s) => ind.filter((x) => x === s).length);
  const { h } = conditional(pairs, states);
  const reduction = shannon(counts) - h;
  assert.ok(reduction < 0.01, `independent draws should reduce by ~0, got ${reduction}`);
  // And the structured fixture must be far from this, or the measure separates nothing.
  assert.ok(R.reduction > 0.4, 'the structured fixture reduces by a lot more');
});

test('NEGATIVE CONTROL: chain boundaries change the answer, which is why they exist', () => {
  // The whole reason the chain variable is prominent. Same data, boundaries honoured
  // or ignored, different number of pairs and a different chi-square.
  const fx = fixture();
  const honoured = pairsFrom(fx);
  const ignored = pairsFrom({ ...fx, chains: null });
  assert.equal(honoured.pairs.length, R.pairs);
  assert.equal(ignored.pairs.length, R.pairsIgnoringBoundaries);
  assert.equal(ignored.pairs.length - honoured.pairs.length, 2, 'three chains, two crossings');
  assert.equal(honoured.crossings, 2, 'and they are counted, not silently dropped');
  assert.equal(honoured.chains, 3);
  // The fabricated transitions are not noise — they change the matrix.
  const a = conditional(honoured.pairs, honoured.states).m;
  const b = conditional(ignored.pairs, ignored.states).m;
  assert.notDeepEqual(a, b, 'the two matrices must differ, or the boundary is cosmetic');
});

test('ordering within a chain is respected when an order column is given', () => {
  // Rows arrive in whatever order the table holds. A sequence read out of order is a
  // different sequence, and nothing downstream could tell.
  const states = ['a', 'b', 'c'];
  const shuffled = { states: ['c', 'a', 'b'], chains: ['x', 'x', 'x'], order: [3, 1, 2] };
  const { pairs } = pairsFrom(shuffled);
  assert.deepEqual(pairs, [['a', 'b'], ['b', 'c']], 'sorted by the order column, not by row');
  const byRow = pairsFrom({ ...shuffled, order: null });
  assert.deepEqual(byRow.pairs, [['c', 'a'], ['a', 'b']], 'and by row when none is given');
  assert.ok(states.length === 3);
});

test('rows with a missing state are dropped, not treated as a state', () => {
  const { pairs, states } = pairsFrom({ states: ['a', '', 'b', null, 'c'], chains: null, order: null });
  assert.deepEqual(states, ['a', 'b', 'c'], 'blank is not a category');
  assert.deepEqual(pairs, [['a', 'b'], ['b', 'c']], 'and the gap closes rather than splitting the chain');
});

// =============================================================================
// 4. The plugin asks R for the test rather than re-deriving it
// =============================================================================

const SRC = readFileSync('plugins/builtin-sequence/index.js', 'utf8');

test('the chi-square comes from base R, and the plugin needs no packages', () => {
  assert.match(SRC, /stats::chisq\.test\(/, 'the authority computes the test');
  assert.deepEqual(manifest.rPackages, [], 'and nothing is installed to do it');
});

test('the boundary warning exists and says what goes wrong without one', () => {
  assert.match(SRC, /No \*\*chain\*\* variable was given/);
  assert.match(SRC, /invented/i);
  assert.match(SRC, /what ends a sequence/i, 'and why they are not random');
});

test('both menu items offer the chain variable prominently', () => {
  for (const item of manifest.menu) {
    const chain = item.inputs.find((i) => i.name === 'chain');
    assert.ok(chain, `${item.run} offers a chain input`);
    assert.match(chain.hint, /separates one sequence|conditional entropy/i);
    // Second input, right after the state — not buried at the bottom with the plots.
    assert.equal(item.inputs.indexOf(chain), 1, `${item.run}: chain is the second input`);
  }
});
