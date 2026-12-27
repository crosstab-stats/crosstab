/**
 * @file plugins/builtin-performance/index.js
 * Built-in WORKSPACE plugin: **Performance Analysis (Sport)** — rate players against a
 * role profile, then read the squad as profiles rather than as a league table.
 *
 * ## The name
 *
 * *Performance analysis* is what the field calls itself: it is the job title in a club,
 * and the journal is the *International Journal of Performance Analysis in Sport*. The
 * older name, **notational analysis**, now denotes the event-coding half specifically —
 * the society renamed itself from ISNA to ISPAS in 1999 precisely because the broader
 * work had outgrown it. "(Sport)" qualifies it here for the same reason
 * `Qualitative Coding (CAQDAS)` carries its acronym: unqualified, "performance analysis"
 * reads as something a profiler does to software.
 *
 * ## What this is, and what it deliberately is not
 *
 * A coach watching a #6/8 hybrid midfielder is doing **codebook development**: naming the
 * behaviours the role requires, judging players against them, noticing the scheme is
 * wrong, and revising it. That is the CAQDAS loop with different nouns, which is why this
 * is built on the same primitives rather than as a thing of its own — a rubric is a
 * codebook, a criterion is a code, a rating is a coding.
 *
 * It ships **no rubrics**. Not an oversight and not a roadmap item: a rubric is domain
 * content, and the project's standing rule is that CrossTab builds the tooling and never
 * the curriculum. A coach authors theirs, and `portable: true` on `rubrics` is what lets
 * them hand it to the next coach — the tool's contribution is that the handing-over works,
 * not that we had opinions about what a defensive midfielder should do.
 *
 * ## Three decisions worth stating
 *
 * **Players are plugin records, not dataset rows.** A squad exists before any data does,
 * and requiring a coach to build a dataset before naming their players would put the
 * tooling in front of the work. `Export ratings to a dataset` is the bridge to everything
 * statistical, and it goes through `app.data.create` like every other derived dataset.
 *
 * **A rating carries its SOURCE.** The same criterion gets judged two ways — what the
 * coach saw, and what the match data says — and averaging them without recording which
 * was which destroys the disagreement, where the disagreement is often the finding. Each
 * observation names its source; the rating shown is the mean across them, and the chart
 * can show either.
 *
 * **Ratings are owner-only, unlike CAQDAS codings.** #196 made codings `read: 'public'`
 * with the cost written down, the case being that inter-rater agreement is legitimately
 * someone else's plugin. The case is weaker here and the cost is higher: these are
 * judgements about identified, often under-18 players, and nothing yet needs to read them.
 * Reversible later with an argument; not the default.
 */

/** The host's shared helpers (core/plugin-stdlib.js). Read from the sandbox global
 * because module scope cannot see `app`, which exists only inside an invoked function. */
// `coderName` is shared with builtin-agreement deliberately: both name the same raters
// from the same author stamps, and the one thing worse than an ugly rater label is two
// plugins disagreeing about what to call the same person.
const { fixed: f, cleanName, uniqueName, coderName: coderOf } = globalThis.ctStd;

/** A record id. Same shape as the CAQDAS one — time-ordered enough to read in a log,
 * random enough not to collide between two offline peers. */
const uid = (pfx = 'p') => `${pfx}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** Where a rating came from. Free text would make the mean meaningless across projects. */
const SOURCES = [
  { value: 'observed', label: "Coach's observation" },
  { value: 'data', label: 'Match data' },
];
const SOURCE_LABEL = new Map(SOURCES.map((s) => [s.value, s.label]));

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-performance',
  name: 'Performance Analysis (Sport)',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Performance',
  keywords: [
    'performance analysis', 'notational analysis', 'sport', 'sports', 'coaching', 'coach',
    'player', 'squad', 'team', 'rubric', 'role profile', 'position', 'rating', 'scouting',
    'football', 'soccer', 'basketball', 'hockey', 'netball', 'rugby', 'athlete',
    'player profile', 'radar', 'spider',
  ],
  disciplines: ['Kinesiology & Sport Science', 'Education', 'Psychology'],
  howto:
    'GUI: appears as a workspace tab (Performance). Define a role profile (its criteria and '
    + 'its rating scale), add your squad, then rate each player on each criterion — twice over '
    + 'if you want, once from what you saw and once from the match data.\n'
    + 'GUI: Performance ▸ Player profiles… draws each player against the squad average on one '
    + 'shared scale, with the ratings table underneath.\n'
    + 'GUI: Performance ▸ Rubric health… asks whether the profile measures one thing and '
    + 'whether every criterion earns its place — Cronbach’s α, item-total correlations and '
    + 'α-if-deleted, computed by the Reliability plugin and read back in rubric language.\n'
    + 'GUI: Performance ▸ Export ratings to a dataset… turns the ratings into rows so the rest '
    + 'of CrossTab can reach them. Pick the SHAPE the next analysis needs: long (one row per '
    + 'player × criterion × source), by criterion (for reliability and k-means), or by rater '
    + '(for inter-rater agreement and ICC).\n'
    + 'Syntax: run builtin-performance.profiles {"rubric": "#6/8 hybrid midfielder", "source": "all"}\n'
    + 'Syntax: run builtin-performance.rubricHealth {"rubric": "#6/8 hybrid midfielder"}\n'
    + 'Syntax: run builtin-performance.exportRatings {"rubric": "#6/8 hybrid midfielder", "shape": "wide-raters"}\n'
    + '  • rubric — the profile NAME as it appears in the Performance tab; blank picks the '
    + 'only one.\n'
    + '  • source — "all" (default) averages the coach’s observations with the match data; '
    + '"observed" or "data" reports one of them alone.\n'
    + '  • shape — "long" (default) | "wide-criteria" | "wide-raters".',
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'performance-rating',
      title: 'Rate a squad against a role profile',
      category: 'Performance',
      keywords: ['performance analysis', 'sport', 'coach', 'rubric', 'role profile', 'rating',
        'squad', 'player', 'criteria', 'scale', 'notational analysis'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-profiles', 'agreement-codings'],
    },
    {
      id: 'performance-profiles',
      title: 'Read a squad as profiles',
      category: 'Performance',
      keywords: ['player profile', 'radar', 'spider', 'profile', 'squad average', 'compare players'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-rating', 'performance-rubric-health'],
    },
    {
      id: 'performance-rubric-health',
      title: 'Is my role profile any good?',
      category: 'Performance',
      keywords: ['rubric', 'role profile', 'reliability', 'cronbach', 'alpha', 'item-total',
        'consistency', 'criteria', 'revise', 'which criteria', 'drop a criterion'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-rating', 'reliability-alpha', 'agreement-icc'],
    },
  ],
  rPackages: [],

  // Item collections (#152). Records rather than one opaque blob, so every edit is a
  // logged op: per-rating undo, a History row, and add-wins merge between two coaches'
  // devices — none of which a blob can offer.
  collections: [
    {
      // A rubric is a CODEBOOK. `portable: true` for the same reason: the whole value of
      // a role profile is that it outlives the squad it was written for and can be handed
      // to another coach. It carries no player and no rating, so handing it over discloses
      // nobody — see `observations` below, which is deliberately not portable.
      id: 'rubrics',
      label: 'Role profiles',
      labelField: 'name',
      sidebar: 'list',
      scope: 'project',
      portable: true,
      read: 'public',
    },
    {
      // Composed INTO its rubric (#166): a criterion travels with the profile into the
      // library and dies with it, which is what makes a role profile a document rather
      // than a name with rows pointed at it.
      id: 'criteria',
      label: 'Criteria',
      labelField: 'name',
      sidebar: 'count',
      scope: 'project',
      parent: { collection: 'rubrics', field: 'rubricId' },
      read: 'public',
    },
    {
      // NOT portable. A squad list is a roster of identified people, frequently children;
      // "may this leave the project" is exactly the question `portable` exists to ask, and
      // the answer here is no unless someone makes a case.
      id: 'players',
      label: 'Squad',
      labelField: 'name',
      sidebar: 'list',
      scope: 'project',
    },
    {
      // Owner-only (the default) — see the file header for why this differs from CAQDAS.
      //
      // `onConcurrentEdit: 'surface'` for the CAQDAS reason: two coaches rating the same
      // player on the same criterion and disagreeing is the case where letting the clock
      // pick a winner silently destroys one of their judgements, and per-rater records
      // exist to prevent exactly that.
      id: 'observations',
      label: 'Ratings',
      labelField: 'note',
      sidebar: 'count',
      scope: 'project',
      onConcurrentEdit: 'surface',
    },
  ],

  workspaces: [{ id: 'performance', title: 'Performance' }],

  menu: [
    {
      howto: 'performance-profiles',
      label: 'Player profiles…',
      run: 'profiles',
      order: 10,
      inputs: [
        {
          name: 'rubric', kind: 'item', collection: 'rubrics', label: 'Role profile', optional: true,
          hint: 'Which set of criteria to report.',
        },
        {
          name: 'source', kind: 'choice', label: 'Ratings to use', optional: true,
          hint: 'Both sources averaged, or one on its own — useful when the coach and the '
            + 'match data disagree and you want to see each.',
          options: [
            { value: 'all', label: 'All sources (mean)' },
            ...SOURCES.map((s) => ({ value: s.value, label: s.label })),
          ],
          default: 'all',
        },
        {
          name: 'plots', kind: 'choice', label: 'Charts', multiple: true, optional: true,
          hint: 'Nothing is drawn unless you ask. Switch any chart to a radar from its own '
            + 'Type control once it is on screen.',
          options: [
            { value: 'profile', label: 'Profile per player, against the squad average' },
          ],
          default: ['profile'],
        },
      ],
    },
    {
      label: 'Export ratings to a dataset…',
      run: 'exportRatings',
      order: 20,
      inputs: [
        {
          name: 'rubric', kind: 'item', collection: 'rubrics', label: 'Role profile', optional: true,
          hint: 'Which profile to export.',
        },
        {
          name: 'shape', kind: 'choice', label: 'Shape', optional: true,
          hint: 'Pick the shape the analysis you are heading for needs — each one wants the '
            + 'table a different way round, and getting it wrong is the usual reason an '
            + 'analysis refuses the data.',
          options: [
            { value: 'long', label: 'Long — one row per player × criterion × source' },
            { value: 'wide-criteria', label: 'By criterion — for reliability and clustering' },
            { value: 'wide-raters', label: 'By rater — for agreement and ICC' },
          ],
          default: 'long',
        },
      ],
    },
    {
      howto: 'performance-rubric-health',
      label: 'Rubric health…',
      run: 'rubricHealth',
      order: 15,
      inputs: [
        {
          name: 'rubric', kind: 'item', collection: 'rubrics', label: 'Role profile', optional: true,
          hint: 'Is this profile measuring one thing, and is every criterion earning its place?',
        },
      ],
    },
  ],
};

// =============================================================================
// Records
// =============================================================================

/** Every record of a collection, flattened to `{id, author, ...fields}`. */
async function all(app, collection) {
  const rows = await app.items.list(collection);
  return (rows || []).map((r) => ({ id: r.id, author: r.author ?? null, ...r.fields }));
}

/**
 * Find the rubric an analysis was asked for, BY NAME.
 *
 * By name rather than by id, and the reason is the script rather than the dialog: a
 * recorded run reads `run builtin-performance.profiles {"rubric": "#6/8 hybrid
 * midfielder"}`, which a coach can read and edit, where `{"rubric": "rub_m4k2x"}` is an
 * opaque token nobody can check. It is the same split the host itself makes — a qualified
 * variable reference quotes a dataset NAME while the log stores its id (`var-ref.js`).
 *
 * A blank name resolves to the only profile when there is exactly one, because the common
 * case is a coach with one role profile open and a dialog that insists on being told its
 * name is a dialog getting in the way.
 *
 * The dialog is a picker (`kind: 'item'`, #214) rather than a text box, and NOTHING here
 * changed when it became one: that kind records the chosen record's name, which is what
 * this already resolved. Name-keyed lookup is what let the picker be added later without
 * touching a single stored input or a single saved script.
 *
 * @returns {{rubric: object}|{error: string}}
 */
function resolveRubric(rubrics, wanted) {
  const name = String(wanted ?? '').trim();
  if (!rubrics.length) {
    return { error: 'There are no role profiles yet — define one in the Performance tab first.' };
  }
  if (!name) {
    if (rubrics.length === 1) return { rubric: rubrics[0] };
    return { error: `Name the role profile to report. This project has: ${rubrics.map((r) => `“${r.name}”`).join(', ')}.` };
  }
  const hit = rubrics.find((r) => String(r.name).trim() === name)
    ?? rubrics.find((r) => String(r.name).trim().toLowerCase() === name.toLowerCase());
  if (!hit) {
    return { error: `No role profile called “${name}”. This project has: ${rubrics.map((r) => `“${r.name}”`).join(', ')}.` };
  }
  return { rubric: hit };
}

/**
 * Everything one report needs, read once: the rubric, its criteria in order, the squad,
 * and the ratings folded to one number per player per criterion.
 *
 * The fold is a MEAN over sources, and over repeat ratings within a source. Two coaches
 * rating the same thing is a real case (and the reason `onConcurrentEdit: 'surface'` is
 * declared), so the arithmetic has to be defined rather than assumed: every rating of that
 * cell counts once, equally. `n` travels with the value so a cell resting on one judgement
 * can be told from one resting on four.
 */
async function gather(app, wantedName, source = 'all') {
  const [rubrics, criteria, players, observations] = await Promise.all([
    all(app, 'rubrics'), all(app, 'criteria'), all(app, 'players'), all(app, 'observations'),
  ]);
  const found = resolveRubric(rubrics, wantedName);
  if (found.error) return { error: found.error };
  const rubric = found.rubric;
  const rubricId = rubric.id;

  const crits = criteria
    .filter((c) => c.rubricId === rubricId)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

  const squad = players.slice().sort((a, b) => {
    const na = Number(a.number); const nb = Number(b.number);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });

  const want = (o) => (source === 'all' ? true : o.source === source);
  const cell = new Map(); // `${playerId}|${criterionId}` -> {sum, n}
  for (const o of observations) {
    if (o.rubricId !== rubricId || !want(o)) continue;
    const v = Number(o.value);
    if (!Number.isFinite(v)) continue;
    const k = `${o.playerId}|${o.criterionId}`;
    const e = cell.get(k) || { sum: 0, n: 0 };
    e.sum += v; e.n += 1;
    cell.set(k, e);
  }
  const valueAt = (playerId, criterionId) => {
    const e = cell.get(`${playerId}|${criterionId}`);
    return e && e.n ? e.sum / e.n : null;
  };
  const countAt = (playerId, criterionId) => (cell.get(`${playerId}|${criterionId}`)?.n ?? 0);

  // Squad mean per criterion, over the players who HAVE a rating on it. Not over the
  // whole squad: a player nobody has rated yet would otherwise drag the average toward
  // zero and make everyone look above it.
  const squadMean = new Map();
  for (const c of crits) {
    const vals = squad.map((p) => valueAt(p.id, c.id)).filter((v) => v != null);
    squadMean.set(c.id, vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null);
  }

  // A player's own average across the criteria they are rated on, which is what the
  // report sorts by.
  const rated = squad
    .map((p) => {
      const vals = crits.map((c) => valueAt(p.id, c.id)).filter((v) => v != null);
      return { ...p, avg: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null, n: vals.length };
    })
    .filter((p) => p.n > 0)
    .sort((a, b) => b.avg - a.avg);

  // `rows` is the filtered raw observations, so a caller building a dataset shape does
  // not have to re-read and re-filter what this already has in hand.
  const rows = observations.filter((o) => o.rubricId === rubricId && want(o) && Number.isFinite(Number(o.value)));
  return { rubric, crits, squad, rated, rows, valueAt, countAt, squadMean };
}

// =============================================================================
// Analyses
// =============================================================================

/**
 * The report: one profile per rated player against the squad average, then the table.
 *
 * Every chart is a `categorical` model carrying `profile: true` (#212), which is what
 * offers the reader the radar mark. The claim that flag makes is true here by
 * construction: every criterion in a rubric is scored on that rubric's ONE scale, so the
 * spokes are commensurable — unlike, say, cluster centres in their own units.
 */
export async function profiles(app, { rubric: wanted, source = 'all', plots } = {}) {
  const data = await gather(app, wanted, source);
  if (data.error) { await app.results.appendError(`Player profiles: ${data.error}`); return; }
  const { rubric, crits, rated, valueAt, squadMean } = data;
  if (!crits.length) { await app.results.appendError(`“${rubric.name}” has no criteria yet — add some in the Performance tab.`); return; }
  if (!rated.length) { await app.results.appendError(`Nobody has been rated against “${rubric.name}” yet.`); return; }

  const sourceNote = source === 'all' ? '' : ` · ${SOURCE_LABEL.get(source) ?? source} only`;
  await app.results.beginAnalysis?.(`${rubric.name}${sourceNote}`);

  const want = new Set([].concat(plots ?? []));
  const scale = `${f(Number(rubric.scaleMin) || 0, 0)}–${f(Number(rubric.scaleMax) || 4, 0)}`;

  if (want.has('profile')) {
    for (const p of rated) {
      await app.results.appendChart({
        kind: 'categorical',
        title: `${p.name}${p.number != null && p.number !== '' ? ` (#${p.number})` : ''} — ${rubric.name}`,
        // One rubric, one scale, every criterion measured on it. See the function header.
        profile: true,
        categories: crits.map((c) => ({ key: c.id, label: c.name })),
        series: [
          { key: 'player', label: p.name, values: crits.map((c) => valueAt(p.id, c.id)) },
          { key: 'squad', label: 'Squad average', values: crits.map((c) => squadMean.get(c.id)) },
        ],
        axes: { x: { title: 'Criterion' }, y: { title: `Rating (${scale})` } },
        // The scale is the rubric's, pinned, so every player's chart is the same size and
        // two of them can be read side by side. Letting each find its own maximum would
        // make a weak player's profile look identical to a strong one's.
        view: {
          mark: 'line', legend: 'right',
          yAxisMin: Number(rubric.scaleMin) || 0,
          yAxisMax: Number(rubric.scaleMax) || 4,
        },
      });
    }
  }

  await app.results.appendTable(
    {
      columns: ['Player', ...crits.map((c) => c.name), 'Avg'],
      rows: [
        ...rated.map((p) => [
          `${p.name}${p.number != null && p.number !== '' ? ` (#${p.number})` : ''}`,
          ...crits.map((c) => { const v = valueAt(p.id, c.id); return v == null ? '—' : f(v, 2); }),
          f(p.avg, 2),
        ]),
        [
          'Squad average',
          ...crits.map((c) => { const v = squadMean.get(c.id); return v == null ? '—' : f(v, 2); }),
          f(rated.reduce((a, b) => a + b.avg, 0) / rated.length, 2),
        ],
      ],
      rowHeaders: true,
    },
    { caption: `${rubric.name} — ratings on ${scale}${sourceNote}, ${rated.length} player${rated.length === 1 ? '' : 's'} rated` },
  );

  // An em dash is a rating that does not exist, which is not the same as a low one and
  // must not be read as one. Said once, under the table, rather than hoped for.
  const gaps = rated.reduce((acc, p) => acc + crits.filter((c) => valueAt(p.id, c.id) == null).length, 0);
  if (gaps) {
    await app.results.appendText(
      `_${gaps} cell${gaps === 1 ? ' is' : 's are'} unrated (—). An unrated criterion is left out of that `
      + 'player’s average and out of the squad average for that criterion, rather than counted as zero._',
    );
  }
  await app.results.endAnalysis?.();
}

/**
 * A criterion or rater name as a valid VARIABLE name.
 *
 * Dataset columns must match `/^[A-Za-z][A-Za-z0-9_.]*$/` (`varNameError` in data-store),
 * and a criterion is free text a coach typed — "Spatial Awareness", "1v1 (defending)".
 * The readable original is not lost: it goes on the variable's `label`, which is what
 * every picker and every table caption shows, so the slug is an implementation detail
 * the user never has to see.
 */
function varName(raw, taken) {
  const base = String(raw ?? '').trim().replace(/[^A-Za-z0-9_.]+/g, '_').replace(/^[^A-Za-z]+/, '');
  const name = uniqueName(base || 'v', taken, { start: 2 });
  // `uniqueName` only PICKS a free name; it does not reserve it. Two criteria called
  // "1v1 (attacking)" and "1v1 (defending)" both slug to `1v1`, and without this the
  // second silently overwrites the first's column.
  taken.add(name);
  return name;
}

/**
 * The ratings as a dataset, in the shape the analysis you are heading for needs (#215).
 *
 * ## Why shape is a question at all
 *
 * The plugins worth reaching for next all want the data WIDE, and they want it wide along
 * different axes:
 *
 *  - `builtin-reliability` (Cronbach's α, item-total correlations) wants one column per
 *    CRITERION, one row per player — each criterion is a scale item.
 *  - `builtin-agreement` and its ICC want one column per RATER, one row per thing rated —
 *    here a player × criterion cell.
 *  - `builtin-cluster` wants the same shape as reliability: players as cases, criteria as
 *    the traits they are grouped on.
 *
 * Long is still the default, because it is the only shape that loses nothing (every
 * source and rater of every cell is its own row) and the only one a human can read
 * straight down. The two wide shapes are derived FROM the records rather than reshaped
 * from the long table — the plugin holds the records, so it can build any shape directly,
 * and there is no long→wide transform in the app to lean on anyway.
 */
export async function exportRatings(app, { rubric: wanted, shape = 'long' } = {}) {
  const data = await gather(app, wanted, 'all');
  if (data.error) { await app.results.appendError(`Export ratings: ${data.error}`); return; }
  const { rubric, crits, squad } = data;
  const rubricId = rubric.id;
  const [players, observations] = await Promise.all([all(app, 'players'), all(app, 'observations')]);
  const mine = observations.filter((o) => o.rubricId === rubricId && Number.isFinite(Number(o.value)));
  if (!mine.length) { await app.results.appendError(`No ratings recorded against “${rubric.name}” yet.`); return; }

  const byPlayer = new Map(players.map((p) => [p.id, p]));
  const byCrit = new Map(crits.map((c) => [c.id, c]));
  const made = shape === 'wide-criteria' ? (await wideByCriterion(app, { rubric, crits, squad, mine }))?.id
    : shape === 'wide-raters' ? await wideByRater(app, { rubric, crits, byPlayer, byCrit, mine })
      : await longTable(app, { rubric, byPlayer, byCrit, mine });
  return made;
}

/** One row per player × criterion × source — loses nothing, reads straight down. */
async function longTable(app, { rubric, byPlayer, byCrit, mine }) {
  const rows = mine.map((o) => ({
    player: byPlayer.get(o.playerId)?.name ?? '(removed)',
    number: byPlayer.get(o.playerId)?.number ?? null,
    position: byPlayer.get(o.playerId)?.position ?? '',
    criterion: byCrit.get(o.criterionId)?.name ?? '(removed)',
    source: SOURCE_LABEL.get(o.source) ?? String(o.source ?? ''),
    rating: Number(o.value),
    // The author stamp the log already keeps (#148) — what makes rater agreement
    // computable later without anyone reshaping by hand.
    // `coderName`, not the raw stamp: an author is {authorId, initials, name, color},
    // so writing it straight into a string column yields "[object Object]" — which is
    // what this did until the real shape was checked. The shared namer is also what
    // builtin-agreement uses, so the same rater is called the same thing in both.
    rater: coderOf(o) ?? '',
  }));
  const col = (k) => rows.map((r) => r[k]);
  const id = await app.data.create({
    name: `${rubric.name} ratings`,
    variables: [
      { name: 'player', type: 'string' }, { name: 'number', type: 'number' },
      { name: 'position', type: 'string' }, { name: 'criterion', type: 'string' },
      { name: 'source', type: 'string' }, { name: 'rating', type: 'number' },
      { name: 'rater', type: 'string' },
    ],
    columns: {
      player: col('player'), number: col('number'), position: col('position'),
      criterion: col('criterion'), source: col('source'), rating: col('rating'), rater: col('rater'),
    },
  });
  await app.results.appendText(
    `**${rows.length} rating${rows.length === 1 ? '' : 's'}** from “${rubric.name}”, one row per `
    + 'player × criterion × source. It is the active dataset.',
  );
  return id;
}

/**
 * One row per PLAYER, one column per criterion — the scale-items shape.
 *
 * Cells are the mean across sources and raters, which is the number the report already
 * shows; a cell nobody has rated is left empty rather than zero, so a listwise analysis
 * drops that player instead of scoring them at the floor.
 */
async function wideByCriterion(app, { rubric, crits, squad, mine }) {
  const taken = new Set(['player', 'number', 'position']);
  const cols = crits.map((c) => ({ crit: c, name: varName(c.name, taken) }));
  const cell = new Map();
  for (const o of mine) {
    const k = `${o.playerId}|${o.criterionId}`;
    const e = cell.get(k) || { sum: 0, n: 0 };
    e.sum += Number(o.value); e.n += 1;
    cell.set(k, e);
  }
  const rated = squad.filter((p) => cols.some((c) => cell.has(`${p.id}|${c.crit.id}`)));
  if (!rated.length) { await app.results.appendError('Nobody has been rated yet.'); return null; }
  const columns = {
    player: rated.map((p) => p.name),
    number: rated.map((p) => (p.number ?? null)),
    position: rated.map((p) => (p.position ?? '')),
  };
  for (const { crit, name } of cols) {
    columns[name] = rated.map((p) => {
      const e = cell.get(`${p.id}|${crit.id}`);
      return e && e.n ? e.sum / e.n : null;
    });
  }
  const name = `${rubric.name} by criterion`;
  const id = await app.data.create({
    name,
    variables: [
      { name: 'player', type: 'string', label: 'Player' },
      { name: 'number', type: 'number', label: 'Squad number' },
      { name: 'position', type: 'string', label: 'Position' },
      // The coach's own wording rides along as the LABEL; the slug is only there because
      // a column name cannot contain a space.
      ...cols.map(({ crit, name }) => ({ name, type: 'number', label: crit.name })),
    ],
    columns,
  });
  await app.results.appendText(
    `**${rated.length} player${rated.length === 1 ? '' : 's'} × ${cols.length} criteria** from `
    + `“${rubric.name}”, one row per player. This is the shape Scale ▸ Reliability analysis and `
    + 'Multivariate ▸ k-means want. It is the active dataset.',
  );
  // The COLUMN NAMES travel back, not just the id: a caller chaining into another
  // plugin needs to name the variables it wants analysed, and re-deriving the slugs at
  // the call site would be a second copy of the slugging rule.
  return { id, name, columns: cols.map((c) => c.name) };
}

/**
 * One row per player × criterion, one column per RATER — the agreement shape.
 *
 * The unit being rated is a CELL, not a player: two coaches agreeing about who is best
 * overall while disagreeing about every individual criterion is a real and interesting
 * state, and a player-level table would hide it.
 *
 * Only cells every rater scored survive, which is what the coefficients need — but the
 * count that got dropped is reported, because "κ = 0.9 on the four cells we both filled
 * in" is a different claim from "κ = 0.9".
 */
async function wideByRater(app, { rubric, byPlayer, byCrit, mine }) {
  const raters = [...new Set(mine.map((o) => coderOf(o) ?? '(unattributed)'))].sort();
  if (raters.length < 2) {
    await app.results.appendError(
      'Agreement needs at least two raters, and every rating here carries the same author '
      + 'stamp. Ratings are stamped per device, so a second coach rating on their own machine '
      + '(or a shared project synced between you) is what produces a second column.',
    );
    return null;
  }
  const taken = new Set(['player', 'criterion']);
  const cols = raters.map((who) => ({ who, name: varName(who, taken) }));
  const cell = new Map(); // `${playerId}|${criterionId}` -> Map(rater -> mean)
  for (const o of mine) {
    const k = `${o.playerId}|${o.criterionId}`;
    if (!cell.has(k)) cell.set(k, new Map());
    const per = cell.get(k);
    const who = coderOf(o) ?? '(unattributed)';
    const e = per.get(who) || { sum: 0, n: 0 };
    e.sum += Number(o.value); e.n += 1;
    per.set(who, e);
  }
  const units = [...cell.entries()].filter(([, per]) => raters.every((w) => per.has(w)));
  const dropped = cell.size - units.length;
  if (!units.length) {
    await app.results.appendError(
      `No player × criterion cell has been rated by all ${raters.length} raters, so there is `
      + 'nothing to compare. Agreement needs the same things scored by each of them.',
    );
    return null;
  }
  const columns = {
    player: units.map(([k]) => byPlayer.get(k.split('|')[0])?.name ?? '(removed)'),
    criterion: units.map(([k]) => byCrit.get(k.split('|')[1])?.name ?? '(removed)'),
  };
  for (const { who, name } of cols) {
    columns[name] = units.map(([, per]) => { const e = per.get(who); return e.sum / e.n; });
  }
  const id = await app.data.create({
    name: `${rubric.name} by rater`,
    variables: [
      { name: 'player', type: 'string', label: 'Player' },
      { name: 'criterion', type: 'string', label: 'Criterion' },
      ...cols.map(({ who, name }) => ({ name, type: 'number', label: who })),
    ],
    columns,
  });
  await app.results.appendText(
    `**${units.length} player × criterion cells × ${raters.length} raters** from “${rubric.name}”, `
    + 'one column per rater. This is the shape Scale ▸ Inter-rater agreement and '
    + 'Scale ▸ Intraclass correlation want — ICC is the one for ratings on a scale.'
    + (dropped
      ? ` ${dropped} cell${dropped === 1 ? ' was' : 's were'} left out because not every rater `
        + 'scored them.'
      : '')
    + ' It is the active dataset.',
  );
  return id;
}


/**
 * Rubric health — is this profile measuring one thing, and is every criterion earning
 * its place? (#215)
 *
 * ## It computes nothing itself, on purpose
 *
 * The statistics here already exist: `builtin-reliability` reports Cronbach's α, the
 * corrected item-total correlation per item, and α-if-item-deleted. Those three ARE
 * rubric development, under psychometric names — a criterion whose item-total
 * correlation is near zero is not measuring what the others measure, and one whose
 * α-if-deleted is higher than α is actively making the profile worse.
 *
 * So this builds the shape that analysis needs and calls it through `app.run.analysis`,
 * host-mediated. Re-implementing α here would have produced a second, drifting copy of a
 * number the app already knows how to compute, and the host records the reliability run
 * as its own logged analysis — so it replays, exports and carries its own provenance,
 * none of which a private copy would.
 *
 * ## What this adds is the framing
 *
 * A coach is not reading a psychometrics table. The note under the output says what α and
 * the item statistics mean for a ROLE PROFILE, and says the two things the numbers cannot:
 * that a low α may mean the role is genuinely multi-dimensional rather than that the
 * rubric is bad, and that with a squad-sized N these are indications and not findings.
 */
export async function rubricHealth(app, { rubric: wanted } = {}) {
  const data = await gather(app, wanted, 'all');
  if (data.error) { await app.results.appendError(`Rubric health: ${data.error}`); return; }
  const { rubric, crits, rated } = data;

  if (crits.length < 3) {
    await app.results.appendError(
      `“${rubric.name}” has ${crits.length} criteri${crits.length === 1 ? 'on' : 'a'}. `
      + 'Internal consistency needs at least three — with two there is one correlation and '
      + 'nothing to be consistent about.',
    );
    return;
  }
  if (rated.length < 3) {
    await app.results.appendError(
      `Only ${rated.length} player${rated.length === 1 ? ' has' : 's have'} been rated against `
      + `“${rubric.name}”. Rate more of the squad first — α computed on a handful of players is `
      + 'noise with a decimal point.',
    );
    return;
  }

  // Build the shape reliability wants, which also leaves it as the active dataset — the
  // host resolves `vars` against whatever is active, so the order matters.
  const built = await wideByCriterion(app, { rubric, crits, squad: data.squad, mine: data.rows });
  if (!built) return;

  const res = await app.run.analysis('builtin-reliability.run', {
    inputs: { vars: built.columns, plots: ['items', 'drop'] },
  });
  if (!res || res.ok === false) {
    await app.results.appendError(
      'Rubric health needs the Reliability analysis plugin, which is not active. '
      + 'Turn it on in Edit ▸ Plugins and run this again. '
      + `(The data is ready either way — “${built.name}” is the active dataset, one row per `
      + 'player and one column per criterion.)',
    );
    return;
  }

  // Its own titled section. Without this the framing lands in the host's fallback
  // bracket and is headed "Plugin output", which tells a reader nothing about what they
  // are looking at — and this text is the half of the analysis that is actually ours.
  await app.results.beginAnalysis(`Rubric health — ${rubric.name}`);
  await app.results.appendText(
    `**Reading this for “${rubric.name}”.** Cronbach's α is how consistently the criteria rank `
    + 'the same players — it is the question *is this one role, or several?* A high α means the '
    + 'criteria agree with each other, which is what you want if the profile is meant to '
    + 'describe a single role.\n\n'
    + '**A low α is not automatically a bad rubric.** A role that genuinely has two sides — '
    + 'a defensive half and a creative half — *should* split, and the honest response is two '
    + 'profiles rather than one patched-up profile. The number tells you the criteria '
    + 'disagree; only you can say whether they are right to.\n\n'
    + '**The per-item table is the part to act on.** A criterion with a near-zero '
    + 'item-total correlation is not measuring what the rest measure — either it is the '
    + 'wrong criterion or it is the only one capturing something real. A criterion whose '
    + '“α if deleted” is *higher* than α overall is making the profile less consistent, and '
    + 'is the first candidate to cut or rewrite.\n\n'
    + `_Computed on ${rated.length} rated player${rated.length === 1 ? '' : 's'}. At squad `
    + 'sizes these are indications for revising a rubric, not findings to report — α is '
    + 'unstable with few cases, and no amount of it substitutes for watching players._',
  );
  await app.results.endAnalysis();
}

// =============================================================================
// Workspace
// =============================================================================

export const workspace = {
  async mount(app, root) {
    app.std?.injectStdlibStyles?.(document);
    root.textContent = '';

    /** Style through the CSSOM: the sandbox CSP (`default-src 'none'`) blocks a style
     * ATTRIBUTE but not the object model. */
    const css = (el, s) => { for (const k of Object.keys(s)) el.style[k] = s[k]; return el; };
    const el = (tag, opts = {}) => {
      const n = document.createElement(tag);
      if (opts.text != null) n.textContent = opts.text;
      if (opts.cls) n.className = opts.cls;
      if (opts.style) css(n, opts.style);
      return n;
    };

    // ── in-memory mirror of the records, so a redraw is not a round trip ──────
    let rubrics = []; let criteria = []; let players = []; let observations = [];
    let selectedRubric = null;
    let source = SOURCES[0].value;

    async function reload() {
      [rubrics, criteria, players, observations] = await Promise.all([
        all(app, 'rubrics'), all(app, 'criteria'), all(app, 'players'), all(app, 'observations'),
      ]);
      if (selectedRubric && !rubrics.some((r) => r.id === selectedRubric)) selectedRubric = null;
      if (!selectedRubric && rubrics.length) selectedRubric = rubrics[0].id;
    }

    const put = (coll, id, fields) => app.items.put(coll, id, fields);
    const drop = (coll, id) => app.items.remove(coll, id);

    /**
     * Writes run one after another, never overlapping.
     *
     * Adding a record is asynchronous (write → reload → redraw) and typing is not, so a
     * burst of names starts the next write while the last is still in flight and two
     * `reload()` calls race to redraw from different snapshots.
     */
    let queue = Promise.resolve();
    const serialise = (work) => { queue = queue.then(work, work); return queue; };

    // ── layout ───────────────────────────────────────────────────────────────
    //
    // THE ADD BOXES ARE BUILT ONCE, HERE, AND NEVER REBUILT. Everything else is redrawn
    // from the records on every change, but an input the user is still typing into cannot
    // be: re-creating it mid-burst destroys the focused node, and every keystroke between
    // that and the next paint goes to a detached element and is silently lost.
    //
    // Measured, not reasoned about. Typing four criteria as one burst in the real app
    // reliably kept the FIRST and the THIRD — every other name vanished with no error,
    // because the redraw from name N stole focus while name N+1 was being typed. Two
    // earlier attempts (clearing the value synchronously, then re-focusing the new input
    // after the redraw) did not help, and could not have: by the time anything can restore
    // focus, the keystrokes are already gone. The only fix is to not destroy the element.
    const wrap = el('div', { style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '16px' } });
    const head = el('div', { cls: 'ct-row' });
    head.append(el('h2', { text: 'Performance', style: { margin: '0', fontSize: '18px', fontWeight: '500' } }));

    const columns = el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-start' } });
    const leftCol = el('div', { style: { flex: '1 1 280px', minWidth: '260px', display: 'flex', flexDirection: 'column', gap: '16px' } });
    const gridCol = el('div', { style: { flex: '2 1 460px', minWidth: '300px' } });
    columns.append(leftCol, gridCol);

    const rubricPanel = el('section');
    const squadPanel = el('section');
    leftCol.append(rubricPanel, squadPanel);
    wrap.append(head, columns);
    root.append(wrap);

    const panelTitle = (t) => el('h3', { text: t, style: { margin: '0 0 8px', fontSize: '14px', fontWeight: '600', color: 'var(--ct-text)' } });
    const hint = (t) => el('p', { text: t, style: { margin: '0 0 10px', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45' } });

    /** A text input bound to a record field, saving on `change` — which fires on blur, so
     * the user has already left it and a redraw cannot interrupt their typing. */
    function fieldInput(value, onCommit, { placeholder = '', width = '100%', type = 'text' } = {}) {
      const i = el('input', { cls: 'ct-field' });
      i.type = type;
      i.value = value ?? '';
      i.placeholder = placeholder;
      css(i, { width, boxSizing: 'border-box' });
      i.addEventListener('change', () => void onCommit(i.value));
      return i;
    }

    const iconBtn = (label, aria) => {
      const b = el('button', { cls: 'ct-btn', text: label });
      b.type = 'button';
      b.setAttribute('aria-label', aria);
      // Dimmed by SIZE and COLOUR, never opacity, and never hover-only — a control that
      // appears on hover is silent to touch and to a keyboard alike.
      css(b, { padding: '4px 8px', minWidth: '32px', color: 'var(--ct-muted)' });
      return b;
    };

    /**
     * The one add-box shape: a stable input + button, wired to a handler that takes the
     * typed value synchronously and queues the write.
     */
    function addBox(placeholder, onName) {
      const row = el('div', { cls: 'ct-row', style: { marginTop: '8px' } });
      const input = el('input', { cls: 'ct-field' });
      input.placeholder = placeholder;
      css(input, { flex: '1 1 160px' });
      const btn = el('button', { cls: 'ct-btn', text: 'Add' });
      btn.type = 'button';
      const commit = () => {
        // Read and clear in the SAME synchronous turn as the keystroke, so the next name
        // types into an empty box rather than onto the end of one about to be cleared.
        const name = String(input.value || '').trim();
        input.value = '';
        if (name) serialise(() => onName(name));
      };
      btn.addEventListener('click', commit);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } });
      row.append(input, btn);
      return row;
    }

    // Stable containers: the render functions clear and fill these, and nothing else.
    const rubricList = el('div');
    const rubricAdd = addBox('New role profile (e.g. #6/8 hybrid midfielder)', async (name) => {
      const nm = cleanName ? cleanName(name) : name;
      if (!nm) return;
      const id = uid('rub');
      await put('rubrics', id, { name: nm, scaleMin: 0, scaleMax: 4, scaleStep: 0.5 });
      selectedRubric = id;
      await reload(); renderAll();
    });
    const critBox = el('div', { style: { marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--ct-line)' } });
    const critList = el('div');
    const critAdd = addBox('New criterion', async (name) => {
      const r = rubrics.find((x) => x.id === selectedRubric);
      if (!r) return;
      // `order` is counted off the records as they stand when this write runs, not off a
      // snapshot taken when the key was pressed — on the serialised chain each add sees
      // the previous one already written, so a burst numbers 0,1,2,3 rather than all 0.
      const order = criteria.filter((c) => c.rubricId === r.id).length;
      await put('criteria', uid('crit'), { rubricId: r.id, name, order });
      await reload(); renderAll();
    });
    critBox.append(critList, critAdd);

    const squadList = el('div');
    const squadAdd = addBox('Player name', async (name) => {
      await put('players', uid('plr'), { name, number: null, position: '' });
      await reload(); renderAll();
    });

    rubricPanel.append(
      panelTitle('Role profiles'),
      hint('A role profile is the set of behaviours a position asks for, and the scale you '
        + 'judge them on. It is yours — nothing is shipped — and it can be handed to another '
        + 'coach with the project.'),
      rubricList, rubricAdd, critBox,
    );
    squadPanel.append(
      panelTitle('Squad'),
      hint('Players live in the project, not in a dataset — so you can name the squad before '
        + 'you have any data. Export ratings when you want the statistics.'),
      squadList, squadAdd,
    );

    // ── rubrics ──────────────────────────────────────────────────────────────
    function renderRubrics() {
      rubricList.textContent = '';
      if (!rubrics.length) {
        rubricList.append(el('p', { text: 'No role profiles yet.', style: { margin: '0 0 6px', color: 'var(--ct-muted)' } }));
      }
      for (const r of rubrics) {
        const row = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '6px' } });
        const pick = el('button', { cls: 'ct-btn', text: r.name || '(unnamed)' });
        pick.type = 'button';
        css(pick, { flex: '1 1 auto', textAlign: 'left', justifyContent: 'flex-start' });
        if (r.id === selectedRubric) css(pick, { borderColor: 'var(--ct-accent)', fontWeight: '600' });
        pick.setAttribute('aria-pressed', String(r.id === selectedRubric));
        pick.addEventListener('click', () => { selectedRubric = r.id; renderAll(); });
        const del = iconBtn('✕', `Delete role profile ${r.name || ''}`);
        del.addEventListener('click', () => serialise(async () => {
          // Criteria are COMPOSED into the rubric so the host cascades them; the ratings
          // that referenced them go here, because a rating whose criterion no longer
          // exists is not a rating of anything.
          for (const o of observations.filter((x) => x.rubricId === r.id)) await drop('observations', o.id);
          await drop('rubrics', r.id);
          await reload(); renderAll();
        }));
        row.append(pick, del);
        rubricList.append(row);
      }
    }

    function renderCriteria() {
      critList.textContent = '';
      const r = rubrics.find((x) => x.id === selectedRubric);
      if (!r) { critBox.hidden = true; return; }
      critBox.hidden = false;
      critList.append(el('h4', { text: `Criteria — ${r.name}`, style: { margin: '0 0 8px', fontSize: '13px', fontWeight: '600' } }));

      const scaleRow = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '10px' } });
      scaleRow.append(el('span', { text: 'Scale', style: { fontSize: '12px', color: 'var(--ct-muted)' } }));
      scaleRow.append(fieldInput(r.scaleMin ?? 0, (v) => serialise(async () => {
        await put('rubrics', r.id, { scaleMin: Number(v) }); await reload(); renderAll();
      }), { width: '72px', type: 'number' }));
      scaleRow.append(el('span', { text: 'to', style: { fontSize: '12px', color: 'var(--ct-muted)' } }));
      scaleRow.append(fieldInput(r.scaleMax ?? 4, (v) => serialise(async () => {
        await put('rubrics', r.id, { scaleMax: Number(v) }); await reload(); renderAll();
      }), { width: '72px', type: 'number' }));
      critList.append(scaleRow);

      const crits = criteria.filter((c) => c.rubricId === r.id).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      for (let i = 0; i < crits.length; i++) {
        const c = crits[i];
        const row = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '4px' } });
        const nm = fieldInput(c.name, (v) => serialise(async () => {
          const clean = String(v || '').trim();
          if (clean) await put('criteria', c.id, { name: clean });
          await reload(); renderAll();
        }), { width: 'auto' });
        css(nm, { flex: '1 1 auto' });
        // Spoke ORDER changes a radar's silhouette, so reordering is a real control here
        // rather than a tidiness feature.
        const up = iconBtn('↑', `Move ${c.name} earlier`);
        up.disabled = i === 0;
        up.addEventListener('click', () => serialise(async () => {
          const prev = crits[i - 1];
          await put('criteria', c.id, { order: Number(prev.order) || 0 });
          await put('criteria', prev.id, { order: Number(c.order) || 0 });
          await reload(); renderAll();
        }));
        const del = iconBtn('✕', `Remove criterion ${c.name}`);
        del.addEventListener('click', () => serialise(async () => {
          for (const o of observations.filter((x) => x.criterionId === c.id)) await drop('observations', o.id);
          await drop('criteria', c.id);
          await reload(); renderAll();
        }));
        row.append(nm, up, del);
        critList.append(row);
      }
    }

    // ── squad ────────────────────────────────────────────────────────────────
    function renderSquad() {
      squadList.textContent = '';
      for (const p of players) {
        const row = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '4px' } });
        const num = fieldInput(p.number ?? '', (v) => serialise(async () => {
          await put('players', p.id, { number: v === '' ? null : Number(v) }); await reload(); renderAll();
        }), { width: '58px', type: 'number' });
        const nm = fieldInput(p.name, (v) => serialise(async () => {
          const clean = String(v || '').trim();
          if (clean) await put('players', p.id, { name: clean });
          await reload(); renderAll();
        }), { width: 'auto' });
        css(nm, { flex: '1 1 auto' });
        const del = iconBtn('✕', `Remove ${p.name} from the squad`);
        del.addEventListener('click', () => serialise(async () => {
          for (const o of observations.filter((x) => x.playerId === p.id)) await drop('observations', o.id);
          await drop('players', p.id);
          await reload(); renderAll();
        }));
        row.append(num, nm, del);
        squadList.append(row);
      }
    }

    // ── the rating grid ──────────────────────────────────────────────────────
    function renderGrid() {
      gridCol.textContent = '';
      const r = rubrics.find((x) => x.id === selectedRubric);
      gridCol.append(panelTitle('Ratings'));
      if (!r) { gridCol.append(hint('Add a role profile to start rating.')); return; }
      const crits = criteria.filter((c) => c.rubricId === r.id).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      if (!crits.length) { gridCol.append(hint(`“${r.name}” has no criteria yet.`)); return; }
      if (!players.length) { gridCol.append(hint('Add players to the squad to start rating.')); return; }

      const srcRow = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '10px' } });
      srcRow.append(el('span', { text: 'Rating as', style: { fontSize: '12px', color: 'var(--ct-muted)' } }));
      const sel = el('select', { cls: 'ct-field' });
      for (const s of SOURCES) {
        const o = document.createElement('option');
        o.value = s.value; o.textContent = s.label;
        if (s.value === source) o.selected = true;
        sel.append(o);
      }
      sel.addEventListener('change', () => { source = sel.value; renderGrid(); });
      srcRow.append(sel);
      srcRow.append(el('span', {
        text: 'Each source is stored separately; the report averages them.',
        style: { fontSize: '12px', color: 'var(--ct-muted)' },
      }));
      gridCol.append(srcRow);

      const scroll = el('div', { style: { overflowX: 'auto' } });
      const table = el('table');
      css(table, { borderCollapse: 'collapse', fontSize: '13px' });
      const hr = el('tr');
      const corner = el('th', { text: 'Player' });
      css(corner, { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--ct-line)', position: 'sticky', left: '0', background: 'var(--ct-surface)' });
      hr.append(corner);
      for (const c of crits) {
        const th = el('th', { text: c.name });
        css(th, { padding: '6px 8px', borderBottom: '1px solid var(--ct-line)', fontWeight: '500', whiteSpace: 'nowrap' });
        hr.append(th);
      }
      const thead = el('thead'); thead.append(hr); table.append(thead);

      const tbody = el('tbody');
      const lo = Number(r.scaleMin) || 0;
      const hi = Number(r.scaleMax) || 4;
      const step = Number(r.scaleStep) || 0.5;
      for (const p of players) {
        const tr = el('tr');
        const td0 = el('td', { text: `${p.number != null && p.number !== '' ? `#${p.number} ` : ''}${p.name}` });
        css(td0, { padding: '4px 8px', borderBottom: '1px solid var(--ct-line)', whiteSpace: 'nowrap', position: 'sticky', left: '0', background: 'var(--ct-surface)' });
        tr.append(td0);
        for (const c of crits) {
          const td = el('td');
          css(td, { padding: '2px 4px', borderBottom: '1px solid var(--ct-line)' });
          const existing = observations.find((o) => o.playerId === p.id && o.criterionId === c.id && o.rubricId === r.id && o.source === source);
          const i = el('input', { cls: 'ct-field' });
          i.type = 'number';
          i.min = String(lo); i.max = String(hi); i.step = String(step);
          i.value = existing && existing.value != null ? String(existing.value) : '';
          i.setAttribute('aria-label', `${p.name}, ${c.name}, ${SOURCE_LABEL.get(source)}`);
          css(i, { width: '66px', padding: '4px 6px' });
          // NO REDRAW after a rating. The cell already shows what was typed, and the only
          // other thing that changes is the in-memory mirror — which is updated here. A
          // redraw would destroy the whole grid on every entry, so tabbing from cell to
          // cell would land the user on a node that no longer exists.
          i.addEventListener('change', () => {
            const raw = i.value.trim();
            if (raw === '') {
              if (existing) {
                observations = observations.filter((o) => o.id !== existing.id);
                serialise(() => drop('observations', existing.id));
              }
              return;
            }
            const v = Math.min(hi, Math.max(lo, Number(raw)));
            if (!Number.isFinite(v)) return;
            i.value = String(v);
            const id = existing ? existing.id : uid('obs');
            const fields = {
              playerId: p.id, rubricId: r.id, criterionId: c.id, source, value: v,
              note: `${p.name} · ${c.name}`,
            };
            const known = observations.find((o) => o.id === id);
            if (known) known.value = v;
            else observations.push({ id, author: null, ...fields });
            serialise(() => put('observations', id, fields));
          });
          td.append(i);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      scroll.append(table);
      gridCol.append(scroll);
      gridCol.append(el('p', {
        text: 'Blank is “not rated”, which is different from a low rating — the report leaves it out of the averages rather than counting it as zero.',
        style: { margin: '10px 0 0', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45' },
      }));
    }

    function renderAll() { renderRubrics(); renderCriteria(); renderSquad(); renderGrid(); }

    await reload();
    renderAll();
  },
};
