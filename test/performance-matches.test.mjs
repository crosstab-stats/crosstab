/**
 * @file performance-matches.test.mjs
 * #219 — matches, and the conditions they were played in.
 *
 * ## What is actually at risk
 *
 * The network part is the least of it: `web.get` either returns JSON or it does not.
 * What can be quietly wrong is everything around it —
 *
 *  - **Picking the wrong hour.** The whole reason kick-off is a field is that a 10 a.m.
 *    and a 4 p.m. fixture on the same hot day are different games. An off-by-one here
 *    attaches the wrong temperature to every match and nothing on screen says so.
 *  - **Picking the wrong endpoint.** The archive trails real time by days; the forecast
 *    host covers the recent past. Choose wrong and the service returns an empty series,
 *    which reads as "no weather that day" rather than as a bug.
 *  - **Silently taking the first geocode hit.** "Fresno" is in California, Colombia and
 *    Texas. Guessing attaches the wrong hemisphere's weather to an away trip.
 *
 * The HTTP itself is faked — a double returning exactly what Open-Meteo returned when
 * these endpoints were checked (`ACAO: *`, no redirect, those field names), so the
 * shape under test is the real one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { geocodePlace, fetchConditions, exportMatches, manifest, matchFromForm } =
  await import('../plugins/builtin-performance/index.js');
const { stripComments } = await import('../core/plugin-modules.js');

/** Real Open-Meteo responses, trimmed. */
const GEOCODE = {
  results: [
    { name: 'Fresno', admin1: 'California', country_code: 'US', latitude: 36.74773, longitude: -119.77237, timezone: 'America/Los_Angeles' },
    { name: 'Fresno', admin1: 'Tolima Department', country_code: 'CO', latitude: 5.15264, longitude: -75.03624, timezone: 'America/Bogota' },
  ],
};
const hours = (n) => Array.from({ length: 24 }, (_, i) => `2026-11-08T${String(i).padStart(2, '0')}:00`);
const WEATHER = {
  hourly: {
    time: hours(),
    // Hour i has temperature i, so a wrong hour is an obvious wrong number.
    temperature_2m: Array.from({ length: 24 }, (_, i) => i),
    precipitation: Array.from({ length: 24 }, () => 0),
    wind_speed_10m: Array.from({ length: 24 }, (_, i) => i * 2),
    relative_humidity_2m: Array.from({ length: 24 }, () => 50),
  },
  daily: {
    temperature_2m_max: [22.1], temperature_2m_min: [9.2],
    precipitation_sum: [0], wind_speed_10m_max: [5.5],
  },
};
const AIR = {
  hourly: {
    time: hours(),
    us_aqi: Array.from({ length: 24 }, (_, i) => 100 + i),
    pm2_5: Array.from({ length: 24 }, (_, i) => i / 2),
  },
};

/** A fake host whose `web.get` records every URL and answers like Open-Meteo. */
function fakeApp({ matches = [], assessments = [], home = null, fail = null } = {}) {
  const urls = []; const datasets = []; const texts = []; const errors = [];
  const rows = (list) => list.map(({ id, ...fields }) => ({ id, fields, author: null }));
  const store = { matches: rows(matches), assessments: rows(assessments) };
  let blob = home ? { home } : null;
  return {
    urls, datasets, texts, errors,
    app: {
      items: {
        list: async (c) => store[c] ?? [],
        put: async () => {},
        remove: async () => {},
      },
      state: { get: async () => blob, set: async (v) => { blob = v; }, read: async () => blob },
      data: { create: async (d) => { datasets.push(d); return 'ds'; } },
      results: {
        appendText: async (m) => { texts.push(m); },
        appendError: async (m) => { errors.push(m); },
        appendTable: async () => {}, appendChart: async () => {},
        beginAnalysis: async () => {}, endAnalysis: async () => {},
      },
      web: {
        get: async (url) => {
          urls.push(url);
          if (fail) return fail;
          if (url.includes('geocoding-api')) return { ok: true, status: 200, text: JSON.stringify(GEOCODE) };
          if (url.includes('air-quality')) return { ok: true, status: 200, text: JSON.stringify(AIR) };
          return { ok: true, status: 200, text: JSON.stringify(WEATHER) };
        },
      },
    },
  };
}

const MATCH = {
  id: 'm1', date: '2026-11-08', opponent: 'Fresno United', venue: 'away',
  kickoff: '14:30', place: 'Fresno, California, US',
  lat: 36.74773, lon: -119.77237, timezone: 'America/Los_Angeles',
};

// =============================================================================
// Geocoding
// =============================================================================

test('a place name returns every candidate, never just the first', async () => {
  // "Fresno" is a city in California and a town in Colombia. Taking the first silently
  // would attach the wrong hemisphere's weather to an away trip, with nothing on screen.
  const h = fakeApp();
  const res = await geocodePlace(h.app, { place: 'Fresno' });
  assert.equal(res.ok, true);
  assert.equal(res.hits.length, 2);
  assert.deepEqual(res.hits.map((x) => x.region), ['California, US', 'Tolima Department, CO']);
  assert.equal(res.hits[0].timezone, 'America/Los_Angeles');
});

test('an empty or unmatched name refuses rather than fetching', async () => {
  const h = fakeApp();
  assert.equal((await geocodePlace(h.app, { place: '  ' })).ok, false);
  assert.equal(h.urls.length, 0, 'no request for an empty query');
  const none = fakeApp();
  none.app.web.get = async () => ({ ok: true, status: 200, text: '{"results":[]}' });
  assert.match((await geocodePlace(none.app, { place: 'Nowhereville' })).message, /Nothing found/);
});

// =============================================================================
// Which hour, and which endpoint
// =============================================================================

test('conditions come from the KICK-OFF hour, not the daily maximum', async () => {
  // Hour i has temperature i in the fixture, so 14:30 must give 14 — not 22.1, the
  // daily max, which is what a careless implementation reports.
  const h = fakeApp();
  const res = await fetchConditions(h.app, { match: MATCH, today: '2026-12-01' });
  assert.equal(res.ok, true);
  assert.equal(res.fields.tempC, 14);
  assert.equal(res.fields.windKph, 28);
  assert.equal(res.fields.aqi, 114);
  assert.equal(res.fields.conditionsAt, 'kickoff');
});

test('with no kick-off time it falls back to the day MEAN, never the maximum', async () => {
  // The mean of 0..23 is 11.5. The daily maximum is 22.1 and is what the first version
  // reported here — which made a match with no recorded kick-off time read as the
  // hottest moment of its day, a bias correlated with whether the coach typed a time.
  const h = fakeApp();
  const res = await fetchConditions(h.app, { match: { ...MATCH, kickoff: '' }, today: '2026-12-01' });
  assert.equal(res.fields.tempC, 11.5, 'the day mean');
  assert.notEqual(res.fields.tempC, 22.1, 'NOT the daily maximum');
  assert.equal(res.fields.windKph, 23, 'wind too: mean of 0,2,…,46');
  assert.equal(res.fields.humidity, 50, 'humidity has a fallback at all — it used to be null');
  assert.equal(res.fields.conditionsAt, 'daily');
});

test('the daily max and min keep their own columns', async () => {
  // Dropping the max as a *fallback* must not drop it as a *column*: a coach asking
  // "how hot did it get" is asking a real question, just not the same one.
  const res = await fetchConditions(fakeApp().app, { match: { ...MATCH, kickoff: '' }, today: '2026-12-01' });
  assert.equal(res.fields.tempMaxC, 22.1);
  assert.equal(res.fields.tempMinC, 9.2);
});

test('precipitation is the day total on EVERY row, kick-off or not', async () => {
  // A flow, not a state: mm in one hour and mm over a day differ by ~24x, so there is
  // no fallback that preserves the scale. Both paths must give the same quantity.
  const withTime = await fetchConditions(fakeApp().app, { match: MATCH, today: '2026-12-01' });
  const without = await fetchConditions(fakeApp().app, { match: { ...MATCH, kickoff: '' }, today: '2026-12-01' });
  assert.equal(withTime.fields.precipMm, 0);
  assert.equal(without.fields.precipMm, withTime.fields.precipMm);
});

test('readings are rounded to what the instrument resolves', async () => {
  // The mean of 100..123 is 111.5, and "AQI 111.5" is precision the index does not have.
  const res = await fetchConditions(fakeApp().app, { match: { ...MATCH, kickoff: '' }, today: '2026-12-01' });
  assert.equal(res.fields.aqi, 112, 'AQI is a whole-number index');
  assert.equal(res.fields.pm25, 5.8, 'PM2.5 to one decimal (mean of 0,0.5,…,11.5 = 5.75)');
  assert.ok(Number.isInteger(res.fields.humidity), 'humidity is whole percent');
});

test('NEGATIVE CONTROL: the two paths give different numbers', async () => {
  // If they ever agreed, neither test above would be testing anything.
  const withTime = await fetchConditions(fakeApp().app, { match: MATCH, today: '2026-12-01' });
  const without = await fetchConditions(fakeApp().app, { match: { ...MATCH, kickoff: '' }, today: '2026-12-01' });
  assert.notEqual(withTime.fields.tempC, without.fields.tempC);
  assert.notEqual(withTime.fields.aqi, without.fields.aqi);
});

test('an old match uses the archive; a recent one uses the forecast host', async () => {
  // The archive trails real time by days. Asking it for yesterday returns an empty
  // series, which reads as "no weather that day" rather than as the wrong endpoint.
  const old = fakeApp();
  await fetchConditions(old.app, { match: MATCH, today: '2026-12-01' });
  assert.ok(old.urls.some((u) => u.includes('archive-api')), 'three weeks ago → archive');

  const recent = fakeApp();
  await fetchConditions(recent.app, { match: MATCH, today: '2026-11-10' });
  assert.ok(recent.urls.some((u) => u.includes('api.open-meteo.com/v1/forecast')), 'two days ago → forecast');
  assert.ok(!recent.urls.some((u) => u.includes('archive-api')));
});

test('air quality is always its own host, whichever weather endpoint was chosen', async () => {
  const h = fakeApp();
  await fetchConditions(h.app, { match: MATCH, today: '2026-12-01' });
  assert.ok(h.urls.some((u) => u.includes('air-quality-api')));
});

test('a match with no date or no location refuses before making a request', async () => {
  const noDate = fakeApp();
  assert.match((await fetchConditions(noDate.app, { match: { ...MATCH, date: '' } })).message, /no date/);
  assert.equal(noDate.urls.length, 0);
  const noPlace = fakeApp();
  assert.match((await fetchConditions(noPlace.app, { match: { ...MATCH, lat: null, lon: null } })).message, /no location/);
  assert.equal(noPlace.urls.length, 0);
});

test('a failed request is reported as something a person can act on', async () => {
  const h = fakeApp({ fail: { ok: false, status: 503, text: '' } });
  const res = await fetchConditions(h.app, { match: MATCH, today: '2026-12-01' });
  assert.equal(res.ok, false);
  assert.match(res.message, /503|down|offline/);
});

test('only a latitude, longitude and date ever leave the device', async () => {
  // The privacy claim the how-to makes, checked rather than asserted. A player name or
  // a rating appearing in one of these URLs would be a real leak.
  const h = fakeApp();
  await fetchConditions(h.app, { match: { ...MATCH, opponent: 'Fresno United' }, today: '2026-12-01' });
  for (const u of h.urls) {
    assert.ok(!/Fresno%20United|opponent|player|rating/i.test(u), `URL carries more than it should: ${u}`);
    assert.match(u, /latitude=36\.74773&longitude=-119\.77237/);
  }
});

// =============================================================================
// The export
// =============================================================================

test('kick-off becomes an HOUR column, because nothing can group by "14:30"', async () => {
  const h = fakeApp({ matches: [{ ...MATCH, tempC: 14, aqi: 114 }] });
  await exportMatches(h.app);
  const ds = h.datasets[0];
  assert.ok(ds.variables.some((v) => v.name === 'kickoffHour' && v.type === 'number'));
  assert.deepEqual(ds.columns.kickoffHour, [14]);
});

test('distance is computed from the home ground when one is set', async () => {
  // Sacramento → Fresno is about 270 km in a straight line. Checked against the real
  // figure rather than against whatever the code happens to produce.
  const h = fakeApp({
    matches: [{ ...MATCH }],
    home: { label: 'Sacramento', lat: 38.58157, lon: -121.4944 },
  });
  await exportMatches(h.app);
  const km = h.datasets[0].columns.distanceKm[0];
  assert.ok(km > 240 && km < 300, `expected ~270 km, got ${km}`);
});

test('with no home ground the distance column is empty, not zero', async () => {
  // Zero would read as "played at home", which is the opposite of unknown.
  const h = fakeApp({ matches: [{ ...MATCH }] });
  await exportMatches(h.app);
  assert.deepEqual(h.datasets[0].columns.distanceKm, [null]);
});

test('an assessment linked to a match names it, which is what makes the join possible', async () => {
  const h = fakeApp({
    matches: [{ ...MATCH }],
    assessments: [{ id: 'a1', name: 'After Fresno', matchId: 'm1' }],
  });
  await exportMatches(h.app);
  assert.deepEqual(h.datasets[0].columns.assessment, ['After Fresno']);
});

test('with nothing linked it says so, and says what to do', async () => {
  const h = fakeApp({ matches: [{ ...MATCH }] });
  await exportMatches(h.app);
  assert.ok(h.texts.some((t) => /Join with another dataset/.test(t)));
});

test('the export states the sample size honestly', async () => {
  // Twenty matches is enough to notice and not enough to conclude, and the one place a
  // reader will forget that is a tidy table with a weather column in it.
  const h = fakeApp({ matches: [{ ...MATCH }] });
  await exportMatches(h.app);
  assert.ok(h.texts.some((t) => /not enough to conclude/.test(t)));
  // "A season is 1 rows" was what the running app printed. A caveat is read less
  // carefully when the sentence carrying it is sloppy.
  assert.ok(h.texts.some((t) => /\b1 row\b/.test(t)), 'singular');
  assert.ok(!h.texts.some((t) => /\b1 rows\b/.test(t)), 'never "1 rows"');
});

test('the counts in the export summary agree with each other', async () => {
  // Three counts in one sentence, each with its own verb to get wrong.
  const h = fakeApp({
    matches: [{ ...MATCH }, { ...MATCH, id: 'm2', tempC: null, aqi: null }],
    assessments: [{ id: 'a1', name: 'Round 1', matchId: 'm1' }],
  });
  await exportMatches(h.app);
  const head = h.texts.find((t) => /one row each/.test(t));
  assert.match(head, /\*\*2 matches\*\*/, 'plural for two');
  assert.match(head, /\b1 has weather\b/, 'singular verb for one');
  assert.match(head, /\b1 is linked\b/, 'singular verb for one');
});

test('no matches is an error, not an empty dataset', async () => {
  const h = fakeApp();
  await exportMatches(h.app);
  assert.equal(h.datasets.length, 0);
  assert.match(h.errors[0], /No matches/);
});

// =============================================================================
// The manifest's promises
// =============================================================================

test('matches are portable and public; the collection is declared', () => {
  const c = manifest.collections.find((x) => x.id === 'matches');
  assert.ok(c, 'the matches collection is declared');
  assert.equal(c.portable, true, 'a fixture names an opponent and a town, not a child');
  assert.equal(c.scope, 'project');
});

test('Matches is a second workspace tab, not a fourth panel', () => {
  const ids = manifest.workspaces.map((w) => w.id);
  assert.ok(ids.includes('performance-matches'));
  assert.ok(ids.includes('performance'));
});

// =============================================================================
// The Add-a-match form
//
// Every test above builds a match object directly, which is exactly why none of them
// caught the bug these cover: the form read `kick.value` AFTER clearing the inputs, so
// every match a real user added saved an empty kick-off. The hour-selection code that
// the rest of this file tests so carefully never ran outside a test. Found by typing
// 02:30 PM into the running app and watching the row come back with "—".
// =============================================================================

test('the form snapshot keeps the kick-off time', () => {
  const got = matchFromForm({ date: '2026-11-08', opponent: 'Fresno United', kickoff: '14:30', venue: 'away' });
  assert.equal(got.ok, true);
  assert.equal(got.fields.kickoff, '14:30', 'the field whose loss made the hour code dead');
  assert.equal(got.fields.venue, 'away', 'venue survived the old bug only by accident');
  assert.equal(got.fields.date, '2026-11-08');
  assert.equal(got.fields.opponent, 'Fresno United');
});

test('a form-built match actually drives the kick-off hour path', async () => {
  // The two halves joined up, which is the test that would have caught the bug: feed
  // `fetchConditions` exactly what the form produces. Hour 14 is 14 degrees in the
  // fixture; the day mean is 11.5. Before the fix the form produced kickoff:'' and this
  // came back 11.5 with `conditionsAt: 'daily'` — for every match a real user added.
  const { fields } = matchFromForm({ date: '2026-11-08', opponent: 'Fresno United', kickoff: '14:30' });
  const res = await fetchConditions(fakeApp().app, {
    match: { ...fields, lat: 36.74773, lon: -119.77237, timezone: 'America/Los_Angeles' },
    today: '2026-12-01',
  });
  assert.equal(res.fields.conditionsAt, 'kickoff');
  assert.equal(res.fields.tempC, 14);
  assert.notEqual(res.fields.tempC, 11.5, 'NOT the day mean the dropped kick-off would have given');
});

test('a date OR an opponent is enough; neither is refused', () => {
  assert.equal(matchFromForm({ date: '2026-11-08' }).ok, true, 'date alone');
  assert.equal(matchFromForm({ opponent: 'Fresno United' }).ok, true, 'opponent alone');
  const none = matchFromForm({ kickoff: '14:30', venue: 'away' });
  assert.equal(none.ok, false);
  assert.match(none.message, /date or an opponent/);
});

test('the form defaults venue rather than storing undefined', () => {
  assert.equal(matchFromForm({ date: '2026-11-08' }).fields.venue, 'home');
});

test('no deferred block reads a live input `.value`', () => {
  // The general shape of the bug, not just the one instance: anything that runs after
  // the handler returns must work from a snapshot, because the form may have been reset
  // or retyped by then. Comment-stripped, so the paragraph above explaining the hazard
  // cannot be what satisfies the guard.
  const src = stripComments(readFileSync('plugins/builtin-performance/index.js', 'utf8'));
  for (const m of src.matchAll(/serialise\(async \(\) => \{/g)) {
    // Walk to the matching brace rather than guessing with a regex.
    let i = src.indexOf('{', m.index + 'serialise(async () => '.length);
    let depth = 0; let end = i;
    for (; end < src.length; end++) {
      if (src[end] === '{') depth++;
      else if (src[end] === '}' && --depth === 0) break;
    }
    const body = src.slice(i, end);
    assert.doesNotMatch(
      body, /\.value\b/,
      `a serialise() block reads a live .value — snapshot it before the await:\n${body.slice(0, 200)}`,
    );
  }
});

test('NEGATIVE CONTROL: that guard fails on the code it was written against', () => {
  // The guard above passes trivially if it never finds a block, or if `.value` can
  // never appear. Prove it fires on the shape it exists to reject.
  const broken = 'serialise(async () => {\n  await put({ kickoff: kick.value });\n});';
  let threw = false;
  try {
    const body = broken.slice(broken.indexOf('{'));
    assert.doesNotMatch(body, /\.value\b/);
  } catch { threw = true; }
  assert.ok(threw, 'the guard must reject a deferred .value read');
  // ...and that it is looking at something: the real file has blocks to check.
  const src = stripComments(readFileSync('plugins/builtin-performance/index.js', 'utf8'));
  assert.ok([...src.matchAll(/serialise\(async \(\) => \{/g)].length >= 2, 'blocks exist to guard');
});

test('only Open-Meteo hosts are ever contacted', () => {
  // Every URL this plugin builds, checked against the origins the consent gate will be
  // asked to approve. A second host would mean a second prompt nobody expected.
  const src = readFileSync('plugins/builtin-performance/index.js', 'utf8');
  const hosts = [...src.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map((m) => m[1]);
  for (const hz of new Set(hosts)) {
    assert.match(hz, /open-meteo\.com$/, `unexpected host: ${hz}`);
  }
});
