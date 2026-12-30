/**
 * @file plugins/builtin-bayesian/index.js
 * Built-in plugin: the **Bayesian** menu.
 *
 * Bayesian counterparts to the frequentist staples, all running on precompiled
 * WASM samplers (no Stan/compiler needed in the browser):
 *  - **Linear regression** — `MCMCpack::MCMCregress`: posterior mean/SD and 95%
 *    *credible* intervals per coefficient.
 *  - **Bayes factor: t-test / correlation** — `BayesFactor`: how much the data
 *    favour the effect vs the null, with a plain-language reading.
 *  - **Vector autoregression (BVAR)** — `BVAR::bvar`: a Bayesian VAR with a
 *    posterior-median forecast and a 68% credible band (the macro workhorse).
 *
 * Packages are installed lazily on first use (they're sizable) rather than at
 * load, so opening the app stays fast for users who never touch Bayesian.
 *
 * Declarative plugin: the manifest declares the inputs; the host binds single
 * variables as R vectors and multi-selections as R data.frames.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fixed: f, ci, labelOf, metaMap, rStr, unpackR: flat, prettyTerm, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-bayesian',
  name: 'Bayesian',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Bayesian',
  keywords: ['bayesian', 'bayes factor', 'posterior', 'credible interval', 'mcmc', 'bvar', 'prior'],
  disciplines: ['Psychology', 'Political Science', 'Public Health', 'Social Science'],
  howto:
    'GUI: Bayesian ▸ pick an analysis (Linear regression, Bayes factor: t-test / correlation, or Vector autoregression). You get posterior means/SD with credible intervals (or a Bayes factor / forecast band).\n' +
    'Syntax: run builtin-bayesian.regression {"dv": "income", "ivs": ["age", "education"]}\n' +
    'Syntax: run builtin-bayesian.bfTTest {"y": "score", "group": "condition"}\n' +
    'Syntax: run builtin-bayesian.bfCorr {"x": "x", "y": "y"}\n' +
    'Syntax: run builtin-bayesian.bvar {"series": ["gdp", "cpi"], "lags": 2, "horizon": 8}\n' +
    '  • dv/ivs — outcome and predictors; y/group — numeric outcome and 2-level group.\n' +
    '  • series — 2+ numeric columns in time order; lags / horizon — past steps in, future steps out.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'bayes-regression',
      title: 'Bayesian linear regression',
      category: 'Bayesian',
      keywords: ['bayesian', 'posterior', 'credible interval', 'regression', 'prior', 'mcmc', 'uncertainty'],
      needs: ['builtin-bayesian'],
      seeAlso: ['bayes-ttest', 'regression-linear'],
      questions: [
        'How do I get credible intervals instead of confidence intervals?',
        'How do I run a regression the Bayesian way?',
      ],
    },
    {
      id: 'bayes-ttest',
      title: 'Bayes factor: t-test',
      category: 'Bayesian',
      keywords: ['bayes factor', 'bf', 't-test', 'evidence', 'null', 'alternative', 'two groups', 'support'],
      needs: ['builtin-bayesian'],
      seeAlso: ['bayes-corr', 'compare-independent'],
      questions: [
        'How much does my data favour one hypothesis over the other?',
        'How do I get a Bayes factor for two groups?',
      ],
    },
    {
      id: 'bayes-corr',
      title: 'Bayes factor: correlation',
      category: 'Bayesian',
      keywords: ['bayes factor', 'correlation', 'evidence', 'bf', 'null'],
      needs: ['builtin-bayesian'],
      seeAlso: ['bayes-ttest', 'correlation-bivariate'],
      questions: [
        'Can I quantify evidence for the absence of a relationship?',
        'My correlation is not significant — is that evidence of nothing, or no evidence?',
      ],
    },
    {
      id: 'bayes-bvar',
      title: 'Bayesian VAR',
      category: 'Bayesian',
      keywords: ['bvar', 'bayesian var', 'forecast', 'shrinkage', 'time series', 'horizon', 'credible band'],
      needs: ['builtin-bayesian'],
      seeAlso: ['var-model', 'bayes-regression'],
      questions: [
        'How do I get a forecast band rather than a single path?',
        'What is Bayesian shrinkage doing for my VAR?',
      ],
    },
  ],
  rPackages: [],
  menu: [
    {
      howto: 'bayes-regression',
      label: 'Linear regression…',
      run: 'regression',
      order: 10,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome you want to model and explain.', multiple: false, types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think predict the outcome.', multiple: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Posterior means with 95% credible intervals' },
            { value: 'post', label: 'Posterior distributions' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'bayes-ttest',
      label: 'Bayes factor: t-test…',
      run: 'bfTTest',
      order: 20,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome (numeric)', hint: 'The numeric measure whose means you want to compare.', multiple: false, types: ['numeric'], unique: true },
        { name: 'group', kind: 'variables', label: 'Group', hint: 'The variable that splits cases into groups; pick the two to compare next.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'g1', kind: 'level', of: 'group', label: 'Group 1', hint: 'The first group to compare. A variable with more than two groups can now be compared two at a time instead of being refused.' },
        { name: 'g2', kind: 'level', of: 'group', exclude: 'g1', label: 'Group 2', hint: 'The second group, compared against Group 1.' },
      ],
    },
    {
      howto: 'bayes-corr',
      label: 'Bayes factor: correlation…',
      run: 'bfCorr',
      order: 30,
      inputs: [
        { name: 'x', kind: 'variables', label: 'Variable X', hint: 'One of the two numeric variables to test for a relationship.', multiple: false, types: ['numeric'], unique: true },
        { name: 'y', kind: 'variables', label: 'Variable Y', hint: 'The other numeric variable to test against the first.', multiple: false, types: ['numeric'], unique: true },
      ],
    },
    {
      howto: 'bayes-bvar',
      label: 'Vector autoregression (BVAR)…',
      run: 'bvar',
      order: 40,
      inputs: [
        { name: 'series', kind: 'variables', label: 'Time series (2+ numeric, in order)', hint: 'Two or more numeric columns that move together over time.', multiple: true, types: ['numeric'] },
        { name: 'lags', kind: 'number', label: 'Lags', hint: 'How many past time steps feed into each prediction.', default: 2 },
        { name: 'horizon', kind: 'number', label: 'Forecast horizon', hint: 'How many future time steps to predict.', default: 8 },
      ],
    },
  ],
};

// --- Bayesian linear regression (MCMCpack) -----------------------------------

/**
 * @param {object} app
 * @param {{dv: string, ivs: string[]}} inputs
 */
export async function regression(app, { dv: dvName, ivs: ivNames, plots }) {
  const wantPost = [].concat(plots ?? []).includes('post');
  if (!dvName || !ivNames || !ivNames.length) {
    await app.results.appendError('Bayesian regression: choose an outcome and at least one predictor.');
    return;
  }
  await app.webr.installPackages(['MCMCpack']);
  const meta = metaMap(await app.data.getVariableMeta());

  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `.dv ~ ${ivNames.map(term).join(' + ')}`;

  const rCode = `
    suppressMessages(library(MCMCpack))
    d <- cbind(.dv = dv, ivs)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    if (nrow(d) < ncol(d) + 2) stop("not enough complete cases for this model")
    fit <- MCMCregress(as.formula(${rStr(formula)}), data = d, mcmc = 5000, burnin = 1000, verbose = 0)
    s <- summary(fit); st <- s$statistics; q <- s$quantiles
    keep <- rownames(st) != "sigma2"
    # The posterior itself, as a curve per parameter. R's own density() rather than the
    # draws: 5000 draws per term is a lot to carry across for a picture 512 points wide,
    # and the estimator is the one a reader of this model would use anyway.
    dnX <- numeric(0); dnY <- numeric(0); dnTerm <- character(0)
    if (${wantPost ? 'TRUE' : 'FALSE'}) {
      for (nm in rownames(st)[keep]) {
        dd <- stats::density(as.numeric(fit[, nm]), n = 256)
        dnX <- c(dnX, dd$x); dnY <- c(dnY, dd$y); dnTerm <- c(dnTerm, rep(nm, length(dd$x)))
      }
    }
    list(dnX = dnX, dnY = dnY, dnTerm = dnTerm,
         terms = rownames(st)[keep], mean = unname(st[keep, "Mean"]), sd = unname(st[keep, "SD"]),
         lo = unname(q[keep, "2.5%"]), hi = unname(q[keep, "97.5%"]),
         sigma2 = unname(st["sigma2", "Mean"]), n = nrow(d), draws = nrow(fit))`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const terms = r.strs('terms');
  const mean = r.nums('mean');
  const sd = r.nums('sd');
  const lo = r.nums('lo');
  const hi = r.nums('hi');

  await app.results.appendTable(
    {
      columns: ['', 'Posterior mean', 'SD', '95% Credible Interval'],
      rows: terms.map((t, i) => [
        t === '(Intercept)' ? '(Constant)' : prettyTerm(t),
        f(mean[i], 3),
        f(sd[i], 3),
        ci(lo[i], hi[i]),
      ]),
      rowHeaders: true,
    },
    { caption: `Bayesian Regression — outcome: ${labelOf(meta.get(dvName), dvName)} (N = ${r.num1('n')}, ${r.num1('draws')} draws)` },
  );

  if ([].concat(plots ?? []).includes('coef')) {
    // Posterior means with 95% CREDIBLE intervals. They look like a frequentist forest
    // and are read differently: this interval is a statement about where the parameter
    // is, which is the thing people wrongly believe a confidence interval says.
    const model = coefficientForest({
      terms: r.strs('terms'),
      est: r.nums('mean'),
      lo: r.nums('lo'),
      hi: r.nums('hi'),
      title: 'Posterior means (95% credible interval)',
      xTitle: 'B',
      valueHeading: 'Posterior mean [95% CrI]',
    });
    if (model) await app.results.appendChart(model);
  }
  if (wantPost) {
    // One panel per parameter: a posterior is a distribution, and the credible interval
    // in the table is a summary of it. The shape is what says whether the mass sits
    // where the interval's midpoint suggests, and whether it is skewed — which is the
    // reason to have run a Bayesian model rather than reported a standard error.
    const dx = r.nums('dnX');
    const dy = r.nums('dnY');
    const dt = r.strs('dnTerm');
    const terms = r.strs('terms');
    const lo = r.nums('lo');
    const hi = r.nums('hi');
    for (const [i2, term] of terms.entries()) {
      const points = dx
        .map((x, k2) => ({ x, y: dy[k2], t: dt[k2] }))
        .filter((pt) => pt.t === term)
        .map(({ x, y }) => ({ x, y }));
      if (points.length < 2) continue;
      await app.results.appendChart({
        kind: 'density',
        title: `Posterior — ${term}`,
        series: [{ key: `p${i2}`, label: term, points, lo: lo[i2], hi: hi[i2] }],
        axes: { x: { title: term }, y: { title: 'Density' } },
        guides: [{ axis: 'x', at: 0, label: 'No effect' }],
      });
    }
  }
  await app.results.appendText(
    `Coefficients are **posterior means**; the interval is a **95% credible interval** — given the data and the (weakly informative) default priors, there's a 95% probability the coefficient lies inside it. ` +
      `A coefficient whose interval excludes 0 is "credibly" non-zero. Residual variance σ² ≈ ${f(r.num1('sigma2'), 3)}.`,
  );
}

// --- Bayes factor: independent-samples t-test (BayesFactor) -------------------

/**
 * @param {object} app
 * @param {{y: string, group: string}} inputs
 */
export async function bfTTest(app, { y: yName, group: gName, g1, g2 }) {
  const g1want = g1 != null && g1 !== '' ? JSON.stringify(String(g1)) : 'NULL';
  const g2want = g2 != null && g2 !== '' ? JSON.stringify(String(g2)) : 'NULL';
  if (!yName || !gName) {
    await app.results.appendError('Bayes factor t-test: choose an outcome and a 2-level grouping variable.');
    return;
  }
  await app.webr.installPackages(['BayesFactor']);
  const meta = metaMap(await app.data.getVariableMeta());

  const rCode = `
    suppressMessages(library(BayesFactor))
    g <- as.factor(group); ok <- is.finite(y) & !is.na(g)
    y <- y[ok]; g <- droplevels(g[ok]); lv <- levels(g)
    if (length(lv) < 2) stop("the grouping variable needs at least 2 groups")
    g1w <- ${g1want}; g2w <- ${g2want}
    lv1 <- if (!is.null(g1w) && g1w %in% lv) g1w else lv[1]
    lv2 <- if (!is.null(g2w) && g2w %in% lv) g2w else lv[2]
    if (is.na(lv1) || is.na(lv2)) stop("the grouping variable needs at least 2 groups")
    if (lv1 == lv2) stop("pick two different groups to compare")
    keep <- g == lv1 | g == lv2
    y <- y[keep]; g <- factor(as.character(g[keep]), levels = c(lv1, lv2)); lv <- levels(g)
    a <- y[g == lv[1]]; b <- y[g == lv[2]]
    bf <- extractBF(ttestBF(x = a, y = b))$bf
    list(lv = as.character(lv), n1 = length(a), n2 = length(b),
         m1 = mean(a), m2 = mean(b), bf = bf)`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const lv = r.strs('lv');
  const bf = r.num1('bf');

  await app.results.appendTable(
    {
      columns: ['Group', 'N', 'Mean'],
      rows: [
        [labelLevel(meta.get(gName), gName, lv[0]), f(r.num1('n1'), 0), f(r.num1('m1'), 3)],
        [labelLevel(meta.get(gName), gName, lv[1]), f(r.num1('n2'), 0), f(r.num1('m2'), 3)],
      ],
    },
    { caption: `Bayes Factor t-test — ${labelOf(meta.get(yName), yName)} by ${labelOf(meta.get(gName), gName)}` },
  );
  await appendBF(app, bf, 'a difference in means');
}

// --- Bayes factor: correlation (BayesFactor) ---------------------------------

/**
 * @param {object} app
 * @param {{x: string, y: string}} inputs
 */
export async function bfCorr(app, { x: xName, y: yName }) {
  if (!xName || !yName) {
    await app.results.appendError('Bayes factor correlation: choose two numeric variables.');
    return;
  }
  await app.webr.installPackages(['BayesFactor']);
  const meta = metaMap(await app.data.getVariableMeta());

  const rCode = `
    suppressMessages(library(BayesFactor))
    ok <- is.finite(x) & is.finite(y); x <- x[ok]; y <- y[ok]
    if (length(x) < 4) stop("need at least 4 complete pairs")
    bf <- extractBF(correlationBF(x, y))$bf
    list(r = cor(x, y), n = length(x), bf = bf)`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);

  await app.results.appendTable(
    {
      columns: ['N', 'Pearson r'],
      rows: [[f(r.num1('n'), 0), f(r.num1('r'), 3)]],
    },
    { caption: `Bayes Factor correlation — ${labelOf(meta.get(xName), xName)} & ${labelOf(meta.get(yName), yName)}` },
  );
  await appendBF(app, r.num1('bf'), 'a non-zero correlation');
}

// --- Bayesian VAR (BVAR) -----------------------------------------------------

/**
 * @param {object} app
 * @param {{series: string[], lags: number, horizon: number}} inputs
 */
export async function bvar(app, { series: seriesNames, lags, horizon }) {
  if (!seriesNames || seriesNames.length < 2) {
    await app.results.appendError('BVAR: choose at least two numeric time series (in time order).');
    return;
  }
  await app.webr.installPackages(['BVAR']);
  const meta = metaMap(await app.data.getVariableMeta());

  const rCode = `
    suppressMessages(library(BVAR))
    Y <- as.matrix(series); Y <- Y[stats::complete.cases(Y), , drop = FALSE]
    if (ncol(Y) < 2) stop("need at least 2 series")
    if (nrow(Y) < 20) stop("need at least ~20 complete time points")
    lags <- if (is.finite(lags)) max(1L, as.integer(lags)) else 2L
    h <- if (is.finite(horizon)) max(1L, as.integer(horizon)) else 8L
    f <- bvar(Y, lags = lags, n_draw = 2000L, n_burn = 1000L, verbose = FALSE)
    pr <- predict(f, horizon = h)
    q <- pr$quants            # dims: [quantile (16/50/84), horizon, variable]
    list(vars = colnames(Y), horizon = h, lags = lags, n = nrow(Y),
         med = as.numeric(q[2, , ]), lo = as.numeric(q[1, , ]), hi = as.numeric(q[3, , ]))`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const vars = r.strs('vars');
  const h = r.num1('horizon');
  const med = r.nums('med');
  const lo = r.nums('lo');
  const hi = r.nums('hi');

  // q[2,,] flattens column-major: variable v, horizon t → index v*h + t.
  vars.forEach((v, vi) => {
    const rows = [];
    for (let t = 0; t < h; t++) {
      const idx = vi * h + t;
      rows.push([String(t + 1), f(med[idx], 3), ci(lo[idx], hi[idx])]);
    }
    return app.results.appendTable(
      { columns: ['Horizon', 'Forecast (median)', '68% band'], rows },
      { caption: `BVAR forecast — ${labelOf(meta.get(v), v)}` },
    );
  });
  // appendTable calls above are fire-and-forget within forEach; await a final note
  // (ordering is preserved because the host queues appends serially).
  await app.results.appendText(
    `Bayesian VAR with ${r.num1('lags')} lag(s) on ${vars.length} series (${r.num1('n')} time points, 2,000 posterior draws). ` +
      'Forecasts are posterior medians; the band is a 68% credible interval (≈ ±1 SD). Series are treated in the order selected.',
  );
}

// --- helpers -----------------------------------------------------------------

/** Append a Bayes-factor result row + a plain-language reading (Jeffreys scale). */
async function appendBF(app, bf, effectPhrase) {
  const f10 = Number.isFinite(bf) ? (bf >= 1 ? bf.toFixed(2) : bf.toExponential(2)) : '—';
  const f01 = Number.isFinite(bf) && bf > 0 ? (1 / bf).toFixed(2) : '—';
  await app.results.appendTable(
    {
      columns: ['BF₁₀ (effect vs null)', 'BF₀₁ (null vs effect)', 'Evidence'],
      rows: [[f10, f01, bfWords(bf, effectPhrase)]],
    },
    { caption: 'Bayes Factor' },
  );
  await app.results.appendText(
    'BF₁₀ is how many times more likely the data are under the effect than under the null. ' +
      'Rough reading: 1–3 anecdotal, 3–10 moderate, 10–30 strong, 30–100 very strong, >100 extreme (and the reciprocal favours the null).',
  );
}

/** Jeffreys-scale wording for a Bayes factor. */
function bfWords(bf, effectPhrase) {
  if (!Number.isFinite(bf) || bf <= 0) return '—';
  const favorsEffect = bf >= 1;
  const b = favorsEffect ? bf : 1 / bf;
  const dir = favorsEffect ? `for ${effectPhrase}` : 'for the null';
  let strength;
  if (b > 100) strength = 'Extreme';
  else if (b > 30) strength = 'Very strong';
  else if (b > 10) strength = 'Strong';
  else if (b > 3) strength = 'Moderate';
  else if (b > 1) strength = 'Anecdotal';
  else strength = 'No';
  return `${strength} evidence ${dir}`;
}

/** Show a group level via its value label when there is one. */
function labelLevel(meta, name, level) {
  const vl = meta?.valueLabels?.[level];
  return vl ? `${vl}` : `${name} = ${level}`;
}
