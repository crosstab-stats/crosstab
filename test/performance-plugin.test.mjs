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
import { readFileSync } from 'node:fs';

const { profiles, exportRatings, manifest } = await import('../plugins/builtin-performance/index.js');

/** Build a fake host from plain fixtures. */
function fakeApp({ rubrics = [], criteria = [], players = [], observations = [], assessments = [] } = {}) {
  const charts = []; const tables = []; const errors = []; const texts = []; const datasets = [];
  const rows = (list) => list.map(({ id, author = null, ...fields }) => ({ id, fields, author }));
  const store = {
    rubrics: rows(rubrics), criteria: rows(criteria), players: rows(players),
    observations: rows(observations), assessments: rows(assessments),
  };
  // The workspace blob. Both shapes, because the two frames see different ones: a
  // mounted workspace gets `get`/`set` scoped to its own id, while a verb running in the
  // compute frame gets `read(wsId)`. An export verb uses the latter, so a fake with only
  // `get` would make that path untestable — and it is the path that was broken.
  let blob = null;
  return {
    app: {
      items: { list: async (c) => store[c] ?? [] },
      state: {
        get: async () => blob,
        set: async (v) => { blob = v; },
        read: async (wsId) => (wsId === 'performance' ? blob : null),
      },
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

// =============================================================================
// Assessments — rounds of rating, and change between them (#216)
// =============================================================================

const { change, parseRubricCsv, exportRubricCsv } = await import('../plugins/builtin-performance/index.js');

const ROUNDS = {
  assessments: [
    { id: 'a1', name: 'Pre-season', date: '2026-08-01' },
    { id: 'a2', name: 'Mid-season', date: '2026-11-01' },
  ],
};
const robs = (playerId, criterionId, value, assessmentId) =>
  ({ id: `o_${playerId}_${criterionId}_${assessmentId}`, playerId, criterionId, rubricId: 'r1',
    value, source: 'observed', assessmentId });

test('a report narrowed to one round sees only that round', async () => {
  const h = fakeApp({
    ...BASE, ...ROUNDS,
    observations: [robs('p1', 'c1', 2, 'a1'), robs('p1', 'c1', 4, 'a2')],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder', assessment: 'Pre-season' });
  assert.equal(cellsOf(h.charts[0])[0], 2, 'the later rating must not leak in');
});

test('with no round named, every rating counts — including pre-assessment ones', async () => {
  // The back-compat case: a rating written before assessments existed has no
  // `assessmentId`, and dropping it would silently discard a coach's earlier work.
  const h = fakeApp({
    ...BASE, ...ROUNDS,
    observations: [robs('p1', 'c1', 2, 'a1'), obs('p1', 'c1', 4)],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(cellsOf(h.charts[0])[0], 3, 'mean of the dated and the undated');
});

test('an undated rating belongs to no round, so a narrowed report excludes it', async () => {
  const h = fakeApp({
    ...BASE, ...ROUNDS,
    observations: [robs('p1', 'c1', 2, 'a1'), obs('p1', 'c1', 4)],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder', assessment: 'Pre-season' });
  assert.equal(cellsOf(h.charts[0])[0], 2);
});

test('an unknown assessment name is refused, and lists what exists', async () => {
  const h = fakeApp({ ...BASE, ...ROUNDS, observations: [robs('p1', 'c1', 2, 'a1')] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder', assessment: 'Round 9' });
  assert.equal(h.charts.length, 0);
  assert.match(h.errors[0], /Round 9/);
  assert.match(h.errors[0], /Pre-season/);
});

test('change is LATER minus earlier, so an improvement is positive', async () => {
  const h = fakeApp({
    ...BASE, ...ROUNDS,
    observations: [robs('p1', 'c1', 2, 'a1'), robs('p1', 'c1', 3.5, 'a2')],
  });
  await change(h.app, { rubric: '#6/8 hybrid midfielder', from: 'Pre-season', to: 'Mid-season', plots: [] });
  const row = h.tables[0].rows.find((r) => r[0] === 'Screening');
  assert.equal(row[3], '+1.50', 'signed, and in the right direction');
});

test('change reports only players rated in BOTH rounds', async () => {
  // A player who joined between rounds has no change; showing them as 0 would read as
  // "stood still", which is a different and false claim.
  const h = fakeApp({
    ...BASE, ...ROUNDS,
    observations: [
      robs('p1', 'c1', 2, 'a1'), robs('p1', 'c1', 3, 'a2'),
      robs('p2', 'c1', 4, 'a2'), // Bea arrived mid-season
    ],
  });
  await change(h.app, { rubric: '#6/8 hybrid midfielder', from: 'Pre-season', to: 'Mid-season', plots: [] });
  const players = h.tables[1].rows.map((r) => String(r[0]));
  assert.ok(players.some((x) => x.startsWith('Ada')));
  assert.ok(!players.some((x) => x.startsWith('Bea')), 'Bea has no earlier round to change from');
});

test('change refuses to compare a round with itself', async () => {
  const h = fakeApp({ ...BASE, ...ROUNDS, observations: [robs('p1', 'c1', 2, 'a1')] });
  await change(h.app, { rubric: '#6/8 hybrid midfielder', from: 'Pre-season', to: 'Pre-season' });
  assert.equal(h.tables.length, 0);
  assert.match(h.errors[0], /two different/);
});

test('change reports no p-value, and names the honest yardstick instead', async () => {
  // The claim this analysis makes is about SIZE. One rating per cell per round is not a
  // sample, so a significance test would invent a sampling model that is not there.
  const h = fakeApp({
    ...BASE, ...ROUNDS,
    observations: [robs('p1', 'c1', 2, 'a1'), robs('p1', 'c1', 3, 'a2')],
  });
  await change(h.app, { rubric: '#6/8 hybrid midfielder', from: 'Pre-season', to: 'Mid-season', plots: [] });
  const headers = h.tables.flatMap((t) => t.columns);
  assert.ok(!headers.some((c) => /sig|p.value/i.test(String(c))), 'no p-value column');
  assert.ok(h.texts.some((t) => /MDC/.test(t)), 'it points at MDC instead');
});

// =============================================================================
// Scale anchors (#216)
// =============================================================================

const ANCHORED = {
  rubrics: [{
    id: 'r1', name: '#6/8 hybrid midfielder', scaleMin: 0, scaleMax: 4, scaleStep: 0.5,
    anchors: [{ at: 0, label: 'never' }, { at: 4, label: 'consistently' }],
  }],
};

test('the scale legend is printed with the report, not hidden on hover', async () => {
  const h = fakeApp({ ...BASE, ...ANCHORED, observations: [obs('p1', 'c1', 3)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.ok(h.texts.some((t) => /0 = never/.test(t) && /4 = consistently/.test(t)));
});

test('a rubric with no anchors prints no legend rather than an empty one', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.ok(!h.texts.some((t) => /Scale:/.test(t)));
});

// =============================================================================
// Role profile CSV — the half `portable: true` cannot do
// =============================================================================

test('a round trip keeps the criteria, their order, the scale and the anchors', async () => {
  const h = fakeApp({ ...BASE, ...ANCHORED });
  const out = await exportRubricCsv(h.app, { rubric: '#6/8 hybrid midfielder' });
  const back = parseRubricCsv(new TextDecoder().decode(out.data));
  assert.deepEqual(back.criteria, ['Screening', 'Receiving', 'Passing'], 'order preserved');
  assert.equal(back.scaleMin, 0);
  assert.equal(back.scaleMax, 4);
  assert.equal(back.scaleStep, 0.5);
  assert.deepEqual(back.anchors, [{ at: 0, label: 'never' }, { at: 4, label: 'consistently' }]);
});

test('NEGATIVE CONTROL: the export carries no player and no rating', async () => {
  // Not filtered out — never read. The same rule copy-to-project enforces: a shared
  // profile describes a position and must not carry children's assessments with it.
  const h = fakeApp({
    ...BASE, ...ANCHORED,
    observations: [obs('p1', 'c1', 4), obs('p2', 'c2', 3)],
  });
  const csv = new TextDecoder().decode((await exportRubricCsv(h.app, { rubric: '#6/8 hybrid midfielder' })).data);
  assert.ok(!/Ada|Bea/.test(csv), 'no player names');
  assert.ok(!/observed/.test(csv), 'no sources, so no ratings either');
});

test('a name with a comma or a quote survives the round trip', async () => {
  const h = fakeApp({
    rubrics: [{ id: 'r1', name: 'Odd', scaleMin: 0, scaleMax: 4, scaleStep: 1 }],
    criteria: [
      { id: 'c1', rubricId: 'r1', name: 'Screening, deep', order: 0 },
      { id: 'c2', rubricId: 'r1', name: 'The "half-turn"', order: 1 },
    ],
  });
  const out = await exportRubricCsv(h.app, { rubric: 'Odd' });
  const back = parseRubricCsv(new TextDecoder().decode(out.data));
  assert.deepEqual(back.criteria, ['Screening, deep', 'The "half-turn"']);
});

test('a spreadsheet-mangled file still imports what it can', async () => {
  // Someone opened it in Excel, added a notes column and a stray row. Unknown `type`
  // rows are ignored rather than rejected, because refusing a whole file over a column
  // of notes is the unhelpful choice.
  const back = parseRubricCsv([
    'type,name,value,order,notes',
    'scale,min,1,,',
    'scale,max,5,,',
    'note,remember to ask Sam,,,hello',
    'criterion,Pressing,,0,',
    'criterion,Recovery,,1,',
  ].join('\n'));
  assert.equal(back.error, undefined);
  assert.deepEqual(back.criteria, ['Pressing', 'Recovery']);
  assert.equal(back.scaleMin, 1);
  assert.equal(back.scaleMax, 5);
});

test('duplicate criteria collapse — two identical spokes is not a rubric', () => {
  const back = parseRubricCsv('type,name,order\ncriterion,Pressing,0\ncriterion,pressing,1\n');
  assert.deepEqual(back.criteria, ['Pressing']);
});

test('the refusals are specific about what is wrong', () => {
  assert.match(parseRubricCsv('').error, /empty/i);
  assert.match(parseRubricCsv('a,b\n1,2\n').error, /does not look like/i);
  assert.match(parseRubricCsv('type,name,value\nscale,min,4\nscale,max,0\ncriterion,X,\n').error, /not a range/i);
  assert.match(parseRubricCsv('type,name\nscale,min\n').error, /No criteria/i);
});

test('the export follows the workspace selection, not an argument', async () => {
  // An export verb is invoked with NO arguments — File ▸ Export has nowhere to ask. With
  // two profiles in the project the old code failed with "name the role profile", advice
  // the user had no way to take. Found by driving the real exporter path, not by reading.
  const h = fakeApp({
    ...BASE,
    rubrics: [
      { id: 'r1', name: 'Midfielder', scaleMin: 0, scaleMax: 4, scaleStep: 0.5 },
      { id: 'r2', name: 'Centre back', scaleMin: 0, scaleMax: 4, scaleStep: 0.5 },
    ],
    criteria: [
      { id: 'c1', rubricId: 'r1', name: 'Screening', order: 0 },
      { id: 'c9', rubricId: 'r2', name: 'Aerial', order: 0 },
    ],
  });
  await h.app.state.set({ selectedRubric: 'r2' });
  const out = await exportRubricCsv(h.app, {});
  assert.ok(out.data, 'it exports rather than refusing');
  assert.equal(out.filename, 'Centre back.csv');
  assert.deepEqual(parseRubricCsv(new TextDecoder().decode(out.data)).criteria, ['Aerial']);
});

test('NEGATIVE CONTROL: with nothing selected and several profiles, it still refuses', async () => {
  // The fallback must stay a refusal rather than silently exporting whichever is first —
  // handing someone the wrong role profile is worse than handing them an error.
  const h = fakeApp({
    rubrics: [
      { id: 'r1', name: 'Midfielder', scaleMin: 0, scaleMax: 4 },
      { id: 'r2', name: 'Centre back', scaleMin: 0, scaleMax: 4 },
    ],
    criteria: [{ id: 'c1', rubricId: 'r1', name: 'Screening', order: 0 }],
  });
  const out = await exportRubricCsv(h.app, {});
  assert.equal(out.ok, false);
  assert.match(out.message, /Midfielder/);
});

// =============================================================================
// Workspace layout — the order the panel builds things in
// =============================================================================

test('criteria come before the anchors block, and the add box between them', async () => {
  // Reported from a phone on the first real use: scale labels were typed into the
  // anchors rows and the plugin said the profile had no criteria — true, and useless.
  // The cause was order. Anchors rendered BEFORE the criteria list, so with no criteria
  // yet the numbered anchor rows sat directly above "New criterion" and read as the
  // criteria already added; on a narrow screen the heading above them scrolls away and
  // nothing distinguishes the two.
  //
  // Required first, optional last. Asserted on the source because the ordering lives in
  // DOM construction, which node cannot run — a weaker check than driving it, and the
  // reason the real fix was also eyeballed in the browser.
  const src = readFileSync('plugins/builtin-performance/index.js', 'utf8');
  const wiring = src.indexOf('critBox.append(');
  assert.ok(wiring > 0, 'the criteria panel wiring moved; this guard needs re-pointing');
  assert.match(src.slice(wiring, wiring + 80), /critBox\.append\(critList, critAdd, anchorBox\)/,
    'the add box must sit between the required list and the optional block');

  const body = src.slice(src.indexOf('function renderCriteria'), src.indexOf('// ── squad'));
  const emptyState = body.indexOf('No criteria yet');
  const criteriaRows = body.indexOf('for (let i = 0; i < crits.length');
  const anchorsHead = body.indexOf('What the ratings mean');
  assert.ok(emptyState > 0 && criteriaRows > 0 && anchorsHead > 0, 'all three parts present');
  assert.ok(criteriaRows < anchorsHead, 'criteria render before anchors');
  assert.ok(emptyState < anchorsHead, 'and so does the empty-state prompt');
});

test('an empty criteria list says so, rather than rendering nothing', () => {
  // An invisible empty list is what left a gap for the anchors to appear to fill.
  const src = readFileSync('plugins/builtin-performance/index.js', 'utf8');
  assert.match(src, /No criteria yet\. Add the behaviours you want to rate/);
});

test('the anchors block says it is optional, in its own heading', () => {
  const src = readFileSync('plugins/builtin-performance/index.js', 'utf8');
  assert.match(src, /What the ratings mean . optional/);
  // Definition-style rows ("3 ="), so they cannot be read as a numbered list of
  // criteria — which is exactly how they were read.
  assert.match(src, /text: \`\$\{at\} =\`/);
});

// =============================================================================
// Radar is the default for a profile chart (#218)
// =============================================================================

test('a player profile opens as a radar, because that is what the field draws', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3), obs('p1', 'c2', 2), obs('p1', 'c3', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.charts[0].view.mark, 'radar');
});

test('the before/after chart opens as a radar too', async () => {
  const h = fakeApp({
    ...BASE,
    assessments: [{ id: 'a1', name: 'Pre', date: '2026-08-01' }, { id: 'a2', name: 'Mid', date: '2026-11-01' }],
    observations: [
      { id: 'o1', playerId: 'p1', criterionId: 'c1', rubricId: 'r1', value: 2, source: 'observed', assessmentId: 'a1' },
      { id: 'o2', playerId: 'p1', criterionId: 'c1', rubricId: 'r1', value: 3, source: 'observed', assessmentId: 'a2' },
    ],
  });
  await change(h.app, { rubric: '#6/8 hybrid midfielder', from: 'Pre', to: 'Mid', plots: ['change'] });
  assert.equal(h.charts[0].view.mark, 'radar');
});

test('under three criteria it falls back to lines — geometry, not taste', async () => {
  // Two spokes point opposite ways and the "polygon" between them is a line through the
  // centre. Three is the fewest that encloses an area.
  const h = fakeApp({
    rubrics: BASE.rubrics,
    players: BASE.players,
    criteria: [
      { id: 'c1', rubricId: 'r1', name: 'Screening', order: 0 },
      { id: 'c2', rubricId: 'r1', name: 'Receiving', order: 1 },
    ],
    observations: [obs('p1', 'c1', 3), obs('p1', 'c2', 2)],
  });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.charts[0].view.mark, 'line');
});

test('exactly three criteria is the boundary, and takes the radar', async () => {
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3), obs('p1', 'c2', 2), obs('p1', 'c3', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.charts[0].categories.length, 3);
  assert.equal(h.charts[0].view.mark, 'radar');
});

test('the model still declares `profile`, which is what ENTITLES it to the radar', async () => {
  // Defaulting to a mark the kind would not have offered would be the plugin asserting
  // commensurability by the back door. The flag is the claim; the default is downstream
  // of it, and both have to be present.
  const h = fakeApp({ ...BASE, observations: [obs('p1', 'c1', 3), obs('p1', 'c2', 2), obs('p1', 'c3', 4)] });
  await run(h.app, { rubric: '#6/8 hybrid midfielder' });
  assert.equal(h.charts[0].profile, true);
});

test('NEGATIVE CONTROL: the categorical KIND still defaults to bars for everyone else', async () => {
  // This plugin names its own convention through `model.view`; it does not change the
  // host's. A chart from any other plugin — or this one without a view — must be
  // unaffected, or #212's decision has been quietly overturned from inside a plugin.
  const { defaultView } = await import('../core/charts/runtime.js');
  await import('./chart-kinds-harness.mjs');
  const bare = {
    kind: 'categorical',
    profile: true,
    categories: [{ key: 'a' }, { key: 'b' }, { key: 'c' }],
    series: [{ key: 's', values: [1, 2, 3] }],
  };
  assert.equal(defaultView(bare).mark, 'bar', 'the kind default is untouched');
});
