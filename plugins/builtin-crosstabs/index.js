/**
 * @file plugins/builtin-crosstabs/index.js
 * Built-in plugin: Descriptive Statistics ▸ Crosstabs.
 *
 * A two-way contingency table plus a Pearson chi-square test. Computed in R; the
 * host renders the structured tables (counts + value labels).
 *
 * Declarative plugin: the manifest declares two categorical inputs marked
 * `unique` (so the column picker excludes the already-chosen row variable); the
 * host binds them in R as the vectors `rowvar` and `colvar`.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { labelOf, fmtP, unpackR } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-crosstabs',
  name: 'Crosstabs',
  version: '0.4.0',
  apiVersion: '0.1.0',
  category: 'Descriptive Statistics',
  keywords: ['chi-square', 'contingency', 'crosstab', 'association'],
  disciplines: ['Social Science', 'Sociology', 'Liberal Studies', 'Political Science'],
  howto:
    'GUI: Descriptive Statistics ▸ Crosstabs…, then pick a row and column variable; optionally add ' +
    'percentages and an association measure. You get a two-way table plus a chi-square test.\n' +
    'Syntax: run builtin-crosstabs.run {"rowvar": "region", "colvar": "gender", "percent": "column"}\n' +
    '  • rowvar / colvar — the two category variables.\n' +
    '  • pmethod — "asymptotic" (default) or "montecarlo" (sparse tables).\n' +
    '  • percent — "none" | "row" | "column" | "total".\n' +
    '  • measures — association measures (see the dialog for options).\n' +
    '  • weight — optional survey weight; cells become weighted case counts.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'crosstabs-basics',
      title: 'Cross-tabulate two variables',
      category: 'Descriptive Statistics',
      keywords: ['crosstab', 'crosstabs', 'contingency', 'two-way', 'table', 'chi-square', 'chisquare', 'association', 'cross tabulation', 'by'],
      needs: ['builtin-crosstabs'],
      seeAlso: ['crosstabs-percentages', 'crosstabs-measures'],
      questions: [
        'How do two categorical variables fall together?',
        'What is the first thing to do with two categories?',
      ],
    },
    {
      id: 'crosstabs-percentages',
      title: 'Choose row, column or total percentages',
      category: 'Descriptive Statistics',
      keywords: ['percent', 'percentage', 'row', 'column', 'total', 'proportion', 'base'],
      needs: ['builtin-crosstabs'],
      seeAlso: ['crosstabs-basics'],
      questions: [
        'Should I percent across the row or down the column?',
        'Why do my percentages add up the wrong way?',
        'Which base should each cell be a percentage of?',
      ],
    },
    {
      id: 'crosstabs-measures',
      title: 'Add an association measure, or a Monte Carlo p-value',
      category: 'Descriptive Statistics',
      keywords: ['association', 'cramer', 'phi', 'lambda', 'gamma', 'tau', 'monte carlo', 'montecarlo', 'sparse', 'exact', 'p-value', 'effect size'],
      needs: ['builtin-crosstabs'],
      seeAlso: ['crosstabs-basics'],
      questions: [
        'Chi-square is significant — how strong is it?',
        'Which association measure should I tick?',
        'Why does a large sample make almost anything significant?',
      ],
    },
  ],
  rPackages: [],
  menu: [
    {
      howto: 'crosstabs-basics',
      label: 'Crosstabs…',
      run: 'run',
      order: 30,
      inputs: [
        { name: 'rowvar', kind: 'variables', label: 'Row variable', hint: 'The category variable shown down the rows of the table.', multiple: false, types: ['factor', 'string'], unique: true },
        { name: 'colvar', kind: 'variables', label: 'Column variable', hint: 'The category variable shown across the columns of the table.', multiple: false, types: ['factor', 'string'], unique: true },
        {
          name: 'pmethod',
          kind: 'choice',
          label: 'P-value',
          hint: 'Use Monte Carlo when some cells have few cases.',
          default: 'asymptotic',
          options: [
            { value: 'asymptotic', label: 'Asymptotic (default)' },
            { value: 'montecarlo', label: 'Monte Carlo (for sparse tables)' },
          ],
        },
        {
          name: 'percent',
          kind: 'choice',
          label: 'Percentages',
          hint: 'Add a percentage table. Column % shows each column’s composition (e.g. the income mix within each year).',
          default: 'none',
          options: [
            { value: 'none', label: 'Counts only' },
            { value: 'row', label: 'Row % (each row sums to 100)' },
            { value: 'column', label: 'Column % (each column sums to 100)' },
            { value: 'total', label: 'Total % (of all cases)' },
          ],
        },
        {
          name: 'measures',
          kind: 'choice',
          label: 'Association measures',
          hint: 'Pick ordinal only when both variables are ranked.',
          default: 'auto',
          options: [
            { value: 'auto', label: 'Auto — add ordinal measures if both variables are ordinal' },
            { value: 'ordinal', label: 'Include ordinal/directional measures' },
            { value: 'nominal', label: 'Nominal only (χ², φ, Cramér\'s V, lambda)' },
          ],
        },
        {
          name: 'weight',
          kind: 'variables',
          label: 'Weight cases by (optional)',
          optional: true,
          multiple: false,
          types: ['numeric'],
          hint:
            'A survey weight (e.g. WTSSNR), so the table describes the population rather than ' +
            'the sample. Cancel this to count each case once. The caption names the weight used.',
        },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: "Tick the charts you want beside the table, as in SPSS's Crosstabs dialog.",
          multiple: true,
          optional: true,
          options: [
            { value: 'clustered', label: 'Clustered bar chart' },
            { value: 'stacked', label: 'Stacked bar chart (100%)' },
          ],
          default: [],
        },
      ],
    },
  ],
};

/**
 * @param {object} app
 * @param {{rowvar: string, colvar: string}} inputs
 */
export async function run(app, { rowvar: rowName, colvar: colName, pmethod, measures, percent, weight, plots }) {
  if (!rowName || !colName) return;
  const meta = new Map((await app.data.getVariableMeta()).map((m) => [m.name, m]));

  const rCode = `
    ${ORD_MEASURES_R}
    # Weighted cell counts, ROUNDED to whole cases before anything is tested on
    # them — SPSS's model, and the one that keeps the printed table and the
    # chi-square answering to the same numbers. A case with no usable weight has
    # no size at all, so it leaves the table rather than becoming a missing value.
    .w <- ${weight ? 'suppressWarnings(as.numeric(weight))' : 'rep(1, length(rowvar))'}
    .w[!is.finite(.w) | .w <= 0] <- NA
    .k <- !is.na(.w) & !is.na(rowvar) & !is.na(colvar)
    tab <- if (all(.w[.k] == 1)) table(rowvar[.k], colvar[.k]) else {
      .t <- tapply(.w[.k], list(rowvar[.k], colvar[.k]), sum)
      .t[is.na(.t)] <- 0
      as.table(round(.t))
    }
    om <- tryCatch(ord_measures(tab), error = function(e) NULL)
    chi <- tryCatch(suppressWarnings(chisq.test(tab)), error = function(e) NULL)
    minExp <- if (is.null(chi)) NA_real_ else min(chi$expected, na.rm = TRUE)
    mc <- identical(pmethod, "montecarlo")
    simB <- 10000L
    pMC <- if (mc) tryCatch(suppressWarnings(chisq.test(tab, simulate.p.value = TRUE, B = simB))$p.value, error = function(e) NA_real_) else NA_real_
    pFisher <- if (mc) tryCatch(fisher.test(tab, simulate.p.value = TRUE, B = simB)$p.value, error = function(e) NA_real_) else NA_real_
    list(
      rowLevels = rownames(tab), colLevels = colnames(tab),
      counts = as.integer(t(tab)),
      rowTotals = as.integer(rowSums(tab)), colTotals = as.integer(colSums(tab)),
      total = sum(tab),
      chisq = if (is.null(chi)) NA_real_ else unname(chi$statistic),
      dfree = if (is.null(chi)) NA_real_ else unname(chi$parameter),
      p     = if (is.null(chi)) NA_real_ else chi$p.value,
      minExp = minExp, pMC = pMC, pFisher = pFisher, simB = simB,
      cramerV = if (is.null(chi)) NA_real_ else sqrt(unname(chi$statistic) / (sum(tab) * (min(nrow(tab), ncol(tab)) - 1))),
      phi = if (!is.null(chi) && nrow(tab) == 2 && ncol(tab) == 2) sqrt(unname(chi$statistic) / sum(tab)) else NA_real_,
      gamma = num(om$gamma), taub = num(om$taub), tauc = num(om$tauc), spearman = num(om$spear), pearson = num(om$pear),
      somersSym = num(om$somSym), somersRC = num(om$somXY), somersCR = num(om$somYX),
      pOrdinal = num(om$pS), pSpearman = num(om$psp), pPearson = num(om$ppe),
      lambdaSym = num(om$lamSym), lambdaRC = num(om$lamXY), lambdaCR = num(om$lamYX)
    )`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const x = normalizeResult(result);

  const rowMeta = meta.get(rowName);
  const colMeta = meta.get(colName);
  // Every weighted result names its own weight, so no table is ever ambiguous
  // about which population it describes (#174f).
  const wSuffix = weight ? ` — weighted by ${meta.get(weight)?.label ?? weight}` : '';
  const lv = (m, code) => m?.valueLabels?.[code] ?? code;
  const ncol = x.colLevels.length;

  // Contingency table.
  const rows = x.rowLevels.map((r, i) => [
    lv(rowMeta, r),
    ...x.colLevels.map((_, j) => x.counts[i * ncol + j] ?? 0),
    x.rowTotals[i],
  ]);
  rows.push(['Total', ...x.colTotals, x.total]);
  await app.results.appendTable(
    {
      columns: ['', ...x.colLevels.map((c) => lv(colMeta, c)), 'Total'],
      rows,
      rowHeaders: true,
    },
    { caption: `${labelOf(rowMeta, rowName)} × ${labelOf(colMeta, colName)}${wSuffix}` },
  );

  // SPSS's "Display clustered bar charts", plus the stacked variant that answers the
  // other question. Clustered compares the groups ("is the mix different?"); stacked to
  // 100% compares the COMPOSITION within each group, which is the reading a column-%
  // table is for. Both are the same counts as the table — the host does the arithmetic,
  // so switching between count and percent stays the reader's to make.
  const wantPlot = new Set([].concat(plots ?? []));
  if (wantPlot.size) {
    const cats = x.rowLevels.map((rl) => ({ key: String(rl), label: String(lv(rowMeta, rl)) }));
    const series = x.colLevels.map((cl, j) => ({
      key: String(cl),
      label: String(lv(colMeta, cl)),
      values: x.rowLevels.map((_, i) => x.counts[i * ncol + j] ?? 0),
    }));
    const base = {
      kind: 'categorical',
      categories: cats,
      series,
      counts: true,
      axes: { x: { title: labelOf(rowMeta, rowName) }, y: { title: 'Count' } },
    };
    if (wantPlot.has('clustered')) {
      await app.results.appendChart({
        ...base,
        title: `${labelOf(rowMeta, rowName)} by ${labelOf(colMeta, colName)}`,
        view: { mark: 'bar', stack: 'none', legend: 'right' },
      });
    }
    if (wantPlot.has('stacked')) {
      await app.results.appendChart({
        ...base,
        title: `${labelOf(colMeta, colName)} within each ${labelOf(rowMeta, rowName)}`,
        axes: { x: { title: labelOf(rowMeta, rowName) }, y: { title: 'Percent' } },
        view: { mark: 'bar', stack: 'percent', legend: 'right' },
      });
    }
  }

  // Percentages (#129): row / column / total, SPSS-style. Column % is the one that
  // answers "what's the composition within each column" (e.g. the income mix per year).
  if (percent && percent !== 'none') {
    const grand = x.total;
    // count over its basis → "12.3"; basis 0 / non-finite → "—".
    const pf = (count, basis) => (Number.isFinite(count) && basis > 0 ? ((count / basis) * 100).toFixed(1) : '—');
    const basisFor = (i, j) => (percent === 'row' ? x.rowTotals[i] : percent === 'column' ? x.colTotals[j] : grand);
    const pctRows = x.rowLevels.map((r, i) => {
      const cells = x.colLevels.map((_, j) => pf(x.counts[i * ncol + j] ?? 0, basisFor(i, j)));
      const rightTotal = percent === 'row' ? '100.0' : pf(x.rowTotals[i], grand);
      return [lv(rowMeta, r), ...cells, rightTotal];
    });
    const bottom = x.colLevels.map((_, j) => (percent === 'column' ? '100.0' : pf(x.colTotals[j], grand)));
    pctRows.push(['Total', ...bottom, '100.0']);
    const basisLabel = { row: 'Row %', column: 'Column %', total: '% of total' }[percent];
    await app.results.appendTable(
      { columns: ['', ...x.colLevels.map((c) => lv(colMeta, c)), 'Total'], rows: pctRows, rowHeaders: true },
      { caption: `${labelOf(rowMeta, rowName)} × ${labelOf(colMeta, colName)} — ${basisLabel}${wSuffix}` },
    );
  }

  // Chi-square test.
  const fmt = (n, d) => (Number.isFinite(n) ? n.toFixed(d) : '—');
  const p = fmtP(x.p);
  const chiRows = [['Pearson Chi-Square', fmt(x.chisq, 3), fmt(x.dfree, 0), p]];
  if (Number.isFinite(x.pMC)) {
    chiRows.push(['Pearson Chi-Square — Monte Carlo', fmt(x.chisq, 3), '', fmtP(x.pMC)]);
  }
  if (Number.isFinite(x.pFisher)) {
    chiRows.push(["Fisher's Exact — Monte Carlo", '', '', fmtP(x.pFisher)]);
  }
  chiRows.push(['N of Valid Cases', x.total, '', '']);
  await app.results.appendTable(
    {
      columns: ['', 'Value', 'df', Number.isFinite(x.pMC) ? 'Sig. (2-sided)' : 'Asymp. Sig. (2-sided)'],
      rows: chiRows,
      rowHeaders: true,
    },
    { caption: `Chi-Square Tests${wSuffix}` },
  );
  // Sparse-table guidance: the asymptotic χ² is unreliable when expected counts
  // are small; nudge toward the Monte Carlo option (or note it's already in use).
  if (Number.isFinite(x.minExp) && x.minExp < 5) {
    await app.results.appendText(
      Number.isFinite(x.pMC)
        ? `Smallest expected count is ${fmt(x.minExp, 2)} (< 5), so the Monte Carlo p-values above (${(x.simB || 10000).toLocaleString()} simulations) are more trustworthy than the asymptotic one here.`
        : `⚠️ Smallest expected count is ${fmt(x.minExp, 2)} (< 5) — the asymptotic χ² may be inaccurate. Re-run with **P-value: Monte Carlo** for a simulation-based p-value.`,
    );
  }

  const bothOrdinal = rowMeta?.measurementLevel === 'ordinal' && colMeta?.measurementLevel === 'ordinal';
  const wantOrdinal = measures === 'ordinal' || (measures !== 'nominal' && bothOrdinal);

  // Symmetric Measures: nominal (phi, Cramér's V) + ordinal correlations.
  const sym = [];
  if (Number.isFinite(x.phi)) sym.push(['Nominal — Phi', fmt(x.phi, 3), p]);
  if (Number.isFinite(x.cramerV)) sym.push(["Nominal — Cramér's V", fmt(x.cramerV, 3), p]);
  if (wantOrdinal) {
    if (Number.isFinite(x.gamma)) sym.push(['Ordinal — Goodman & Kruskal Gamma', fmt(x.gamma, 3), fmtP(x.pOrdinal)]);
    if (Number.isFinite(x.taub)) sym.push(["Ordinal — Kendall's tau-b", fmt(x.taub, 3), fmtP(x.pOrdinal)]);
    if (Number.isFinite(x.tauc)) sym.push(["Ordinal — Kendall's tau-c", fmt(x.tauc, 3), fmtP(x.pOrdinal)]);
    if (Number.isFinite(x.spearman)) sym.push(['Ordinal — Spearman Correlation', fmt(x.spearman, 3), fmtP(x.pSpearman)]);
    if (Number.isFinite(x.pearson)) sym.push(["Interval — Pearson's R", fmt(x.pearson, 3), fmtP(x.pPearson)]);
  }
  if (sym.length) {
    await app.results.appendTable(
      { columns: ['', 'Value', 'Approx. Sig.'], rows: sym, rowHeaders: true },
      { caption: 'Symmetric Measures' },
    );
  }

  // Directional Measures: lambda (nominal) + Somers' d (ordinal).
  const rowLab = labelOf(rowMeta, rowName);
  const colLab = labelOf(colMeta, colName);
  const dir = [];
  if (Number.isFinite(x.lambdaSym)) dir.push(['Nominal — Lambda (symmetric)', fmt(x.lambdaSym, 3), '—']);
  if (Number.isFinite(x.lambdaRC)) dir.push([`Nominal — Lambda (${rowLab} dependent)`, fmt(x.lambdaRC, 3), '—']);
  if (Number.isFinite(x.lambdaCR)) dir.push([`Nominal — Lambda (${colLab} dependent)`, fmt(x.lambdaCR, 3), '—']);
  if (wantOrdinal) {
    if (Number.isFinite(x.somersSym)) dir.push(["Ordinal — Somers' d (symmetric)", fmt(x.somersSym, 3), fmtP(x.pOrdinal)]);
    if (Number.isFinite(x.somersRC)) dir.push([`Ordinal — Somers' d (${rowLab} dependent)`, fmt(x.somersRC, 3), fmtP(x.pOrdinal)]);
    if (Number.isFinite(x.somersCR)) dir.push([`Ordinal — Somers' d (${colLab} dependent)`, fmt(x.somersCR, 3), fmtP(x.pOrdinal)]);
  }
  if (dir.length) {
    await app.results.appendTable(
      { columns: ['', 'Value', 'Approx. Sig.'], rows: dir, rowHeaders: true },
      { caption: 'Directional Measures' },
    );
  }
  if (weight) {
    await app.results.appendText(
      `_Cell counts are weighted by ${weight} and rounded to whole cases; the chi-square and every ` +
        'measure below are computed from that same rounded table, so what is tested is what is shown._',
    );
  }
  if (wantOrdinal) {
    await app.results.appendText(
      "Ordinal measures assume the categories are **ordered** (by the order of the codes / value labels). Gamma, Kendall's tau-b/c and Somers' d share one test of no monotonic association (tie-corrected Kendall-S z); Spearman and Pearson use their own t-tests. Lambda is a proportional-reduction-in-error measure (no significance shown).",
    );
  }
}

// --- R: ordinal / directional association measures ---------------------------

/**
 * Base-R implementation of the ordinal and directional association measures
 * (no DescTools — its deps don't compile in WebR). Point estimates verified
 * against R's own cor(method="kendall"/"spearman"); the significance test is the
 * tie-corrected Kendall-S z, the common null shared by gamma/tau/Somers.
 */
const ORD_MEASURES_R = `
num <- function(x) if (is.null(x) || length(x) == 0 || !is.finite(x)) NA_real_ else as.numeric(x)
ord_measures <- function(tab){
  R <- nrow(tab); Cn <- ncol(tab); N <- sum(tab); Ri <- rowSums(tab); Cj <- colSums(tab)
  if (R < 2 || Cn < 2 || N < 3) return(NULL)
  C <- 0; D <- 0
  for (i in 1:R) for (j in 1:Cn) {
    conc <- 0; disc <- 0
    if (i < R && j < Cn) conc <- conc + sum(tab[(i+1):R, (j+1):Cn])
    if (i > 1 && j > 1)  conc <- conc + sum(tab[1:(i-1), 1:(j-1)])
    if (i < R && j > 1)  disc <- disc + sum(tab[(i+1):R, 1:(j-1)])
    if (i > 1 && j < Cn) disc <- disc + sum(tab[1:(i-1), (j+1):Cn])
    C <- C + tab[i,j]*conc; D <- D + tab[i,j]*disc
  }
  C <- C/2; D <- D/2
  wX <- (N^2 - sum(Ri^2))/2; wY <- (N^2 - sum(Cj^2))/2; m <- min(R, Cn)
  gamma <- if ((C+D) > 0) (C-D)/(C+D) else NA_real_
  taub  <- if (wX > 0 && wY > 0) (C-D)/sqrt(wX*wY) else NA_real_
  tauc  <- if (m > 1) 2*m*(C-D)/(N^2*(m-1)) else NA_real_
  somYX <- if (wX > 0) (C-D)/wX else NA_real_   # column (Y) dependent
  somXY <- if (wY > 0) (C-D)/wY else NA_real_   # row (X) dependent
  somSym <- if ((wX+wY) > 0) 2*(C-D)/(wX+wY) else NA_real_
  t1 <- (N*(N-1)*(2*N+5) - sum(Ri*(Ri-1)*(2*Ri+5)) - sum(Cj*(Cj-1)*(2*Cj+5)))/18
  t2 <- if (N > 2) (sum(Ri*(Ri-1)*(Ri-2)) * sum(Cj*(Cj-1)*(Cj-2)))/(9*N*(N-1)*(N-2)) else 0
  t3 <- (sum(Ri*(Ri-1)) * sum(Cj*(Cj-1)))/(2*N*(N-1))
  varS <- t1 + t2 + t3
  zS <- if (varS > 0) (C-D)/sqrt(varS) else NA_real_
  pS <- if (is.finite(zS)) 2*pnorm(-abs(zS)) else NA_real_
  rrank <- cumsum(Ri) - (Ri-1)/2; crank <- cumsum(Cj) - (Cj-1)/2
  Rbar <- sum(Ri*rrank)/N; Cbar <- sum(Cj*crank)/N
  cov <- 0; for (i in 1:R) for (j in 1:Cn) cov <- cov + tab[i,j]*(rrank[i]-Rbar)*(crank[j]-Cbar)
  vR <- sum(Ri*(rrank-Rbar)^2); vC <- sum(Cj*(crank-Cbar)^2)
  spear <- if (vR > 0 && vC > 0) cov/sqrt(vR*vC) else NA_real_
  psp <- if (is.finite(spear) && abs(spear) < 1) { tt <- spear*sqrt((N-2)/(1-spear^2)); 2*pt(-abs(tt), N-2) } else NA_real_
  rv <- suppressWarnings(as.numeric(rownames(tab))); cv <- suppressWarnings(as.numeric(colnames(tab)))
  pear <- NA_real_; ppe <- NA_real_
  if (!any(is.na(rv)) && !any(is.na(cv))) {
    mrx <- sum(Ri*rv)/N; mcy <- sum(Cj*cv)/N
    sxy <- 0; for (i in 1:R) for (j in 1:Cn) sxy <- sxy + tab[i,j]*(rv[i]-mrx)*(cv[j]-mcy)
    sxx <- sum(Ri*(rv-mrx)^2); syy <- sum(Cj*(cv-mcy)^2)
    if (sxx > 0 && syy > 0) { pear <- sxy/sqrt(sxx*syy)
      if (abs(pear) < 1) { tt <- pear*sqrt((N-2)/(1-pear^2)); ppe <- 2*pt(-abs(tt), N-2) } }
  }
  rmax <- apply(tab, 1, max); cmax <- apply(tab, 2, max); maxR <- max(Ri); maxC <- max(Cj)
  lamYX <- if ((N-maxC) > 0) (sum(rmax)-maxC)/(N-maxC) else NA_real_
  lamXY <- if ((N-maxR) > 0) (sum(cmax)-maxR)/(N-maxR) else NA_real_
  lamSym <- if ((2*N-maxC-maxR) > 0) (sum(rmax)+sum(cmax)-maxC-maxR)/(2*N-maxC-maxR) else NA_real_
  list(C=C, D=D, gamma=num(gamma), taub=num(taub), tauc=num(tauc),
       somYX=num(somYX), somXY=num(somXY), somSym=num(somSym), pS=num(pS),
       spear=num(spear), psp=num(psp), pear=num(pear), ppe=num(ppe),
       lamYX=num(lamYX), lamXY=num(lamXY), lamSym=num(lamSym))
}`;

// --- helpers -----------------------------------------------------------------

function normalizeResult(rList) {
  const r = unpackR(rList);
  return {
    rowLevels: r.strs('rowLevels'),
    colLevels: r.strs('colLevels'),
    counts: r.nums('counts'),
    rowTotals: r.nums('rowTotals'),
    colTotals: r.nums('colTotals'),
    total: r.num1('total'),
    chisq: r.num1('chisq'),
    dfree: r.num1('dfree'),
    p: r.num1('p'),
    minExp: r.num1('minExp'),
    pMC: r.num1('pMC'),
    pFisher: r.num1('pFisher'),
    simB: r.num1('simB'),
    cramerV: r.num1('cramerV'),
    phi: r.num1('phi'),
    gamma: r.num1('gamma'),
    taub: r.num1('taub'),
    tauc: r.num1('tauc'),
    spearman: r.num1('spearman'),
    pearson: r.num1('pearson'),
    somersSym: r.num1('somersSym'),
    somersRC: r.num1('somersRC'),
    somersCR: r.num1('somersCR'),
    pOrdinal: r.num1('pOrdinal'),
    pSpearman: r.num1('pSpearman'),
    pPearson: r.num1('pPearson'),
    lambdaSym: r.num1('lambdaSym'),
    lambdaRC: r.num1('lambdaRC'),
    lambdaCR: r.num1('lambdaCR'),
  };
}
