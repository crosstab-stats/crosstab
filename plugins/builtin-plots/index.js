/**
 * @file plugins/builtin-plots/index.js
 * Built-in plugin: the **Graphs** menu — histogram, plain bar and line charts of
 * one variable, scatter (+ trend line and its equation), boxplot, pie chart, and a
 * bar chart with error bars.
 *
 * **Every chart here is data-driven (#131).** Each aggregates in JS and emits a
 * structured chart MODEL to `app.results.appendChart`; the host renders the SVG and
 * the user can re-order, recolour, re-stack and re-title it live (see
 * core/chart-renderer.js), with the result persisted and still editable after reload.
 *
 * **This plugin needs no R at all.** Boxplot was the last holdout — it went to an
 * `svglite` device for a finished picture, which by definition has nothing left to
 * control — and it moved to the `box` kind on 2026-08-05 once `fiveNumber()` existed.
 * With it went the whole R harness (`renderPlot`/`drawSvg`/`redrawPlot`) and the
 * `svglite` dependency, so the Graphs menu now works instantly and offline with no
 * package download.
 *
 * (The header previously claimed histogram and bar+error-bars were R-baked as well.
 * Both had been migrated long before and nobody updated the note, so it under-reported
 * our own progress — worth remembering that stale comments mislead in both directions.)
 *
 * Declarative plugin with **multiple** menu items: the manifest declares one menu
 * entry per chart, each with its own inputs and a named function. (Plots still
 * inject via `df` explicitly so a chart's "Redraw at this size" callback — which
 * fires after the action has returned — can re-run with the data re-injected.)
 */

/** @type {import('../../core/loader.js').PluginManifest} */
const { metaMap: metaMapOf, fitNumber: fitNum } = globalThis.ctStd;

export const manifest = {
  id: 'builtin-plots',
  name: 'Plots',
  version: '1.0.0',
  apiVersion: '0.1.0',
  category: 'Graphs',
  keywords: ['chart', 'histogram', 'scatter', 'boxplot', 'bar', 'bar chart', 'line', 'line chart', 'pie', 'plot', 'bins'],
  howto:
    'GUI: Graphs ▸ Histogram, Bar chart, Line chart, Scatter, Trends over time, Boxplot, Pie chart, or Bar chart with error bars — pick the variables. ' +
    'Every chart renders as a live, re-editable chart model.\n' +
    'Level of measurement picks the picture: bar or pie for a nominal variable, histogram or line for an interval-ratio one. ' +
    '“Bar chart” draws one bar per category of ONE variable — “Bar chart with error bars” is a different thing (group means).\n' +
    'Syntax: run builtin-plots.histogram {"v": "age", "bins": 10}\n' +
    '  • bins — number of intervals; 0 or omitted picks one automatically (Sturges).\n' +
    'Syntax: run builtin-plots.bar {"v": "region", "stat": "count"}\n' +
    'Syntax: run builtin-plots.line {"v": "tvhours", "stat": "percent"}\n' +
    '  • bar / line — the distribution of ONE variable; stat is "count" (default) or "percent".\n' +
    'Syntax: run builtin-plots.scatter {"x": "age", "y": "income"}\n' +
    'Syntax: run builtin-plots.trends {"x": "year", "g": "bracket", "y": "income", "summary": "percent", "display": "lines"}\n' +
    'Syntax: run builtin-plots.violin {"y": "score", "g": "dose", "rep": "experiment"}\n' +
    'Syntax: run builtin-plots.dotplot {"y": "score", "g": "dose"}\n' +
    'Syntax: run builtin-plots.beforeAfter {"vars": ["pre", "post"], "idVar": "subject"}\n' +
    '  • violin/dotplot: supply `rep` (a replicate column) to get a SuperPlot — points coloured by replicate with each replicate mean marked.\n' +
    '  • trends summary — "percent" (default) | "count" | "mean" (needs y); display — "lines" (default) | "stacked" | "stacked100".\n' +
    '  • other charts: Boxplot — run builtin-plots.boxplot {"y": "income", "g": "region"}; ' +
    'Pie — run builtin-plots.pie {"v": "region"}; Bar+error bars — run builtin-plots.errorBars {"y": "income", "g": "region"}.',
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'plots-choosing',
      title: 'Choose the right chart',
      category: 'Graphs',
      keywords: ['chart', 'graph', 'plot', 'which', 'choose', 'picture', 'visualise', 'visualize', 'measurement', 'nominal', 'scale'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-histogram', 'plots-bar', 'plots-scatter'],
      questions: [
        'Which chart fits the variable I have?',
        'What is the commonest charting mistake?',
      ],
    },
    {
      id: 'plots-histogram',
      title: 'Histogram',
      category: 'Graphs',
      keywords: ['histogram', 'distribution', 'bins', 'shape', 'spread', 'skew', 'continuous'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-choosing', 'plots-line'],
      questions: [
        'What shape is this variable?',
        'Where do the values pile up?',
        'Is my variable spread out or bunched?',
      ],
    },
    {
      id: 'plots-bar',
      title: 'Bar chart',
      category: 'Graphs',
      keywords: ['bar', 'barchart', 'category', 'categorical', 'count', 'percent', 'nominal'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-choosing', 'plots-pie', 'plots-error-bars'],
      questions: [
        'How many cases fall in each category?',
        'I want one bar per category — which chart?',
      ],
    },
    {
      id: 'plots-line',
      title: 'Line chart',
      category: 'Graphs',
      keywords: ['line', 'linechart', 'distribution', 'continuous', 'percent', 'count'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-histogram', 'plots-trends'],
      questions: [
        'My variable has too many values for a histogram — what then?',
        'Can I draw a distribution as a line?',
      ],
    },
    {
      id: 'plots-scatter',
      title: 'Scatter plot',
      category: 'Graphs',
      keywords: ['scatter', 'scatterplot', 'xy', 'relationship', 'two variables', 'correlation', 'linear'],
      needs: ['builtin-plots'],
      seeAlso: ['correlation-bivariate', 'plots-choosing'],
      questions: [
        'What should I draw before correlating two variables?',
        'How do I plot one point per case?',
      ],
    },
    {
      id: 'plots-trends',
      title: 'Trends over time',
      category: 'Graphs',
      keywords: ['trend', 'trends', 'time', 'year', 'over time', 'series', 'stacked', 'percent', 'group', 'change'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-line', 'plots-choosing'],
      questions: [
        'Has this changed over time?',
        'Can I split a trend by group?',
      ],
    },
    {
      id: 'plots-boxplot',
      title: 'Boxplot',
      category: 'Graphs',
      keywords: ['boxplot', 'box', 'whisker', 'quartile', 'median', 'outlier', 'by group', 'spread'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-violin', 'plots-dotplot', 'plots-choosing'],
      questions: [
        'How do I compare several distributions at once?',
        'Where are my outliers?',
        'How do I show medians and quartiles by group?',
      ],
    },
    {
      id: 'plots-pie',
      title: 'Pie chart',
      category: 'Graphs',
      keywords: ['pie', 'piechart', 'share', 'proportion', 'composition', 'categorical'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-bar', 'plots-choosing'],
      questions: [
        'How do I show shares of a whole?',
        'One slice per category — which chart?',
      ],
    },
    {
      id: 'plots-error-bars',
      title: 'Bar chart with error bars',
      category: 'Graphs',
      keywords: ['error bars', 'errorbars', 'mean', 'group means', 'uncertainty', 'confidence', 'comparison'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-bar', 'plots-dotplot', 'plots-choosing'],
      questions: [
        'How do I show group means with uncertainty?',
        'Why is this different from a plain bar chart?',
      ],
    },
    {
      id: 'plots-violin',
      title: 'Violin plot (and SuperPlots)',
      category: 'Graphs',
      keywords: ['violin', 'density', 'distribution', 'shape', 'superplot', 'replicate', 'experiment', 'by group'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-dotplot', 'plots-boxplot'],
      questions: [
        'How do I show the full shape per group, not just the summary?',
        'What does a boxplot summarise away?',
      ],
    },
    {
      id: 'plots-dotplot',
      title: 'Dot plot (column scatter)',
      category: 'Graphs',
      keywords: ['dot plot', 'dotplot', 'column scatter', 'points', 'raw data', 'superplot', 'replicate', 'small n'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-violin', 'plots-error-bars'],
      questions: [
        'My sample is small — which figure is most honest?',
        'How do I draw every observation as a point?',
      ],
    },
    {
      id: 'plots-before-after',
      title: 'Before-after plot',
      category: 'Graphs',
      keywords: ['before after', 'paired', 'pre post', 'repeated', 'same subject', 'change', 'slope', 'spaghetti'],
      needs: ['builtin-plots'],
      seeAlso: ['plots-dotplot', 'plots-choosing'],
      questions: [
        'How do I draw each subject\'s own change?',
        'Did everyone move a little or a few move a lot?',
      ],
    },
  ],
  menu: [
    {
      howto: 'plots-histogram',
      label: 'Histogram…',
      run: 'histogram',
      order: 10,
      inputs: [
        { name: 'v', kind: 'variables', hint: 'The numeric variable whose distribution you want to see.', multiple: false, types: ['numeric'] },
      ],
    },
    {
      howto: 'plots-bar',
      label: 'Bar chart…',
      run: 'bar',
      order: 12,
      inputs: [
        { name: 'v', kind: 'variables', hint: 'The category variable to draw one bar per value of.', multiple: false, types: ['factor', 'string'] },
      ],
    },
    {
      howto: 'plots-line',
      label: 'Line chart…',
      run: 'line',
      order: 14,
      inputs: [
        { name: 'v', kind: 'variables', hint: 'The variable to plot the distribution of — a line joins the count at each value.', multiple: false, types: ['numeric', 'factor', 'string'] },
      ],
    },
    {
      howto: 'plots-scatter',
      label: 'Scatter…',
      run: 'scatter',
      order: 20,
      inputs: [
        { name: 'x', kind: 'variables', label: 'X', hint: 'The variable on the horizontal axis.', multiple: false, types: ['numeric'], unique: true },
        { name: 'y', kind: 'variables', label: 'Y', hint: 'The variable on the vertical axis.', multiple: false, types: ['numeric'], unique: true },
      ],
    },
    {
      howto: 'plots-trends',
      label: 'Trends over time…',
      run: 'trends',
      order: 25,
      inputs: [
        { name: 'x', kind: 'variables', label: 'X axis', hint: 'The axis to plot across — often a time variable like year.', multiple: false, types: ['numeric', 'factor', 'string'], unique: true },
        { name: 'g', kind: 'variables', label: 'Group (optional)', hint: 'A category to draw one line / bar segment per group (e.g. income bracket). Omit for a single series.', multiple: false, types: ['factor', 'string'], optional: true, unique: true },
        { name: 'y', kind: 'variables', label: 'Measure (optional)', hint: 'A numeric measure — used only when “Value” is Mean.', multiple: false, types: ['numeric'], optional: true, unique: true },
        {
          name: 'summary',
          kind: 'choice',
          label: 'Plot',
          // Counts and means are different DATA — a mean needs the measure above —
          // so this one stays a question. Whether counts are drawn as counts or
          // as percentages, and as lines or stacked bars, are ways of showing the
          // same numbers and live in ⚙ Chart options instead.
          hint: 'How many cases there are, or the average of the measure above. Counts can be switched to percentages in Chart options afterwards.',
          default: 'count',
          options: [
            { value: 'count', label: 'Count of cases' },
            { value: 'mean', label: 'Mean of the measure' },
          ],
        },
      ],
    },
    {
      howto: 'plots-boxplot',
      label: 'Boxplot…',
      run: 'boxplot',
      order: 30,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Variable', hint: 'The numeric measure to summarize with the box.', multiple: false, types: ['numeric'] },
        { name: 'g', kind: 'variables', label: 'Split by (optional)', hint: 'A grouping variable to draw one box per group.', multiple: false, types: ['factor', 'string'], optional: true },
      ],
    },
    {
      howto: 'plots-pie',
      label: 'Pie chart…',
      run: 'pie',
      order: 40,
      inputs: [{ name: 'v', kind: 'variables', hint: 'The category variable whose shares form the slices.', multiple: false, types: ['factor', 'string'] }],
    },
    {
      howto: 'plots-error-bars',
      label: 'Bar chart with error bars…',
      run: 'errorBars',
      order: 50,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Measure', hint: 'The numeric measure whose group means are plotted.', multiple: false, types: ['numeric'] },
        { name: 'g', kind: 'variables', label: 'Groups', hint: 'The variable defining the bars to compare.', multiple: false, types: ['factor', 'string'] },
      ],
    },
    {
      howto: 'plots-violin',
      label: 'Violin plot…',
      run: 'violin',
      order: 60,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Measure', hint: 'The numeric measure whose distribution shape you want to see.', multiple: false, types: ['numeric'], unique: true },
        { name: 'g', kind: 'variables', label: 'Groups (optional)', hint: 'A category to draw one violin per group. Omit for a single distribution.', multiple: false, types: ['factor', 'string'], optional: true, unique: true },
        { name: 'rep', kind: 'variables', label: 'Replicate (optional)', hint: 'Biological/experimental replicate. Supply it to get a SuperPlot: points coloured by replicate, with each replicate’s mean marked.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
      ],
    },
    {
      howto: 'plots-dotplot',
      label: 'Dot plot (column scatter)…',
      run: 'dotplot',
      order: 70,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Measure', hint: 'The numeric measure — every observation is drawn.', multiple: false, types: ['numeric'], unique: true },
        { name: 'g', kind: 'variables', label: 'Groups (optional)', hint: 'A category to draw one column per group.', multiple: false, types: ['factor', 'string'], optional: true, unique: true },
        { name: 'rep', kind: 'variables', label: 'Replicate (optional)', hint: 'Biological/experimental replicate. Supply it to get a SuperPlot: points coloured by replicate, with each replicate’s mean marked.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
      ],
    },
    {
      howto: 'plots-before-after',
      label: 'Before-after plot…',
      run: 'beforeAfter',
      order: 80,
      inputs: [
        { name: 'vars', kind: 'variables', label: 'Conditions', hint: 'Two or more columns measured on the same subjects (e.g. pre and post). One line is drawn per row.', multiple: true, types: ['numeric'] },
        { name: 'idVar', kind: 'variables', label: 'Subject id (optional)', hint: 'Labels each line. Omit to number the rows.', multiple: false, types: ['factor', 'string', 'numeric'], optional: true, unique: true },
      ],
    },
  ],
};

// --- distribution + paired charts (#140) -------------------------------------

/** Group a measure by an optional category, carrying an optional replicate key.
 * Shared by the violin and dot plots, which differ only in what they draw. */
async function groupedValues(app, { y, g, rep }) {
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [y, g, rep].filter(Boolean) });
  const yCol = cols[y] || [];
  const gCol = g ? cols[g] || [] : null;
  const rCol = rep ? cols[rep] || [] : null;
  const yMiss = missingSet(meta, y);
  const gMiss = g ? missingSet(meta, g) : new Set();
  const gName = g ? labelMapper(meta, g) : null;
  const rName = rep ? labelMapper(meta, rep) : null;

  const byGroup = new Map();
  for (let i = 0; i < yCol.length; i++) {
    const v = Number(yCol[i]);
    if (!Number.isFinite(v) || yMiss.has(String(yCol[i]))) continue;
    if (gCol && (isBlank(gCol[i]) || gMiss.has(String(gCol[i])))) continue;
    const key = gCol ? String(gCol[i]) : '__all__';
    if (!byGroup.has(key)) {
      byGroup.set(key, { key, label: gCol ? gName(key) : label(meta, y), values: [], reps: [] });
    }
    const entry = byGroup.get(key);
    entry.values.push(v);
    entry.reps.push(rCol && !isBlank(rCol[i]) ? rName(String(rCol[i])) : null);
  }
  const groups = [...byGroup.values()];
  // Drop the replicate channel entirely when it carries nothing, so the chart does
  // not offer SuperPlot controls for a figure that has no replicates.
  if (!rCol) for (const grp of groups) delete grp.reps;
  return { groups, meta, yLabel: label(meta, y), gLabel: g ? label(meta, g) : '' };
}

/** Violin plot — distribution shape per group, with optional points/replicates. */
export async function violin(app, inputs) {
  const { groups, yLabel, gLabel } = await groupedValues(app, inputs);
  if (!groups.length) { await app.results.appendError('Violin plot: no values to plot after removing missing data.'); return; }
  await app.results.appendChart({
    kind: 'violin',
    title: gLabel ? `${yLabel} by ${gLabel}` : `Distribution of ${yLabel}`,
    axes: { x: { title: gLabel }, y: { title: yLabel } },
    groups,
  });
}

/** Dot plot / column scatter — every observation, jittered. */
export async function dotplot(app, inputs) {
  const { groups, yLabel, gLabel } = await groupedValues(app, inputs);
  if (!groups.length) { await app.results.appendError('Dot plot: no values to plot after removing missing data.'); return; }
  await app.results.appendChart({
    kind: 'dots',
    title: gLabel ? `${yLabel} by ${gLabel}` : `${yLabel} by observation`,
    axes: { x: { title: gLabel }, y: { title: yLabel } },
    groups,
  });
}

/**
 * Before-after plot — one line per subject across two or more conditions.
 *
 * Takes conditions as COLUMNS (wide format), because that is how paired measurements
 * are almost always stored: pre and post are two variables on one row for the same
 * person. The row IS the subject, so no id column is required.
 */
export async function beforeAfter(app, { vars, idVar }) {
  const names = Array.isArray(vars) ? vars.filter(Boolean) : [vars].filter(Boolean);
  if (names.length < 2) {
    await app.results.appendError('Before-after plot: pick at least two condition columns (e.g. pre and post).');
    return;
  }
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [...names, idVar].filter(Boolean) });
  const idCol = idVar ? cols[idVar] || [] : null;
  const idName = idVar ? labelMapper(meta, idVar) : null;
  const misses = names.map((n) => missingSet(meta, n));

  const subjects = [];
  const n = (cols[names[0]] || []).length;
  for (let i = 0; i < n; i++) {
    const values = names.map((nm, k) => {
      const raw = (cols[nm] || [])[i];
      const v = Number(raw);
      return Number.isFinite(v) && !misses[k].has(String(raw)) ? v : NaN;
    });
    // A line needs at least two points to say anything about change.
    if (values.filter(Number.isFinite).length < 2) continue;
    subjects.push({
      key: `s${i}`,
      label: idCol && !isBlank(idCol[i]) ? idName(String(idCol[i])) : `Row ${i + 1}`,
      values,
    });
  }
  if (!subjects.length) {
    await app.results.appendError('Before-after plot: no rows have values in at least two of the chosen conditions.');
    return;
  }
  await app.results.appendChart({
    kind: 'paired',
    title: `${label(meta, names[0])} → ${label(meta, names[names.length - 1])}`,
    axes: { x: { title: '' }, y: { title: label(meta, names[0]) } },
    conditions: names.map((nm) => ({ key: nm, label: label(meta, nm) })),
    subjects,
  });
}

// --- chart functions ---------------------------------------------------------

/**
 * Histogram (#174h, #174o).
 *
 * This hands the chart the **raw values**, not bins. A histogram's intervals are
 * not a detail of how it was drawn — they are the argument it makes: the same
 * column reads bimodal at six intervals and smooth at twelve, and where the
 * boundaries fall decides which side of "18" a seventeen-year-old lands on.
 * Binning here would settle that once, in a dialog, and freeze it. Binning in
 * the `histogram` chart kind instead makes the interval count, the width, the
 * first boundary and an explicit list of cut points into live controls, saved
 * with the chart like any other view setting.
 *
 * The `bins` input survives because it still has two jobs: it seeds the chart,
 * and it is how a script or a replayed analysis states an interval count without
 * a human touching the options panel.
 */
export async function histogram(app, { v: name, bins }) {
  if (!name) return;
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [name] });
  const miss = missingSet(meta, name);
  const xs = [];
  for (const raw of cols[name] || []) {
    if (isBlank(raw) || miss.has(String(raw))) continue;
    const n = Number(raw);
    if (Number.isFinite(n)) xs.push(n);
  }
  if (!xs.length) { await app.results.appendError('Histogram: no finite values to plot.'); return; }

  // The model is saved with the project, so a million-row column would put a
  // million numbers in it. Past the cap the chart is drawn from a random sample —
  // a histogram's shape is a distribution estimate and 100k observations settle it
  // — and the chart says so rather than quietly describing part of the data.
  const CAP = 100000;
  const sampled = xs.length > CAP;
  const values = sampled ? reservoir(xs, CAP) : xs;

  const asked = Math.floor(Number(bins));
  await app.results.appendChart({
    kind: 'histogram',
    title: `Histogram of ${label(meta, name)}`,
    values,
    axes: { x: { title: label(meta, name) } }, // the y axis is named by the measure
    view: Number.isFinite(asked) && asked >= 1
      ? { binMode: 'count', binCount: Math.min(asked, 500) }
      : { binMode: 'auto' },
  });
  if (sampled) {
    await app.results.appendText(
      `_Drawn from a random sample of ${CAP.toLocaleString()} of the ${xs.length.toLocaleString()} values, ` +
        'so the chart stays re-binnable without storing every observation in the project._',
    );
  }
}

/**
 * A uniform random sample of `k` items, in one pass (reservoir sampling).
 *
 * Uniform matters: taking the first k would describe the head of the file, which
 * in sorted or time-ordered data is a different distribution from the whole.
 */
function reservoir(xs, k) {
  const out = xs.slice(0, k);
  for (let i = k; i < xs.length; i++) {
    const j = Math.floor(Math.random() * (i + 1));
    if (j < k) out[j] = xs[i];
  }
  return out;
}

/**
 * The distribution of ONE variable, as a bar chart or a line chart (#174g).
 *
 * These exist under those two plain names on purpose. A methods lab teaches that
 * the level of measurement picks the picture — bar or pie for nominal, histogram
 * or line for interval-ratio — and then says "make a bar chart of IMMRGHTS". What
 * the Graphs menu offered instead was "Bar chart with error bars" (group *means*,
 * a different thing entirely) and "Trends over time" (which can be coerced into
 * counts per category, but nobody looking for a bar chart will ever open it).
 *
 * Bars and lines are the same `categorical` model with a different default mark,
 * so either chart can be flipped to the other live from the Type control. They are
 * two menu items because being findable by name is the whole point.
 */
async function oneVarDistribution(app, { v: name, stat }, { mark, what }) {
  if (!name) return;
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [name] });
  const col = cols[name] || [];
  const miss = missingSet(meta, name);
  const labelOf = labelMapper(meta, name);

  const counts = new Map();
  for (const raw of col) {
    if (isBlank(raw)) continue;
    const k = String(raw);
    if (miss.has(k)) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  if (!counts.size) {
    await app.results.appendError(`${what}: no data after removing missing values.`);
    return;
  }
  // A bar per distinct value only makes sense while there are few of them. Past
  // that the honest answer is a histogram, not 400 one-case bars — say so instead
  // of drawing something unreadable.
  const CAP = 60;
  if (counts.size > CAP) {
    await app.results.appendError(
      `${what}: ${label(meta, name)} has ${counts.size} distinct values — too many for one bar each. ` +
        'Use Graphs ▸ Histogram (which groups values into intervals), or recode it into categories first.',
    );
    return;
  }

  // Numeric codes in numeric order (so 2 sits between 1 and 10, not after it);
  // anything else alphabetically. Either way the user can re-order live.
  const keys = [...counts.keys()];
  const allNumeric = keys.every((k) => k.trim() !== '' && Number.isFinite(Number(k)));
  keys.sort(allNumeric ? (a, b) => Number(a) - Number(b) : (a, b) => String(a).localeCompare(String(b)));

  // Raw counts go in the model; `counts: true` tells the chart it may offer the
  // count/percent switch. The values are the same numbers either way, so which
  // one is on screen is a view setting rather than something settled in a dialog
  // that has already closed. `stat` still SEEDS it, so a saved script or a
  // replayed analysis reproduces the picture it produced before.
  await app.results.appendChart({
    kind: 'categorical',
    title: `${label(meta, name)}`,
    categories: keys.map((k) => ({ key: k, label: labelOf(k) })),
    series: [{ key: 'n', label: 'Count', values: keys.map((k) => counts.get(k)) }],
    counts: true,
    axes: { x: { title: label(meta, name) } }, // the y axis is named by the measure
    view: { mark, legend: 'none', yMeasure: stat === 'percent' ? 'percent' : 'count' },
  });
}

/** Graphs ▸ Bar chart… — one bar per category. */
export async function bar(app, inputs) {
  return oneVarDistribution(app, inputs, { mark: 'bar', what: 'Bar chart' });
}

/** Graphs ▸ Line chart… — the same counts joined into a line across the values. */
export async function line(app, inputs) {
  return oneVarDistribution(app, inputs, { mark: 'line', what: 'Line chart' });
}

export async function scatter(app, { x, y }) {
  if (!x || !y) return;
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [x, y] });
  const xCol = cols[x] || [];
  const yCol = cols[y] || [];
  const xMiss = missingSet(meta, x);
  const yMiss = missingSet(meta, y);
  const points = [];
  for (let i = 0; i < xCol.length; i++) {
    const xv = Number(xCol[i]);
    const yv = Number(yCol[i]);
    if (!Number.isFinite(xv) || !Number.isFinite(yv)) continue;
    if (xMiss.has(String(xCol[i])) || yMiss.has(String(yCol[i]))) continue;
    points.push({ x: xv, y: yv });
  }
  if (!points.length) {
    await app.results.appendError('Scatter plot: no finite data after removing missing values.');
    return;
  }
  const trend = leastSquares(points);
  await app.results.appendChart({
    kind: 'scatter',
    title: `${label(meta, y)} vs ${label(meta, x)}`,
    points,
    trend,
    axes: { x: { title: label(meta, x) }, y: { title: label(meta, y) } },
  });
  // The fit's coefficients, in a table (#174m). The chart draws the line and its
  // equation, but only while the Trend line control is on — and a lab asks
  // students to read Y = A + B(X) and *predict* from it, which needs the numbers
  // at more precision than a label on a chart, in something that survives export.
  if (trend) {
    const { slope, intercept, r2 } = trend;
    const yl = label(meta, y);
    const xl = label(meta, x);
    await app.results.appendTable(
      {
        columns: ['', 'Value'],
        rows: [
          ['Intercept (A)', fitNum(intercept)],
          [`Slope (B) — per 1 of ${xl}`, fitNum(slope)],
          ['R²', r2.toFixed(3)],
          ['N (complete pairs)', String(points.length)],
        ],
        rowHeaders: true,
      },
      { caption: `Least-squares fit — ${yl} = A + B(${xl})` },
    );
  }
}

/** A fit coefficient at a precision worth predicting from: 3 decimals in the
 * ordinary range, 4 significant figures when the scale makes that meaningless. */

/**
 * Trends-over-time chart: aggregate a summary across X (often a time variable),
 * optionally one series per group, drawn as lines or stacked bars. `summary`:
 *  - `percent` — within each X value, the % in each group (composition); without a
 *    group, each X's share of the whole. The income-mix-over-years chart.
 *  - `count`   — number of cases per X (per group).
 *  - `mean`    — mean of a numeric measure per X (per group).
 * `display`:
 *  - `lines`      — one line per group across X (numeric X plots on a real axis).
 *  - `stacked`    — stacked bars (absolute composition per X).
 *  - `stacked100` — 100% stacked bars (each X normalised to 100% — compare shares).
 * Categories/levels honour value labels on the legend and a categorical X axis.
 */
export async function trends(app, { x, g, y, summary, display }) {
  if (!x) return;
  if (summary === 'mean' && !y) {
    await app.results.appendError('Trends over time: pick a Measure variable for the Mean value (or choose % / Count).');
    return;
  }
  const meta = await metaMap(app);
  const hasG = !!g;
  const isMean = summary === 'mean';
  const vars = [x, g, y].filter(Boolean);

  // Aggregate in JS (no WebR round-trip): sum/mean per (X value × group). The chart
  // is now data-driven, so the host renders it and the user can re-order/recolour/
  // re-stack it live — none of which a baked R image allowed.
  const cols = await app.data.getColumns({ variables: vars });
  const xs = cols[x] || [];
  const gs = hasG ? cols[g] || [] : null;
  const ys = isMean ? cols[y] || [] : null;
  const xMiss = missingSet(meta, x);
  const gMiss = hasG ? missingSet(meta, g) : null;

  const cells = new Map(); // xKey → Map(gKey → {sum, n})
  const groupKeys = new Set();
  for (let i = 0; i < xs.length; i++) {
    const xv = xs[i];
    if (isBlank(xv)) continue;
    const xk = String(xv);
    if (xMiss.has(xk)) continue;
    let gk = 'All';
    if (hasG) {
      const gv = gs[i];
      if (isBlank(gv)) continue;
      gk = String(gv);
      if (gMiss.has(gk)) continue;
    }
    let yv = 1;
    if (isMean) { yv = Number(ys[i]); if (!Number.isFinite(yv)) continue; }
    if (!cells.has(xk)) cells.set(xk, new Map());
    const gm = cells.get(xk);
    const cell = gm.get(gk) || { sum: 0, n: 0 };
    cell.sum += yv; cell.n += 1;
    gm.set(gk, cell);
    groupKeys.add(gk);
  }
  if (!cells.size) {
    await app.results.appendError('Trends over time: no data after removing missing values.');
    return;
  }

  const catKeys = [...cells.keys()].sort(numAwareCmp);
  const grpKeys = hasG ? [...groupKeys].sort(numAwareCmp) : ['All'];
  const raw = (xk, gk) => {
    const c = cells.get(xk)?.get(gk);
    if (!c) return 0;
    return isMean ? (c.n ? c.sum / c.n : 0) : c.sum; // sum == count when isMean is false
  };
  // Percent is no longer baked in: counts go to the chart and the `Show` control
  // turns them into shares — within each X when there are groups, of all cases
  // when there are not, which is what this used to compute here. `summary:
  // 'percent'` is still accepted and seeds that control, so an older saved
  // script replays to the same picture.
  const valueAt = raw;
  const wantPercent = summary === 'percent';

  const xLabel = labelMapper(meta, x);
  const gLabel = labelMapper(meta, g);
  const categories = catKeys.map((k) => ({ key: k, label: xLabel(k) }));
  const series = grpKeys.map((k) => ({
    key: k,
    label: hasG ? gLabel(k) : 'All',
    values: catKeys.map((xk) => round2(valueAt(xk, k))),
  }));

  const yLab = y ? label(meta, y) : '';
  // A mean names itself in the title because it cannot be switched to anything
  // else. A count can — so its title names the VARIABLES and lets the y axis say
  // what is being measured, rather than going stale the moment the reader
  // switches to percentages.
  const title = isMean
    ? `Mean ${yLab} by ${label(meta, x)}`
    : hasG
      ? `${label(meta, x)} by ${label(meta, g)}`
      : `${label(meta, x)}`;
  const valLab = `Mean ${yLab}`;
  await app.results.appendChart({
    kind: 'categorical',
    title,
    categories,
    series,
    // A mean is not a count and cannot be shown as a percentage of anything, so
    // the switch is offered only for the counts.
    ...(isMean ? {} : { counts: true }),
    axes: isMean
      ? { x: { title: label(meta, x) }, y: { title: valLab } }
      : { x: { title: label(meta, x) } }, // the y axis is named by the measure
    // Plugin-suggested defaults; the user can change all of these in the chart.
    view: {
      mark: display === 'stacked' || display === 'stacked100' ? 'bar' : 'line',
      stack: display === 'stacked' ? 'stacked' : display === 'stacked100' ? 'percent' : 'none',
      legend: hasG ? 'right' : 'none',
      ...(isMean ? {} : { yMeasure: wantPercent ? 'percent' : 'count' }),
    },
  });
}

export async function boxplot(app, { y, g }) {
  if (!y) return;
  // Was the last R-baked chart in this plugin: it went to svglite for a picture, which
  // meant no live controls and no re-editability. A boxplot needs five numbers per
  // group and nothing more, so it is now a chart model like everything else here.
  const { groups, yLabel, gLabel } = await groupedValues(app, { y, g });
  if (!groups.length) {
    await app.results.appendError('Boxplot: no values to plot after removing missing data.');
    return;
  }
  await app.results.appendChart({
    kind: 'box',
    title: gLabel ? `${yLabel} by ${gLabel}` : `Boxplot of ${yLabel}`,
    axes: { x: { title: gLabel }, y: { title: yLabel } },
    groups,
  });
}

export async function pie(app, { v: name }) {
  if (!name) return;
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [name] });
  const col = cols[name] || [];
  const miss = missingSet(meta, name);
  const labelOf = labelMapper(meta, name);
  const counts = new Map();
  for (const raw of col) {
    if (isBlank(raw)) continue;
    const k = String(raw);
    if (miss.has(k)) continue;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  if (!counts.size) {
    await app.results.appendError('Pie chart: no data after removing missing values.');
    return;
  }
  // Largest slice first (the conventional pie ordering); the user can re-order.
  const slices = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => ({ key: k, label: labelOf(k), value: n }));
  await app.results.appendChart({
    kind: 'pie',
    title: label(meta, name),
    slices,
  });
}

export async function errorBars(app, { y, g }) {
  if (!y || !g) return;
  const meta = await metaMap(app);
  const cols = await app.data.getColumns({ variables: [y, g] });
  const yv = cols[y] || [];
  const gv = cols[g] || [];
  const yMiss = missingSet(meta, y);
  const gMiss = missingSet(meta, g);
  const gLabelOf = labelMapper(meta, g);
  const groups = new Map(); // group key → raw numeric y values
  for (let i = 0; i < yv.length; i++) {
    const yy = yv[i];
    const gg = gv[i];
    if (isBlank(yy) || isBlank(gg) || yMiss.has(String(yy)) || gMiss.has(String(gg))) continue;
    const yn = Number(yy);
    if (!Number.isFinite(yn)) continue;
    const gk = String(gg);
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(yn);
  }
  if (!groups.size) { await app.results.appendError('Bar chart: no complete cases to plot.'); return; }
  const gkeys = [...groups.keys()].sort(numAwareCmp);
  const categories = gkeys.map((k) => ({ key: k, label: gLabelOf(k) }));
  // rawValues drives the renderer's error bars (it computes sem/sd/ci95); the bar
  // height is the group mean. The user can switch the error type or turn it off.
  const rawValues = gkeys.map((k) => groups.get(k));
  const values = gkeys.map((k) => round2(meanOf(groups.get(k))));
  const yLab = `Mean ${label(meta, y)}`;
  await app.results.appendChart({
    kind: 'categorical',
    title: `${yLab} by ${label(meta, g)}`,
    categories,
    series: [{ key: y, label: yLab, values, rawValues }],
    axes: { x: { title: label(meta, g) }, y: { title: yLab } },
    view: { mark: 'bar', legend: 'none', errorBars: 'ci95' },
  });
}

// --- tiny helpers ------------------------------------------------------------

/** name → meta map for the current dataset. */
/**
 * Variable metadata as a Map, fetched. The stdlib's `metaMap` shapes an array that the
 * caller already has; this one does the host round-trip too, which is why it stays local.
 */
const metaMap = async (app) => metaMapOf(await app.data.getVariableMeta());

/** Display label for a variable (its label, falling back to its name). */
function label(meta, name) {
  return meta.get(name)?.label || name;
}

/** Set of a variable's user-missing codes (as strings), for filtering in JS. */
function missingSet(meta, name) {
  return new Set((meta.get(name)?.missingValues ?? []).map(String));
}

/** A null / NaN / empty cell from getColumns (numeric missing comes back as NaN). */
function isBlank(v) {
  return v == null || (typeof v === 'number' && Number.isNaN(v)) || v === '';
}

/** Map a category code to its value label (codes → labels), identity if none. */
function labelMapper(meta, name) {
  const vl = name ? meta.get(name)?.valueLabels : null;
  if (!vl || !Object.keys(vl).length) return (k) => String(k);
  return (k) => (k in vl ? vl[k] : String(k));
}

/** Compare two category keys numerically when both look numeric, else as text —
 * so years sort 2019,2020,… not lexically, but string categories still sort sanely. */
function numAwareCmp(a, b) {
  const na = Number(a);
  const nb = Number(b);
  const aNum = a !== '' && Number.isFinite(na);
  const bNum = b !== '' && Number.isFinite(nb);
  if (aNum && bNum) return na - nb;
  return String(a).localeCompare(String(b));
}

/** Round to 2 dp (compact, avoids float noise in the persisted model). */
function round2(v) {
  return Math.round(v * 100) / 100;
}

/** Arithmetic mean of a numeric array (NaN if empty). */
function meanOf(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN;
}

/** Ordinary least-squares fit of y on x → {slope, intercept, r2}, or null if the
 * points are degenerate (n<3 or zero x-variance). Matches lm(y ~ x) + R². */
function leastSquares(points) {
  const n = points.length;
  if (n < 3) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  for (const p of points) { sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y; syy += p.y * p.y; }
  const dx = n * sxx - sx * sx;
  if (dx === 0) return null;
  const slope = (n * sxy - sx * sy) / dx;
  const intercept = (sy - slope * sx) / n;
  const dy = n * syy - sy * sy;
  const rNum = n * sxy - sx * sy;
  const r2 = dy === 0 ? 0 : (rNum * rNum) / (dx * dy);
  return { slope, intercept, r2 };
}
