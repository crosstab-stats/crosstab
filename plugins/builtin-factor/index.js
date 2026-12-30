/**
 * @file plugins/builtin-factor/index.js
 * Built-in plugin: Multivariate ▸ Factor analysis — exploratory factor analysis
 * / principal components, the dimension-reduction tool for survey/psych work.
 *
 * Computed with `psych` (KMO, Bartlett, fa/principal); SPSS-style output: the
 * KMO & Bartlett sampling-adequacy table, Total Variance Explained, a scree plot
 * (svglite), and the (rotated) factor loadings matrix. User-missing recoded to
 * NA; analysis is listwise on the chosen items.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, rounded: int, rStr, unpackR: flat } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-factor',
  name: 'Factor Analysis',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Multivariate',
  keywords: ['factor', 'efa', 'pca', 'principal components', 'dimension reduction', 'loadings'],
  disciplines: ['Sport Performance Analysis', 'Psychology', 'Sociology', 'Political Science', 'Communication', "Women's & Gender Studies", 'Education', 'Liberal Studies'],

  howto:
    'GUI: Multivariate ▸ Factor analysis…, then pick the scale items and (optionally) the number of factors, extraction and rotation. You get KMO/Bartlett, variance explained, a scree plot and the rotated loadings.\n' +
    'Syntax: run builtin-factor.run {"vars": ["q1", "q2", "q3"], "nfactors": 0, "method": "principal", "rotation": "varimax"}\n' +
    '  • vars — the items (2 or more).\n' +
    '  • nfactors — number of factors (0 = auto, eigenvalue > 1).\n' +
    '  • method — "principal" (default) | "pa" | "ml".\n' +
    '  • rotation — "varimax" (default) | "none" | "oblimin" | "promax".',
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'factor-analysis',
      title: 'Factor analysis',
      category: 'Multivariate',
      keywords: ['factor analysis', 'efa', 'loadings', 'rotation', 'varimax', 'oblimin', 'scree', 'kmo', 'bartlett', 'dimensions', 'items', 'scale'],
      needs: ['builtin-factor'],
      seeAlso: ['reliability-alpha', 'sem-cfa'],
      questions: [
        'Are there fewer dimensions behind all these items?',
        'How many factors should I keep?',
      ],
    },
  ],
  rPackages: ['psych', 'GPArotation'],
  menu: [
    {
      howto: 'factor-analysis',
      label: 'Factor analysis…',
      run: 'run',
      order: 10,
      inputs: [
        { name: 'vars', kind: 'variables', label: 'Items', hint: 'The survey or scale items you expect to group into factors.', multiple: true, types: ['numeric'] },
        { name: 'nfactors', kind: 'number', label: 'Number of factors (0 = auto, eigenvalue > 1)', hint: 'How many factors to extract; 0 lets the data decide.', default: 0 },
        {
          name: 'method',
          kind: 'choice',
          label: 'Extraction',
          hint: 'How factors are pulled out; principal components is the common default.',
          options: [
            { value: 'principal', label: 'Principal components' },
            { value: 'pa', label: 'Principal axis' },
            { value: 'ml', label: 'Maximum likelihood' },
          ],
          default: 'principal',
        },
        {
          name: 'rotation',
          kind: 'choice',
          label: 'Rotation',
          hint: 'How factors are turned to make loadings easier to interpret.',
          options: [
            { value: 'varimax', label: 'Varimax' },
            { value: 'none', label: 'None' },
            { value: 'oblimin', label: 'Oblimin' },
            { value: 'promax', label: 'Promax' },
          ],
          default: 'varimax',
        },
              {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want. The scree plot is always drawn.',
          multiple: true,
          optional: true,
          options: [
            { value: 'loadings', label: 'Loadings heatmap' },
          ],
          default: [],
      },
],
    },
  ],
};

/**
 * @param {object} app
 * @param {{vars: string[], nfactors: number, method: string, rotation: string}} inputs
 */
export async function run(app, { vars, nfactors, method, rotation, plots }) {
  if (!vars || vars.length < 2) {
    await app.results.appendError('Factor analysis needs at least 2 items.');
    return;
  }
  const meta = new Map((await app.data.getVariableMeta()).map((m) => [m.name, m]));
  const fm = method === 'pa' || method === 'ml' ? method : null; // null → principal()
  const rot = ['none', 'varimax', 'oblimin', 'promax'].includes(rotation) ? rotation : 'varimax';
  const nf = Number.isFinite(nfactors) && nfactors >= 1 ? Math.round(nfactors) : 0;

  const fitExpr = fm
    ? `psych::fa(d, nfactors = nf, rotate = ${rStr(rot)}, fm = ${rStr(fm)})`
    : `psych::principal(d, nfactors = nf, rotate = ${rStr(rot)})`;

  const rCode = `
    d <- as.data.frame(lapply(vars, function(c) suppressWarnings(as.numeric(c))), check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    if (ncol(d) < 2 || nrow(d) < 3) stop("need at least 2 items and 3 complete cases")
    Rm <- cor(d)
    ev <- eigen(Rm, only.values = TRUE)$values
    nf <- ${nf}; if (nf < 1) nf <- max(1, sum(ev > 1))
    km <- tryCatch(psych::KMO(Rm)$MSA, error = function(e) NA_real_)
    bt <- tryCatch(psych::cortest.bartlett(Rm, n = nrow(d)), error = function(e) NULL)
    fit <- ${fitExpr}
    load <- unclass(fit$loadings)
    list(
      kmo = km, bartChi = if (is.null(bt)) NA_real_ else bt$chisq,
      bartDf = if (is.null(bt)) NA_real_ else bt$df, bartP = if (is.null(bt)) NA_real_ else bt$p.value,
      ev = ev, nf = nf, n = nrow(d), items = colnames(d),
      loadings = as.numeric(load), nItems = nrow(load), nFac = ncol(load)
    )`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);

  // KMO & Bartlett.
  await app.results.appendTable(
    {
      columns: ['Kaiser-Meyer-Olkin (KMO)', "Bartlett's χ²", 'df', 'Sig.'],
      rows: [[f(r.num1('kmo'), 3), f(r.num1('bartChi'), 3), int(r.num1('bartDf')), fmtP(r.num1('bartP'))]],
    },
    { caption: 'KMO and Bartlett’s Test' },
  );

  // Total Variance Explained (initial eigenvalues).
  const ev = r.nums('ev');
  const total = ev.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  let cum = 0;
  await app.results.appendTable(
    {
      columns: ['Component', 'Eigenvalue', '% of Variance', 'Cumulative %'],
      rows: ev.map((e, i) => {
        const pct = total ? (e / total) * 100 : NaN;
        cum += pct;
        return [String(i + 1), f(e, 3), f(pct, 2), f(cum, 2)];
      }),
      rowHeaders: true,
    },
    { caption: `Total Variance Explained — ${int(r.num1('nf'))} factor(s) extracted` },
  );

  // Scree plot — Layer-2 data model (line over components), host-rendered with live
  // controls. `ev` is the eigenvalue array already parsed above.
  //
  // The Kaiser cutoff is a GUIDE on the chart now rather than a sentence under it. It
  // used to say here that the categorical kind had no reference line, which was true and
  // was the whole reason a scree plot — a chart whose entire job is "where does it cross
  // one?" — made the reader find the crossing by eye. Guides are frame-level now.
  if (ev.length) {
    await app.results.appendChart({
      kind: 'categorical',
      title: 'Scree Plot',
      categories: ev.map((_, i) => ({ key: String(i + 1), label: String(i + 1) })),
      series: [{ key: 'ev', label: 'Eigenvalue', values: ev.map((e) => Math.round(e * 1000) / 1000) }],
      axes: { x: { title: 'Component' }, y: { title: 'Eigenvalue' } },
      guides: [{ axis: 'y', at: 1, label: 'Kaiser (eigenvalue = 1)' }],
      view: { mark: 'line', legend: 'none' },
    });
  }

  // Factor loadings (rotated), small loadings (|λ| < .30) blanked for legibility.
  const nItems = r.num1('nItems');
  const nFac = r.num1('nFac');
  const load = r.nums('loadings'); // column-major: load[j*nItems + i]
  const items = r.strs('items');
  const facCols = Array.from({ length: nFac }, (_, j) => `Factor ${j + 1}`);
  await app.results.appendTable(
    {
      columns: ['Item', ...facCols],
      rows: items.map((it, i) => [
        label(meta, it),
        ...Array.from({ length: nFac }, (_, j) => {
          const v = load[j * nItems + i];
          return Number.isFinite(v) && Math.abs(v) >= 0.3 ? v.toFixed(3) : '';
        }),
      ]),
      rowHeaders: true,
    },
    { caption: `Factor Loadings (${rot === 'none' ? 'unrotated' : rot}) — loadings below |.30| hidden` },
  );

  if ([].concat(plots ?? []).includes('loadings')) {
    // The loadings matrix as a picture. Simple structure — each item loading on one
    // factor and not the others — is a PATTERN, and the table hides it twice over: once
    // in the arithmetic of reading down columns, and once by blanking everything below
    // |.30|. The heatmap shows the small loadings too, which is how you notice an item
    // that is nearly cross-loading rather than cleanly on one factor.
    await app.results.appendChart({
      kind: 'heatmap',
      title: `Factor loadings (${rot === 'none' ? 'unrotated' : rot})`,
      rows: items.map((it) => ({ key: it, label: label(meta, it) })),
      columns: facCols.map((c, j2) => ({ key: `f${j2}`, label: c })),
      // Column-major in R, row-major in the kind: item i, factor j.
      values: items.flatMap((_it, i) => facCols.map((_c, j2) => load[j2 * nItems + i])),
      scale: { min: -1, max: 1, diverging: true, label: 'Loading' },
    });
  }
}

// --- helpers -----------------------------------------------------------------

function label(meta, name) {
  return meta.get(name)?.label || name;
}
