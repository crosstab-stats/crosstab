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
  disciplines: ['Sport Performance Analysis', 'Education', 'Psychology'],

  howto:
    'GUI: appears as a workspace tab (Performance). Define a role profile (its criteria and '
    + 'its rating scale), add your squad, then rate each player on each criterion — twice over '
    + 'if you want, once from what you saw and once from the match data.\n'
    + 'GUI: Performance ▸ Player profiles… draws each player against the squad average on one '
    + 'shared scale, with the ratings table underneath. The charts open as RADARS, the '
    + 'convention in performance analysis; the Type control still offers bars and lines.\n'
    + 'GUI: Performance ▸ Change between assessments… differences two rounds of rating per '
    + 'criterion and per player. Sizes, not p-values — one rating per cell is not a sample — '
    + 'with the ICC’s MDC₉₅ named as the yardstick for whether a change is real.\n'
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
      questions: [
        'Where do I set the behaviours a position asks for?',
        'How do I judge players on a scale I define?',
      ],
    },
    {
      id: 'performance-profiles',
      title: 'Read a squad as profiles',
      category: 'Performance',
      keywords: ['player profile', 'radar', 'spider', 'profile', 'squad average', 'compare players'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-rating', 'performance-rubric-health'],
      questions: [
        'How does each player compare with the squad average?',
      ],
    },
    {
      id: 'performance-rubric-health',
      title: 'Is my role profile any good?',
      category: 'Performance',
      keywords: ['rubric', 'role profile', 'reliability', 'cronbach', 'alpha', 'item-total',
        'consistency', 'criteria', 'revise', 'which criteria', 'drop a criterion'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-rating', 'reliability-alpha', 'agreement-icc'],
      questions: [
        'Is my role profile measuring one thing?',
        'Is every criterion earning its place?',
      ],
    },
    {
      id: 'performance-change',
      title: 'Has anyone improved?',
      category: 'Performance',
      keywords: ['change', 'improvement', 'progress', 'season', 'assessment', 'round',
        'before and after', 'pre-season', 'compare assessments', 'development'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-rating', 'performance-profiles', 'agreement-icc'],
      questions: [
        'Has anyone improved between two rounds of rating?',
      ],
    },
    {
      id: 'performance-eventrate',
      title: 'Event rate over match time',
      category: 'Performance',
      keywords: ['event rate', 'event feed', 'match time', 'tempo', 'when did it change',
        'changepoint', 'cumulative', 'defensive challenges', 'minute', 'half-time'],
      needs: ['builtin-performance'],
      seeAlso: ['changepoint-segmented', 'changepoint-choosing', 'performance-matches'],
      questions: [
        'When during the match did the rate of something change?',
      ],
    },
    {
      id: 'performance-matches',
      title: 'Matches, weather and air quality',
      category: 'Performance',
      keywords: ['match', 'fixture', 'weather', 'temperature', 'heat', 'rain', 'wind',
        'air quality', 'aqi', 'pm2.5', 'smoke', 'kick-off', 'kickoff time', 'travel',
        'distance', 'away', 'home', 'venue', 'conditions', 'open-meteo'],
      needs: ['builtin-performance'],
      seeAlso: ['performance-rating', 'performance-change'],
      questions: [
        'Where do I record the fixture a performance happened in?',
      ],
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
      // A MATCH is the context a performance happened in: when, against whom, where, and
      // what the conditions were. It is a record rather than a dataset row for the same
      // reason a player is — a fixture list exists before any data does, and a coach
      // should not have to build a table to write down who they are playing on Saturday.
      //
      // The fetched weather and air quality live ON the record. Fetched once, stored
      // forever: an analysis that re-fetched at run time would depend on a third party
      // still being up, and would stop being reproducible the day they changed an
      // endpoint. That is not a theoretical concern for a log this app replays.
      //
      // Portable: a fixture names an opponent and a town, not a child.
      id: "matches",
      label: "Matches",
      labelField: "opponent",
      sidebar: "list",
      scope: "project",
      portable: true,
      read: "public",
    },
    {
      // An ASSESSMENT is a round of rating: "Pre-season", "After the Fresno trip". It is
      // what makes "has she improved?" answerable, and it is a record rather than a date
      // field on each rating because a coach rates a whole squad in one sitting — a
      // per-rating timestamp would be sixty copies of one fact, and nothing to compare
      // BY. Comparing two named rounds is the thing; a date on each cell is not.
      //
      // Portable, like a role profile and for a weaker version of the same reason: a
      // round carries no player and no rating, just a name and a date.
      id: 'assessments',
      label: 'Assessments',
      labelField: 'name',
      sidebar: 'list',
      scope: 'project',
      portable: true,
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

  workspaces: [{
    // Fixtures are a different job from rating, happen at a different time, and the
    // rating tab is already three panels deep on a phone.
    id: "performance-matches",
    title: "Matches",
  }, {
    id: 'performance',
    title: 'Performance',
    // A role profile is the one thing here that is meant to travel: it describes a
    // POSITION, not a person, and the coach at the next club does not have your project.
    // `portable: true` already covers project-to-project on this device; these cover the
    // rest. Both sit in the File menus rather than as buttons in the tab, because that is
    // where CAQDAS put the equivalent codebook pair and an asymmetry between the two
    // would just be confusing.
    verbs: [
      {
        id: 'export-rubric-csv',
        label: 'Role profile (.csv)…',
        run: 'exportRubricCsv',
        category: 'export',
        extensions: ['.csv'],
        group: 'Performance',
      },
      {
        id: 'import-rubric-csv',
        label: 'Role profile (.csv)…',
        run: 'importRubricCsv',
        category: 'import',
        needsFile: { extensions: ['.csv', '.txt', '.tsv'] },
        group: 'Performance',
      },
    ],
  }],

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
          name: 'assessment', kind: 'item', collection: 'assessments', label: 'Assessment',
          optional: true,
          hint: 'Which round of rating to report. Leave blank for every rating on record.',
        },
        {
          name: 'plots', kind: 'choice', label: 'Charts', multiple: true, optional: true,
          hint: 'Nothing is drawn unless you ask. Charts open as radars; switch to bars or '
            + 'lines from the Type control on the chart itself.',
          options: [
            { value: 'profile', label: 'Profile per player, against the squad average' },
          ],
          default: ['profile'],
        },
      ],
    },
    {
      howto: 'performance-change',
      label: 'Change between assessments…',
      run: 'change',
      order: 12,
      inputs: [
        {
          name: 'rubric', kind: 'item', collection: 'rubrics', label: 'Role profile', optional: true,
          hint: 'The profile both rounds were rated against.',
        },
        {
          name: 'from', kind: 'item', collection: 'assessments', label: 'Earlier assessment',
          hint: 'The round to measure change FROM.',
        },
        {
          name: 'to', kind: 'item', collection: 'assessments', label: 'Later assessment',
          hint: 'The round to measure change TO. Change is later minus earlier, so an '
            + 'improvement is positive.',
        },
        {
          name: 'plots', kind: 'choice', label: 'Charts', multiple: true, optional: true,
          hint: 'Both rounds on one profile, rather than a chart of the differences — '
            + '"where were we, where are we" reads better than bars floating around zero.',
          options: [
            { value: 'change', label: 'Both rounds on one profile' },
          ],
          default: ['change'],
        },
      ],
    },
    {
      howto: 'performance-matches',
      label: 'Export matches to a dataset…',
      run: 'exportMatches',
      order: 18,
      inputs: [],
    },
    {
      howto: 'performance-eventrate',
      label: 'Event rate over match time…',
      run: 'eventRate',
      order: 19,
      inputs: [
        {
          name: 'time',
          kind: 'variables',
          label: 'Match minute',
          hint: 'The minute each event happened. One row per event — this is the feed your provider exports, not a summary.',
          multiple: false,
          types: ['numeric'],
          unique: true,
        },
        {
          name: 'type',
          kind: 'variables',
          label: 'Event type (optional)',
          hint: 'The column naming each event. Leave blank to count every row.',
          multiple: false,
          types: ['factor', 'string', 'numeric'],
          optional: true,
          unique: true,
        },
        {
          name: 'keep',
          kind: 'level',
          of: 'type',
          label: 'Which event',
          hint: 'The one event type to count — defensive challenges, entries into the final third.',
          optional: true,
        },
        {
          name: 'bin',
          kind: 'number',
          label: 'Minutes per interval',
          hint: 'Narrower finds a sharper change and counts fewer events in each interval. 3 over a 90-minute match gives 30 intervals.',
          default: 3,
          min: 1,
          max: 15,
        },
        {
          name: 'halfTime',
          kind: 'number',
          label: 'Half-time, in minutes (0 = none)',
          hint: 'Marked on the chart, and a change found near it is flagged — half-time is a scheduled discontinuity, so finding one there is finding the clock.',
          default: 45,
          min: 0,
          max: 200,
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
async function gather(app, wantedName, source = 'all', assessmentName = null) {
  const [rubrics, criteria, players, observations, assessments] = await Promise.all([
    all(app, 'rubrics'), all(app, 'criteria'), all(app, 'players'), all(app, 'observations'),
    all(app, 'assessments'),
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

  // Which round, if one was named. Resolved by NAME for the same reason the rubric is:
  // a script says `{"assessment": "Pre-season"}` and stays readable.
  let round = null;
  if (assessmentName) {
    const n = String(assessmentName).trim();
    round = assessments.find((a) => String(a.name).trim() === n)
      ?? assessments.find((a) => String(a.name).trim().toLowerCase() === n.toLowerCase())
      ?? null;
    if (!round) {
      return { error: assessments.length
        ? `No assessment called “${n}”. This project has: ${assessments.map((a) => `“${a.name}”`).join(', ')}.`
        : `No assessment called “${n}” — this project has none yet.` };
    }
  }
  // An observation written before assessments existed has no `assessmentId`. It is not
  // dropped: it belongs to no round, so it counts toward "all" and toward nothing
  // narrower. Silently excluding a coach's earlier work would be the worse failure.
  const inRound = (o) => (round ? o.assessmentId === round.id : true);
  const want = (o) => (source === 'all' ? true : o.source === source);
  const cell = new Map(); // `${playerId}|${criterionId}` -> {sum, n}
  for (const o of observations) {
    if (o.rubricId !== rubricId || !want(o) || !inRound(o)) continue;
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
  const rows = observations.filter((o) => o.rubricId === rubricId && want(o) && inRound(o)
    && Number.isFinite(Number(o.value)));
  return { rubric, crits, squad, rated, rows, assessments, round, valueAt, countAt, squadMean };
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
export async function profiles(app, { rubric: wanted, source = 'all', assessment = null, plots } = {}) {
  const data = await gather(app, wanted, source, assessment);
  if (data.error) { await app.results.appendError(`Player profiles: ${data.error}`); return; }
  const { rubric, crits, rated, valueAt, squadMean, round } = data;
  if (!crits.length) { await app.results.appendError(`“${rubric.name}” has no criteria yet — add some in the Performance tab.`); return; }
  if (!rated.length) {
    await app.results.appendError(round
      ? `Nobody has been rated against “${rubric.name}” in “${round.name}”.`
      : `Nobody has been rated against “${rubric.name}” yet.`);
    return;
  }

  const sourceNote = source === 'all' ? '' : ` · ${SOURCE_LABEL.get(source) ?? source} only`;
  const roundNote = round ? ` · ${round.name}` : '';
  await app.results.beginAnalysis?.(`${rubric.name}${roundNote}${sourceNote}`);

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
          mark: profileMark(crits), legend: 'right',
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
    { caption: `${rubric.name} — ratings on ${scale}${roundNote}${sourceNote}, ${rated.length} player${rated.length === 1 ? '' : 's'} rated` },
  );

  // The scale's own words, under the table that uses it. A 3 means whatever the coach
  // wrote next to the 3; printing the legend is what lets a reader who was not in the
  // room — or the same coach next season — read the numbers the way they were meant.
  const legend = anchorLegend(rubric);
  if (legend) await app.results.appendText(`_Scale: ${legend}._`);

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
/**
 * The scale points a rubric names, as `{at, label}` in ascending order.
 *
 * ## Why anchors exist
 *
 * A 0–4 scale with nothing written against the numbers is four coaches meaning four
 * different things by a 3. Anchors — "0 = never, 2 = sometimes, 4 = consistently" — are
 * the standard rubric answer, and they are the single cheapest thing that improves the
 * RATINGS rather than the analysis of them. An ICC measures how much two raters agree;
 * anchors are how you make them agree in the first place.
 *
 * ## Integer points only, and why
 *
 * A 0–4 scale with a 0.5 step has nine points, and naming all nine produces prose nobody
 * reads. Rubrics in practice anchor the whole numbers and let the halves mean "between
 * these two", which is also how a rater actually thinks. So the editor offers a row per
 * integer from min to max and the halves inherit their meaning from the neighbours.
 */
/**
 * The mark a profile chart opens as.
 *
 * **Radar by default, because that is what the field draws.** A player profile in
 * football analysis is a radar — it is how scouting reports, recruitment dashboards and
 * every public xG-era profile present exactly this data, and a tool that made a coach
 * switch to it every time would be making them translate from their own convention into
 * ours. The host's `categorical` kind still defaults to bars for everything else; this
 * is one plugin naming its own convention through `model.view`, which is the mechanism
 * that exists for it.
 *
 * It is a default, not a lock. The Type control still offers Bars and Lines on every one
 * of these charts, and lines are genuinely better for reading how far apart two
 * criteria are — a radar is better at shape, worse at magnitude.
 *
 * **Below three criteria it falls back to lines**, and that is geometry rather than
 * taste: two spokes point opposite ways and the "polygon" between them is a line through
 * the centre. Three is the fewest that encloses an area.
 */
function profileMark(criteria) {
  return (criteria?.length ?? 0) >= 3 ? 'radar' : 'line';
}

function anchorPoints(rubric) {
  const lo = Math.ceil(Number(rubric?.scaleMin) || 0);
  const hi = Math.floor(Number(rubric?.scaleMax ?? 4));
  const out = [];
  // Capped: a 0–100 scale would otherwise render a hundred inputs, which is not an
  // anchor editor, it is a denial of service on the person using it.
  for (let v = lo; v <= hi && out.length < 12; v += 1) out.push(v);
  return out;
}

/** A rubric's anchors as a Map(value → label), ignoring anything malformed. */
function anchorMap(rubric) {
  const m = new Map();
  for (const a of Array.isArray(rubric?.anchors) ? rubric.anchors : []) {
    const at = Number(a?.at);
    const label = String(a?.label ?? '').trim();
    if (Number.isFinite(at) && label) m.set(at, label);
  }
  return m;
}

/** One readable line — "0 = never · 2 = sometimes · 4 = consistently" — or null. */
function anchorLegend(rubric) {
  const m = anchorMap(rubric);
  if (!m.size) return null;
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([at, label]) => `${at} = ${label}`).join(' · ');
}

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

/**
 * What changed between two assessments (#216).
 *
 * The question a season poses, and the reason assessments exist at all. Two rounds of
 * the same rubric, differenced per player and per criterion.
 *
 * ## It reports a difference and refuses to test it
 *
 * There is no p-value here and there will not be one. One rating per cell per round is
 * not a sample of anything — a paired test across players would be testing whether the
 * SQUAD moved, which is occasionally interesting and is not what anyone asks; a test per
 * player has n = 1. What the numbers can honestly say is "this is the size of the
 * change", and the right yardstick for whether that size means anything is MDC₉₅ from
 * Scale ▸ Intraclass correlation, which is a different run against a different shape.
 * The output says so rather than leaving a coach to supply their own significance.
 */
export async function change(app, { rubric: wanted, from, to, plots } = {}) {
  if (!from || !to) {
    await app.results.appendError('Change: name the two assessments to compare.');
    return;
  }
  if (String(from).trim().toLowerCase() === String(to).trim().toLowerCase()) {
    await app.results.appendError('Change: pick two different assessments.');
    return;
  }
  const a = await gather(app, wanted, 'all', from);
  if (a.error) { await app.results.appendError(`Change: ${a.error}`); return; }
  const b = await gather(app, wanted, 'all', to);
  if (b.error) { await app.results.appendError(`Change: ${b.error}`); return; }

  const { rubric, crits } = b;
  if (!crits.length) { await app.results.appendError(`“${rubric.name}” has no criteria.`); return; }

  // Players rated in BOTH rounds. Someone who joined between them has no change to
  // report, and padding them with a zero would read as "stood still".
  const inBoth = b.squad.filter((p) =>
    crits.some((c) => a.valueAt(p.id, c.id) != null) && crits.some((c) => b.valueAt(p.id, c.id) != null));
  if (!inBoth.length) {
    await app.results.appendError(
      `No player was rated against “${rubric.name}” in both “${a.round.name}” and “${b.round.name}”.`,
    );
    return;
  }

  const delta = (p, c) => {
    const x = a.valueAt(p.id, c.id); const y = b.valueAt(p.id, c.id);
    return x == null || y == null ? null : y - x;
  };
  const sign = (v) => (v == null ? '—' : `${v > 0 ? '+' : ''}${f(v, 2)}`);

  // Per criterion, averaged over the players who have both rounds for it.
  const perCrit = crits.map((c) => {
    const ds = inBoth.map((p) => delta(p, c)).filter((v) => v != null);
    return { c, n: ds.length, mean: ds.length ? ds.reduce((x, y) => x + y, 0) / ds.length : null };
  });

  await app.results.appendTable(
    {
      columns: ['Criterion', a.round.name, b.round.name, 'Change', 'Players'],
      rows: perCrit.map(({ c, n, mean }) => {
        const x = a.squadMean.get(c.id); const y = b.squadMean.get(c.id);
        return [c.name, x == null ? '—' : f(x, 2), y == null ? '—' : f(y, 2), sign(mean), String(n)];
      }),
      rowHeaders: true,
    },
    { caption: `${rubric.name} — squad change, “${a.round.name}” → “${b.round.name}”` },
  );

  await app.results.appendTable(
    {
      columns: ['Player', ...crits.map((c) => c.name), 'Mean change'],
      rows: inBoth.map((p) => {
        const ds = crits.map((c) => delta(p, c));
        const got = ds.filter((v) => v != null);
        return [
          `${p.name}${p.number != null && p.number !== '' ? ` (#${p.number})` : ''}`,
          ...ds.map(sign),
          got.length ? sign(got.reduce((x, y) => x + y, 0) / got.length) : '—',
        ];
      }),
      rowHeaders: true,
    },
    { caption: `Per player — ${inBoth.length} rated in both rounds` },
  );

  if ([].concat(plots ?? []).includes('change')) {
    // The two rounds as two series on one profile, rather than a chart OF the
    // difference: a coach reads "where were we, where are we" far better than a bar of
    // deltas floating around zero, and this one can be flipped to a radar.
    await app.results.appendChart({
      kind: 'categorical',
      title: `${rubric.name} — ${a.round.name} vs ${b.round.name}`,
      profile: true,
      categories: crits.map((c) => ({ key: c.id, label: c.name })),
      series: [
        { key: 'from', label: a.round.name, values: crits.map((c) => a.squadMean.get(c.id) ?? null) },
        { key: 'to', label: b.round.name, values: crits.map((c) => b.squadMean.get(c.id) ?? null) },
      ],
      axes: { x: { title: 'Criterion' }, y: { title: `Squad mean (${f(Number(rubric.scaleMin) || 0, 0)}–${f(Number(rubric.scaleMax) || 4, 0)})` } },
      view: {
        // Two rounds nested as two rings is how player development is shown — the
        // later shape sitting outside the earlier one reads as progress at a glance,
        // which a pair of lines does not.
        mark: profileMark(crits), legend: 'right',
        yAxisMin: Number(rubric.scaleMin) || 0,
        yAxisMax: Number(rubric.scaleMax) || 4,
      },
    });
  }

  await app.results.appendText(
    '_These are differences, not test results, and that is deliberate: one rating per cell '
    + 'per round is not a sample, so there is nothing to compute a p-value from. To judge '
    + 'whether a change is bigger than your own measurement error, export **by rater** and '
    + 'run **Scale ▸ Intraclass correlation** — its MDC₉₅ is the smallest change that can be '
    + 'told apart from noise, and it is the honest yardstick for every number above._',
  );
}

// =============================================================================
// Handing a role profile to another coach
// =============================================================================

/**
 * A role profile as CSV — criteria, scale and anchors, and no players or ratings.
 *
 * ## Why a file, when `portable: true` already works
 *
 * Copy-to-project carries a rubric with its criteria into another project on this
 * device. That is the right mechanism and it stays. A file is the other half: the coach
 * at the next club does not have your project, and a role profile is the one thing here
 * that is genuinely meant to travel — it describes a position, not a person.
 *
 * ## What is NOT in it, by construction
 *
 * No player, no rating, no rater. Not filtered out: the export reads the rubric and its
 * criteria and never touches the other collections, which is the same rule
 * `travellingChildren` enforces for copy-to-project — a shared codebook must not carry
 * participant data, and a shared role profile must not carry children's assessments.
 *
 * ## The shape
 *
 * One table with a `type` column, because the alternative — two files, or a blank line
 * between two header rows — is worse to open in a spreadsheet, which is where a coach
 * will edit this.
 *
 *     type,name,value,order
 *     scale,min,0,
 *     scale,max,4,
 *     scale,step,0.5,
 *     anchor,never,0,
 *     anchor,consistently,4,
 *     criterion,Spatial Awareness,,0
 */
export async function exportRubricCsv(app, args = {}) {
  const rubrics = await all(app, 'rubrics');
  // An EXPORT verb is invoked with no arguments — the host's exporter bridge calls
  // `invoke(id, run, [])`, because File ▸ Export has nowhere to ask a question. So the
  // profile comes from what the workspace has selected, which is the same way CAQDAS
  // knows which codebook to write. Found by driving the real path with two profiles in
  // the project: it failed with "name the role profile", which is advice the user has no
  // way to take from a File menu.
  const picked = (await app.state.read('performance'))?.selectedRubric ?? null;
  const byState = picked ? rubrics.find((r) => r.id === picked) : null;
  const found = byState ? { rubric: byState } : resolveRubric(rubrics, args?.rubric);
  if (found.error) return { ok: false, message: found.error };
  const rubric = found.rubric;
  const criteria = (await all(app, 'criteria'))
    .filter((c) => c.rubricId === rubric.id)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

  const q = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [['type', 'name', 'value', 'order'].join(',')];
  rows.push(['scale', 'min', q(rubric.scaleMin ?? 0), ''].join(','));
  rows.push(['scale', 'max', q(rubric.scaleMax ?? 4), ''].join(','));
  rows.push(['scale', 'step', q(rubric.scaleStep ?? 0.5), ''].join(','));
  for (const [at, label] of [...anchorMap(rubric).entries()].sort((a, b) => a[0] - b[0])) {
    rows.push(['anchor', q(label), q(at), ''].join(','));
  }
  criteria.forEach((c, i) => rows.push(['criterion', q(c.name), '', String(i)].join(',')));

  return {
    filename: `${String(rubric.name).replace(/[^\w -]+/g, '').trim() || 'role-profile'}.csv`,
    mimeType: 'text/csv',
    data: new TextEncoder().encode(`${rows.join('\n')}\n`),
  };
}

/**
 * Read a role profile back from CSV, as a NEW profile.
 *
 * Always new, never a merge into an existing one. A rubric is a document: importing
 * "the midfielder profile Sam sent" on top of yours and interleaving the criteria would
 * produce something neither of you wrote, and the criteria would silently reorder. Two
 * profiles side by side is a state a coach can reason about; a merged one is not.
 */
export async function importRubricCsv(app, args = {}) {
  const file = args?.__file;
  if (!file || !file.bytes) return { ok: false, message: 'No file was supplied.' };
  const parsed = parseRubricCsv(new TextDecoder().decode(file.bytes));
  if (parsed.error) return { ok: false, message: parsed.error };

  const taken = new Set((await all(app, 'rubrics')).map((r) => String(r.name)));
  const base = parsed.name || String(file.name || 'Imported profile').replace(/\.[^.]+$/, '');
  const name = uniqueName(base, taken, { start: 2 });

  const rubricId = uid('rub');
  await app.items.put('rubrics', rubricId, {
    name,
    scaleMin: parsed.scaleMin, scaleMax: parsed.scaleMax, scaleStep: parsed.scaleStep,
    ...(parsed.anchors.length ? { anchors: parsed.anchors } : {}),
  });
  for (let i = 0; i < parsed.criteria.length; i++) {
    await app.items.put('criteria', uid('crit'), { rubricId, name: parsed.criteria[i], order: i });
  }
  return {
    ok: true,
    refresh: 'workspace',
    message: `Imported “${name}” — ${parsed.criteria.length} criteri`
      + `${parsed.criteria.length === 1 ? 'on' : 'a'} on a ${parsed.scaleMin}–${parsed.scaleMax} scale`
      + `${parsed.anchors.length ? ` with ${parsed.anchors.length} anchors` : ''}.`,
  };
}

/**
 * Parse the CSV above. Pure, and exported, because this is the part that meets a file
 * somebody else edited in a spreadsheet — which is where the surprises live.
 *
 * Deliberately forgiving in the ways a spreadsheet is careless and strict in the one way
 * that matters: unknown `type` rows are IGNORED rather than rejected (so a column of
 * notes does not break the import), but a file with no criteria is an error, because a
 * role profile with nothing in it is not a thing worth creating.
 */
export function parseRubricCsv(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) return { error: 'That file is empty.' };

  const cells = (line) => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',' || ch === '\t') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim());
  };

  const head = cells(lines[0]).map((h) => h.toLowerCase());
  const col = (n) => head.indexOf(n);
  if (col('type') < 0 || col('name') < 0) {
    return { error: 'That does not look like a role profile export — it needs `type` and `name` columns.' };
  }
  const iType = col('type'); const iName = col('name');
  const iValue = col('value'); const iOrder = col('order');

  const out = { name: '', scaleMin: 0, scaleMax: 4, scaleStep: 0.5, anchors: [], criteria: [] };
  const ordered = [];
  for (const line of lines.slice(1)) {
    const c = cells(line);
    const type = (c[iType] ?? '').toLowerCase();
    const name = c[iName] ?? '';
    const value = iValue >= 0 ? c[iValue] : '';
    if (type === 'scale') {
      const v = Number(value);
      if (!Number.isFinite(v)) continue;
      if (name.toLowerCase() === 'min') out.scaleMin = v;
      else if (name.toLowerCase() === 'max') out.scaleMax = v;
      else if (name.toLowerCase() === 'step') out.scaleStep = v;
    } else if (type === 'anchor') {
      const at = Number(value);
      if (Number.isFinite(at) && name) out.anchors.push({ at, label: name });
    } else if (type === 'criterion' && name) {
      const order = iOrder >= 0 ? Number(c[iOrder]) : NaN;
      ordered.push({ name, order: Number.isFinite(order) ? order : ordered.length });
    } else if (type === 'profile' || type === 'rubric') {
      out.name = name;
    }
    // Anything else: ignored on purpose. See the header.
  }
  if (!(out.scaleMax > out.scaleMin)) {
    return { error: `That profile's scale reads ${out.scaleMin}–${out.scaleMax}, which is not a range.` };
  }
  ordered.sort((a, b) => a.order - b.order);
  // Duplicate names collapse: two criteria called the same thing are one criterion typed
  // twice, and keeping both would give the rubric two identical spokes.
  const seen = new Set();
  for (const o of ordered) {
    const k = o.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.criteria.push(o.name);
  }
  if (!out.criteria.length) return { error: 'No criteria in that file — there is nothing to import.' };
  return out;
}

// =============================================================================
// Matches — the context a performance happened in (#219)
// =============================================================================

/**
 * Venues, as a closed list. Free text would make "A", "away", "Away (long trip)" three
 * different groups the moment anyone crosstabbed by it.
 */
const VENUES = [
  { value: 'home', label: 'Home' },
  { value: 'away', label: 'Away' },
  { value: 'neutral', label: 'Neutral' },
];
const VENUE_LABEL = new Map(VENUES.map((v) => [v.value, v.label]));

/** Open-Meteo. Free, no key, and — checked rather than assumed — `ACAO: *` on every
 * endpoint used here, with no redirect, which is what `app.web.get` requires. */
const OM = {
  geocode: 'https://geocoding-api.open-meteo.com/v1/search',
  archive: 'https://archive-api.open-meteo.com/v1/archive',
  forecast: 'https://api.open-meteo.com/v1/forecast',
  air: 'https://air-quality-api.open-meteo.com/v1/air-quality',
};

/**
 * Great-circle distance in km. Hand-rolled because it is four lines of trigonometry and
 * the alternative is a routing API, a key and a second consent prompt.
 *
 * It is **distance, not travel time**, and the output says so wherever it appears. A
 * coach's real burden is the 4 a.m. alarm and three hours on a coach, which correlates
 * with distance and is not the same thing — a 90 km trip across a city at kick-off time
 * can cost more than 200 km of empty motorway. Reporting it as "travel time" would be
 * inventing precision; reporting it as distance is a proxy the reader can discount.
 */
function haversineKm(aLat, aLon, bLat, bLon) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLon = toRad(bLon - aLon);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Fetch JSON through the host's gated `web.get`, with the failure a user can act on. */
async function getJson(app, url) {
  const res = await app.web.get(url);
  if (!res || !res.ok) {
    throw new Error(`the weather service answered ${res?.status ?? 'nothing'}. `
      + 'It may be down, or this device may be offline.');
  }
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error('the weather service sent something that is not JSON.');
  }
}

/**
 * Place name → candidates. The coach types "Fresno"; the picker shows which one.
 *
 * Three candidates rather than one, because "Fresno" is a city in California, a town in
 * Colombia and a town in Texas, and silently taking the first would attach Colombian
 * weather to a Central Valley away trip with nothing on screen to show for it.
 */
export async function geocodePlace(app, { place } = {}) {
  const q = String(place ?? '').trim();
  if (!q) return { ok: false, message: 'Type a town or city first.' };
  const url = `${OM.geocode}?name=${encodeURIComponent(q)}&count=5&language=en&format=json`;
  try {
    const d = await getJson(app, url);
    const hits = (d.results || []).map((r) => ({
      name: r.name,
      region: [r.admin1, r.country_code].filter(Boolean).join(', '),
      lat: r.latitude,
      lon: r.longitude,
      timezone: r.timezone || 'auto',
    }));
    return hits.length ? { ok: true, hits } : { ok: false, message: `Nothing found for “${q}”.` };
  } catch (e) {
    return { ok: false, message: `Could not look up “${q}” — ${e.message}` };
  }
}

/**
 * Conditions for one match, at its KICK-OFF HOUR where one is known.
 *
 * The hour matters and is the whole reason kick-off is a field: a 10 a.m. fixture and a
 * 4 p.m. fixture on the same day in the Central Valley are different games, and a daily
 * maximum flattens exactly the difference a coach is asking about. With no kick-off time
 * the day's MEAN is used and the record says which it got.
 *
 * **The fallback is the mean, not the maximum, and that choice is load-bearing.** Every
 * state column has to hold the same quantity on every row or it cannot be regressed on,
 * and a maximum is not a reading — it is the hottest moment of the day. Falling back to
 * it would make matches with no recorded kick-off time read systematically hotter than
 * matches with one, which is a bias correlated with whether the coach typed a time: a
 * confound, not noise, and one that `conditionsAt` flags without repairing. The daily
 * max and min keep their own columns, which is where an extreme belongs.
 *
 * Precipitation is the exception because it is a flow rather than a state. Millimetres
 * in one hour and millimetres over a day differ by a factor of about twenty-four, so
 * there is no fallback that keeps the scale; it is ALWAYS the day's total, on every row.
 * "Did it rain on match day" is the usable variable anyway — an hourly figure reads zero
 * through most of a wet day.
 *
 * **Archive or forecast, chosen by date.** The archive is reanalysis and lags a few days;
 * the forecast endpoint covers recent past and future. Picking the wrong one returns an
 * empty series rather than an error, which would look like "no weather that day".
 */
export async function fetchConditions(app, { match, today = null } = {}) {
  const date = String(match?.date ?? '').trim();
  if (!date) return { ok: false, message: 'That match has no date.' };
  // `Number(null)` is 0 and 0 is finite, so a bare `Number.isFinite(Number(lat))` lets a
  // match with NO location through and fetches the weather at 0°N 0°E — a point in the
  // Gulf of Guinea, returned with every field populated and nothing to suggest it is not
  // your fixture. Found by a test asserting the refusal, which is the only way a wrong
  // answer this plausible gets caught.
  const coord = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  if (coord(match?.lat) === null || coord(match?.lon) === null) {
    return { ok: false, message: 'That match has no location — look one up first.' };
  }
  const lat = coord(match.lat);
  const lon = coord(match.lon);
  const tz = encodeURIComponent(match.timezone || 'auto');
  // The archive trails real time by a few days; anything inside that window (or ahead of
  // it) has to come from the forecast endpoint, which keeps ~3 months of recent past.
  const ARCHIVE_LAG_DAYS = 6;
  const now = today ? new Date(today) : new Date();
  const ageDays = (now - new Date(`${date}T12:00:00Z`)) / 86400000;
  const base = ageDays > ARCHIVE_LAG_DAYS ? OM.archive : OM.forecast;

  const common = `latitude=${lat}&longitude=${lon}&start_date=${date}&end_date=${date}&timezone=${tz}`;
  const wxUrl = `${base}?${common}`
    + '&hourly=temperature_2m,precipitation,wind_speed_10m,relative_humidity_2m'
    + '&daily=temperature_2m_max,temperature_2m_min,precipitation_sum';
  const aqUrl = `${OM.air}?${common}&hourly=us_aqi,pm2_5`;

  try {
    const [wx, aq] = await Promise.all([getJson(app, wxUrl), getJson(app, aqUrl)]);
    const hour = kickoffHour(match.kickoff);
    const atHour = (block, key) => {
      if (hour == null || !block?.hourly?.time) return null;
      const i = block.hourly.time.findIndex((t) => String(t).slice(11, 13) === String(hour).padStart(2, '0'));
      const v = i >= 0 ? block.hourly[key]?.[i] : null;
      return Number.isFinite(v) ? v : null;
    };
    const day = (key) => {
      const v = wx?.daily?.[key]?.[0];
      return Number.isFinite(v) ? v : null;
    };
    const meanOf = (arr) => {
      const xs = (arr || []).filter((v) => Number.isFinite(v));
      return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
    };

    const atKickoff = hour != null;
    // Kick-off hour, else the day's mean — the same quantity either way. See the note on
    // this function about why it is never the maximum.
    const state = (block, key) => atHour(block, key) ?? meanOf(block?.hourly?.[key]);
    // A mean of integers is not an integer, and "AQI 63.17" is precision the index does
    // not have. Round each column to what the instrument actually resolves.
    const to = (dp, v) => (v == null ? null : Number(v.toFixed(dp)));

    const fields = {
      tempC: to(1, state(wx, 'temperature_2m')),
      tempMaxC: to(1, day('temperature_2m_max')),
      tempMinC: to(1, day('temperature_2m_min')),
      // Always the day's total: see the note above. No `conditionsAt` branch.
      precipMm: to(1, day('precipitation_sum')),
      windKph: to(1, state(wx, 'wind_speed_10m')),
      humidity: to(0, state(wx, 'relative_humidity_2m')),
      aqi: to(0, state(aq, 'us_aqi')),
      pm25: to(1, state(aq, 'pm2_5')),
      // WHICH of the two it is, recorded with the numbers. Both are readings on the
      // same scale now, so mixing them costs precision rather than meaning — but a
      // day-mean is still a blunter instrument than the hour itself, and nothing else
      // on the record would tell a reader which they were looking at.
      conditionsAt: atKickoff ? 'kickoff' : 'daily',
      conditionsSource: base === OM.archive ? 'archive' : 'forecast',
    };
    if (Object.values(fields).every((v) => v == null || typeof v === 'string')) {
      return { ok: false, message: `No weather on record for ${date} at that location.` };
    }
    return { ok: true, fields };
  } catch (e) {
    return { ok: false, message: `Could not fetch conditions — ${e.message}` };
  }
}

/**
 * The Add-a-match form, as a value.
 *
 * Exported and pure so the field set can be tested without a DOM — but the reason it is
 * a *function* rather than an object literal at the call site is sequencing. Reading the
 * inputs in one argument list means the snapshot cannot drift apart from the clear that
 * follows it, which is exactly the bug this replaced: `kickoff` was read after the form
 * had been reset and every match saved an empty one.
 */
export function matchFromForm({ date, opponent, kickoff, venue } = {}) {
  const d = String(date ?? '').trim();
  const o = String(opponent ?? '').trim();
  // A date or an opponent — either alone identifies the fixture well enough to start
  // from, and a coach entering a season often has one before the other.
  if (!d && !o) return { ok: false, message: 'A match needs at least a date or an opponent.' };
  return {
    ok: true,
    fields: {
      date: d,
      opponent: o,
      kickoff: String(kickoff ?? '').trim(),
      venue: String(venue ?? 'home'),
      place: '', lat: null, lon: null,
    },
  };
}

/** "14:30" → 14. Null for anything unparseable, which means "use the day average". */
function kickoffHour(kickoff) {
  const m = /^(\d{1,2})\s*:/.exec(String(kickoff ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : null;
}

/** Matches in date order, oldest first — the order a season happened in. */
async function allMatches(app) {
  const rows = await all(app, 'matches');
  return rows.sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))
    || String(a.opponent || '').localeCompare(String(b.opponent || '')));
}

/**
 * Matches as a dataset — one row per match, every condition as a column (#219).
 *
 * This plugin computes no trend and fits no model, deliberately. "Does the squad rate
 * worse after a long trip?" is a regression, "do morning kick-offs differ from
 * afternoon ones?" is a comparison of means, and "does AQI track performance?" is a
 * correlation — CrossTab already does all three, better than a bespoke copy would, and
 * each one logged as its own analysis. What was missing was never the statistics. It was
 * a table with a row per match and the conditions on it.
 *
 * **`kickoffHour` is a column of its own** because the question the owner asked is about
 * time of day, and nothing can group by an hour that is buried inside "14:30". Same for
 * `distanceKm`: travel burden is the variable, the place name is not.
 *
 * `assessment` is here so ratings join to conditions. An assessment that names a match
 * is what turns two separate tables into one analysable thing — without it a coach can
 * see the weather and see the ratings and has no way to put them side by side.
 */
export async function exportMatches(app) {
  const matches = await allMatches(app);
  if (!matches.length) {
    await app.results.appendError('No matches recorded yet — add them in the Matches tab.');
    return;
  }
  const assessments = await all(app, 'assessments');
  const byMatch = new Map();
  for (const a of assessments) if (a.matchId) byMatch.set(a.matchId, a);

  const home = (await app.state.read('performance-matches'))?.home ?? null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

  const rows = matches.map((m) => ({
    date: String(m.date ?? ''),
    opponent: String(m.opponent ?? ''),
    venue: VENUE_LABEL.get(m.venue) ?? '',
    place: String(m.place ?? ''),
    kickoff: String(m.kickoff ?? ''),
    // The hour as a NUMBER, so it can be grouped, correlated and plotted. "14:30" cannot.
    kickoffHour: kickoffHour(m.kickoff),
    distanceKm: num(m.distanceKm)
      ?? (home && num(m.lat) != null && num(m.lon) != null
        ? Math.round(haversineKm(home.lat, home.lon, num(m.lat), num(m.lon)))
        : null),
    tempC: num(m.tempC),
    tempMaxC: num(m.tempMaxC),
    tempMinC: num(m.tempMinC),
    precipMm: num(m.precipMm),
    windKph: num(m.windKph),
    humidity: num(m.humidity),
    aqi: num(m.aqi),
    pm25: num(m.pm25),
    conditionsAt: String(m.conditionsAt ?? ''),
    assessment: byMatch.get(m.id)?.name ?? '',
  }));

  const col = (k) => rows.map((r) => r[k]);
  const S = (name, label) => ({ name, type: 'string', label });
  const N = (name, label) => ({ name, type: 'number', label });
  await app.data.create({
    name: 'Matches',
    variables: [
      S('date', 'Date'), S('opponent', 'Opponent'), S('venue', 'Venue'), S('place', 'Place'),
      S('kickoff', 'Kick-off'), N('kickoffHour', 'Kick-off hour'),
      N('distanceKm', 'Distance from home (km)'),
      N('tempC', 'Temperature (°C)'), N('tempMaxC', 'Temperature, daily max (°C)'),
      N('tempMinC', 'Temperature, daily min (°C)'),
      N('precipMm', 'Precipitation (mm)'), N('windKph', 'Wind (km/h)'),
      N('humidity', 'Humidity (%)'),
      N('aqi', 'US AQI'), N('pm25', 'PM2.5 (µg/m³)'),
      S('conditionsAt', 'Conditions measured at'), S('assessment', 'Assessment'),
    ],
    columns: Object.fromEntries(Object.keys(rows[0]).map((k) => [k, col(k)])),
  });

  const withWx = rows.filter((r) => r.tempC != null).length;
  const linked = rows.filter((r) => r.assessment).length;
  await app.results.appendText(
    `**${rows.length} match${rows.length === 1 ? '' : 'es'}**, one row each. `
    + `${withWx} ${withWx === 1 ? 'has' : 'have'} weather and air quality; `
    + `${linked} ${linked === 1 ? 'is' : 'are'} linked to an assessment. It is the active dataset.`,
  );
  if (withWx < rows.length) {
    await app.results.appendText(
      '_Matches without conditions were never fetched, or had no location. Fetch them from '
      + 'the Matches tab — the numbers are stored in the project once, so an analysis '
      + 'replays years later without the weather service being involved._',
    );
  }
  if (!linked) {
    await app.results.appendText(
      '_No match is linked to an assessment yet, so ratings cannot be joined to these '
      + 'conditions. Set the match on an assessment in the Performance tab, export both, '
      + 'and Transform ▸ Join with another dataset… puts them side by side._',
    );
  }
  // Said once, plainly, because this is a table that invites exactly this mistake:
  // eighteen matches is eighteen rows, and a correlation on eighteen points with the
  // weather as one of them will find something whether or not anything is there.
  await app.results.appendText(
    `_A season is **${rows.length} ${rows.length === 1 ? 'row' : 'rows'}**. That is enough `
    + 'to describe and to notice, and not enough to conclude: with this many matches an '
    + 'apparent effect of heat, air quality or travel is as likely to be the two or three '
    + 'unusual fixtures as a pattern. Treat what you find here as a question to take into '
    + 'next season, not an answer._',
  );
}

/**
 * Events per interval of match time, and where that rate changed (#220).
 *
 * The question this exists for, in the coach's words: *"let's see the cumulative
 * defensive challenges of the match over time… now where did the slope significantly
 * change? That's the answer — defensive challenges accelerated 12–14 min into H1."*
 *
 * ## Why it does NOT draw the cumulative curve he described
 *
 * Because the cumulative curve is the one shape you cannot do statistics on. A running
 * total's errors accumulate by construction — minute 41 contains minute 40 — so its
 * residuals are a random walk, every confidence interval computed from them is far too
 * narrow, and the p-value is uninterpretable. Eyeballing a cumulative curve for a bend
 * is a reasonable thing a coach already does; *testing* one is not.
 *
 * Differencing it gives the rate per interval, which asks the identical question —
 * when did the rate change? — of data that can answer it. It is also the easier picture
 * to read: a change in a rate is a step, where the same change in a cumulative curve is
 * a subtle difference in curvature that the eye is bad at.
 *
 * ## Counts, not measurements
 *
 * Events per interval are counts, so this asks `builtin-changepoint` for a **Poisson**
 * fit. At three minutes a bin a busy event type runs one to four per interval, where a
 * Gaussian fit has intervals that are too narrow and can predict a negative rate. The
 * "slope" then comes back as a rate multiplier per minute, which is also the more useful
 * sentence: *the rate went up by a factor of 1.4 per minute from the 12th*.
 *
 * ## Half-time is the clock, not a finding
 *
 * A 90-minute match has a scheduled discontinuity in the middle of it, and a change
 * detected there is the fixture's structure rather than anything about the players. It
 * is marked, and a change that lands near it is flagged — the interesting ones are the
 * changes the calendar does not predict.
 */
export async function eventRate(app, { time: tName, type: typeName, keep, bin = 3, halfTime = 45 }) {
  if (!tName) { await app.results.appendError('Event rate: choose the column holding the match minute.'); return; }
  const width = Math.max(1, Math.min(15, Number(bin) || 3));
  const ht = Number(halfTime) || 0;

  const wanted = typeName ? [tName, typeName] : [tName];
  const cols = await app.data.getColumns({ variables: wanted });
  const mins = (cols[tName] || []).map(Number);
  const types = typeName ? (cols[typeName] || []).map((v) => (v == null ? '' : String(v))) : null;

  // The filter, if one was asked for. `keep` is a LEVEL of the type column, recorded in
  // the log rather than prompted for mid-run, so the analysis replays.
  const want = keep == null || keep === '' ? null : String(keep);
  const chosen = [];
  for (let i = 0; i < mins.length; i++) {
    if (!Number.isFinite(mins[i])) continue;
    if (want !== null && types && types[i] !== want) continue;
    chosen.push(mins[i]);
  }
  if (chosen.length < 20) {
    await app.results.appendError(
      `Event rate: ${chosen.length} event${chosen.length === 1 ? '' : 's'} is too few to find a change in the rate. `
      + (want !== null ? `Nothing matched “${want}”, or that event is rare — try counting every event, or a commoner one.`
        : 'This wants an event feed: one row per event, hundreds of them.'),
    );
    return;
  }

  // Bin from zero rather than from the first event, so two matches are comparable and
  // a quiet opening ten minutes is visible as low counts rather than missing from the
  // series altogether. Empty intervals are real zeros and must be kept: dropping them
  // is how a lull turns into a straight line.
  const last = Math.max(...chosen);
  const nBins = Math.ceil((last + 0.0001) / width);
  const counts = new Array(nBins).fill(0);
  for (const m of chosen) {
    const b = Math.min(nBins - 1, Math.max(0, Math.floor(m / width)));
    counts[b] += 1;
  }
  const mid = counts.map((_c, i) => i * width + width / 2);
  const perMin = counts.map((c) => c / width);

  const what = want !== null ? `“${want}”` : 'events';
  const name = `${want !== null ? want : 'Event'} rate per ${width} min`;

  await app.data.create({
    name,
    variables: [
      { name: 'interval', label: 'Interval (from, minutes)', type: 'number' },
      { name: 'minute', label: 'Minute (interval midpoint)', type: 'number' },
      { name: 'count', label: `Events in the interval`, type: 'number' },
      { name: 'perMinute', label: 'Events per minute', type: 'number' },
    ],
    columns: {
      interval: counts.map((_c, i) => i * width),
      minute: mid,
      count: counts,
      perMinute: perMin,
    },
  });

  const total = chosen.length;
  const mean = total / nBins;
  await app.results.appendText(
    `**${total} ${what}** across ${nBins} intervals of ${width} ${width === 1 ? 'minute' : 'minutes'}, `
    + `a mean of ${f(mean, 2)} per interval. “${name}” is the active dataset.`,
  );

  // Said before the analysis rather than after it, because it is the reason the series
  // being analysed is not the one the question was asked about.
  await app.results.appendText(
    '_This is the **rate per interval**, not the running total. A cumulative curve cannot be '
    + 'tested — its errors accumulate by construction, so its residuals are a random walk and '
    + 'every interval computed from them is far too narrow. The rate asks the same question of '
    + 'data that can answer it, and a change in a rate is a step rather than a subtle bend._',
  );

  if (mean < 1) {
    await app.results.appendText(
      `⚠️ _At ${f(mean, 2)} events per interval most intervals are empty or hold one event, which is `
      + 'close to the floor of what a rate can be estimated from. Widen the interval, or accept that only '
      + 'a large change will be visible._',
    );
  }

  const res = await app.run.analysis('builtin-changepoint.segmented', {
    inputs: { y: 'count', x: 'minute', breaks: 1, family: 'poisson', plots: ['fit'] },
  });
  if (!res || res.ok === false) {
    await app.results.appendError(
      'Finding the change needs the Change detection plugin, which is not active. Turn it on in '
      + `Edit ▸ Plugins and run this again. The data is ready either way — “${name}” is the active `
      + 'dataset, one row per interval, and Time Series ▸ Change in slope on `count` against `minute` '
      + '(as a count) is exactly what this would have run.',
    );
    return;
  }

  // The model's own bias, stated rather than left for the reader to discover. Measured
  // on spike/make-event-feed.R, where the rate steps from 0.35 to 1.10 at minute 12:
  // this fit puts the change at 15.4 (interval 7.7 to 23.2, which does contain 12).
  await app.results.appendText(
    '_The fit is a **ramp**, not a step: the rate is modelled as changing direction rather than '
    + 'jumping. If what actually happened was abrupt — a sending-off, a substitution, a shape '
    + 'change at the whistle — the estimate sits a little **after** the real moment, because a '
    + 'ramp has to climb to the new level. Read the interval rather than the point, and take the '
    + 'early end of it seriously._\n\n'
    + '_This is still the better of the two models here, and that was measured rather than assumed: '
    + 'on a feed whose rate steps at minute 12, this gives an interval containing 12 where '
    + 'Bai–Perron — which does allow a step — gives one that excludes it. Counts want a Poisson '
    + 'likelihood more than they want a step._',
  );

  // The framing the statistics cannot supply: match time, and the clock.
  if (ht > 0) {
    await app.results.appendText(
      `_Half-time is minute ${f(ht, 0)}. A change found within a few minutes of it is the **fixture's own **`
      + 'structure — the clock stops, players rest, and the second half starts differently — rather than '
      + 'something about how the match was being played. The changes worth acting on are the ones the '
      + 'schedule does not predict._',
    );
  }
  await app.results.appendText(
    '_One match is one match. A change here describes **this** fixture; whether it is how the side plays '
    + 'is a question about twenty of them, and the way to ask it is to run this per match and compare where '
    + 'the changes land. Reading a pattern off a single match is the commonest way to be confidently wrong '
    + 'about a squad._',
  );
}

/**
 * The Matches tab — fixtures and the conditions they were played in (#219).
 *
 * A second tab rather than a fourth panel on the first one. Recording fixtures is a
 * different job from rating players, it happens at a different time, and the rating tab
 * is already three panels deep on a phone.
 */
async function mountMatches(app, root) {
  app.std?.injectStdlibStyles?.(document);
  root.textContent = '';

  const css = (el, s) => { for (const k of Object.keys(s)) el.style[k] = s[k]; return el; };
  const el = (tag, opts = {}) => {
    const n = document.createElement(tag);
    if (opts.text != null) n.textContent = opts.text;
    if (opts.cls) n.className = opts.cls;
    if (opts.style) css(n, opts.style);
    return n;
  };

  let matches = [];
  let home = null;
  let queue = Promise.resolve();
  const serialise = (work) => { queue = queue.then(work, work); return queue; };

  async function reload() {
    matches = await allMatches(app);
    home = (await app.state.get())?.home ?? null;
  }

  const wrap = el('div', { style: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' } });
  wrap.append(el('h2', { text: 'Matches', style: { margin: '0', fontSize: '18px', fontWeight: '500' } }));
  wrap.append(el('p', {
    text: 'The context a performance happened in: when, against whom, where, and what the '
      + 'weather and air quality were. Conditions are fetched once and stored in the project, '
      + 'so an analysis still replays years from now.',
    style: { margin: '0', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45', maxWidth: '60ch' },
  }));

  const homeBox = el('section');
  const addBox = el('section');
  const listBox = el('section');
  wrap.append(homeBox, addBox, listBox);
  root.append(wrap);

  const note = (t) => el('p', { text: t, style: { margin: '0 0 8px', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45' } });
  const head = (t) => el('h3', { text: t, style: { margin: '0 0 6px', fontSize: '14px', fontWeight: '600' } });
  const status = el('div', { style: { fontSize: '12px', color: 'var(--ct-muted)', minHeight: '16px', margin: '6px 0' } });

  // ── where home is, for the travel-distance column ────────────────────────
  function renderHome() {
    homeBox.textContent = '';
    homeBox.append(head('Home ground'));
    homeBox.append(note(home
      ? `Set to ${home.label}. Distance to each away match is measured from here — straight-line, not drive time.`
      : 'Set this to get a travel-distance column. It is straight-line distance, which is a '
        + 'rough proxy for travel burden and not the same as time in a coach.'));
    const row = el('div', { cls: 'ct-row' });
    const input = el('input', { cls: 'ct-field' });
    input.placeholder = home ? home.label : 'Town or city of your home ground';
    css(input, { flex: '1 1 180px' });
    const btn = el('button', { cls: 'ct-btn', text: home ? 'Change' : 'Set' });
    btn.type = 'button';
    btn.addEventListener('click', () => void lookupInto(input.value, async (hit) => {
      home = { label: `${hit.name}${hit.region ? `, ${hit.region}` : ''}`, lat: hit.lat, lon: hit.lon };
      await app.state.set({ ...(await app.state.get()) ?? {}, home });
      input.value = '';
      await reload(); renderAll();
    }));
    row.append(input, btn);
    homeBox.append(row);
  }

  /** Geocode, then let the user pick which "Fresno" they meant. */
  async function lookupInto(place, onPick) {
    status.textContent = `Looking up “${String(place).trim()}”…`;
    const res = await geocodePlace(app, { place });
    if (!res.ok) { status.textContent = res.message; return; }
    status.textContent = '';
    const box = el('div', { style: { margin: '6px 0 10px' } });
    box.append(note('Which one?'));
    for (const hit of res.hits) {
      const b = el('button', { cls: 'ct-btn', text: `${hit.name}${hit.region ? ` · ${hit.region}` : ''}` });
      b.type = 'button';
      css(b, { display: 'block', width: '100%', textAlign: 'left', marginBottom: '4px' });
      b.addEventListener('click', () => { box.remove(); void onPick(hit); });
      box.append(b);
    }
    status.after(box);
  }

  // ── add a match ──────────────────────────────────────────────────────────
  function renderAdd() {
    addBox.textContent = '';
    addBox.append(head('Add a match'));
    const row = el('div', { cls: 'ct-row' });
    const date = el('input', { cls: 'ct-field' }); date.type = 'date'; css(date, { width: '150px' });
    const opp = el('input', { cls: 'ct-field' }); opp.placeholder = 'Opponent'; css(opp, { flex: '1 1 140px' });
    const kick = el('input', { cls: 'ct-field' }); kick.type = 'time'; css(kick, { width: '120px' });
    const venue = el('select', { cls: 'ct-field' });
    for (const v of VENUES) {
      const o = document.createElement('option');
      o.value = v.value; o.textContent = v.label;
      venue.append(o);
    }
    const add = el('button', { cls: 'ct-btn', text: 'Add' });
    add.type = 'button';
    add.addEventListener('click', () => {
      // One call reads EVERY input, so the whole form is captured before anything is
      // cleared. The first version read `kick.value` and `venue.value` inside the async
      // closure below, which runs after the clear — so every match saved an empty
      // kick-off, and the hour-selection code that is the entire reason kick-off is a
      // field never ran for a real user. Venue survived only by the accident of not
      // being cleared. No unit test could see it: they build the match object directly
      // and never touch the form. Gathering in one argument list is what makes the
      // ordering unexpressible rather than merely currently-correct.
      const got = matchFromForm({
        date: date.value, opponent: opp.value, kickoff: kick.value, venue: venue.value,
      });
      if (!got.ok) { status.textContent = got.message; return; }
      date.value = ''; opp.value = ''; kick.value = '';
      serialise(async () => {
        await app.items.put('matches', uid('mch'), got.fields);
        await reload(); renderAll();
      });
    });
    row.append(date, opp, kick, venue, add);
    addBox.append(row, status);
  }

  // ── the fixture list ─────────────────────────────────────────────────────
  function renderList() {
    listBox.textContent = '';
    if (!matches.length) {
      listBox.append(note('No matches yet. Add one above, then give it a location and fetch the conditions.'));
      return;
    }
    const scroll = el('div', { style: { overflowX: 'auto' } });
    const table = el('table');
    css(table, { borderCollapse: 'collapse', fontSize: '13px', width: '100%' });
    const hr = el('tr');
    for (const h of ['Date', 'Opponent', 'Venue', 'Kick-off', 'Place', 'Conditions', '']) {
      const th = el('th', { text: h });
      css(th, { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--ct-line)', fontWeight: '500', whiteSpace: 'nowrap' });
      hr.append(th);
    }
    const thead = el('thead'); thead.append(hr); table.append(thead);
    const tb = el('tbody');

    for (const m of matches) {
      const tr = el('tr');
      const cell = (child) => {
        const td = el('td');
        css(td, { padding: '4px 8px', borderBottom: '1px solid var(--ct-line)', verticalAlign: 'middle' });
        td.append(child);
        return td;
      };
      tr.append(cell(el('span', { text: m.date || '—' })));
      tr.append(cell(el('span', { text: m.opponent || '—' })));
      tr.append(cell(el('span', { text: VENUE_LABEL.get(m.venue) ?? '—' })));
      tr.append(cell(el('span', { text: m.kickoff || '—' })));

      // Place: shows what it is, or a box to look one up.
      if (m.place) {
        const far = home && Number.isFinite(Number(m.lat))
          ? ` · ${Math.round(haversineKm(home.lat, home.lon, Number(m.lat), Number(m.lon)))} km`
          : '';
        tr.append(cell(el('span', { text: `${m.place}${far}` })));
      } else {
        const inp = el('input', { cls: 'ct-field' });
        inp.placeholder = 'Town or city';
        css(inp, { width: '150px' });
        const go = el('button', { cls: 'ct-btn', text: 'Find' });
        go.type = 'button';
        go.addEventListener('click', () => void lookupInto(inp.value, async (hit) => {
          await app.items.put('matches', m.id, {
            place: `${hit.name}${hit.region ? `, ${hit.region}` : ''}`,
            lat: hit.lat, lon: hit.lon, timezone: hit.timezone,
          });
          await reload(); renderAll();
        }));
        const box = el('div', { cls: 'ct-row' });
        box.append(inp, go);
        tr.append(cell(box));
      }

      // Conditions: the numbers, or the button that fetches them.
      if (m.tempC != null || m.aqi != null) {
        const bits = [
          m.tempC != null ? `${f(Number(m.tempC), 1)}°C` : null,
          m.precipMm != null && Number(m.precipMm) > 0 ? `${f(Number(m.precipMm), 1)} mm` : null,
          m.windKph != null ? `${f(Number(m.windKph), 0)} km/h` : null,
          m.aqi != null ? `AQI ${f(Number(m.aqi), 0)}` : null,
        ].filter(Boolean);
        const wrapSpan = el('div');
        wrapSpan.append(el('span', { text: bits.join(' · ') }));
        // Which quantity these are, in visible text. It was also a `title`, which was
        // either redundant with this line or — if this line ever went — silent to touch,
        // keyboard and screen readers alike. One of the two had to go and it was never
        // going to be the visible one.
        wrapSpan.append(el('div', {
          text: m.conditionsAt === 'kickoff' ? 'at kick-off' : 'day average',
          style: { fontSize: '11px', color: 'var(--ct-muted)' },
        }));
        tr.append(cell(wrapSpan));
      } else {
        const b = el('button', { cls: 'ct-btn', text: 'Fetch' });
        b.type = 'button';
        b.disabled = !m.date || !Number.isFinite(Number(m.lat));
        if (b.disabled) b.title = 'Needs a date and a location first';
        b.addEventListener('click', () => {
          status.textContent = `Fetching conditions for ${m.opponent || m.date}…`;
          serialise(async () => {
            const res = await fetchConditions(app, { match: m });
            if (!res.ok) { status.textContent = res.message; return; }
            await app.items.put('matches', m.id, { ...res.fields, fetchedAt: new Date().toISOString() });
            status.textContent = '';
            await reload(); renderAll();
          });
        });
        tr.append(cell(b));
      }

      const del = el('button', { cls: 'ct-btn', text: '✕' });
      del.type = 'button';
      del.setAttribute('aria-label', `Remove the match against ${m.opponent || m.date}`);
      css(del, { padding: '4px 8px', minWidth: '32px', color: 'var(--ct-muted)' });
      del.addEventListener('click', () => serialise(async () => {
        await app.items.remove('matches', m.id);
        await reload(); renderAll();
      }));
      tr.append(cell(del));
      tb.append(tr);
    }
    table.append(tb);
    scroll.append(table);
    listBox.append(scroll);

    const fetched = matches.filter((m) => m.tempC != null).length;
    listBox.append(el('p', {
      text: `${fetched} of ${matches.length} ${fetched === 1 ? 'match has' : 'matches have'} conditions. `
        + 'Fetching asks for permission the first time, and only ever reaches the weather '
        + 'service — your ratings never leave the device.',
      style: { margin: '10px 0 0', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45' },
    }));
  }

  function renderAll() { renderHome(); renderAdd(); renderList(); }
  await reload();
  renderAll();
}

// =============================================================================
// Workspace
// =============================================================================

export const workspace = {
  /**
   * One module, two tabs. The host passes `{id, title}` third, which is how a plugin
   * declaring several workspaces knows which one is being mounted.
   */
  async mount(app, root, info = {}) {
    if (info.id === "performance-matches") return mountMatches(app, root);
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
    let rubrics = []; let criteria = []; let players = []; let observations = []; let assessments = [];
    let matchList = [];
    let selectedAssessment = null;
    let selectedRubric = null;
    let source = SOURCES[0].value;

    async function reload() {
      [rubrics, criteria, players, observations, assessments] = await Promise.all([
        all(app, 'rubrics'), all(app, 'criteria'), all(app, 'players'), all(app, 'observations'),
        all(app, 'assessments'),
      ]);
      matchList = await allMatches(app);
      assessments.sort((a, b) => String(a.date || '').localeCompare(String(b.date || ''))
        || String(a.name || '').localeCompare(String(b.name || '')));
      if (selectedAssessment && !assessments.some((a) => a.id === selectedAssessment)) selectedAssessment = null;
      // Default to the LATEST round, which is the one a coach is rating into today.
      if (!selectedAssessment && assessments.length) selectedAssessment = assessments[assessments.length - 1].id;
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
      await app.state.set({ selectedRubric: id });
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
    // Order is load-bearing, and getting it wrong cost a tester their first attempt.
    // The criteria list and its add box come FIRST because criteria are required — you
    // cannot rate anybody without them — and the anchors block comes last because it is
    // optional. Reversed, the numbered anchor rows sat directly above "New criterion"
    // and read as the criteria already added; on a phone, where the "what the numbers
    // mean" heading scrolls off, they are indistinguishable. The first person to open
    // this on a phone typed their scale labels in and was told the profile had no
    // criteria, which was true and useless.
    //
    // Three containers rather than two so the add box can stay BETWEEN them and still be
    // the stable never-rebuilt element the focus fix depends on.
    const anchorBox = el('div');
    critBox.append(critList, critAdd, anchorBox);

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
        pick.addEventListener('click', () => {
          selectedRubric = r.id;
          // Persisted so File ▸ Export ▸ Role profile knows which one you mean. Written
          // HERE, on a click, and never during mount or from the auto-select in
          // `reload()` — a derived default saved over real state is the clobber this
          // workspace contract warns about.
          serialise(() => app.state.set({ selectedRubric: r.id }));
          renderAll();
        });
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

      // WHAT THE NUMBERS MEAN. A 0-4 scale with nothing written against it is four
      // coaches meaning four different things by a 3, and this is the cheapest thing in
      // the whole plugin that improves the RATINGS rather than the analysis of them.
      // Whole numbers only — see `anchorPoints` for why the halves are left to inherit.
      const crits = criteria.filter((c) => c.rubricId === r.id).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      if (!crits.length) {
        // An empty list that renders nothing is an empty list nobody can see — and the
        // space it leaves is what the anchors used to fill.
        critList.append(el('p', {
          text: 'No criteria yet. Add the behaviours you want to rate — each one becomes a column in the grid and a spoke on the radar.',
          style: { margin: '0 0 6px', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45' },
        }));
      }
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

      // ── what the numbers mean, AFTER the criteria and their add box ────────
      //
      // Optional, and placed where optional things go. A 0-4 scale with nothing written
      // against it is four coaches meaning four different things by a 3, so this is
      // worth having — but it is not what you must do first, and when it rendered first
      // it was mistaken for the criteria list by the first person to try the plugin.
      //
      // Whole numbers only; see `anchorPoints`. Rows read as definitions ("3 =") rather
      // than as a numbered list, because a numbered list is exactly what the criteria
      // above are and the two must not look alike.
      anchorBox.textContent = '';
      const anchors = anchorMap(r);
      const points = anchorPoints(r);
      if (points.length) {
        anchorBox.append(el('div', {
          text: `What the ratings mean · optional`,
          style: {
            fontSize: '12px', color: 'var(--ct-muted)', fontWeight: '600',
            margin: '14px 0 2px', paddingTop: '10px', borderTop: '1px solid var(--ct-line)',
          },
        }));
        anchorBox.append(el('div', {
          text: `Label the points of the ${f(Number(r.scaleMin) || 0, 0)}–${f(Number(r.scaleMax ?? 4), 0)} scale, so a 3 means the same thing to everyone rating.`,
          style: { fontSize: '12px', color: 'var(--ct-muted)', margin: '0 0 8px', lineHeight: '1.45' },
        }));
        for (const at of points) {
          const row = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '4px' } });
          row.append(el('span', {
            text: `${at} =`,
            style: { fontSize: '12px', color: 'var(--ct-muted)', minWidth: '28px', textAlign: 'right' },
          }));
          const inp = fieldInput(anchors.get(at) ?? '', (v) => serialise(async () => {
            const next = new Map(anchorMap(r));
            const label = String(v || '').trim();
            if (label) next.set(at, label); else next.delete(at);
            await put('rubrics', r.id, {
              anchors: [...next.entries()].sort((x, y) => x[0] - y[0]).map(([a, l]) => ({ at: a, label: l })),
            });
            await reload(); renderAll();
          }), { width: 'auto', placeholder: at === points[0] ? 'e.g. never' : '' });
          css(inp, { flex: '1 1 auto' });
          row.append(inp);
          anchorBox.append(row);
        }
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

      // WHICH ROUND. First, because it is the coarser choice: a coach picks the session
      // before they pick which hat they are wearing within it.
      const roundRow = el('div', { cls: 'ct-row', style: { alignItems: 'center', marginBottom: '8px' } });
      roundRow.append(el('span', { text: 'Assessment', style: { fontSize: '12px', color: 'var(--ct-muted)' } }));
      if (assessments.length) {
        const asel = el('select', { cls: 'ct-field' });
        for (const a of assessments) {
          const o = document.createElement('option');
          o.value = a.id;
          o.textContent = a.date ? `${a.name} — ${a.date}` : a.name;
          if (a.id === selectedAssessment) o.selected = true;
          asel.append(o);
        }
        asel.addEventListener('change', () => { selectedAssessment = asel.value; renderGrid(); });
        roundRow.append(asel);
      } else {
        roundRow.append(el('span', {
          text: 'None yet — ratings are recorded without a round until you add one.',
          style: { fontSize: '12px', color: 'var(--ct-muted)' },
        }));
      }
      // Built inline rather than through `addBox` because it is two fields, and there is
      // no burst of them to protect a focused input against.
      const newName = el('input', { cls: 'ct-field' });
      newName.placeholder = 'New assessment (e.g. Pre-season)';
      css(newName, { flex: '1 1 160px' });
      const newDate = el('input', { cls: 'ct-field' });
      newDate.type = 'date';
      css(newDate, { width: '150px' });
      const addRound = el('button', { cls: 'ct-btn', text: 'Add' });
      addRound.type = 'button';
      const commitRound = () => {
        const nm = String(newName.value || '').trim();
        const dt = String(newDate.value || '').trim();
        newName.value = '';
        if (!nm) return;
        const id = uid('asm');
        selectedAssessment = id;
        serialise(async () => {
          await put('assessments', id, { name: nm, date: dt });
          await reload(); renderAll();
        });
      };
      addRound.addEventListener('click', commitRound);
      newName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitRound(); } });
      roundRow.append(newName, newDate, addRound);
      gridCol.append(roundRow);

      // WHICH MATCH this round of rating belongs to, if any. This one field is what
      // makes the two halves of the plugin analysable together: without it a coach has
      // a table of conditions and a table of ratings and nothing joining them, and
      // "did we rate worse after the long trip to Fresno" stays unanswerable.
      const picked = assessments.find((a) => a.id === selectedAssessment);
      if (picked && matchList.length) {
        const mrow = el("div", { cls: "ct-row", style: { alignItems: "center", marginBottom: "10px" } });
        mrow.append(el("span", { text: "After match", style: { fontSize: "12px", color: "var(--ct-muted)" } }));
        const msel = el("select", { cls: "ct-field" });
        const none = document.createElement("option");
        none.value = ""; none.textContent = "— not tied to a match —";
        msel.append(none);
        for (const m of matchList) {
          const o = document.createElement("option");
          o.value = m.id;
          o.textContent = [m.date, m.opponent].filter(Boolean).join(" · ") || "(unnamed match)";
          if (m.id === picked.matchId) o.selected = true;
          msel.append(o);
        }
        // Read at event time, not inside the queued block: that block runs after a
        // `renderAll()` may have replaced this select, and reading a detached node's
        // value is a bug waiting for the queue to be busy. Harmless here today, and the
        // same shape as the one that silently dropped every kick-off time.
        msel.addEventListener("change", () => {
          const matchId = msel.value || null;
          serialise(async () => {
            await put("assessments", picked.id, { matchId });
            await reload(); renderAll();
          });
        });
        mrow.append(msel);
        mrow.append(el("span", {
          text: "Links these ratings to that day’s weather, travel and kick-off time.",
          style: { fontSize: "12px", color: "var(--ct-muted)" },
        }));
        gridCol.append(mrow);
      }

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
          const existing = observations.find((o) => o.playerId === p.id && o.criterionId === c.id
            && o.rubricId === r.id && o.source === source
            && (o.assessmentId ?? null) === selectedAssessment);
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
              assessmentId: selectedAssessment,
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
      const legend = anchorLegend(r);
      if (legend) {
        // Here, not on hover: a tooltip is silent to touch and to a screen reader, and
        // this is the text that makes two coaches mean the same thing by a 3.
        gridCol.append(el('p', {
          text: `Scale: ${legend}`,
          style: { margin: '10px 0 0', fontSize: '12px', color: 'var(--ct-text)' },
        }));
      }
      gridCol.append(el('p', {
        text: 'Blank is “not rated”, which is different from a low rating — the report leaves it out of the averages rather than counting it as zero.',
        style: { margin: '10px 0 0', fontSize: '12px', color: 'var(--ct-muted)', lineHeight: '1.45' },
      }));
    }

    function renderAll() { renderRubrics(); renderCriteria(); renderSquad(); renderGrid(); }

    // Rehydrate the selection from the project — a READ on mount, which is the safe half
    // of the contract. The write only ever happens on a click.
    const saved = await app.state.get();
    if (saved && typeof saved.selectedRubric === 'string') selectedRubric = saved.selectedRubric;
    await reload();
    renderAll();
  },
};
