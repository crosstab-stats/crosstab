/**
 * @file sequence-pattern.test.mjs
 * #237 — the timed-pattern language and its matcher.
 *
 * This is the file that has to be right. The matcher silently returns "no match" when
 * it is wrong, and a count of zero looks exactly like a true absence — there is no
 * error, no warning, and nothing downstream can tell the difference. Everything here
 * is a case where a plausible implementation gives a different answer from the correct
 * one.
 *
 * The worked example throughout is the one that prompted the feature, kept in the
 * original vocabulary so the test and the request can be compared:
 * *opposition pass string (2–5), a duel from player A–F, a shot within 8 seconds.*
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { parsePattern, matchPattern, spanCoverage } = await import('../plugins/builtin-sequence/pattern.js');

/** Build a column-wise event log from compact rows. */
function log(rows) {
  const data = { event: [], chain: [], time: [], attrs: { team: [], player: [] } };
  for (const [event, t, team, player, chain = 'm1'] of rows) {
    data.event.push(event);
    data.time.push(t);
    data.chain.push(chain);
    data.attrs.team.push(team);
    data.attrs.player.push(player);
  }
  return data;
}

const run = (src, data) => matchPattern(parsePattern(src), data);

// =============================================================================
// Parsing
// =============================================================================

test('the coach’s pattern parses into the parts he described', () => {
  const p = parsePattern('pass[team=opp]{2,5} > duel@[player in A,B,C,D,E,F] >> (shot|corner) within 8s');
  assert.equal(p.terms.length, 3);
  assert.deepEqual(p.terms[0].values, ['pass']);
  assert.equal(p.terms[0].min, 2);
  assert.equal(p.terms[0].max, 5);
  assert.deepEqual(p.terms[0].preds, [{ col: 'team', op: '=', values: ['opp'] }]);
  assert.equal(p.anchor, 1, 'the duel is the opportunity');
  assert.deepEqual(p.terms[2].values, ['shot', 'corner'], 'alternation');
  assert.deepEqual(p.terms[2].time, { kind: 'within', secs: 8 });
  assert.equal(p.terms[2].op, '>>', 'the shot may come after other events');
  assert.deepEqual(p.columns, ['team', 'player'], 'the columns the pattern needs');
});

test('repetition spellings', () => {
  assert.deepEqual([parsePattern('a{3}').terms[0].min, parsePattern('a{3}').terms[0].max], [3, 3]);
  assert.equal(parsePattern('a{2,}').terms[0].max, Infinity);
  assert.throws(() => parsePattern('a{5,2}'), /maximum below its minimum/);
});

test('minutes are accepted and converted, because clinical logs are not in seconds', () => {
  assert.deepEqual(parsePattern('a > b within 4min').terms[1].time, { kind: 'within', secs: 240 });
});

test('syntax errors name the problem rather than failing to match', () => {
  // The failure mode this guards: a malformed pattern that parses to something ELSE
  // and quietly returns zero matches.
  for (const [src, re] of [
    ['', /empty/i],
    ['> a', /starts with/],
    ['a >', /ends with/],
    ['a > > b', /Two operators/],
    ['a@ > b@', /Only one term may carry/],
    ['a[team]', /Cannot read the test/],
  ]) assert.throws(() => parsePattern(src), re, src || '(empty)');
});

// =============================================================================
// Matching
// =============================================================================

test('the worked example matches, and reports the right span', () => {
  const data = log([
    ['pass', 0, 'opp', null], ['pass', 2, 'opp', null], ['pass', 4, 'opp', null],
    ['duel', 6, 'us', 'C'], ['clearance', 9, 'us', 'D'], ['shot', 11, 'opp', null],
  ]);
  const r = run('pass[team=opp]{2,5} > duel@[player in A,B,C,D,E,F] >> (shot|corner) within 8s', data);
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].span, 11, 'first pass to the shot');
  assert.equal(r.anchors, 1, 'one duel entered');
});

test('GREEDY REPETITION BACKTRACKS — seven passes then a duel still matches {2,5}', () => {
  // The bug a naive greedy matcher has: take five passes, find a sixth where the duel
  // should be, give up. It reports no match, which is indistinguishable from the
  // behaviour genuinely not happening.
  const rows = [];
  for (let i = 0; i < 7; i += 1) rows.push(['pass', i, 'opp', null]);
  rows.push(['duel', 7, 'us', 'A'], ['shot', 9, 'opp', null]);
  const r = run('pass[team=opp]{2,5} > duel@[player in A,B] >> shot within 8s', log(rows));
  assert.equal(r.matches.length, 1, 'backtracking found the five-pass window ending at the duel');
});

test('a time limit that is exceeded is a non-match, not a late match', () => {
  const data = log([
    ['pass', 0, 'opp', null], ['pass', 1, 'opp', null],
    ['duel', 2, 'us', 'A'], ['shot', 30, 'opp', null],
  ]);
  assert.equal(run('pass{2,5} > duel@ >> shot within 8s', data).matches.length, 0);
  assert.equal(run('pass{2,5} > duel@ >> shot within 60s', data).matches.length, 1);
});

test('"after" is the other direction, and both are supported', () => {
  const data = log([['a', 0, '', ''], ['b', 20, '', '']]);
  assert.equal(run('a >> b after 15s', data).matches.length, 1);
  assert.equal(run('a >> b after 25s', data).matches.length, 0);
});

test('">" is the very next event; ">>" allows events in between', () => {
  const data = log([['a', 0, '', ''], ['noise', 1, '', ''], ['b', 2, '', '']]);
  assert.equal(run('a > b', data).matches.length, 0, '"next" means next');
  assert.equal(run('a >> b', data).matches.length, 1);
});

test('NEVER crosses a chain', () => {
  // The same error `pairsFrom` exists to prevent: the end of one match leading into
  // the start of the next is not a behaviour, it is a filing artefact.
  const data = log([
    ['duel', 10, 'us', 'A', 'm1'],
    ['shot', 11, 'opp', null, 'm2'],
  ]);
  assert.equal(run('duel@ >> shot within 8s', data).matches.length, 0);
  assert.equal(run('duel@ >> shot within 8s', { ...data, chain: null }).matches.length, 1,
    'and with no chain column it is one sequence, which is why the chain matters');
});

test('matches are non-overlapping, so one long run cannot inflate the count', () => {
  const data = log([['a', 0, '', ''], ['a', 1, '', ''], ['a', 2, '', ''], ['a', 3, '', '']]);
  assert.equal(run('a > a', data).matches.length, 2, 'four events give two pairs, not three');
});

test('predicates filter, and a test on a missing column matches nothing', () => {
  const data = log([['duel', 0, 'us', 'Z'], ['shot', 1, 'opp', null]]);
  assert.equal(run('duel[player in A,B] >> shot', data).matches.length, 0, 'Z is not in the back line');
  assert.equal(run('duel[player in A,Z] >> shot', data).matches.length, 1);
  // A pattern naming a column the user did not supply must not silently match
  // everything — that would turn a filter into a no-op and inflate every count.
  assert.equal(matchPattern(parsePattern('duel[zone=left] >> shot'), { ...data, attrs: {} }).matches.length, 0);
});

test('a term may contain spaces, because coding schemes do', () => {
  // "shot on goal", "off task", "defensive duel" are single event values. A tokeniser
  // that split on whitespace would make every realistic scheme unusable, so a term
  // runs to the next operator and spaces inside it are part of the name.
  const p = parsePattern('shot on goal >> defensive duel within 5s');
  assert.equal(p.terms.length, 2);
  assert.deepEqual(p.terms[0].values, ['shot on goal']);
  assert.deepEqual(p.terms[1].values, ['defensive duel']);
  const data = log([['shot on goal', 0, '', ''], ['defensive duel', 3, '', '']]);
  assert.equal(run('shot on goal >> defensive duel within 5s', data).matches.length, 1);
});

test('values compare case-insensitively after trimming', () => {
  const data = log([['Pass ', 0, 'OPP', ''], ['pass', 1, 'opp', ''], ['Duel', 2, 'us', 'a']]);
  assert.equal(run('pass[team=opp]{2} > duel[player in A]', data).matches.length, 1);
});

// =============================================================================
// The denominator
// =============================================================================

test('the anchor counts opportunities, including ones the pattern did not complete', () => {
  // This is the number that makes the result an answer rather than a statistic
  // waiting to be misread. Three duels entered, one led to a shot in time.
  const data = log([
    ['duel', 0, 'us', 'A'], ['shot', 2, 'opp', null],
    ['duel', 50, 'us', 'B'], ['clearance', 52, 'us', 'C'],
    ['duel', 90, 'us', 'A'], ['shot', 120, 'opp', null],
  ]);
  const r = run('duel@[player in A,B] >> shot within 8s', data);
  assert.equal(r.matches.length, 1);
  assert.equal(r.anchors, 3, 'all three duels are opportunities');
});

test('with no anchor the denominator is null, not invented', () => {
  const data = log([['duel', 0, 'us', 'A'], ['shot', 2, 'opp', null]]);
  assert.equal(run('duel >> shot', data).anchors, null);
});

test('per-chain counts are reported separately, for the across-matches question', () => {
  const data = log([
    ['duel', 0, 'us', 'A', 'm1'], ['shot', 2, 'opp', null, 'm1'],
    ['duel', 0, 'us', 'A', 'm2'], ['clearance', 2, 'us', 'B', 'm2'],
  ]);
  const r = run('duel@ >> shot within 8s', data);
  assert.equal(r.chains, 2);
  assert.deepEqual([...r.perChain.keys()].sort(), ['m1', 'm2']);
  assert.equal(r.perChain.get('m1').occurrences, 1);
  assert.equal(r.perChain.get('m2').occurrences, 0);
  assert.equal(r.perChain.get('m2').opportunities, 1, 'a chain with no match still had the chance');
});

// =============================================================================
// Coverage
// =============================================================================

test('span coverage is the empirical interval, and says how many it is from', () => {
  const r = spanCoverage([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9);
  assert.equal(r.n, 10);
  assert.equal(r.median, 6);
  assert.ok(r.lower <= 2 && r.upper >= 9);
  assert.equal(spanCoverage([]), null, 'no matches is null, not zero');
});

test('NEGATIVE CONTROL: the matcher can report nothing', () => {
  // Every test above asserts a match is FOUND. A matcher that returned a match for
  // anything would pass most of them. These must all be zero.
  const data = log([['pass', 0, 'opp', null], ['pass', 1, 'opp', null], ['clearance', 2, 'us', 'A']]);
  assert.equal(run('shot', data).matches.length, 0, 'an event that never occurs');
  assert.equal(run('pass{9,}', data).matches.length, 0, 'a run longer than the data');
  assert.equal(run('clearance > pass', data).matches.length, 0, 'the right events in the wrong order');
  assert.equal(run('pass[team=us]{2}', data).matches.length, 0, 'the right events for the wrong team');
});

// =============================================================================
// One row per opportunity — the shape a proxy measure needs
// =============================================================================

test('every anchor occurrence is recorded individually, completed or not', () => {
  // The count answers "how often"; the rows answer "which ones". That matters most
  // when the pattern stands in for something the log does not record — if a duel is
  // logged but not its outcome, "a shot followed within 8s" is MEASURING the outcome,
  // and a measurement has to be checkable against something else.
  const data = log([
    ['duel', 0, 'us', 'A'], ['shot', 2, 'opp', null],
    ['duel', 50, 'us', 'B'], ['clearance', 52, 'us', 'C'],
    ['duel', 90, 'us', 'A'], ['shot', 120, 'opp', null],
  ]);
  const r = run('duel@[player in A,B] >> shot within 8s', data);
  assert.equal(r.opportunities.length, 3, 'all three duels, not just the one that completed');
  assert.deepEqual(r.opportunities.map((o) => o.completed), [true, false, false]);
  assert.deepEqual(r.opportunities.map((o) => o.time), [0, 50, 90]);
  assert.equal(r.opportunities.filter((o) => o.completed).length, r.matches.length);
});

test('opportunities carry their chain, so per-match totals are derivable', () => {
  const data = log([
    ['duel', 0, 'us', 'A', 'm1'], ['shot', 2, 'opp', null, 'm1'],
    ['duel', 0, 'us', 'A', 'm2'], ['clearance', 2, 'us', 'B', 'm2'],
  ]);
  const r = run('duel@ >> shot within 8s', data);
  assert.deepEqual(r.opportunities.map((o) => [o.chain, o.completed]), [['m1', true], ['m2', false]]);
});

test('NEGATIVE CONTROL: no anchor means no opportunity rows to misread', () => {
  // Without `@` there is no denominator, so there is nothing to emit one row per. An
  // empty list is the honest answer; inventing rows from the matches would quietly
  // redefine the denominator as "times it worked", which is the one number that
  // cannot be a denominator.
  const data = log([['duel', 0, 'us', 'A'], ['shot', 2, 'opp', null]]);
  assert.deepEqual(run('duel >> shot', data).opportunities, []);
});

// =============================================================================
// Ignoring bookkeeping events — what real logs forced
// =============================================================================

test('ignored events do not break a run of adjacent terms', () => {
  // Measured on the 2022 World Cup final: 1,263 passes, but only 36 ADJACENT pairs,
  // because StatsBomb writes a Ball Receipt and a Carry between almost every two.
  // Filter those and the adjacent pairs become 530. "Two to five passes in a row" is
  // unmatchable on raw data and ordinary once the bookkeeping is out of the way.
  const data = log([
    ['pass', 0, 'opp', ''], ['receipt', 1, 'opp', ''], ['carry', 2, 'opp', ''],
    ['pass', 3, 'opp', ''], ['receipt', 4, 'opp', ''],
    ['duel', 5, 'us', 'A'], ['shot', 7, 'opp', ''],
  ]);
  assert.equal(run('pass{2} > duel@ >> shot within 8s', data).matches.length, 0,
    'raw: the receipt between the passes breaks the run');
  const r = matchPattern(parsePattern('pass{2} > duel@ >> shot within 8s'),
    { ...data, ignore: ['receipt', 'carry'] });
  assert.equal(r.matches.length, 1, 'ignored: the two passes are now adjacent');
});

test('an ignored event is gone entirely, not merely skipped between terms', () => {
  // It must not count as an opportunity either, or the denominator quietly grows.
  const data = log([['noise', 0, '', ''], ['duel', 1, 'us', 'A'], ['noise', 2, '', '']]);
  const r = matchPattern(parsePattern('duel@'), { ...data, ignore: ['noise'] });
  assert.equal(r.anchors, 1);
  assert.equal(r.perChain.get('m1').events, 1, 'the ignored rows are not in the chain');
});

test('opportunity rows still point at the ORIGINAL row number', () => {
  // The reason filtering happens inside the matcher. If ignoring shifted the indices,
  // every row number in the emitted dataset would point at the wrong event, and
  // nothing downstream could be joined to the source data.
  const data = log([['noise', 0, '', ''], ['noise', 1, '', ''], ['duel', 2, 'us', 'A']]);
  const r = matchPattern(parsePattern('duel@'), { ...data, ignore: ['noise'] });
  assert.deepEqual(r.opportunities.map((o) => o.row), [2]);
});

test('NEGATIVE CONTROL: an empty ignore list changes nothing', () => {
  const data = log([['a', 0, '', ''], ['b', 1, '', '']]);
  const base = run('a > b', data).matches.length;
  for (const ig of [undefined, [], ['']]) {
    assert.equal(matchPattern(parsePattern('a > b'), { ...data, ignore: ig }).matches.length, base);
  }
});
