/**
 * @file performance-eventrate.test.mjs
 * #220 — Performance ▸ Event rate over match time.
 *
 * The analysis is a thin thing — bin the events, hand the counts to
 * `builtin-changepoint` — and every interesting decision in it is about what gets
 * handed over:
 *
 *  - **Not the cumulative curve**, which is the series the question was asked about and
 *    the one series that cannot be tested. A running total's residuals are a random
 *    walk, so every interval computed from them is far too narrow.
 *  - **Counts, as counts.** Poisson, not a straight line through small integers.
 *  - **Empty intervals kept.** A lull is a zero, and dropping it turns a quiet ten
 *    minutes into a straight line that never happened.
 *
 * ## The fixture
 *
 * `spike/make-event-feed.R`: 106 defensive challenges whose rate steps from 0.35/min to
 * 1.10/min at minute 12, plus 71 entries into the final third at a constant 0.9/min —
 * a negative control living in the same feed, so the filter has something to get wrong.
 *
 * ## What the browser run found
 *
 * Poisson segmented put the change at **15.4, interval [7.7, 23.2]** — containing the
 * true 12, and biased late because a ramp has to climb to a level a step arrives at.
 * Bai–Perron, which DOES allow a step and might be expected to win, put it at **19.5,
 * interval [16.5, 34.5]** — excluding 12. That comparison is why the analysis forces
 * the Poisson fit rather than offering a choice: with thirty intervals of small counts,
 * the likelihood matters more than the shape. It is recorded here because it is the
 * opposite of what was expected, and the next person to wonder should not have to
 * re-run it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { stripComments } = await import('../core/plugin-modules.js');
const { manifest, eventRate } = await import('../plugins/builtin-performance/index.js');

const FEED = JSON.parse(readFileSync('spike/event-feed-fixture.json', 'utf8'));
const SRC = stripComments(readFileSync('plugins/builtin-performance/index.js', 'utf8'));

/** A host that records what the analysis builds and what it asks for. */
function fakeApp({ fail = false } = {}) {
  const created = []; const texts = []; const errors = []; const runs = [];
  return {
    created, texts, errors, runs,
    app: {
      data: {
        getColumns: async ({ variables }) => {
          const out = {};
          for (const v of variables) {
            if (v === 'minute') out[v] = FEED.minute;
            else if (v === 'event') out[v] = FEED.type;
          }
          return out;
        },
        getVariableMeta: async () => [],
        create: async (d) => { created.push(d); return 'ds'; },
      },
      run: {
        analysis: async (name, opts) => {
          runs.push({ name, ...opts });
          return fail ? { ok: false } : { ok: true };
        },
      },
      results: {
        appendText: async (m) => { texts.push(m); },
        appendError: async (m) => { errors.push(m); },
        appendTable: async () => {}, appendChart: async () => {},
      },
    },
  };
}

const run = (opts = {}) => {
  const h = fakeApp(opts.host || {});
  return eventRate(h.app, { time: 'minute', type: 'event', keep: 'Defensive challenge', bin: 3, halfTime: 45, ...opts })
    .then(() => h);
};

// =============================================================================
// What gets built
// =============================================================================

test('events are binned into intervals, and the counts add up', async () => {
  const h = await run();
  assert.equal(h.created.length, 1);
  const d = h.created[0];
  const total = d.columns.count.reduce((a, b) => a + b, 0);
  const challenges = FEED.type.filter((t) => t === 'Defensive challenge').length;
  assert.equal(total, challenges, 'every chosen event lands in exactly one interval');
  assert.equal(challenges, 106, 'and the fixture is the one these numbers came from');
});

test('the filter actually filters — the other event type is excluded', async () => {
  // Both types are in the same feed precisely so this can be wrong. A filter that
  // silently matched everything would still produce a plausible-looking rate curve.
  const a = await run({ keep: 'Defensive challenge' });
  const b = await run({ keep: 'Entry final third' });
  const sum = (h) => h.created[0].columns.count.reduce((x, y) => x + y, 0);
  assert.equal(sum(a), 106);
  assert.equal(sum(b), 71);
  assert.notEqual(sum(a), sum(b), 'NEGATIVE CONTROL: the two types give different series');

  // And with no filter at all, everything.
  const all = await run({ keep: undefined, type: undefined });
  assert.equal(sum(all), FEED.minute.length, 'unfiltered counts every row');
});

test('EMPTY intervals are kept as zeros, not dropped', async () => {
  // The bug this guards is subtle and flattering: drop the empty bins and a quiet spell
  // vanishes from the series, so the rate looks steadier than it was and a real change
  // into or out of a lull disappears with it.
  const h = await run({ keep: 'Entry final third', bin: 1 });
  const counts = h.created[0].columns.count;
  assert.ok(counts.includes(0), 'a one-minute bin over 90 minutes must have empty ones');
  assert.equal(counts.length, h.created[0].columns.minute.length);
  // Intervals are contiguous from zero — no gaps where a quiet stretch was.
  const starts = h.created[0].columns.interval;
  starts.forEach((v, i) => assert.equal(v, i, `interval ${i} starts at ${i}`));
});

test('binning starts at minute 0, not at the first event', async () => {
  // So two matches are comparable, and so a quiet opening is visible as low counts
  // rather than missing from the front of the series.
  const h = await run();
  assert.equal(h.created[0].columns.interval[0], 0);
  assert.equal(h.created[0].columns.minute[0], 1.5, 'the midpoint of a 3-minute first bin');
});

// =============================================================================
// What gets asked for
// =============================================================================

test('it hands COUNTS to a POISSON fit, not a rate to a straight line', async () => {
  const h = await run();
  assert.equal(h.runs.length, 1);
  const { name, inputs } = h.runs[0];
  assert.equal(name, 'builtin-changepoint.segmented');
  assert.equal(inputs.y, 'count', 'counts, so the Poisson likelihood is the right one');
  assert.equal(inputs.x, 'minute');
  assert.equal(inputs.family, 'poisson');
  assert.notEqual(inputs.y, 'perMinute', 'a rate is already divided and is no longer Poisson');
});

test('the cumulative curve is never the series analysed, and the output says why', async () => {
  const h = await run();
  const all = h.texts.join('\n');
  assert.match(all, /rate per interval/i);
  assert.match(all, /cumulative curve cannot be tested/i);
  assert.match(all, /random walk/i);
  // And no column of a running total is created for anyone to pick up by mistake.
  const cols = Object.keys(h.created[0].columns);
  assert.deepEqual(cols.sort(), ['count', 'interval', 'minute', 'perMinute']);
});

test('the ramp-versus-step bias is disclosed, with the measurement behind it', async () => {
  const h = await run();
  const all = h.texts.join('\n');
  assert.match(all, /ramp/i, 'the model shape is named');
  assert.match(all, /after\*\* the real moment|a little \*\*after\*\*/i, 'and its direction of bias');
  assert.match(all, /measured rather than assumed/i);
});

test('half-time is flagged as the clock rather than a finding', async () => {
  const withHt = await run({ halfTime: 45 });
  assert.match(withHt.texts.join('\n'), /Half-time is minute 45/);
  const without = await run({ halfTime: 0 });
  assert.ok(!/Half-time is minute/.test(without.texts.join('\n')), '0 means no half-time to mark');
});

test('one match is one match, said every time', async () => {
  const h = await run();
  assert.match(h.texts.join('\n'), /One match is one match/);
});

// =============================================================================
// Refusals
// =============================================================================

test('too few events is refused, not fitted', async () => {
  const h = fakeApp();
  await eventRate(h.app, { time: 'minute', type: 'event', keep: 'Nothing matches this', bin: 3 });
  assert.equal(h.runs.length, 0, 'nothing is handed on');
  assert.equal(h.created.length, 0, 'and no dataset is left behind');
  assert.match(h.errors.join(' '), /too few/i);
  assert.match(h.errors.join(' '), /Nothing matches this/, 'and it names what was asked for');
});

test('no time column is refused before anything is read', async () => {
  const h = fakeApp();
  await eventRate(h.app, { time: '', type: 'event' });
  assert.match(h.errors.join(' '), /match minute/i);
});

test('a missing Change detection plugin is reported as recoverable', async () => {
  // The data is still built and still useful; the user is told the exact manual route.
  const h = await run({ host: { fail: true } });
  assert.equal(h.created.length, 1, 'the dataset is created either way');
  assert.match(h.errors.join(' '), /not active/i);
  assert.match(h.errors.join(' '), /Change in slope/, 'and names the analysis to run by hand');
});

test('a sparse series warns rather than quietly producing a bad fit', async () => {
  // One-minute bins of a 0.9/min event average under one per interval.
  const h = await run({ keep: 'Entry final third', bin: 1 });
  assert.match(h.texts.join('\n'), /close to the floor|most intervals are empty/i);
});

// =============================================================================
// The menu
// =============================================================================

test('the menu item exists, with the interval and half-time as real inputs', () => {
  const item = manifest.menu.find((m) => m.run === 'eventRate');
  assert.ok(item, 'Event rate is on the Performance menu');
  const names = item.inputs.map((i) => i.name);
  assert.deepEqual(names, ['time', 'type', 'keep', 'bin', 'halfTime']);
  assert.equal(item.inputs.find((i) => i.name === 'keep').kind, 'level',
    'the event type is a LEVEL of the type column — recorded, so the analysis replays');
  assert.equal(item.inputs.find((i) => i.name === 'keep').of, 'type');
  assert.equal(item.inputs.find((i) => i.name === 'type').optional, true);
  assert.equal(item.howto, 'performance-eventrate');
});

test('the how-to topic it names exists in the index and the sidecar', () => {
  assert.ok(manifest.howtoIndex.some((t) => t.id === 'performance-eventrate'));
  const md = readFileSync('plugins/builtin-performance/howto.md', 'utf8');
  assert.match(md, /--- id: performance-eventrate/);
  assert.match(md, /cumulative curve/i, 'and explains the choice the analysis makes for you');
});

test('nothing in the source builds a running total', () => {
  // Comment-stripped: the paragraphs explaining why there is no cumulative series would
  // otherwise satisfy a search for one.
  const fn = /export async function eventRate[\s\S]*?\n}/.exec(SRC);
  assert.ok(fn, 'eventRate is in the source');
  assert.ok(!/cumsum|runningTotal|cumulative\s*\+=/.test(fn[0]), 'no accumulator');
});
