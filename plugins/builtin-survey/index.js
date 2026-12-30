/**
 * @file plugins/builtin-survey/index.js
 * Built-in plugin: the **Survey** menu — complex-survey analysis with
 * design-correct standard errors (the `survey` package).
 *
 * The big public datasets social scientists use — GSS, NHANES, ANES — are
 * weighted, stratified, clustered samples. Analyzing them unweighted gives the
 * wrong population estimates; ignoring the design gives wrong (too-small) SEs.
 * Each action here builds a `svydesign` from a **weight** (required) plus optional
 * **strata** and **cluster/PSU** ids, then runs the survey-aware estimator:
 *  - **Weighted means** — `svymean` (mean + design SE + 95% CI), vs the unweighted
 *    mean for comparison
 *  - **Weighted crosstab** — `svytable` weighted counts + Rao-Scott `svychisq`
 *  - **Survey regression** — `svyglm` (linear or logistic, with odds ratios)
 *
 * Stateless + reproducible by design: each analysis carries its own design inputs
 * (no hidden global "weight by" state), so every result documents the design used
 * and exports faithfully. Non-positive/missing weights drop the case.
 */

/** Shared design inputs appended to every action: weight (required) + optional
 * strata and cluster/PSU. `unique` so they don't clash with the analysis vars. */
const DESIGN_INPUTS = [
  { name: 'weight', kind: 'variables', label: 'Weight variable', hint: 'The survey weight, so estimates represent the population.', multiple: false, types: ['numeric'], unique: true },
  { name: 'strata', kind: 'variables', label: 'Strata (optional)', hint: 'The variable marking sampling strata, if the design used them.', multiple: false, optional: true, unique: true },
  { name: 'cluster', kind: 'variables', label: 'Cluster / PSU id (optional)', hint: 'The id for the primary sampling unit, if cases were clustered.', multiple: false, optional: true, unique: true },
];

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, ci, labelOf, metaMap, rStr, unpackR: flat, prettyTerm, levelLabel: lvl, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-survey',
  name: 'Survey',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Survey',
  keywords: ['survey', 'weights', 'complex sample', 'svydesign', 'svyglm', 'strata', 'cluster', 'gss', 'nhanes', 'anes'],
  howto:
    'GUI: Survey ▸ Weighted means, Weighted crosstab, or Survey regression — pick the analysis variables plus a weight ' +
    '(required) and optional strata and cluster/PSU. You get design-correct estimates with proper standard errors.\n' +
    'Syntax: run builtin-survey.means {"vars": ["age", "income"], "weight": "wt"}\n' +
    'Syntax: run builtin-survey.crosstab {"rowvar": "region", "colvar": "vote", "weight": "wt", "strata": "stratum", "cluster": "psu"}\n' +
    'Syntax: run builtin-survey.regression {"dv": "voted", "ivs": ["age", "income"], "family": "logistic", "weight": "wt"}\n' +
    '  • weight — the survey weight (required); strata / cluster — optional design ids.\n' +
    '  • vars / rowvar+colvar / dv+ivs — the measures, the two crosstab variables, or the outcome + predictors.\n' +
    '  • family — regression only: "linear" (default) or "logistic".' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  disciplines: ['Social Science', 'Sociology', 'Political Science', 'Ethnic Studies', "Women's & Gender Studies", 'Public Health'],
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'survey-means',
      title: 'Weighted means',
      category: 'Survey',
      keywords: ['survey', 'weighted mean', 'design', 'strata', 'cluster', 'psu', 'standard error', 'complex sample', 'population'],
      needs: ['builtin-survey'],
      seeAlso: ['survey-crosstab', 'survey-regression', 'weight-cases'],
      questions: [
        'How do I get population estimates from a complex sample?',
        'Why are my standard errors wrong without the design?',
      ],
    },
    {
      id: 'survey-crosstab',
      title: 'Weighted crosstab',
      category: 'Survey',
      keywords: ['survey crosstab', 'weighted', 'design', 'strata', 'cluster', 'contingency', 'rao scott', 'population'],
      needs: ['builtin-survey'],
      seeAlso: ['survey-means', 'crosstabs-basics'],
      questions: [
        'How do I run a crosstab that respects the sample design?',
      ],
    },
    {
      id: 'survey-regression',
      title: 'Survey regression',
      category: 'Survey',
      keywords: ['survey regression', 'weighted regression', 'design', 'strata', 'cluster', 'logistic', 'linear', 'population'],
      needs: ['builtin-survey'],
      seeAlso: ['survey-means', 'regression-linear', 'logistic-binary'],
      questions: [
        'How do I fit a regression to a complex sample?',
      ],
    },
  ],
  rPackages: ['survey'],
  menu: [
    {
      howto: 'survey-means',
      label: 'Weighted means…',
      run: 'means',
      order: 10,
      inputs: [
        { name: 'vars', kind: 'variables', label: 'Variables (numeric)', hint: 'The numeric measures whose weighted averages you want.', multiple: true, types: ['numeric'], unique: true },
        ...DESIGN_INPUTS,
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'means', label: 'Weighted means with 95% CI' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'survey-crosstab',
      label: 'Weighted crosstab…',
      run: 'crosstab',
      order: 20,
      inputs: [
        { name: 'rowvar', kind: 'variables', label: 'Row variable', hint: 'The category variable shown down the rows of the table.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'colvar', kind: 'variables', label: 'Column variable', hint: 'The category variable shown across the columns of the table.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        ...DESIGN_INPUTS,
      ],
    },
    {
      howto: 'survey-regression',
      label: 'Survey regression…',
      run: 'regression',
      order: 30,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The measure you want to explain; binary for logistic.', multiple: false, types: ['numeric'], unique: true },
        { name: 'yes', kind: 'level', of: 'dv', preferLast: true, optional: true, label: 'Which category is being modelled? (logistic only)', hint: 'For a logistic model, the category the odds ratios describe. Skip this for a linear model, where it means nothing.' },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think predict the outcome.', multiple: true, unique: true },
        {
          name: 'family',
          kind: 'choice',
          label: 'Model',
          hint: 'Linear for a continuous outcome; logistic for a yes/no outcome.',
          default: 'linear',
          options: [
            { value: 'linear', label: 'Linear' },
            { value: 'logistic', label: 'Logistic (binary outcome)' },
          ],
        },
        ...DESIGN_INPUTS,
      ],
    },
  ],
};

// --- Weighted means (svymean) ------------------------------------------------

/**
 * @param {object} app
 * @param {{vars: string[], weight: string, strata: ?string, cluster: ?string}} inputs
 */
export async function means(app, { vars, weight, strata, cluster, plots }) {
  if (!vars || !vars.length || !weight) {
    await app.results.appendError('Weighted means: choose at least one numeric variable and a weight.');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const fml = `~ ${vars.map((n) => `\`${n}\``).join(' + ')}`;
  const rCode = `
    suppressMessages(library(survey))
    d <- vars
    d[[".w"]] <- as.numeric(weight)
    ${strata ? 'd[[".st"]] <- strata' : ''}
    ${cluster ? 'd[[".cl"]] <- cluster' : ''}
    d <- d[is.finite(d[[".w"]]) & d[[".w"]] > 0, , drop = FALSE]
    if (nrow(d) < 2) stop("not enough cases with a positive weight")
    des <- ${svydesignCall(strata, cluster)}
    m <- svymean(as.formula(${rStr(fml)}), des, na.rm = TRUE)
    ci <- confint(m)
    nm <- c(${vars.map(rStr).join(', ')})
    list(terms = nm, mean = as.numeric(coef(m)), se = as.numeric(SE(m)),
         lo = as.numeric(ci[, 1]), hi = as.numeric(ci[, 2]),
         uw = sapply(nm, function(v) mean(d[[v]], na.rm = TRUE)), n = nrow(d))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), mean = r.nums('mean'), se = r.nums('se'), lo = r.nums('lo'), hi = r.nums('hi'), uw = r.nums('uw');
  await app.results.appendTable(
    {
      columns: ['Variable', 'Weighted mean', 'SE', '95% CI', 'Unweighted mean'],
      rows: terms.map((t, i) => [labelOf(meta.get(t), t), f(mean[i], 3), f(se[i], 3), ci(lo[i], hi[i]), f(uw[i], 3)]),
      rowHeaders: true,
    },
    { caption: `Weighted Means — ${designCaption(meta, weight, strata, cluster)} (N = ${r.num1('n')})` },
  );

  if ([].concat(plots ?? []).includes('means')) {
    // A survey estimate is never published without its interval — the design is the
    // whole reason the interval is not the textbook one — so the figure carries it.
    const model = coefficientForest({
      terms: terms.map((v) => labelOf(meta.get(v), v)),
      est: mean,
      lo,
      hi,
      title: 'Weighted means (95% CI)',
      xTitle: 'Weighted mean',
      valueHeading: 'Mean [95% CI]',
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }
  await app.results.appendText(
    'Estimates use the survey weights; standard errors and CIs account for the design (weights' +
      (strata ? ' + strata' : '') + (cluster ? ' + clusters' : '') + '). The unweighted mean is shown for comparison.',
  );
}

// --- Weighted crosstab (svytable + svychisq) ---------------------------------

/**
 * @param {object} app
 * @param {{rowvar: string, colvar: string, weight: string, strata: ?string, cluster: ?string}} inputs
 */
export async function crosstab(app, { rowvar, colvar, weight, strata, cluster }) {
  if (!rowvar || !colvar || !weight) {
    await app.results.appendError('Weighted crosstab: choose a row, a column, and a weight.');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const rCode = `
    suppressMessages(library(survey))
    d <- data.frame(.r = as.factor(rowvar), .c = as.factor(colvar), .w = as.numeric(weight)${strata ? ', .st = strata' : ''}${cluster ? ', .cl = cluster' : ''})
    d <- d[is.finite(d$.w) & d$.w > 0 & !is.na(d$.r) & !is.na(d$.c), , drop = FALSE]
    if (nrow(d) < 2) stop("not enough complete, positively-weighted cases")
    des <- ${svydesignCall(strata, cluster)}
    tab <- svytable(~ .r + .c, des)
    ch <- svychisq(~ .r + .c, des)
    list(rowLevels = rownames(tab), colLevels = colnames(tab), counts = as.numeric(t(tab)),
         rowTotals = as.numeric(rowSums(tab)), colTotals = as.numeric(colSums(tab)), total = sum(tab),
         Fstat = unname(ch$statistic), ndf = unname(ch$parameter[1]), ddf = unname(ch$parameter[2]),
         p = ch$p.value, n = nrow(d))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const rl = r.strs('rowLevels'), cl = r.strs('colLevels'), counts = r.nums('counts');
  const rt = r.nums('rowTotals'), ct = r.nums('colTotals');
  const lv = (m, code) => m?.valueLabels?.[code] ?? code;
  const nc = cl.length;
  const rows = rl.map((rr, i) => [lv(meta.get(rowvar), rr), ...cl.map((_, j) => Math.round(counts[i * nc + j] ?? 0)), Math.round(rt[i])]);
  rows.push(['Total', ...ct.map((v) => Math.round(v)), Math.round(r.num1('total'))]);
  await app.results.appendTable(
    { columns: ['', ...cl.map((c) => lv(meta.get(colvar), c)), 'Total'], rows, rowHeaders: true },
    { caption: `Weighted counts — ${labelOf(meta.get(rowvar), rowvar)} × ${labelOf(meta.get(colvar), colvar)}` },
  );
  await app.results.appendTable(
    {
      columns: ['', 'F', 'num df', 'den df', 'Sig.'],
      rows: [['Rao-Scott Chi-Square', f(r.num1('Fstat'), 3), f(r.num1('ndf'), 2), f(r.num1('ddf'), 1), fmtP(r.num1('p'))]],
      rowHeaders: true,
    },
    { caption: `Design-Based Test of Independence (N = ${r.num1('n')})` },
  );
  await app.results.appendText('Counts are weighted (sums of survey weights). The Rao-Scott test is the design-corrected analogue of the Pearson chi-square.');
}

// --- Survey regression (svyglm) ----------------------------------------------

/**
 * @param {object} app
 * @param {{dv: string, ivs: string[], family: string, weight: string, strata: ?string, cluster: ?string}} inputs
 */
export async function regression(app, { dv, ivs, yes, family, weight, strata, cluster }) {
  const wantYes = yes != null && yes !== '' ? JSON.stringify(String(yes)) : 'NULL';
  if (!dv || !ivs || !ivs.length || !weight) {
    await app.results.appendError('Survey regression: choose an outcome, predictor(s), and a weight.');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const logistic = family === 'logistic';
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `.dv ~ ${ivs.map(term).join(' + ')}`;
  const rCode = `
    suppressMessages(library(survey))
    dv <- as.numeric(dv)
    ${logistic ? `
    # Which category is modelled is now named rather than assumed (#187). NULL keeps the
    # old rule (the higher code), so recorded scripts replay to the same odds ratios.
    .dvch <- as.character(dv); .u <- sort(unique(.dvch[!is.na(.dvch)]))
    .pos <- if (!is.null(${wantYes}) && ${wantYes} %in% .u) ${wantYes} else .u[length(.u)]
    dv <- as.integer(.dvch == .pos)` : ''}
    d <- cbind(.dv = dv, ivs)
    d[[".w"]] <- as.numeric(weight)
    ${strata ? 'd[[".st"]] <- strata' : ''}
    ${cluster ? 'd[[".cl"]] <- cluster' : ''}
    d <- d[is.finite(d[[".w"]]) & d[[".w"]] > 0, , drop = FALSE]
    des <- ${svydesignCall(strata, cluster)}
    fit <- svyglm(as.formula(${rStr(formula)}), design = des, family = ${logistic ? 'quasibinomial()' : 'gaussian()'})
    s <- summary(fit); co <- s$coefficients
    ci <- tryCatch(confint(fit), error = function(e) matrix(NA_real_, nrow(co), 2))
    list(terms = rownames(co), est = co[, 1], se = co[, 2], tval = co[, 3], p = co[, 4],
         lo = ci[, 1], hi = ci[, 2], n = nrow(d),
         pos = if (exists(".pos")) .pos else NA_character_)`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), tv = r.nums('tval'), p = r.nums('p'), lo = r.nums('lo'), hi = r.nums('hi');
  const cols = logistic
    ? ['', 'B', 'Std. Error', 't', 'Sig.', 'Odds ratio', '95% CI (OR)']
    : ['', 'B', 'Std. Error', 't', 'Sig.', '95% CI'];
  await app.results.appendTable(
    {
      columns: cols,
      rows: terms.map((t, i) => {
        const base = [t === '(Intercept)' ? '(Constant)' : prettyTerm(t), f(est[i], 3), f(se[i], 3), f(tv[i], 3), fmtP(p[i])];
        return logistic
          ? [...base, f(Math.exp(est[i]), 3), ci(Math.exp(lo[i]), Math.exp(hi[i]))]
          : [...base, ci(lo[i], hi[i])];
      }),
      rowHeaders: true,
    },
    {
      caption: `Survey ${logistic ? 'Logistic ' : ''}Regression — outcome: ${labelOf(meta.get(dv), dv)}`
        + `${logistic ? `, modelling ${lvl(meta.get(dv), r.str1('pos'))}` : ''}`
        + ` (N = ${r.num1('n')})`,
    },
  );
  await app.results.appendText(
    `Coefficients and standard errors are design-based (${designCaption(meta, weight, strata, cluster)}). ` +
      (logistic
        ? `Odds ratios are exp(B); they describe the odds of ${lvl(meta.get(dv), r.str1('pos'))}.`
        : ''),
  );
}

// --- helpers -----------------------------------------------------------------

/** Build the svydesign() call given which optional design pieces were chosen. */
function svydesignCall(strata, cluster) {
  const ids = cluster ? '~`.cl`' : '~1';
  const st = strata ? 'strata = ~`.st`, ' : '';
  return `svydesign(ids = ${ids}, ${st}weights = ~\`.w\`, data = d, nest = TRUE)`;
}

function designCaption(meta, weight, strata, cluster) {
  const parts = [`weight: ${labelOf(meta.get(weight), weight)}`];
  if (strata) parts.push(`strata: ${strata}`);
  if (cluster) parts.push(`clusters: ${cluster}`);
  return parts.join(', ');
}

