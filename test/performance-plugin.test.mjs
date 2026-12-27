/**
 * @file performance-plugin.test.mjs
 * `builtin-performance` — the arithmetic a coach's report rests on, and the chart model
 * it emits.
 *
 * ## What is actually at risk here
 *
 * Almost none of this plugin is hard. The parts that can be quietly wrong are the three
 * places a number gets averaged, and each one has a wrong answer that looks plausible:
 *
 *  - **A blank cell is "not rated", not zero.** Counting it as zero drags a player's
 *    average toward the floor in proportion to how little you have watched them, which
 *    is precisely backwards.
 *  - **A squad average is over the players who HAVE a rating**, not over the squad. A
 *    player nobody has rated yet must not pull the line everyone is compared against.
 *  - **Two sources for one cell average to one number.** Dropping either, or counting one
 *    twice, changes the rating without changing anything visible.
 *
 * ## The entry point, not the method
 *
 * Driven through the exported `profiles` / `exportRatings` the host invokes, with a fake
 * `app` that mirrors the real surfaces exactly — `items.list` returns `{id, fields,
 * author}` rows because that is what `core/app.js~itemsRead` returns, and nothing here is
 * MORE capable than the real thing. (A double that honoured something production drops is
 * how a green suite sat on a two-year-old bug earlier in this same work — see
 * test/plugin-data-api-parity.test.mjs.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { profiles, exportRatings, manifest } = await import('../plugins/builtin-performance/index.js');

/** Build a fake host from plain fixtures. */
function fakeApp({ rubrics = [], criteria = [], players = [], observations = [] } = {}) {
  const charts = []; const tables = []; const errors = []; const texts = []; const datasets = [];
  const rows = (list) => list.map(({ id, author = null, ...fields }) => ({ id, fields, author }));
  const store = {
    rubrics: rows(rubrics), criteria: rows(criteria), players: rows(players), observations: rows(observations),
  };
  return {
    app: {
      items: { list: async (c) => store[c] ?? [] },
      data: { create: async (d) => { datasets.push(d); return 'ds_1'; } },
      results: {
        appendChart: async (m) => { charts.push(m); },
        appendTable: async (t, o) => { tables.push({ ...t, caption: o?.caption }); },
        appendError: async (m) => { errors.push(m); },
        appendText: async (m) => { texts.push(m); },
        beginAnalysis: async () => {},
        endAnalysis: async () => {},
      },
    },
    charts, tables, errors, texts, datasets,
  };
}

/** Two players, three criteria, a 0–4 scale. */
const BASE = {
  rubrics: [{ id: 'r1', name: '#6/8 hybrid midfielder', scaleMin: 0, scaleMax: 4, scaleStep: 0.5 }],
  criteria: [
    { id: 'c1', rubricId: 'r1', name: 'Screening', order: 0 },
    { id: 'c2', rubricId: 'r1', name: 'Receiving', order: 1 },
    { id: 'c3', rubricId: 'r1', name: 'Passing', order: 2 },
  ],
  players: [
    { id: 'p1', name: 'Ada', number: 6 },
    { id: 'p2', name: 'Bea', number: 8 },
  ],
};
const obs = (playerId, criterionId, value, source = 'observed', extra = {}) =>
  ({ id: `o_${playerId}_${criterionId}_${source}`, playerId, criterionId, rubricId: 'r1', value, source, ...extra });

/**
 * Invoke `profiles` the way the HOST does — with the manifest's own input defaults
 * filled in.
 *
 * Calling the export directly with a bare `{rubric}` is not what a user's run looks
 * like: the dialog seeds every optional input from `spec.default`, so `plots` arrives
 * as `['profile']` and a chart is drawn. Omitting that here made ten tests fail against
 * perfectly correct code, which is the test being unfaithful rather than the plugin
 * being wrong — and a fake that under-supplies is as misleading as one that over-supplies.
 *
 * Defaults are read OUT OF the manifest rather than restated, so changing one there
 * cannot leave this disagreeing with the dialog.
 */
const DEFAULTS = Object.fromEntries(
  (manifest.menu.find((m) => m.run === 'profiles').inputs || [])
    .filter((i) => i.default !== undefined)
    .map((i) => [i.name, i.default]),
);
const run = (app, inputs = {}) => profiles(app, { ...DEFAULTS, ...inputs });

const cellsOf = (chart) => chart.series.find((s) => s.key === 'player').values;
const squadOf = (chart) => chart.series.find((s) => s.key === 'squad').values;

// =============================================================================
// The three averages
// =============================================================================

test('a blank cell is left out of a player average, NOT counted as zero', async () => {
  // Ada is rated 4 on one criterion and unseen on the other two. Her average is 4 —
  // "we have only watched her once" is not the same claim as "she is bad at the rest".
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  const row = h.tables[0].rows.find((r) => String(r[0]).startsWith('Ada'));
  assert.deepEqual(row, ['Ada (#6)', '4.00', '—', '—', '4.00']);
  // The unrated cells reach the chart as null, which the renderer skips — not as 0,
  // which it would draw as a point on the floor.
  assert.deepEqual(cellsOf(h.charts[0]), [4, null, null]);
});

test('the squad average is over the players RATED on that criterion', async () => {
  // Only Ada has been rated on Screening. The squad average there is Ada's 4, not the 2
  // you would get by treating Bea's absence as a zero.
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 4), obs('p1', 'c2', 2), obs('p2', 'c2', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.deepEqual(squadOf(h.charts[0]), [4, 3, null], 'Screening = 4 (one rater), Receiving = (2+4)/2');
});

test('two sources for one cell average to one rating', async () => {
  // The coach saw a 4; the match data says 2. The reported rating is 3, and neither
  // source is silently preferred.
  const h = fakeApp({
    ...BASE,
    observations: [obs('p1', 'c1', 4, 'observed'), obs('p1', 'c1', 2, 'data')],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(cellsOf(h.charts[0])[0], 3);
});

test('restricting to one source reports that source alone', async () => {
  const fixtures = {
    ...BASE,
    observations: [obs('p1', 'c1', 4, 'observed'), obs('p1', 'c1', 2, 'data')],
  };
  const seen = fakeApp(fixtures);
  await run(seen.app, { rubric: '#6/8 hybrid midfielder', source: 'observed' });
  assert.equal(cellsOf(seen.charts[0])[0], 4);
  const measured = fakeApp(fixtures);
  await run(measured.app, { rubric: '#6/8 hybrid midfielder', source: 'data' });
  assert.equal(cellsOf(measured.charts[0])[0], 2);
});

test('NEGATIVE CONTROL: blanks counted as zero would give different answers', async () => {
  // The guard against the three tests above all sitting on the same side of the rule.
  // Ada: one rating of 4 across three criteria. Under the correct rule her average is
  // 4.00; under "blank = 0" it would be 1.33 and the squad line would differ too. If
  // this file ever starts reporting 1.33, the first three tests are testing nothing.
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  const avg = h.tables[0].rows.find((r) => String(r[0]).startsWith('Ada')).at(-1);
  assert.equal(avg, '4.00');
  assert.notEqual(avg, '1.33', 'blank-as-zero would land here');
});

// =============================================================================
// The chart model
// =============================================================================

test('the profile chart declares itself commensurable, so the radar is offered', async () => {
  // Earned rather than asserted: every criterion of one rubric is scored on that
  // rubric's single scale. This is the flag #212 gates the radar mark on.
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3), obs('p2', 'c1', 2)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.charts[0].kind, 'categorical');
  assert.equal(h.charts[0].profile, true);
});

test('the scale is pinned to the rubric, so two players can be compared', async () => {
  // Without this each chart finds its own maximum and a weak profile looks identical to
  // a strong one — the figures stop being comparable precisely when you lay them side by
  // side, which is the only reason to draw one per player.
  const h = fakeApp({
    ...BASE,
    observations: [obs('p1', 'c1', 4), obs('p1', 'c2', 4), obs('p2', 'c1', 1), obs('p2', 'c2', 1)],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.charts.length, 2);
  for (const c of h.charts) {
    assert.equal(c.view.yAxisMin, 0);
    assert.equal(c.view.yAxisMax, 4, 'the strong and the weak player share an axis');
  }
});

test('a custom scale travels to the axis', async () => {
  const h = fakeApp({
    rubrics: [{ id: 'r1', name: 'Ten point', scaleMin: 1, scaleMax: 10, scaleStep: 1 }],
    criteria: [{ id: 'c1', rubricId: 'r1', name: 'Work rate', order: 0 }],
    players: [{ id: 'p1', name: 'Ada', number: 6 }],
    observations: [{ id: 'o1', playerId: 'p1', criterionId: 'c1', rubricId: 'r1', value: 7, source: 'observed' }],
  });
  await run(h.app, { rubric: 'Ten point' });
  assert.equal(h.charts[0].view.yAxisMax, 10);
  assert.match(h.charts[0].axes.y.title, /1–10/);
});

test('players are reported strongest first, and the squad average is the last row', async () => {
  const h = fakeApp({
    ...BASE,
    observations: [obs('p1', 'c1', 1), obs('p2', 'c1', 4)],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  const labels = h.tables[0].rows.map((r) => r[0]);
  assert.deepEqual(labels, ['Bea (#8)', 'Ada (#6)', 'Squad average']);
});

test('criteria follow their declared order, not their creation order', async () => {
  // Spoke order changes a radar's silhouette, so this is load-bearing rather than tidy.
  const h = fakeApp({
    ...BASE,
    criteria: [
      { id: 'c3', rubricId: 'r1', name: 'Passing', order: 2 },
      { id: 'c1', rubricId: 'r1', name: 'Screening', order: 0 },
      { id: 'c2', rubricId: 'r1', name: 'Receiving', order: 1 },
    ],
    observations: [obs('p1', 'c1', 3)],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.deepEqual(h.charts[0].categories.map((c) => c.label), ['Screening', 'Receiving', 'Passing']);
});

test('unrated cells are called out in words, so an em dash is not read as a low score', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.ok(h.texts.some((t) => /unrated/.test(t)), 'the report says what a dash means');
});

// =============================================================================
// Finding the rubric by name
// =============================================================================

test('a blank name resolves to the only profile', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3)] });
  await run(h.app, {});
  assert.deepEqual(h.errors, []);
  assert.equal(h.charts.length, 1);
});

test('a blank name with several profiles asks, and lists them', async () => {
  const h = fakeApp({
    ...BASE,
    rubrics: [...BASE.rubrics, { id: 'r2', name: 'Ball-playing centre back', scaleMin: 0, scaleMax: 4 }],
    observations: [obs('p1', 'c1', 3)],
  });
  await run(h.app, {});
  assert.equal(h.charts.length, 0);
  assert.match(h.errors[0], /#6\/8 hybrid midfielder/);
  assert.match(h.errors[0], /Ball-playing centre back/, 'the message names the choices rather than just refusing');
});

test('the name matches case-insensitively, because a script is hand-edited', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3)] });
  await run(h.app, { rubric: '#6/8 HYBRID MIDFIELDER' });
  assert.deepEqual(h.errors, []);
  assert.equal(h.charts.length, 1);
});

test('an unknown name is refused by name, and says what does exist', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3)] });
  await run(h.app, { rubric: 'Goalkeeper' });
  assert.equal(h.charts.length, 0);
  assert.match(h.errors[0], /Goalkeeper/);
  assert.match(h.errors[0], /#6\/8 hybrid midfielder/);
});

test('empty states explain themselves rather than drawing nothing', async () => {
  const noRubric = fakeApp({});
  await run(noRubric.app, {});
  assert.match(noRubric.errors[0], /no role profiles/i);

  const noCriteria = fakeApp({ rubrics: BASE.rubrics, players: BASE.players });
  await run(noCriteria.app, {});
  assert.match(noCriteria.errors[0], /no criteria/i);

  const noRatings = fakeApp({ ...BASE });
  await run(noRatings.app, {});
  assert.match(noRatings.errors[0], /rated/i);
});

// =============================================================================
// Export
// =============================================================================

test('export is LONG — one row per player per criterion per source', async () => {
  const h = fakeApp({
    ...BASE,
    observations: [
      obs('p1', 'c1', 4, 'observed', { author: 'coach-a' }),
      obs('p1', 'c1', 2, 'data'),
      obs('p2', 'c2', 3, 'observed'),
    ],
  });
  await exportRatings(h.app, { rubric: '#6/8 hybrid midfielder' });
  const ds = h.datasets[0];
  assert.equal(ds.columns.rating.length, 3, 'the two sources for one cell stay two rows');
  assert.deepEqual([...new Set(ds.columns.source)].sort(), ["Coach's observation", 'Match data']);
  assert.deepEqual(ds.variables.map((v) => v.name),
    ['player', 'number', 'position', 'criterion', 'source', 'rating', 'rater']);
});

test('export carries the rater, which is what makes agreement computable later', async () => {
  // An author stamp is an OBJECT — `{authorId, initials, name, color}` from
  // `currentAuthor()` — not a string. This fixture said `author: 'coach-a'` when it was
  // written, which made the test pass while the shipped code wrote "[object Object]"
  // into the column: a double less faithful than the real thing, which is the same way a
  // two-year-old bug survived in test/plugin-data-api-parity.test.mjs. Named here so the
  // next person copying this fixture copies the real shape.
  const h = fakeApp({
    ...BASE,
    observations: [
      obs('p1', 'c1', 4, 'observed', { author: { authorId: 'u1', initials: 'CA', name: 'Coach A' } }),
      obs('p1', 'c2', 3, 'observed', { author: { authorId: 'u2', initials: 'CB', name: 'Coach B' } }),
    ],
  });
  await exportRatings(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.deepEqual([...h.datasets[0].columns.rater].sort(), ['Coach A', 'Coach B'],
    'the readable name, never the object');
});

test('NEGATIVE CONTROL: an author object must not stringify into the column', async () => {
  // The exact defect, pinned: if `rater` ever goes back to the raw stamp this fails,
  // where the old fixture would have gone on passing.
  const h = fakeApp({
    ...BASE,
    observations: [obs('p1', 'c1', 4, 'observed', { author: { authorId: 'u1', name: 'Coach A' } })],
  });
  await exportRatings(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.ok(!h.datasets[0].columns.rater.some((v) => /object Object/.test(String(v))));
});

test('export refuses an empty profile rather than making an empty dataset', async () => {
  const h = fakeApp({ ...BASE });
  await exportRatings(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.datasets.length, 0);
  assert.match(h.errors[0], /No ratings/i);
});

// =============================================================================
// The manifest's promises
// =============================================================================

test('it ships no rubrics, which is the scope rule and not an oversight', () => {
  // CrossTab builds the tooling and never the curriculum. A seeded "midfielder" profile
  // would be this project having an opinion about coaching.
  const src = manifest;
  assert.ok(!('seed' in src) && !('rubrics' in src), 'no content ships in the manifest');
});

test('the collections carry the privacy decisions the header argues for', () => {
  const byId = new Map(manifest.collections.map((c) => [c.id, c]));
  assert.equal(byId.get('rubrics').portable, true, 'a role profile is meant to be handed on');
  assert.notEqual(byId.get('players').portable, true, 'a squad list is identified people');
  assert.notEqual(byId.get('observations').read, 'public', 'ratings of named players stay owner-only');
  assert.equal(byId.get('observations').onConcurrentEdit, 'surface',
    'two coaches disagreeing must not be resolved by whose clock is later');
  assert.deepEqual(byId.get('criteria').parent, { collection: 'rubrics', field: 'rubricId' },
    'criteria are composed into their profile, so they travel and cascade with it');
});
