/**
 * @file scripts/fetch-statsbomb-match.mjs
 * Flatten one real match from StatsBomb open data into the shape the pattern matcher
 * wants, so #237 can be tried on noisy data instead of a hand-built fixture.
 *
 *   node scripts/fetch-statsbomb-match.mjs [matchId] > sample-data/statsbomb-match.csv
 *
 * Default is 3869685, the 2022 World Cup final.
 *
 * ## Why a script and not a committed file
 *
 * Same reasoning as `harvest-real-questions.mjs`: StatsBomb open data is free to use
 * but carries its own licence and asks for attribution, and this repo is Unlicense.
 * Committing a match would make the licence of the result somebody's problem. The
 * script is ours; the data is fetched on demand and lands in gitignored
 * `sample-data/`.
 *
 * **Attribution:** data provided by StatsBomb — https://github.com/statsbomb/open-data
 *
 * ## What it emits
 *
 * One row per event, which is what `Find a timed pattern…` reads:
 *
 *   match, period, t (seconds from kick-off), event, team, player, outcome, possession
 *
 * `t` is elapsed seconds within the match, built from minute/second rather than the
 * `timestamp` string, because the timestamp restarts each period and a pattern that
 * crossed half-time on a restarted clock would match on nonsense.
 *
 * `outcome` is the interesting column: StatsBomb records `duel.outcome` (Won, Lost In
 * Play, Success In Play…), so a log that HAS the outcome can be used to check a proxy
 * built as though it did not. That is exactly the question the coach's data cannot
 * answer about itself.
 */
const matchId = process.argv[2] || '3869685';
const BASE = 'https://raw.githubusercontent.com/statsbomb/open-data/master/data';

const res = await fetch(`${BASE}/events/${matchId}.json`);
if (!res.ok) {
  process.stderr.write(`[statsbomb] match ${matchId}: HTTP ${res.status}\n`);
  process.exit(1);
}
const events = await res.json();

/** CSV field: quote when it could otherwise break the row. */
const q = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * The outcome, wherever this event type keeps it.
 *
 * StatsBomb nests it under the type's own key — `duel.outcome`, `pass.outcome`,
 * `shot.outcome` — so there is no single field to read. Flattened to one column
 * because a pattern tests columns, not paths.
 */
function outcomeOf(e) {
  const key = String(e.type?.name || '').toLowerCase().replace(/[^a-z]/g, '_');
  for (const k of [key, 'duel', 'pass', 'shot', 'dribble', 'interception', '50_50']) {
    const o = e[k]?.outcome?.name;
    if (o) return o;
  }
  return '';
}

const rows = [];
for (const e of events) {
  // Elapsed seconds from kick-off. `minute` already accumulates across periods in
  // StatsBomb, so this is monotonic over the whole match including stoppage time.
  const t = Number(e.minute ?? 0) * 60 + Number(e.second ?? 0);
  rows.push([
    matchId,
    e.period ?? '',
    t,
    e.type?.name ?? '',
    e.team?.name ?? '',
    e.player?.name ?? '',
    outcomeOf(e),
    e.possession ?? '',
  ]);
}

process.stdout.write('match,period,t,event,team,player,outcome,possession\n');
for (const r of rows) process.stdout.write(`${r.map(q).join(',')}\n`);

const types = {};
for (const r of rows) types[r[3]] = (types[r[3]] || 0) + 1;
const top = Object.entries(types).sort((a, b) => b[1] - a[1]).slice(0, 8);
process.stderr.write(`[statsbomb] match ${matchId}: ${rows.length} events\n`);
process.stderr.write(`[statsbomb] commonest: ${top.map(([k, n]) => `${k} ${n}`).join(', ')}\n`);
process.stderr.write(`[statsbomb] duels with a recorded outcome: ${rows.filter((r) => r[3] === 'Duel' && r[6]).length}\n`);
process.stderr.write('[statsbomb] Data provided by StatsBomb — https://github.com/statsbomb/open-data\n');
