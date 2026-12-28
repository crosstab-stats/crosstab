/**
 * @file plugins/builtin-sequence/index.js
 * Built-in plugin: **what follows what** — transition matrices and predictability
 * (#226, #227).
 *
 * The most distinctively *performance-analysis* method CrossTab lacked. Notational
 * analysis has modelled match play as a chain of actions since Lames brought Markov
 * chains to tennis in 1991, and the question — given a pass, what happens next? — is
 * asked of rally sequences, possession chains, clinical pathways, customer journeys
 * and dialogue acts alike. Nothing in CrossTab consumed a sequence as a sequence.
 *
 * ## Two analyses, one input
 *
 * - **Transition matrix** — the counts and probabilities of each state following each
 *   other state, with a chi-square test of whether the next state depends on the
 *   current one at all, and the long-run distribution the chain settles into.
 * - **Entropy and predictability** — how varied the repertoire is, and how much that
 *   uncertainty falls once you know what just happened. Used in this field as a
 *   measure of tactical unpredictability: a team whose next action is harder to guess
 *   is harder to defend.
 *
 * ## Why the sequence boundary is a required input and not a nicety
 *
 * Events arrive as one long table — every match, every possession, stacked. Treating
 * that as one chain invents a transition from the last event of one match to the first
 * of the next, and those transitions are not merely noise: they are systematically
 * "whatever ends a match" followed by "whatever starts one", which is a pattern, and a
 * false one. With twenty matches and eight states, 19 of roughly 600 transitions are
 * fabricated and they all point the same way.
 *
 * So the chain-boundary variable is prominent, its absence is warned about rather than
 * defaulted past, and the output says how many transitions were discarded at
 * boundaries — a number that should be (chains − 1) and is worth seeing.
 *
 * ## Hand-rolled, and what that obliges
 *
 * The transition tally and the entropies are computed here rather than pulled from a
 * package: `markovchain` is not in the WebR repo, and a cross-tabulation of consecutive
 * pairs is a tally. CLAUDE.md then asks for validation against an authority, so the
 * chi-square comes from base R's `chisq.test` rather than being re-derived, and the
 * entropies are checked against closed-form values and against the `entropy` package
 * in `spike/validate-sequence-R.R`.
 */

const { fmtP, fixed: f, labelOf, metaMap, unpackR: flat, rStr } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-sequence',
  name: 'Sequences & transitions',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Time Series',
  keywords: [
    'sequence', 'transition', 'transition matrix', 'markov', 'markov chain',
    'what follows what', 'lag', 'lag sequential', 'next action', 'chain',
    'entropy', 'shannon entropy', 'conditional entropy', 'predictability',
    'unpredictability', 'notational analysis', 'possession', 'rally', 'pathway',
  ],
  disciplines: ['Sport Performance Analysis', 'Psychology', 'Communication', 'Public Health'],
  howto:
    'GUI: Time Series ▸ Transition matrix (Markov)… for what follows what, and '
    + '▸ Entropy and predictability… for how varied and how guessable the sequence is. '
    + 'Both take a column of states in order, and a chain variable so one match does not '
    + 'run into the next.\n'
    + 'Syntax: run builtin-sequence.transitions {"state": "event", "chain": "possession"}\n'
    + '        run builtin-sequence.entropy {"state": "event", "chain": "possession"}\n'
    + '  • state — the column naming what happened.\n'
    + '  • chain — optional but wanted: what separates one sequence from the next.\n'
    + '  • order — optional; a numeric column to sort within each chain.',

  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'sequence-pattern',
      title: 'Find a timed pattern in a sequence',
      category: 'Time Series',
      keywords: ['pattern', 'timed pattern', 'sequence pattern', 'event pattern', 'within seconds',
        'time window', 'behaviour sequence', 'behavior sequence', 'ethogram', 'clinical pathway',
        'interaction analysis', 'notational analysis', 'clickstream', 't-pattern', 'duel', 'episode'],
      needs: ['builtin-sequence'],
      seeAlso: ['sequence-transitions', 'sequence-entropy'],
    },
    {
      id: 'sequence-transitions',
      title: 'Transition matrix — what follows what',
      category: 'Time Series',
      keywords: ['transition', 'markov', 'sequence', 'next action', 'chain', 'notational analysis',
        'stationary', 'possession', 'rally'],
      needs: ['builtin-sequence'],
      seeAlso: ['sequence-entropy', 'changepoint-choosing'],
    },
    {
      id: 'sequence-entropy',
      title: 'Entropy and predictability',
      category: 'Time Series',
      keywords: ['entropy', 'shannon', 'conditional entropy', 'predictability', 'unpredictability',
        'repertoire', 'surprise', 'bits'],
      needs: ['builtin-sequence'],
      seeAlso: ['sequence-transitions'],
    },
  ],
  rPackages: [],
  menu: [
    {
      howto: 'sequence-pattern',
      label: 'Find a timed pattern…',
      run: 'findPattern',
      order: 145,
      inputs: [
        { name: 'event', kind: 'variables', label: 'What happened', hint: 'The column naming each event. One row per event, in order.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'chain', kind: 'variables', label: 'Chain (match, case, session)', hint: 'What separates one sequence from the next. Without it a pattern can run from the end of one case into the start of the next.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
        { name: 'time', kind: 'variables', label: 'Time in seconds (optional)', hint: 'Needed only for “within” / “after” limits. Elapsed seconds, not a clock time.', multiple: false, types: ['numeric'], optional: true, unique: true },
        { name: 'attrs', kind: 'variables', label: 'Columns the pattern may test (optional)', hint: 'Any column you want to use in a […] test, such as team or actor.', multiple: true, optional: true },
        {
          name: 'pattern',
          kind: 'text',
          label: 'Pattern — e.g.  pass[team=opp]{2,5} > duel@[actor in A,B,C] >> (shot|corner) within 8s',
          hint: '“>” is the very next event, “>>” is anywhere later. {2,5} repeats. [col=v] / [col in a,b] test a column. @ marks the opportunity you want a share of.',
        },
      ],
    },
    {
      howto: 'sequence-transitions',
      label: 'Transition matrix (Markov)…',
      run: 'transitions',
      order: 150,
      inputs: [
        { name: 'state', kind: 'variables', label: 'What happened', hint: 'The column naming each event — pass, tackle, shot. One row per event, in order.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'chain', kind: 'variables', label: 'Chain (match, possession, case)', hint: 'What separates one sequence from the next. Without it the end of one match is treated as leading into the start of the next.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
        { name: 'order', kind: 'variables', label: 'Order within the chain (optional)', hint: 'A time or sequence number. Leave blank to use the order of the rows.', multiple: false, types: ['numeric'], optional: true, unique: true },
        {
          name: 'show',
          kind: 'choice',
          label: 'Probabilities',
          hint: 'Row probabilities are the usual reading: given this state, what comes next.',
          options: [
            { value: 'row', label: 'Row — given the current state' },
            { value: 'count', label: 'Counts only' },
          ],
          default: 'row',
        },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [{ value: 'heat', label: 'Transition heatmap' }],
          default: ['heat'],
        },
      ],
    },
    {
      howto: 'sequence-entropy',
      label: 'Entropy and predictability…',
      run: 'entropy',
      order: 152,
      inputs: [
        { name: 'state', kind: 'variables', label: 'What happened', hint: 'The column naming each event.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'chain', kind: 'variables', label: 'Chain (match, possession, case)', hint: 'What separates one sequence from the next. Needed for the conditional entropy to mean anything.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
        { name: 'order', kind: 'variables', label: 'Order within the chain (optional)', hint: 'A time or sequence number. Leave blank to use the order of the rows.', multiple: false, types: ['numeric'], optional: true, unique: true },
        { name: 'by', kind: 'variables', label: 'Compare across (optional)', hint: 'Report the entropies separately for each level — team, half, season.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
      ],
    },
  ],
};

/**
 * The sequence, as consecutive (from → to) pairs that never cross a chain boundary.
 *
 * Exported and pure because this is where the analysis can be silently wrong and a
 * test cannot see it through R: a pair that spans two matches looks exactly like a
 * real one in the tally.
 *
 * @param {{states: string[], chains: (string|number)[]|null, order: number[]|null}} input
 * @returns {{pairs: [string,string][], states: string[], chains: number, crossings: number, used: number}}
 */
export function pairsFrom({ states, chains = null, order = null }) {
  const n = states.length;
  const idx = [...Array(n).keys()].filter((i) => states[i] != null && states[i] !== '');
  // Stable sort by chain, then by the order column if one was given, then by row.
  const key = (i) => (chains ? String(chains[i]) : '');
  const sorted = idx.slice().sort((a, b) => {
    if (key(a) !== key(b)) return key(a) < key(b) ? -1 : 1;
    if (order) {
      const d = Number(order[a]) - Number(order[b]);
      if (Number.isFinite(d) && d !== 0) return d;
    }
    return a - b;
  });
  const pairs = [];
  let crossings = 0;
  for (let k = 1; k < sorted.length; k++) {
    const prev = sorted[k - 1];
    const cur = sorted[k];
    // THE boundary. Without a chain variable every adjacency is kept, which is the
    // caller's choice and is warned about rather than silently corrected.
    if (chains && key(prev) !== key(cur)) { crossings += 1; continue; }
    pairs.push([String(states[prev]), String(states[cur])]);
  }
  const seen = [...new Set(sorted.map((i) => String(states[i])))].sort();
  const nChains = chains ? new Set(sorted.map(key)).size : 1;
  return { pairs, states: seen, chains: nChains, crossings, used: sorted.length };
}

/** Shannon entropy of a count vector, in bits. Zero counts contribute nothing. */
export function shannon(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;
  let h = 0;
  for (const c of counts) {
    if (c <= 0) continue;
    const p = c / total;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Read the state column, its chain and its order, as plain arrays.
 */
async function readSequence(app, { stateName, chainName, orderName }) {
  const wanted = [stateName, chainName, orderName].filter(Boolean);
  const cols = await app.data.getColumns({ variables: wanted });
  return {
    states: (cols[stateName] || []).map((v) => (v == null ? '' : String(v))),
    chains: chainName ? (cols[chainName] || []).map((v) => (v == null ? '' : String(v))) : null,
    order: orderName ? (cols[orderName] || []).map(Number) : null,
  };
}

/** Said once, where it matters: no chain variable means invented transitions. */
async function noteBoundaries(app, { chainName, chains, crossings }) {
  if (!chainName) {
    await app.results.appendText(
      '⚠️ _No **chain** variable was given, so every row is treated as following the one above it — '
      + 'including across whatever boundary your data actually has. If this table stacks several '
      + 'matches, possessions or cases, the transitions where one ends and the next begins are '
      + 'invented, and they are not random: they are systematically "what ends a sequence" followed '
      + 'by "what starts one". Set the chain variable and they disappear._',
    );
    return;
  }
  await app.results.appendText(
    `_${chains} chains, so ${crossings} ${crossings === 1 ? 'transition was' : 'transitions were'} `
    + 'discarded at boundaries rather than invented. That count should be one less than the number '
    + 'of chains; anything else means some chains have a single event in them._',
  );
}

// =============================================================================
// Transition matrix
// =============================================================================

export async function transitions(app, { state: stateName, chain: chainName, order: orderName, show = 'row', plots }) {
  if (!stateName) { await app.results.appendError('Transition matrix: choose the column naming what happened.'); return; }
  const seq = await readSequence(app, { stateName, chainName, orderName });
  const { pairs, states, chains, crossings, used } = pairsFrom(seq);
  if (states.length < 2) {
    await app.results.appendError(`Transition matrix: the sequence has ${states.length} distinct state(s). There is nothing to transition between.`);
    return;
  }
  if (pairs.length < states.length * states.length) {
    await app.results.appendNotice(
      `Transition matrix: ${pairs.length} transitions across ${states.length} states means `
      + `${f(pairs.length / (states.length * states.length), 1)} per cell on average. The matrix is drawn, `
      + 'but cells this thin are descriptions of what happened rather than estimates of what tends to.',
    );
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const sLab = labelOf(meta.get(stateName), stateName);

  const idxOf = new Map(states.map((s, i) => [s, i]));
  const k = states.length;
  const m = Array.from({ length: k }, () => new Array(k).fill(0));
  for (const [a, b] of pairs) m[idxOf.get(a)][idxOf.get(b)] += 1;

  // The TEST comes from base R rather than being re-derived here: whether the next
  // state depends on the current one is exactly a chi-square of independence on this
  // table, and chisq.test already knows about expected counts and the warning that
  // matters when they are small.
  const rCode = `
    m <- matrix(c(${m.flat().join(',')}), nrow = ${k}, byrow = TRUE)
    dimnames(m) <- list(c(${states.map((s) => rStr(s)).join(',')}), c(${states.map((s) => rStr(s)).join(',')}))
    ct <- suppressWarnings(stats::chisq.test(m))
    exp <- ct$expected
    # The long-run distribution: where the chain settles if it keeps going. Found by
    # iterating the row-stochastic matrix rather than by eigen-decomposition, which
    # returns complex values for a chain that does not have a unique one.
    rs <- rowSums(m)
    P <- m / ifelse(rs == 0, 1, rs)
    v <- rep(1 / ${k}, ${k})
    for (i in 1:2000) v <- as.numeric(v %*% P)
    v2 <- as.numeric(v %*% P)
    settled <- max(abs(v2 - v)) < 1e-9
    list(x2 = as.numeric(ct$statistic), df = as.numeric(ct$parameter), p = as.numeric(ct$p.value),
         minExp = min(exp), smallCells = sum(exp < 5), cells = length(exp),
         stat = v, settled = as.integer(settled), rowSums = rs)`;
  const r = flat(await app.webr.runOrThrow(rCode));

  const rowSums = r.nums('rowSums');
  const asRow = show !== 'count';
  await app.results.appendTable(
    {
      columns: ['From \\ To', ...states, 'Total'],
      rows: states.map((s, i) => [
        s,
        ...states.map((_t, j) => (asRow
          ? (rowSums[i] > 0 ? f(m[i][j] / rowSums[i], 3) : '—')
          : String(m[i][j]))),
        String(rowSums[i]),
      ]),
    },
    {
      caption: `Transitions in ${sLab} — ${asRow ? 'row probabilities (given the current state)' : 'counts'}`
        + ` · ${pairs.length} transitions, ${used} events`,
    },
  );

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['χ² (next depends on current)', f(r.num1('x2'), 3)],
        ['df', f(r.num1('df'), 0)],
        ['Sig.', fmtP(r.num1('p'))],
        ['Smallest expected count', f(r.num1('minExp'), 2)],
        ['Cells with expected < 5', `${r.num1('smallCells')} of ${r.num1('cells')}`],
      ],
      rowHeaders: true,
    },
    { caption: 'Is the next state anything other than an independent draw?' },
  );

  if (r.num1('p') > 0.05) {
    await app.results.appendText(
      `_χ² is ${fmtP(r.num1('p'))}: **no evidence that what happens next depends on what just happened.** `
      + 'The rows above are then all estimating the same distribution, and reading a difference between '
      + 'them is reading noise. A sequence can be perfectly real and still be memoryless._',
    );
  }
  if (r.num1('smallCells') > 0) {
    await app.results.appendText(
      `⚠️ _${r.num1('smallCells')} of ${r.num1('cells')} cells have an expected count below 5 (smallest `
      + `${f(r.num1('minExp'), 2)}), so the χ² approximation is strained. Pool the rare states into an "other" `
      + 'category, or treat the p-value as indicative. The transition probabilities themselves are '
      + 'unaffected — it is the test that needs the counts._',
    );
  }

  const stat = r.nums('stat');
  if (r.num1('settled') === 1) {
    await app.results.appendTable(
      {
        columns: ['State', 'Long-run share'],
        rows: states.map((s, i) => [s, f(stat[i], 4)]),
      },
      { caption: 'Stationary distribution — where the chain settles if it keeps going' },
    );
    await app.results.appendText(
      '_The long-run share is what the chain converges to from any starting point, **if the transition '
      + 'probabilities stay as they are**. For a match that is a thought experiment rather than a '
      + 'forecast: play changes with the score, the clock and the substitutions, which is precisely the '
      + 'assumption a single matrix sets aside._',
    );
  } else {
    await app.results.appendNotice(
      'No stationary distribution: this chain does not settle to a single long-run share — usually a '
      + 'state that cannot be left or cannot be reached. The transition probabilities above still stand.',
    );
  }

  await noteBoundaries(app, { chainName, chains, crossings });

  if ([].concat(plots ?? []).includes('heat')) {
    await app.results.appendChart({
      kind: 'heatmap',
      title: `What follows what — ${sLab}`,
      rows: states.map((s) => ({ key: s, label: s })),
      columns: states.map((s) => ({ key: s, label: s })),
      values: asRow
        ? m.flatMap((row, i) => row.map((v) => (rowSums[i] > 0 ? v / rowSums[i] : 0)))
        : m.flat(),
      scale: { label: asRow ? 'P(next | current)' : 'Transitions' },
    });
  }
}

// =============================================================================
// Entropy
// =============================================================================

export async function entropy(app, { state: stateName, chain: chainName, order: orderName, by: byName }) {
  if (!stateName) { await app.results.appendError('Entropy: choose the column naming what happened.'); return; }
  const seq = await readSequence(app, { stateName, chainName, orderName });
  const meta = metaMap(await app.data.getVariableMeta());
  const sLab = labelOf(meta.get(stateName), stateName);

  let groups = [['All', seq]];
  if (byName) {
    const cols = await app.data.getColumns({ variables: [byName] });
    const g = (cols[byName] || []).map((v) => (v == null ? '' : String(v)));
    const levels = [...new Set(g.filter((v) => v !== ''))].sort();
    groups = levels.map((lv) => {
      const keep = g.map((v, i) => (v === lv ? i : -1)).filter((i) => i >= 0);
      return [lv, {
        states: keep.map((i) => seq.states[i]),
        chains: seq.chains ? keep.map((i) => seq.chains[i]) : null,
        order: seq.order ? keep.map((i) => seq.order[i]) : null,
      }];
    });
  }

  const rows = [];
  let anyCrossing = 0;
  let anyChains = 0;
  for (const [name, s] of groups) {
    const { pairs, states, chains, crossings, used } = pairsFrom(s);
    anyCrossing += crossings;
    anyChains += chains;
    if (states.length < 2) { rows.push([name, String(used), String(states.length), '—', '—', '—', '—']); continue; }
    const counts = states.map((st) => s.states.filter((x) => x === st).length);
    const h = shannon(counts);
    const hMax = Math.log2(states.length);
    // Conditional entropy H(next | current): the weighted mean of each row's entropy.
    // This is the predictability number — how much uncertainty is LEFT once you know
    // what just happened — and the difference from H is the mutual information.
    const idxOf = new Map(states.map((st, i) => [st, i]));
    const k = states.length;
    const m = Array.from({ length: k }, () => new Array(k).fill(0));
    for (const [a, b] of pairs) m[idxOf.get(a)][idxOf.get(b)] += 1;
    const tot = pairs.length;
    let hCond = 0;
    for (let i = 0; i < k; i++) {
      const rs = m[i].reduce((a, b) => a + b, 0);
      if (rs > 0) hCond += (rs / tot) * shannon(m[i]);
    }
    rows.push([
      name, String(used), String(states.length),
      f(h, 3), f(hMax > 0 ? h / hMax : 0, 3), f(hCond, 3), f(h - hCond, 3),
    ]);
  }

  await app.results.appendTable(
    {
      columns: byName ? [labelOf(meta.get(byName), byName), 'Events', 'States', 'H (bits)', 'H / Hmax', 'H(next | current)', 'Reduction'] : ['', 'Events', 'States', 'H (bits)', 'H / Hmax', 'H(next | current)', 'Reduction'],
      rows,
    },
    { caption: `Entropy of ${sLab} — how varied, and how predictable` },
  );

  // Two paragraphs, two appends. Markdown emphasis does not span a blank line, so one
  // underscored string with a paragraph break inside it renders its own opening
  // underscore as a literal character — which is exactly what it did.
  await app.results.appendText(
    '_**H** is how varied the repertoire is, in bits: the number of yes/no questions needed on average '
    + 'to identify the next event if you knew nothing else. **H / Hmax** rescales that against a team '
    + 'doing everything equally often, so two sides with different numbers of options can be compared — '
    + 'raw H cannot do that, because more options raises it by itself._',
  );
  await app.results.appendText(
    '_**H(next | current)** is the uncertainty left once you know what just happened, and the '
    + '**reduction** between them is what knowing the last event buys you. A reduction near zero means '
    + 'the sequence is memoryless: the last action tells you nothing about the next. A large one means '
    + 'the side is running patterns, which is an advantage against an opponent who has not noticed and '
    + 'a liability against one who has._',
  );

  await app.results.appendText(
    '_Entropy rises with the number of states and with sample size, so it compares **like with like**: '
    + 'the same coding scheme, sequences of roughly the same length. Two seasons coded differently are '
    + 'not comparable on H, and a short sequence understates it because unseen states contribute '
    + 'nothing. This reports what was observed and does not correct for coverage._',
  );

  await noteBoundaries(app, { chainName, chains: anyChains, crossings: anyCrossing });
}

// =============================================================================
// Timed pattern search (#237)
// =============================================================================

/**
 * Find every occurrence of a stated pattern, and report it as a share where it can.
 *
 * The design decision worth naming: this does NOT try to be the whole analysis. It
 * emits a tidy per-chain table as a dataset, so "does the pattern hold up across
 * matches?" is answered by the count mixed model, the meta-analysis heterogeneity and
 * the plots that already exist — rather than by a second, worse copy of them living
 * here. Extraction was the gap; the statistics were never missing.
 */
export async function findPattern(app, {
  event: eventName, chain: chainName, time: timeName, attrs: attrNames = [], pattern: src,
}) {
  let parsed;
  try {
    parsed = parsePattern(src);
  } catch (e) {
    await app.results.appendError(`That pattern could not be read. ${e.message}`);
    return;
  }

  const needsTime = parsed.terms.some((t) => t.time);
  if (needsTime && !timeName) {
    // Refused rather than ignored. A pattern whose 8-second limit is silently dropped
    // answers a different question from the one that was asked, and it comes back with
    // a LARGER count and nothing on screen to say anything was lost.
    await app.results.appendError(
      'This pattern has a "within" or "after" limit, so it needs the time column. '
      + 'Set "Time in seconds", or take the limit out of the pattern.',
    );
    return;
  }

  const chosen = (Array.isArray(attrNames) ? attrNames : [attrNames]).filter(Boolean);
  const missing = parsed.columns.filter((c) => !chosen.includes(c));
  if (missing.length) {
    await app.results.appendError(
      `The pattern tests ${missing.map((c) => `[${c}...]`).join(', ')}, but `
      + `${missing.length === 1 ? 'that column is' : 'those columns are'} not listed under `
      + '"Columns the pattern may test". Add them there. A test against a column that was not '
      + 'supplied matches nothing, so the result would come back empty and read as a real absence.',
    );
    return;
  }

  const wanted = [eventName, chainName, timeName, ...chosen].filter(Boolean);
  const cols = await app.data.getColumns({ variables: wanted });
  const data = {
    event: (cols[eventName] || []).map((v) => (v == null ? '' : String(v))),
    chain: chainName ? (cols[chainName] || []).map((v) => (v == null ? '' : String(v))) : null,
    time: timeName ? (cols[timeName] || []).map(Number) : null,
    attrs: Object.fromEntries(chosen.map((c) => [c, cols[c] || []])),
  };

  const res = matchPattern(parsed, data);
  const chains = [...res.perChain.keys()].sort();

  await app.results.appendText(`**Pattern:** \`${src}\``);

  if (!chainName) {
    await app.results.appendText(
      'WARNING: _no **chain** variable was given, so every row is treated as following the one '
      + 'above it. A pattern can then run from the end of one match, case or session into the '
      + 'start of the next, and those occurrences are invented. Set the chain variable._',
    );
  }

  if (!res.matches.length) {
    await app.results.appendText(
      `**No occurrences.** ${data.event.length} events in ${res.chains} `
      + `chain${res.chains === 1 ? '' : 's'} were scanned`
      + `${res.anchors != null ? `, of which ${res.anchors} matched the anchor term on its own` : ''}. `
      + 'Nothing has gone wrong — this is what the pattern not happening looks like. Worth checking '
      + 'the event spellings against your coding scheme first, since terms are matched by name.',
    );
    return;
  }

  // --- the headline --------------------------------------------------------
  const occ = res.matches.length;
  if (res.anchors != null && res.anchors > 0) {
    // Wilson, not the normal approximation: these searches produce small counts and
    // the textbook interval is both wrong there and wrong in the flattering direction.
    const n = res.anchors;
    const ph = occ / n;
    const z = 1.96;
    const d = 1 + (z * z) / n;
    const centre = (ph + (z * z) / (2 * n)) / d;
    const half = (z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n))) / d;
    await app.results.appendText(
      `**${occ} of ${n}** opportunities completed the pattern — **${(100 * ph).toFixed(1)}%** `
      + `(95% CI ${(100 * Math.max(0, centre - half)).toFixed(1)}–${(100 * Math.min(1, centre + half)).toFixed(1)}%).`,
    );
  } else {
    await app.results.appendText(
      `**${occ} occurrence${occ === 1 ? '' : 's'}** across ${res.chains} `
      + `chain${res.chains === 1 ? '' : 's'}. _A bare count is hard to read and easy to misreport. `
      + 'Mark one term with `@` — the duel, the triage, the prompt — and this becomes '
      + '"x of y opportunities", which is an answer to a question rather than a number._',
    );
  }

  // --- how long it takes ---------------------------------------------------
  if (data.time) {
    const cov = spanCoverage(res.matches.map((m) => m.span), 0.9);
    if (cov) {
      await app.results.appendTable(
        {
          columns: ['', 'Seconds'],
          rows: [
            ['Shortest', cov.min.toFixed(2)],
            ['Median', cov.median.toFixed(2)],
            ['Longest', cov.max.toFixed(2)],
            ['Middle 90% of occurrences', `${cov.lower.toFixed(2)} to ${cov.upper.toFixed(2)}`],
          ],
        },
        { title: 'How long the pattern took, first event to last' },
      );
      await app.results.appendText(
        `_The 90% row is **empirical**: 90% of the ${cov.n} occurrences seen fell inside it. It is `
        + 'not a tolerance interval — it carries no confidence about occurrences you have not seen, '
        + 'and with few matches it moves a great deal. Squeezing a time limit by hand until the '
        + 'pattern "breaks" is this same quantile found the slow way; reading it off once gives the '
        + 'same answer without the temptation to stop at a convenient number._',
      );
    }
  }

  // --- per chain, which is what the across-matches question needs ----------
  await app.results.appendTable(
    {
      columns: ['Chain', 'Events', 'Occurrences', ...(res.anchors != null ? ['Opportunities', 'Share'] : [])],
      rows: chains.map((k) => {
        const c = res.perChain.get(k);
        return [
          k || '(all rows)', String(c.events), String(c.occurrences),
          ...(res.anchors != null
            ? [String(c.opportunities), c.opportunities ? `${((100 * c.occurrences) / c.opportunities).toFixed(0)}%` : '—']
            : []),
        ];
      }),
    },
    { title: 'By chain' },
  );

  // --- hand it to the rest of the app --------------------------------------
  await app.data.create({
    name: 'Pattern occurrences',
    variables: [
      { name: 'chain', type: 'string' },
      { name: 'occurrences', type: 'number' },
      ...(res.anchors != null ? [{ name: 'opportunities', type: 'number' }] : []),
      { name: 'events', type: 'number' },
    ],
    columns: {
      chain: chains,
      occurrences: chains.map((k) => res.perChain.get(k).occurrences),
      ...(res.anchors != null ? { opportunities: chains.map((k) => res.perChain.get(k).opportunities) } : {}),
      events: chains.map((k) => res.perChain.get(k).events),
    },
  });

  await app.results.appendText(
    '_One row per chain is now a dataset, so **"does it hold up across matches?"** is an ordinary '
    + 'analysis from here. A **count mixed model** with chain as the random effect asks whether the '
    + 'rate is stable across them; **meta-analysis** reports the heterogeneity. Those were never '
    + 'missing from CrossTab — only the table to ask them of._',
  );
}

// =============================================================================
// The pattern language (#237)
// =============================================================================
/**
 * over timed event sequences, and the matcher for it.
 *
 * IN THIS FILE, not beside it, and the reason is narrower than it first looks.
 *
 * A plugin is loaded into a sandboxed iframe from a `blob:` URL, so a relative
 * `import './pattern.js'` cannot resolve — "Invalid relative url or base scheme isn't
 * hierarchical", at load, with the plugin simply absent. Relative ES imports can never
 * work here, for any plugin.
 *
 * Shipping a sibling FILE is supported, though: declare it in `manifest.assets` and
 * fetch it at run time, which is how `builtin-readstat-codec` ships its engine — it
 * blob-imports the source it was handed. But the only surface that resolves a
 * plugin's own declared assets is `app.codec.loadAsset`, and that reads the plugin id
 * from the live CODEC session; an analysis calling it gets "neither declared by the
 * plugin nor a host-vetted shared library". So codecs can be multi-file today and
 * analyses cannot (see #238).
 *
 * At ~200 lines of pure JS the single file is the right answer here regardless. The
 * functions are still exported and still unit-tested directly — Node imports this
 * module without the sandbox.
 *
 * ## What this is for, and why it is not a sports feature
 *
 * It arrived from a soccer coach describing his weekly method — *"opposition pass
 * string (2–5 passes), a duel from player A–F, a shot on goal within 8 seconds"* — but
 * the shape is domain-free. The same question is asked wherever behaviour is coded in
 * order against a clock:
 *
 *  - **ethology** — an approach, then a display, then a retreat within 30 s
 *  - **clinical pathways** — triage, then imaging, then admission within 4 hours
 *  - **interaction / conversation analysis** — a question, two turns, then a repair
 *  - **classroom observation** — off-task, redirect, back on task inside a minute
 *  - **clickstreams and support logs** — search, search, abandon
 *
 * So this is a general analysis that happens to have been specified by a coach, not a
 * sports analysis. The vocabulary in the docs deliberately spans those fields.
 *
 * ## The language
 *
 *   `pass[team=opp]{2,5} > duel@[player in A,B,C] >> (shot|corner) within 8s`
 *
 *  - **terms** are event values: `pass`, `(shot|corner)` for alternation, `*` for any
 *  - **`{m,n}`** repeats a term — `{2,5}`, `{2,}`, `{3}`
 *  - **`[col=val]`**, `[col!=val]`, `[col in a,b,c]` test other columns on that event
 *  - **`>`** means the very next event; **`>>`** means anywhere later in the same chain
 *  - **`within Ns`** / **`after Ns`** constrain the gap across the link they follow
 *  - **`@`** marks the ANCHOR term — see below, it is what makes the count meaningful
 *
 * `>` vs `>>` is borrowed from CSS child vs descendant on purpose: it is the one
 * convention most people have already met for "immediately" against "somewhere under".
 *
 * ## The anchor, which is the part that stops the result being misleading
 *
 * "Twelve occurrences" answers nothing. The coach's real question was whether his back
 * line *loses* its duels — a share, not a count, and a share needs a denominator the
 * matcher cannot guess. Marking a term with `@` says *this is the opportunity*: every
 * event matching that term alone is a trial, and the full pattern matching is a
 * success. "Of the 94 duels we entered, 31 were followed by a shot within 8 s" is an
 * answer; "31 occurrences" is a number waiting to be misread.
 *
 * ## Matching rules, stated because every one of them is a decision
 *
 *  - Matching never crosses a chain. A pattern spanning the end of one match and the
 *    start of the next is the same error `pairsFrom` exists to prevent.
 *  - Repetition is greedy **with backtracking**: `pass{2,5}` against seven passes
 *    followed by a duel tries five, then four, then three, then two. Greedy without
 *    backtracking would take five, find a sixth pass where it wanted a duel, and
 *    report no match — silently, which is the worst way to be wrong.
 *  - Matches are leftmost and non-overlapping: scanning resumes after a match ends, so
 *    one long run cannot inflate the count.
 *  - Values compare case-insensitively after trimming. Hand-coded event logs are messy
 *    and "Pass" / "pass " are not different behaviours.
 *  - Time constraints need a time column. Without one, `within`/`after` is an error
 *    rather than silently ignored — a pattern that quietly drops its 8-second limit
 *    answers a different question from the one asked.
 */

/** Tokens: a term, an operator, or a constraint. Kept separate from parsing so a
 *  syntax error can point at the offending token rather than the whole string. */
function tokenise(src) {
  const out = [];
  let i = 0;
  const s = String(src || '');
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (s.startsWith('>>', i)) { out.push({ t: 'op', v: '>>' }); i += 2; continue; }
    if (c === '>') { out.push({ t: 'op', v: '>' }); i += 1; continue; }
    const kw = /^(within|after)\s+([0-9]*\.?[0-9]+)\s*(s|sec|secs|seconds|m|min|mins|minutes)?\b/i.exec(s.slice(i));
    if (kw) {
      const mult = /^m/i.test(kw[3] || 's') ? 60 : 1;
      out.push({ t: 'time', kind: kw[1].toLowerCase(), secs: Number(kw[2]) * mult });
      i += kw[0].length;
      continue;
    }
    // A term runs to the next operator or time keyword, brackets included.
    let j = i; let depth = 0; let buf = '';
    while (j < s.length) {
      const d = s[j];
      if (d === '[' || d === '(') depth += 1;
      if (d === ']' || d === ')') depth -= 1;
      if (depth === 0 && (s.startsWith('>', j) || /^(within|after)\s/i.test(s.slice(j)))) break;
      buf += d;
      j += 1;
    }
    const text = buf.trim();
    if (!text) throw new Error(`Empty term near position ${i}.`);
    out.push({ t: 'term', v: text });
    i = j;
  }
  return out;
}

/** `[col=val]`, `[col!=val]`, `[col in a,b,c]` → predicate descriptors. */
function parsePredicates(text) {
  const preds = [];
  const rest = text.replace(/\[([^\]]*)\]/g, (_, body) => {
    const inList = /^\s*([^\s!=]+)\s+in\s+(.+)$/i.exec(body);
    if (inList) {
      preds.push({ col: inList[1].trim(), op: 'in', values: inList[2].split(',').map((x) => x.trim()).filter(Boolean) });
      return '';
    }
    const cmp = /^\s*([^\s!=]+)\s*(!=|=)\s*(.*)$/.exec(body);
    if (!cmp) throw new Error(`Cannot read the test [${body}]. Use [col=value], [col!=value] or [col in a,b,c].`);
    preds.push({ col: cmp[1].trim(), op: cmp[2], values: [cmp[3].trim()] });
    return '';
  });
  return { preds, rest: rest.trim() };
}

/**
 * Parse a pattern into terms.
 *
 * @param {string} src
 * @returns {{terms: Array<object>, anchor: number, columns: string[]}}
 *   `anchor` is the index of the `@` term, or -1.
 */
export function parsePattern(src) {
  const toks = tokenise(src);
  if (!toks.length) throw new Error('The pattern is empty.');

  const terms = [];
  let pendingOp = null;

  for (const tok of toks) {
    if (tok.t === 'op') {
      if (pendingOp) throw new Error(`Two operators in a row ("${pendingOp} ${tok.v}").`);
      if (!terms.length) throw new Error(`The pattern starts with "${tok.v}".`);
      pendingOp = tok.v;
      continue;
    }
    if (tok.t === 'time') {
      // The constraint TRAILS its term — `A >> B within 8s` limits the A→B gap, and B
      // has already been pushed by the time we read it. So it attaches backwards, to
      // the last term's incoming link. Attaching it forwards (to the next term) is the
      // obvious misreading and silently drops the limit on the final term, which is
      // exactly where these patterns put it.
      if (!terms.length) throw new Error(`"${tok.kind}" has no link to apply to.`);
      const last = terms[terms.length - 1];
      if (!last.op) throw new Error(`"${tok.kind}" needs a ">" before it to constrain.`);
      if (last.time) throw new Error(`Two time limits on one link, at "${last.src}".`);
      last.time = { kind: tok.kind, secs: tok.secs };
      continue;
    }
    // No "two terms with no operator" guard: the tokeniser cannot produce that state,
    // because a term runs until the next `>` or time keyword. Multi-word event values
    // are therefore ONE term, which is what real coding schemes need — "shot on goal",
    // "defensive duel", "off task". A guard for an impossible state would only have
    // read as a reason to doubt that.

    let text = tok.v;
    const anchored = /@/.test(text);
    text = text.replace(/@/g, '');

    const rep = /\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}\s*$/.exec(text);
    let min = 1; let max = 1;
    if (rep) {
      min = Number(rep[1]);
      max = rep[2] === undefined ? min : (rep[2] === '' ? Infinity : Number(rep[2]));
      if (max < min) throw new Error(`"{${rep[1]},${rep[2]}}" has a maximum below its minimum.`);
      text = text.slice(0, rep.index).trim();
    }

    const { preds, rest } = parsePredicates(text);
    const body = rest.replace(/^\(|\)$/g, '').trim();
    const values = body === '*' || body === ''
      ? null // any event
      : body.split('|').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (values && !values.length) throw new Error(`Term "${tok.v}" names no event.`);

    terms.push({
      values, preds, min, max, anchor: anchored,
      op: terms.length ? pendingOp : null,
      time: null, // filled in by a trailing `within`/`after`, see above
      src: tok.v,
    });
    pendingOp = null;
  }
  if (pendingOp) throw new Error(`The pattern ends with "${pendingOp}".`);

  const anchors = terms.map((t, i) => (t.anchor ? i : -1)).filter((i) => i >= 0);
  if (anchors.length > 1) throw new Error('Only one term may carry "@".');
  const columns = [...new Set(terms.flatMap((t) => t.preds.map((p) => p.col)))];
  return { terms, anchor: anchors.length ? anchors[0] : -1, columns };
}

/** Does one event satisfy a term's value list and predicates? */
function termMatches(term, i, ev) {
  if (term.values) {
    const v = String(ev.event[i] ?? '').trim().toLowerCase();
    if (!term.values.includes(v)) return false;
  }
  for (const p of term.preds) {
    const col = ev.attrs[p.col];
    if (!col) return false; // a test on a column that was not supplied never matches
    const v = String(col[i] ?? '').trim().toLowerCase();
    const want = p.values.map((x) => x.toLowerCase());
    if (p.op === 'in' && !want.includes(v)) return false;
    if (p.op === '=' && v !== want[0]) return false;
    if (p.op === '!=' && v === want[0]) return false;
  }
  return true;
}

/** Is the gap from `fromIdx` to `toIdx` allowed by this term's time constraint? */
function timeOk(term, ev, fromIdx, toIdx) {
  if (!term.time) return true;
  if (!ev.time) return false; // guarded earlier; belt and braces
  const gap = Number(ev.time[toIdx]) - Number(ev.time[fromIdx]);
  if (!Number.isFinite(gap)) return false;
  return term.time.kind === 'within' ? gap <= term.time.secs : gap >= term.time.secs;
}

/**
 * Match `terms` against one chain's rows (already ordered), starting at `start`.
 *
 * Recursive with backtracking over repetition counts. Returns the index AFTER the last
 * matched event, or -1.
 */
function matchFrom(terms, ti, rows, pos, ev, prevEnd) {
  if (ti >= terms.length) return pos;
  const term = terms[ti];

  // Where this term may begin.
  const starts = [];
  if (ti === 0) {
    starts.push(pos);
  } else if (term.op === '>') {
    starts.push(pos);
  } else {
    for (let k = pos; k < rows.length; k += 1) starts.push(k);
  }

  for (const s of starts) {
    if (s >= rows.length) break;
    if (ti > 0 && !timeOk(term, ev, rows[prevEnd], rows[s])) {
      // For `>>` a later start may still satisfy `after`, but never `within`.
      if (term.time?.kind === 'within') break;
      continue;
    }
    // Greedy: take as many repetitions as possible, then give them back one at a time.
    let run = 0;
    while (run < term.max && s + run < rows.length && termMatches(term, rows[s + run], ev)) run += 1;
    for (let take = run; take >= term.min; take -= 1) {
      if (take === 0) continue;
      const end = s + take - 1;
      const got = matchFrom(terms, ti + 1, rows, end + 1, ev, end);
      if (got >= 0) return got;
    }
  }
  return -1;
}

/**
 * Find every non-overlapping occurrence of a pattern.
 *
 * @param {object} pattern from {@link parsePattern}
 * @param {object} data `{event: string[], chain: ?any[], time: ?number[], attrs: {}}`
 * @returns {{matches: Array<object>, perChain: Map, anchors: number, chains: number}}
 */
export function matchPattern(pattern, data) {
  const { terms, anchor } = pattern;
  const n = data.event.length;
  const ev = { event: data.event, time: data.time || null, attrs: data.attrs || {} };

  // Group rows by chain, keeping their given order. One chain when none is supplied.
  const byChain = new Map();
  for (let i = 0; i < n; i += 1) {
    if (data.event[i] == null || data.event[i] === '') continue;
    const key = data.chain ? String(data.chain[i]) : '';
    if (!byChain.has(key)) byChain.set(key, []);
    byChain.get(key).push(i);
  }

  const matches = [];
  const perChain = new Map();
  let anchors = 0;

  for (const [key, rows] of byChain) {
    let occ = 0;
    let pos = 0;
    while (pos < rows.length) {
      const end = matchFrom(terms, 0, rows, pos, ev, -1);
      if (end < 0) { pos += 1; continue; }
      const first = rows[pos];
      const last = rows[end - 1];
      matches.push({
        chain: key,
        from: first,
        to: last,
        events: rows.slice(pos, end),
        startTime: ev.time ? Number(ev.time[first]) : null,
        endTime: ev.time ? Number(ev.time[last]) : null,
        span: ev.time ? Number(ev.time[last]) - Number(ev.time[first]) : null,
      });
      occ += 1;
      pos = end; // non-overlapping
    }
    // Opportunities: every event matching the anchor term on its own.
    let opp = 0;
    if (anchor >= 0) {
      const a = terms[anchor];
      for (const i of rows) if (termMatches(a, i, ev)) opp += 1;
      anchors += opp;
    }
    perChain.set(key, { occurrences: occ, opportunities: anchor >= 0 ? opp : null, events: rows.length });
  }

  return { matches, perChain, anchors: anchor >= 0 ? anchors : null, chains: byChain.size };
}

/**
 * Sorted spans, and the empirical interval covering `p` of them.
 *
 * Deliberately NOT called a tolerance interval. A tolerance interval carries a
 * confidence that the stated proportion is covered in the population, and that needs
 * an order-statistic calculation with a minimum sample size — below it, no interval
 * exists at the requested level and saying so is the honest answer. This is the plain
 * empirical quantile pair, labelled as such, and the analysis says what it is.
 */
export function spanCoverage(spans, p = 0.9) {
  const xs = spans.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const lo = (1 - p) / 2;
  const at = (q) => xs[Math.min(xs.length - 1, Math.max(0, Math.round(q * (xs.length - 1))))];
  return { n: xs.length, lower: at(lo), upper: at(1 - lo), median: at(0.5), min: xs[0], max: xs[xs.length - 1] };
}
