/**
 * @file plugins/builtin-econometrics/index.js
 * Built-in plugin: Econometrics ▸ the staples a one-way ANOVA / OLS plugin
 * doesn't cover —
 *  - **Robust (HC) regression**: OLS with heteroskedasticity-consistent (HC1)
 *    standard errors (sandwich) + a Breusch–Pagan test (lmtest).
 *  - **Instrumental variables (2SLS)**: ivreg (AER) with the endogenous regressor,
 *    its instruments, and optional exogenous controls; plus the weak-instruments /
 *    Wu–Hausman / Sargan diagnostics.
 *  - **Panel regression**: fixed effects (within), random effects, or pooled, via
 *    plm, given a unit id and a time index. Effects run along units, periods or both;
 *    SEs are classical or clustered by unit (Arellano). Every run also answers *which*
 *    estimator belongs here — pFtest (pooled vs FE), plmtest (pooled vs RE) and phtest
 *    (FE vs RE) — because the choice is the hard part and the tests are a line each.
 *
 * Each input is coerced to a named data.frame in R so single- vs multi-select
 * binding doesn't matter. User-missing recoded to NA; listwise.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, rounded: int, metaMap, rStr, unpackR: flat, prettyTerm, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-econometrics',
  name: 'Econometrics',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Econometrics',
  keywords: ['econometrics', 'robust', 'heteroskedasticity', 'hc', 'instrumental variables', '2sls', 'ivreg', 'panel', 'fixed effects', 'random effects', 'plm', 'breusch-pagan'],
  disciplines: ['Economics', 'Political Science', 'Public Policy & Administration'],
  howto:
    'GUI: Econometrics ▸ pick Robust (HC) regression…, Instrumental variables (2SLS)…, or Panel regression (FE / RE)…, then choose the variables. You get coefficient tables with the relevant diagnostics.\n' +
    'Syntax: run builtin-econometrics.robust {"dv": "wage", "ivs": ["educ", "exper"]}\n' +
    '  • robust: dv — numeric outcome; ivs — one or more predictors (HC1 SEs + Breusch–Pagan).\n' +
    'Syntax: run builtin-econometrics.iv {"dv": "wage", "endog": ["educ"], "instruments": ["nearc"], "controls": ["exper"]}\n' +
    '  • iv: endog — endogenous regressor(s); instruments — instrument(s); controls — optional exogenous controls.\n' +
    'Syntax: run builtin-econometrics.panel {"dv": "wage", "ivs": ["educ"], "id": "person", "time": "year", "model": "within"}\n' +
    '  • panel: id — unit id; time — time index; model — "within" (default) | "random" | "pooling";\n' +
    '    effect — "individual" (default) | "time" | "twoways"; se — "classical" (default) | "cluster".\n' +
    '    Every run also reports the F test for effects, the Breusch–Pagan LM test, and Hausman.\n' +
    'Syntax: run builtin-econometrics.spec {"dv": "price", "ivs": ["size", "age"]}\n' +
    '  • spec: the specification battery on one OLS fit — RESET, Breusch–Pagan,\n' +
    '    Goldfeld–Quandt, Jarque–Bera on the residuals, and VIF. Add timeOrder to get\n' +
    '    Durbin–Watson and Breusch–Godfrey; add gqOrder to sort the Goldfeld–Quandt split.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'econ-robust',
      title: 'Robust (HC) regression',
      category: 'Econometrics',
      keywords: ['robust', 'heteroskedasticity', 'hc1', 'sandwich', 'breusch pagan', 'standard errors', 'ols'],
      needs: ['builtin-econometrics'],
      seeAlso: ['regression-linear', 'clusterse-robust', 'econ-panel'],
    },
    {
      id: 'econ-iv',
      title: 'Instrumental variables (2SLS)',
      category: 'Econometrics',
      keywords: ['instrumental variables', 'iv', '2sls', 'two stage', 'endogenous', 'instrument', 'weak instrument', 'causal'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'causal-did'],
    },
    {
      id: 'econ-panel',
      title: 'Panel regression (FE / RE)',
      category: 'Econometrics',
      keywords: ['panel', 'fixed effects', 'random effects', 'hausman', 'breusch pagan lm', 'f test for effects', 'two-way', 'clustered', 'within', 'between', 'longitudinal', 'entity', 'time'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'multilevel-linear'],
    },
    {
      id: 'econ-spec',
      title: 'Specification tests',
      category: 'Econometrics',
      keywords: ['specification', 'reset', 'ramsey', 'functional form', 'goldfeld quandt', 'breusch pagan', 'breusch godfrey', 'durbin watson', 'jarque bera', 'serial correlation', 'autocorrelation', 'heteroskedasticity', 'vif', 'multicollinearity', 'diagnostics'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'regression-linear', 'regression-assumptions'],
    },
  ],
  rPackages: ['sandwich', 'lmtest', 'AER', 'plm'],
  menu: [
    {
      howto: 'econ-robust',
      label: 'Robust (HC) regression…',
      run: 'robust',
      order: 10,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome you want to explain.', types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think drive the outcome.', multiple: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Coefficient plot (estimates with 95% CI)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'econ-iv',
      label: 'Instrumental variables (2SLS)…',
      run: 'iv',
      order: 20,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome you want to explain.', types: ['numeric'], unique: true },
        { name: 'endog', kind: 'variables', label: 'Endogenous regressor(s)', hint: 'The predictor suspected of being tangled up with the error.', multiple: true, unique: true },
        { name: 'instruments', kind: 'variables', label: 'Instrument(s)', hint: 'Variables that affect the regressor but not the outcome directly.', multiple: true, unique: true },
        { name: 'controls', kind: 'variables', label: 'Exogenous controls (optional)', hint: 'Other clean predictors to hold constant.', multiple: true, optional: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Coefficient plot (estimates with 95% CI)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'econ-panel',
      label: 'Panel regression (FE / RE)…',
      run: 'panel',
      order: 30,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome you want to explain.', types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think drive the outcome.', multiple: true, unique: true },
        { name: 'id', kind: 'variables', label: 'Unit id', hint: 'Identifies each unit followed over time, like person or country.', unique: true },
        { name: 'time', kind: 'variables', label: 'Time index', hint: 'The period each observation belongs to, like year.', unique: true },
        {
          name: 'model',
          kind: 'choice',
          label: 'Model',
          hint: 'How to handle each unit; fixed effects is the common default.',
          options: [
            { value: 'within', label: 'Fixed effects (within)' },
            { value: 'random', label: 'Random effects' },
            { value: 'pooling', label: 'Pooled OLS' },
          ],
          default: 'within',
        },
        {
          name: 'effect',
          kind: 'choice',
          label: 'Effects',
          hint: 'Which dimension the effects run along: units, periods, or both.',
          options: [
            { value: 'individual', label: 'Unit effects' },
            { value: 'time', label: 'Time effects' },
            { value: 'twoways', label: 'Both (two-way)' },
          ],
          default: 'individual',
        },
        {
          name: 'se',
          kind: 'choice',
          label: 'Standard errors',
          hint: 'Clustered SEs allow each unit’s errors to be correlated over time, which they usually are.',
          options: [
            { value: 'classical', label: 'Classical' },
            { value: 'cluster', label: 'Clustered by unit (Arellano)' },
          ],
          default: 'classical',
        },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Coefficient plot (estimates with 95% CI)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'econ-spec',
      label: 'Specification tests…',
      run: 'spec',
      order: 40,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome of the regression you want to interrogate.', types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The predictors in that regression.', multiple: true, unique: true },
        {
          name: 'timeOrder',
          kind: 'variables',
          label: 'Time order (optional)',
          hint: 'The variable that puts the rows in time order, like year. Supply it and you also get the serial-correlation tests.',
          optional: true,
          unique: true,
        },
        {
          name: 'gqOrder',
          kind: 'variables',
          label: 'Goldfeld–Quandt: sort by (optional)',
          hint: 'The variable you suspect drives the error variance. The test splits the sample along it.',
          optional: true,
          unique: true,
        },
      ],
    },
  ],
};

export async function robust(app, { dv, ivs, plots }) {
  const ivNames = asArr(ivs);
  if (!dv || !ivNames.length) return void app.results.appendError('Pick an outcome and at least one predictor.');
  const meta = metaMap(await app.data.getVariableMeta());
  const rCode = `
    .ivs <- as.data.frame(ivs, check.names = FALSE); names(.ivs) <- ${rNames(ivNames)}
    d <- data.frame(.y = dv, .ivs, check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- lm(as.formula(${rStr(`.y ~ ${ivNames.map((n) => term(meta, n)).join(' + ')}`)}), data = d)
    library(sandwich); library(lmtest)
    rob <- coeftest(fit, vcov = vcovHC(fit, type = "HC1"))
    bp <- bptest(fit)
    list(terms = rownames(rob), est = rob[, 1], se = rob[, 2], t = rob[, 3], p = rob[, 4],
         bpStat = unname(bp$statistic), bpDf = unname(bp$parameter), bpP = bp$p.value,
         r2 = summary(fit)$r.squared, n = nrow(d))`;
  const r = flat((await app.webr.run(rCode)).result);
  await coeffTable(app, meta, r, `Robust (HC1) Coefficients — dependent: ${label(meta, dv)} (N = ${int(r.num1('n'))})`, plots);
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['R Square', f(r.num1('r2'), 3)],
        ['Breusch–Pagan χ²', f(r.num1('bpStat'), 3)],
        ['BP df', int(r.num1('bpDf'))],
        ['BP Sig.', fmtP(r.num1('bpP'))],
      ],
      rowHeaders: true,
    },
    { caption: 'Model / heteroskedasticity (Breusch–Pagan H₀: homoskedastic)' },
  );
  await app.results.appendText('Standard errors are heteroskedasticity-consistent (HC1). A significant Breusch–Pagan (p < .05) confirms heteroskedasticity — which is exactly what robust SEs guard against.');
}

export async function iv(app, { dv, endog, instruments, controls, plots }) {
  const endogN = asArr(endog);
  const instrN = asArr(instruments);
  const ctrlN = asArr(controls);
  if (!dv || !endogN.length || !instrN.length) {
    return void app.results.appendError('IV needs an outcome, endogenous regressor(s), and instrument(s).');
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const rhs1 = [...endogN, ...ctrlN].map((n) => term(meta, n)).join(' + ');
  const rhs2 = [...instrN, ...ctrlN].map((n) => term(meta, n)).join(' + ');
  const rCode = `
    .endog <- as.data.frame(endog, check.names = FALSE); names(.endog) <- ${rNames(endogN)}
    .instr <- as.data.frame(instruments, check.names = FALSE); names(.instr) <- ${rNames(instrN)}
    ${ctrlN.length ? `.ctrl <- as.data.frame(controls, check.names = FALSE); names(.ctrl) <- ${rNames(ctrlN)}` : ''}
    d <- data.frame(.y = dv, .endog, .instr${ctrlN.length ? ', .ctrl' : ''}, check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    library(AER)
    fit <- ivreg(as.formula(${rStr(`.y ~ ${rhs1} | ${rhs2}`)}), data = d)
    s <- summary(fit, diagnostics = TRUE); co <- s$coefficients; dg <- s$diagnostics
    list(terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3], p = co[, 4],
         diagNames = rownames(dg), diagStat = dg[, "statistic"], diagP = dg[, "p-value"], n = nobs(fit))`;
  const r = flat((await app.webr.run(rCode)).result);
  await coeffTable(app, meta, r, `2SLS Coefficients — dependent: ${label(meta, dv)} (N = ${int(r.num1('n'))})`, plots);
  const dn = r.strs('diagNames');
  const ds = r.nums('diagStat');
  const dp = r.nums('diagP');
  await app.results.appendTable(
    {
      columns: ['Diagnostic', 'Statistic', 'Sig.'],
      rows: dn.map((nm, i) => [nm, f(ds[i], 3), fmtP(dp[i])]),
      rowHeaders: true,
    },
    { caption: 'IV Diagnostics' },
  );
  await app.results.appendText('Want: weak instruments **significant** (instruments are strong), Wu–Hausman **significant** (endogeneity present, so IV is needed), and Sargan **non-significant** (overidentifying restrictions hold; only with more instruments than endogenous regressors).');
}

export async function panel(app, { dv, ivs, id, time, model, effect, se, plots }) {
  const ivNames = asArr(ivs);
  if (!dv || !ivNames.length || !id || !time) {
    return void app.results.appendError('Panel regression needs an outcome, predictor(s), a unit id, and a time index.');
  }
  const mdl = ['within', 'random', 'pooling'].includes(model) ? model : 'within';
  const eff = ['individual', 'time', 'twoways'].includes(effect) ? effect : 'individual';
  const clustered = se === 'cluster';
  const meta = metaMap(await app.data.getVariableMeta());
  // Pooled OLS has no effects to run along, so `effect` is ignored there rather than
  // handed to plm, which rejects it.
  const effArg = mdl === 'pooling' ? '' : `, effect = ${rStr(eff)}`;
  const rCode = `
    .ivs <- as.data.frame(ivs, check.names = FALSE); names(.ivs) <- ${rNames(ivNames)}
    d <- data.frame(.y = dv, .ivs, .id = id, .time = time, check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    library(plm); library(sandwich); library(lmtest)
    pd <- pdata.frame(d, index = c(".id", ".time"))
    fml <- as.formula(${rStr(`.y ~ ${ivNames.map((n) => term(meta, n)).join(' + ')}`)})
    fit <- plm(fml, data = pd, model = ${rStr(mdl)}${effArg})
    s <- summary(fit)
    # Arellano: clustered by unit, which is what a panel's serial correlation needs.
    co <- ${clustered
      ? 'coeftest(fit, vcov = vcovHC(fit, method = "arellano", type = "HC1", cluster = "group"))'
      : 's$coefficients'}

    # The three tests that decide WHICH estimator belongs here. Each needs fits the user
    # did not ask for, so each is attempted and allowed to fail: a short panel, no within
    # variation, or a singular RE variance all legitimately leave one of them undefined.
    pooled <- tryCatch(plm(fml, data = pd, model = "pooling"), error = function(e) NULL)
    wfit <- tryCatch(plm(fml, data = pd, model = "within"${effArg || ', effect = "individual"'}), error = function(e) NULL)
    rfit <- tryCatch(plm(fml, data = pd, model = "random"${effArg || ', effect = "individual"'}), error = function(e) NULL)
    ftest <- if (!is.null(wfit) && !is.null(pooled)) tryCatch(pFtest(wfit, pooled), error = function(e) NULL) else NULL
    lmtst <- if (!is.null(pooled)) tryCatch(plmtest(pooled${effArg || ', effect = "individual"'}, type = "bp"), error = function(e) NULL) else NULL
    haus <- if (!is.null(wfit) && !is.null(rfit)) tryCatch(phtest(wfit, rfit), error = function(e) NULL) else NULL

    .st <- function(x) if (is.null(x)) NA_real_ else unname(x$statistic)[1]
    .pv <- function(x) if (is.null(x)) NA_real_ else unname(x$p.value)[1]
    .d1 <- function(x) if (is.null(x) || is.null(x$parameter)) NA_real_ else unname(x$parameter)[1]
    .d2 <- function(x) if (is.null(x) || length(x$parameter) < 2) NA_real_ else unname(x$parameter)[2]

    pdi <- pdim(pd)
    list(terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3], p = co[, 4],
         r2 = unname(s$r.squared["rsq"]), adjr2 = unname(s$r.squared["adjrsq"]),
         fStat = .st(s$fstatistic), fP = .pv(s$fstatistic),
         units = pdi$nT$n, periods = pdi$nT$T, balanced = as.integer(isTRUE(pdi$balanced)),
         feStat = .st(ftest), feDf1 = .d1(ftest), feDf2 = .d2(ftest), feP = .pv(ftest),
         lmStat = .st(lmtst), lmDf = .d1(lmtst), lmP = .pv(lmtst),
         hStat = .st(haus), hDf = .d1(haus), hP = .pv(haus),
         n = length(residuals(fit)))`;
  const r = flat((await app.webr.run(rCode)).result);
  const mdlLabel = { within: 'Fixed effects (within)', random: 'Random effects', pooling: 'Pooled OLS' }[mdl];
  const effLabel = { individual: 'unit effects', time: 'time effects', twoways: 'two-way effects' }[eff];
  const head = mdl === 'pooling' ? mdlLabel : `${mdlLabel}, ${effLabel}`;
  await coeffTable(
    app,
    meta,
    r,
    `Panel — ${head} — dependent: ${label(meta, dv)} (N = ${int(r.num1('n'))})`,
    plots,
  );

  const bal = r.num1('balanced') === 1;
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Units', int(r.num1('units'))],
        ['Periods', int(r.num1('periods'))],
        ['Panel', bal ? 'balanced' : 'unbalanced'],
        ['R Square', f(r.num1('r2'), 3)],
        ['Adjusted R Square', f(r.num1('adjr2'), 3)],
        ['F', f(r.num1('fStat'), 3)],
        ['F Sig.', fmtP(r.num1('fP'))],
      ],
      rowHeaders: true,
    },
    { caption: 'Model Fit' },
  );

  // One table, three decisions: pooled vs FE, pooled vs RE, FE vs RE. A test that could
  // not be computed says so in its own row rather than vanishing — "not available here"
  // is information about the panel, not an absence to hide.
  const row = (name, stat, df, p, h0) => [
    name,
    Number.isFinite(stat) ? f(stat, 3) : '—',
    df,
    Number.isFinite(p) ? fmtP(p) : 'not available',
    h0,
  ];
  const feDf1 = r.num1('feDf1');
  const feDf2 = r.num1('feDf2');
  const hDf = r.num1('hDf');
  await app.results.appendTable(
    {
      columns: ['Test', 'Statistic', 'df', 'Sig.', 'H₀'],
      rows: [
        row(
          `F test for ${effLabel} (pooled vs FE)`,
          r.num1('feStat'),
          Number.isFinite(feDf1) ? `${int(feDf1)}, ${int(feDf2)}` : '—',
          r.num1('feP'),
          'no effects — pooled OLS is enough',
        ),
        row(
          'Breusch–Pagan LM (pooled vs RE)',
          r.num1('lmStat'),
          Number.isFinite(r.num1('lmDf')) ? int(r.num1('lmDf')) : '—',
          r.num1('lmP'),
          `no ${eff === 'twoways' ? 'unit or period' : eff === 'time' ? 'period' : 'unit'} variance — pooled OLS is enough`,
        ),
        row(
          'Hausman (FE vs RE)',
          r.num1('hStat'),
          Number.isFinite(hDf) ? int(hDf) : '—',
          r.num1('hP'),
          'effects uncorrelated with the regressors — RE is consistent',
        ),
      ],
      rowHeaders: true,
    },
    { caption: 'Which panel estimator?' },
  );
  await app.results.appendText(
    'Read the three together. A significant **F test** or **Breusch–Pagan LM** says pooled OLS is ' +
      'throwing away structure. A significant **Hausman** says the effects are correlated with your ' +
      'regressors, so random effects is biased and fixed effects is the honest choice; a non-significant ' +
      'one lets you keep random effects, which also keeps your time-invariant predictors.' +
      (clustered
        ? ' Standard errors are clustered by unit (Arellano), so they allow each unit’s errors to be correlated over time.'
        : ' Standard errors are classical. If each unit’s errors are correlated over time — they usually are — rerun with clustered SEs.'),
  );
}

/**
 * The specification battery on one OLS fit. Five questions a regression has to answer
 * before its standard errors mean anything, each one a single call into lmtest — which
 * this plugin already loads, so the whole item costs no new download.
 *
 * Jarque–Bera is hand-rolled rather than pulled from `tseries`: it is the classic
 * (n/6)(S² + (K−3)²/4) on the uncorrected moments, three lines, and adding `tseries`
 * here would make every user who enables Econometrics download it. Checked against
 * `tseries::jarque.bera.test` to 10 decimal places before it shipped.
 */
export async function spec(app, { dv, ivs, timeOrder, gqOrder }) {
  const ivNames = asArr(ivs);
  if (!dv || !ivNames.length) return void app.results.appendError('Pick an outcome and at least one predictor.');
  const meta = metaMap(await app.data.getVariableMeta());
  const haveTime = !!timeOrder;
  const haveGq = !!gqOrder;
  const rCode = `
    .ivs <- as.data.frame(ivs, check.names = FALSE); names(.ivs) <- ${rNames(ivNames)}
    d <- data.frame(.y = dv, .ivs${haveTime ? ', .tord = timeOrder' : ''}${haveGq ? ', .gord = gqOrder' : ''}, check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    ${haveTime ? '# Serial correlation is a statement about ORDER, so put the rows in it first.\n    d <- d[order(d$.tord), , drop = FALSE]' : ''}
    library(lmtest)
    fit <- lm(as.formula(${rStr(`.y ~ ${ivNames.map((n) => term(meta, n)).join(' + ')}`)}), data = d)

    reset <- tryCatch(resettest(fit, power = 2:3, type = "fitted"), error = function(err) NULL)
    bp <- tryCatch(bptest(fit), error = function(err) NULL)
    gq <- tryCatch(gqtest(fit${haveGq ? ', order.by = d$.gord' : ''}), error = function(err) NULL)
    dw <- ${haveTime ? 'tryCatch(dwtest(fit), error = function(err) NULL)' : 'NULL'}
    bg <- ${haveTime ? 'tryCatch(bgtest(fit, order = 1), error = function(err) NULL)' : 'NULL'}

    # Jarque-Bera on the residuals, on the same uncorrected moments tseries uses.
    .res <- residuals(fit); .n <- length(.res); .c <- .res - mean(.res)
    .m2 <- sum(.c^2) / .n
    .S <- (sum(.c^3) / .n) / .m2^1.5
    .K <- (sum(.c^4) / .n) / .m2^2
    .jb <- .n / 6 * (.S^2 + (.K - 3)^2 / 4)

    # VIF the textbook way: 1/(1-R2_j) from the regressors' own correlation matrix.
    X <- model.matrix(fit)[, -1, drop = FALSE]
    vifv <- tryCatch(if (ncol(X) >= 2) diag(solve(cor(X))) else rep(NA_real_, ncol(X)),
                     error = function(err) rep(NA_real_, ncol(X)))

    .st <- function(x) if (is.null(x)) NA_real_ else unname(x$statistic)[1]
    .pv <- function(x) if (is.null(x)) NA_real_ else unname(x$p.value)[1]
    .d1 <- function(x) if (is.null(x) || is.null(x$parameter)) NA_real_ else unname(x$parameter)[1]
    .d2 <- function(x) if (is.null(x) || length(x$parameter) < 2) NA_real_ else unname(x$parameter)[2]

    list(resetStat = .st(reset), resetDf1 = .d1(reset), resetDf2 = .d2(reset), resetP = .pv(reset),
         bpStat = .st(bp), bpDf = .d1(bp), bpP = .pv(bp),
         gqStat = .st(gq), gqDf1 = .d1(gq), gqDf2 = .d2(gq), gqP = .pv(gq),
         dwStat = .st(dw), dwP = .pv(dw),
         bgStat = .st(bg), bgDf = .d1(bg), bgP = .pv(bg),
         jbStat = .jb, jbP = pchisq(.jb, df = 2, lower.tail = FALSE), skew = .S, kurt = .K - 3,
         vifNames = colnames(X), vif = unname(vifv),
         r2 = summary(fit)$r.squared, n = nrow(d))`;
  const r = flat((await app.webr.run(rCode)).result);

  const n = int(r.num1('n'));
  const cell = (v, d = 3) => (Number.isFinite(v) ? f(v, d) : '—');
  const sig = (v) => (Number.isFinite(v) ? fmtP(v) : 'not available');
  const df2 = (a, b) => (Number.isFinite(a) ? `${int(a)}, ${int(b)}` : '—');

  await app.results.appendTable(
    {
      columns: ['Test', 'Statistic', 'df', 'Sig.', 'H₀ — what a NON-significant result means'],
      rows: [
        ['RESET (Ramsey, powers 2–3)', cell(r.num1('resetStat')), df2(r.num1('resetDf1'), r.num1('resetDf2')), sig(r.num1('resetP')), 'the functional form is adequate — no missing curvature'],
        ['Breusch–Pagan', cell(r.num1('bpStat')), Number.isFinite(r.num1('bpDf')) ? int(r.num1('bpDf')) : '—', sig(r.num1('bpP')), 'homoskedastic — the error variance is constant'],
        [
          haveGq ? `Goldfeld–Quandt (split on ${label(meta, gqOrder)})` : 'Goldfeld–Quandt (split on row order)',
          cell(r.num1('gqStat')),
          df2(r.num1('gqDf1'), r.num1('gqDf2')),
          sig(r.num1('gqP')),
          'the two halves have the same error variance',
        ],
        ['Durbin–Watson', cell(r.num1('dwStat')), '—', sig(r.num1('dwP')), haveTime ? 'no first-order serial correlation' : 'needs a time order — supply one and this runs'],
        ['Breusch–Godfrey (order 1)', cell(r.num1('bgStat')), Number.isFinite(r.num1('bgDf')) ? int(r.num1('bgDf')) : '—', sig(r.num1('bgP')), haveTime ? 'no serial correlation at lag 1' : 'needs a time order — supply one and this runs'],
        ['Jarque–Bera (residuals)', cell(r.num1('jbStat')), '2', sig(r.num1('jbP')), 'the residuals are normal'],
      ],
      rowHeaders: true,
    },
    { caption: `Specification Tests — ${label(meta, dv)} on ${ivNames.length} predictor${ivNames.length === 1 ? '' : 's'} (N = ${n}, R² = ${f(r.num1('r2'), 3)})` },
  );

  // With one regressor there is nothing for it to be collinear WITH, so the table is
  // omitted rather than printed full of dashes.
  const vifNames = r.strs('vifNames');
  const vif = r.nums('vif');
  if (vifNames.length > 1) {
    await app.results.appendTable(
      {
        columns: ['Predictor', 'VIF', '1/VIF (tolerance)'],
        rows: vifNames.map((nm, i) => [
          prettyTerm(nm),
          Number.isFinite(vif[i]) ? f(vif[i], 2) : '—',
          Number.isFinite(vif[i]) ? f(1 / vif[i], 3) : '—',
        ]),
        rowHeaders: true,
      },
      { caption: 'Multicollinearity' },
    );
  }

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Skewness', cell(r.num1('skew'))],
        ['Kurtosis (excess)', cell(r.num1('kurt'))],
      ],
      rowHeaders: true,
    },
    { caption: 'Shape of the residuals' },
  );

  await app.results.appendText(
    'Each row states what **passing** looks like, so a non-significant result is the clean one. ' +
      'A significant **RESET** says the form is wrong, not the standard errors — try logs, a squared ' +
      'term, or the variable you left out; no amount of robustness fixes it. A significant ' +
      '**Breusch–Pagan** or **Goldfeld–Quandt** says the variance moves, which is what Robust (HC) ' +
      'regression is for. A significant **Durbin–Watson** or **Breusch–Godfrey** says this period’s ' +
      'error knows about last period’s. A significant **Jarque–Bera** matters mostly in small samples; ' +
      'in large ones the estimates stay fine and only exact small-sample inference suffers. ' +
      '**VIF** above ~5–10 means a predictor is largely explained by the others — the coefficient gets ' +
      'imprecise, but the model as a whole is not wrong.' +
      (haveTime
        ? ''
        : ' The two serial-correlation rows are blank because no time order was supplied; for cross-sectional data that is the right answer, not a gap.'),
  );
}

// --- shared rendering --------------------------------------------------------

async function coeffTable(app, meta, r, caption, plots) {
  const terms = r.strs('terms', plots);
  const est = r.nums('est');
  const se = r.nums('se');
  const t = r.nums('t');
  const p = r.nums('p');
  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 't / z', 'Sig.'],
      rows: terms.map((tm, i) => [
        tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm),
        f(est[i], 3),
        f(se[i], 3),
        f(t[i], 3),
        fmtP(p[i]),
      ]),
      rowHeaders: true,
    },
    { caption },
  );

  // Three estimators share this table, so they share its figure too: the same terms on
  // one axis against zero. The intercept stays out — on a panel or IV model it is the
  // fitted value at zero on every regressor, and it squashes everything that matters.
  if ([].concat(plots ?? []).includes('coef')) {
    const model = coefficientForest({
      terms: terms.map((tm) => prettyTerm(tm)),
      est,
      lo: est.map((b, i) => b - 1.96 * se[i]),
      hi: est.map((b, i) => b + 1.96 * se[i]),
      title: `${caption} (95% CI)`,
      xTitle: 'B',
    });
    if (model) await app.results.appendChart(model);
  }
}

// --- helpers -----------------------------------------------------------------

function asArr(v) {
  return Array.isArray(v) ? v : v ? [v] : [];
}
function label(meta, name) {
  return meta.get(name)?.label || name;
}
function term(meta, name) {
  return meta.get(name)?.categorical ? `factor(\`${name}\`)` : `\`${name}\``;
}
function rNames(names) {
  return `c(${names.map((n) => rStr(n)).join(', ')})`;
}
