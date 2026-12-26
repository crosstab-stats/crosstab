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
const { fixed: f, cleanName } = globalThis.ctStd;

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
    + 'GUI: Performance ▸ Export ratings to a dataset… turns the ratings into rows so the rest '
    + 'of CrossTab can reach them — agreement between two raters, cluster analysis of profiles, '
    + 'change across a season.',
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
      seeAlso: ['performance-rating'],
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
          name: 'rubric', kind: 'text', label: 'Role profile', optional: true,
          hint: 'The name of the profile to report, as it appears in the Performance tab. '
            + 'Leave blank if there is only one.',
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
          name: 'rubric', kind: 'text', label: 'Role profile', optional: true,
          hint: 'One row per player per criterion per source, so the rest of CrossTab can '
            + 'reach it. Leave blank if there is only one profile.',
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
 * NOTE (a real gap, not a workaround): this is a free-text box because the host has no
 * input kind that picks one of a plugin's own RECORDS — `choice` takes a literal array
 * baked into the manifest, and a manifest cannot know about data created after it loaded.
 * See the TODO entry; when that kind exists this becomes a picker without changing the
 * stored input, since the name is what gets recorded either way.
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

  return { rubric, crits, squad, rated, valueAt, countAt, squadMean };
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
 * Ratings as a dataset — the bridge to the rest of CrossTab.
 *
 * LONG, one row per player per criterion per source, because that is the shape the things
 * worth doing next want: inter-rater agreement needs a row per rater, a mixed model needs
 * criteria nested in players, and reshaping long→wide is a transform the host already has
 * while the reverse loses the source column.
 */
export async function exportRatings(app, { rubric: wanted } = {}) {
  const data = await gather(app, wanted, 'all');
  if (data.error) { await app.results.appendError(`Export ratings: ${data.error}`); return; }
  const { rubric, crits } = data;
  const rubricId = rubric.id;
  const [players, observations] = await Promise.all([all(app, 'players'), all(app, 'observations')]);
  const byPlayer = new Map(players.map((p) => [p.id, p]));
  const byCrit = new Map(crits.map((c) => [c.id, c]));

  const rows = observations
    .filter((o) => o.rubricId === rubricId && Number.isFinite(Number(o.value)))
    .map((o) => ({
      player: byPlayer.get(o.playerId)?.name ?? '(removed)',
      number: byPlayer.get(o.playerId)?.number ?? null,
      position: byPlayer.get(o.playerId)?.position ?? '',
      criterion: byCrit.get(o.criterionId)?.name ?? '(removed)',
      source: SOURCE_LABEL.get(o.source) ?? String(o.source ?? ''),
      rating: Number(o.value),
      // The author stamp the log already keeps (#148). It is what makes rater agreement
      // computable later without anyone reshaping anything by hand.
      rater: o.author ?? '',
    }));

  if (!rows.length) { await app.results.appendError(`No ratings recorded against “${rubric.name}” yet.`); return; }

  const col = (k) => rows.map((r) => r[k]);
  const id = await app.data.create({
    name: `${rubric.name} ratings`,
    variables: [
      { name: 'player', type: 'string' },
      { name: 'number', type: 'number' },
      { name: 'position', type: 'string' },
      { name: 'criterion', type: 'string' },
      { name: 'source', type: 'string' },
      { name: 'rating', type: 'number' },
      { name: 'rater', type: 'string' },
    ],
    columns: {
      player: col('player'), number: col('number'), position: col('position'),
      criterion: col('criterion'), source: col('source'), rating: col('rating'), rater: col('rater'),
    },
  });
  await app.results.appendText(
    `**${rows.length} rating${rows.length === 1 ? '' : 's'}** from “${rubric.name}” are now a dataset `
    + `(“${rubric.name} ratings”), one row per player × criterion × source. It is the active dataset.`,
  );
  return id;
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
