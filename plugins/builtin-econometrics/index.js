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
 *  - **Weighted least squares**: the other answer to heteroskedasticity — weights from
 *    a supplied variable, or estimated by FGLS, with Breusch–Pagan before and after so
 *    the user can see whether it worked.
 *  - **Specification tests**: the battery a regression has to survive — RESET,
 *    Breusch–Pagan, Goldfeld–Quandt, Durbin–Watson, Breusch–Godfrey (lmtest),
 *    Jarque–Bera on the residuals, and VIF.
 *  - **Joint hypothesis test**: a subset of coefficients against zero as a nested
 *    `anova()`, plus arbitrary linear restrictions via car's linearHypothesis.
 *  - **Chow test**: a structural break, as the nested F between one regression for
 *    everyone and a fully interacted one.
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
    'GUI: Econometrics ▸ pick Robust (HC) regression…, Weighted least squares (WLS)…, Instrumental variables (2SLS)…, Panel regression (FE / RE)…, Specification tests…, Joint hypothesis test (F)… or Chow test (structural break)…, then choose the variables. You get coefficient tables with the relevant diagnostics.\n' +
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
    '    Durbin–Watson and Breusch–Godfrey; add gqOrder to sort the Goldfeld–Quandt split.\n' +
    'Syntax: run builtin-econometrics.wls {"dv": "price", "ivs": ["size"]}\n' +
    '  • wls: weightVar — optional, a variable proportional to 1/variance used as the\n' +
    '    weight directly. Omit it and the weights are estimated by FGLS (regress log(e²)\n' +
    '    on the predictors). Reports Breusch–Pagan before and after, so you can see\n' +
    '    whether the weighting actually fixed anything.\n' +
    'Syntax: run builtin-econometrics.joint {"dv": "wage", "ivs": ["educ", "exper", "age"], "testVars": ["exper", "age"]}\n' +
    '  • joint: testVars — predictors tested jointly against zero (nested F);\n' +
    '    restrictions — optional free-form linear restrictions, one per line, over\n' +
    '    coefficient names ("educ = exper", "educ + exper = 1").\n' +
    'Syntax: run builtin-econometrics.chow {"dv": "wage", "ivs": ["educ"], "group": "region"}\n' +
    '  • chow: group — the variable the sample might break across. Reports the Chow F\n' +
    '    and the fully interacted model, so you can see which coefficient broke.' +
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
      questions: [
        'My errors are heteroskedastic — what do I do?',
        'How do I get robust standard errors?',
      ],
    },
    {
      id: 'econ-iv',
      title: 'Instrumental variables (2SLS)',
      category: 'Econometrics',
      keywords: ['instrumental variables', 'iv', '2sls', 'two stage', 'endogenous', 'instrument', 'weak instrument', 'causal'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'causal-did'],
      questions: [
        'My predictor is endogenous — how do I get the real effect?',
        'How do I use an instrument?',
      ],
    },
    {
      id: 'econ-panel',
      title: 'Panel regression (FE / RE)',
      category: 'Econometrics',
      keywords: ['panel', 'fixed effects', 'random effects', 'hausman', 'breusch pagan lm', 'f test for effects', 'two-way', 'clustered', 'within', 'between', 'longitudinal', 'entity', 'time'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'multilevel-linear'],
      questions: [
        'The same units observed over years — fixed or random effects?',
        'How do I run a panel regression?',
      ],
    },
    {
      id: 'econ-spec',
      title: 'Specification tests',
      category: 'Econometrics',
      keywords: ['specification', 'reset', 'ramsey', 'functional form', 'goldfeld quandt', 'breusch pagan', 'breusch godfrey', 'durbin watson', 'jarque bera', 'serial correlation', 'autocorrelation', 'heteroskedasticity', 'vif', 'multicollinearity', 'diagnostics'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'regression-linear', 'regression-assumptions'],
      questions: [
        'What should my regression survive before I trust it?',
        'Which specification tests should I run?',
      ],
    },
    {
      id: 'econ-wls',
      title: 'Weighted least squares (WLS)',
      category: 'Econometrics',
      keywords: ['wls', 'weighted least squares', 'fgls', 'gls', 'heteroskedasticity', 'weights', 'efficiency', 'variance', 'generalized least squares'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-robust', 'econ-spec', 'regression-linear'],
      questions: [
        'How do I fix heteroskedasticity rather than just the standard errors?',
        'When is weighted least squares better than robust errors?',
      ],
    },
    {
      id: 'econ-joint',
      title: 'Joint hypothesis test (F)',
      category: 'Econometrics',
      keywords: ['joint', 'f test', 'restriction', 'nested model', 'jointly zero', 'linear hypothesis', 'wald', 'constant returns to scale', 'equality of coefficients', 'restricted', 'unrestricted'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-chow', 'regression-linear', 'econ-spec'],
      questions: [
        'Can I test several coefficients at once?',
        'No single t-test answers my question — what does?',
      ],
    },
    {
      id: 'econ-chow',
      title: 'Chow test (structural break)',
      category: 'Econometrics',
      keywords: ['chow', 'structural break', 'stability', 'subsample', 'break', 'regime change', 'interaction', 'differ across groups'],
      needs: ['builtin-econometrics'],
      seeAlso: ['econ-joint', 'regression-linear'],
      questions: [
        'Does one regression fit both halves of my data?',
        'How do I test for a structural break between groups?',
      ],
    },
  ],
  rPackages: ['sandwich', 'lmtest', 'AER', 'car', 'plm'],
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
    {
      howto: 'econ-wls',
      label: 'Weighted least squares (WLS)…',
      run: 'wls',
      order: 15,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome you want to explain.', types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think drive the outcome.', multiple: true, unique: true },
        {
          name: 'weightVar',
          kind: 'variables',
          label: 'Weight variable (optional)',
          hint: 'A variable proportional to 1/variance, used as the weight directly — group size, for instance. Leave it blank and the weights are estimated from the data.',
          optional: true,
          unique: true,
        },
      ],
    },
    {
      howto: 'econ-joint',
      label: 'Joint hypothesis test (F)…',
      run: 'joint',
      order: 50,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome of the full model.', types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors (the full model)', hint: 'Every predictor in the unrestricted model.', multiple: true, unique: true },
        {
          name: 'testVars',
          kind: 'variables',
          label: 'Test these jointly = 0',
          hint: 'The predictors whose coefficients you want to test together. Pick them from the list above.',
          multiple: true,
          optional: true,
        },
        {
          name: 'restrictions',
          kind: 'text',
          label: 'Other restrictions (optional)',
          hint: 'One per line, written over coefficient names — "educ = exper" to test equality, "educ + exper = 1" for constant returns to scale.',
          optional: true,
          default: '',
        },
      ],
    },
    {
      howto: 'econ-chow',
      label: 'Chow test (structural break)…',
      run: 'chow',
      order: 60,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome.', types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The predictors whose coefficients might differ across groups.', multiple: true, unique: true },
        {
          name: 'group',
          kind: 'variables',
          label: 'Break across',
          hint: 'The variable splitting the sample — before/after, region, sex. The test asks whether one regression fits both sides.',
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
  await coeffTable(
    app, meta, r,
    `Robust (HC1) Coefficients — dependent: ${label(meta, dv)} (N = ${int(r.num1('n'))})`,
    plots,
    { label: 'OLS (HC1)', dv: label(meta, dv), n: r.num1('n'), stats: [{ label: 'R²', value: r.num1('r2') }] },
  );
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
  await coeffTable(
    app, meta, r,
    `2SLS Coefficients — dependent: ${label(meta, dv)} (N = ${int(r.num1('n'))})`,
    plots,
    { label: 'TSLS', dv: label(meta, dv), n: r.num1('n') },
  );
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
    {
      label: { within: 'FE', random: 'RE', pooling: 'Pooled' }[mdl],
      dv: label(meta, dv),
      n: r.num1('n'),
      stats: [
        { label: 'R²', value: r.num1('r2') },
        { label: 'Adjusted R²', value: r.num1('adjr2') },
      ],
    },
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
 * Weighted least squares — the other answer to heteroskedasticity, and the one robust SEs
 * are not. Robust SEs accept the inefficiency and fix the inference; WLS fixes the
 * inefficiency by giving the noisy observations less say.
 *
 * With no weight variable it runs the textbook **FGLS** procedure: fit OLS, regress
 * log(e²) on the same predictors, exponentiate the fitted values to get an estimated
 * variance per observation, and weight by its inverse. log(e²) rather than e² because the
 * exponentiation then guarantees a positive variance — regressing e² directly can fit a
 * negative one, and a negative weight is not a weight.
 *
 * The before/after Breusch–Pagan is the point of the output. WLS is only worth running if
 * it worked, and "it worked" means the heteroskedasticity is gone from the TRANSFORMED
 * model — which is why the second test is run on an explicitly rebuilt
 * y·√w ~ X·√w rather than on the weighted fit. `bptest` on a weighted `lm` reads its raw
 * residuals, which are still heteroskedastic by construction, and would report failure
 * every time.
 */
export async function wls(app, { dv, ivs, weightVar }) {
  const ivNames = asArr(ivs);
  if (!dv || !ivNames.length) return void app.results.appendError('Pick an outcome and at least one predictor.');
  const meta = metaMap(await app.data.getVariableMeta());
  const supplied = !!weightVar;
  const rhs = ivNames.map((n) => term(meta, n)).join(' + ');
  const rCode = `
    .ivs <- as.data.frame(ivs, check.names = FALSE); names(.ivs) <- ${rNames(ivNames)}
    d <- data.frame(.y = dv, .ivs${supplied ? ', .w = weightVar' : ''}, check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    library(lmtest)
    fml <- as.formula(${rStr(`.y ~ ${rhs}`)})
    ols <- lm(fml, data = d)
    ${supplied
      ? `if (any(d$.w <= 0)) stop("A weight has to be positive; this variable has values of zero or less.")
    w <- d$.w`
      : `# FGLS: the variance is modelled, not assumed. log(e^2) keeps exp() positive.
    .aux <- lm(update(fml, log(residuals(ols)^2) ~ .), data = d)
    .hhat <- exp(fitted(.aux))
    w <- 1 / .hhat`}
    fit <- lm(fml, data = d, weights = w)
    s <- summary(fit); co <- s$coefficients
    bpBefore <- tryCatch(bptest(ols), error = function(err) NULL)

    # The weighted fit IS ordinary least squares on y*sqrt(w) against X*sqrt(w), so that
    # is the model to test for leftover heteroskedasticity.
    .sw <- sqrt(w)
    .dt <- as.data.frame(model.matrix(ols) * .sw)
    names(.dt) <- paste0("v", seq_len(ncol(.dt)))
    .dt$.yw <- d$.y * .sw
    trans <- lm(.yw ~ 0 + ., data = .dt)
    bpAfter <- tryCatch(bptest(trans), error = function(err) NULL)

    .st <- function(x) if (is.null(x)) NA_real_ else unname(x$statistic)[1]
    .pv <- function(x) if (is.null(x)) NA_real_ else unname(x$p.value)[1]
    .d1 <- function(x) if (is.null(x) || is.null(x$parameter)) NA_real_ else unname(x$parameter)[1]
    list(terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3], p = co[, 4],
         olsEst = unname(coef(ols)), olsSe = unname(summary(ols)$coefficients[, 2]),
         bpBStat = .st(bpBefore), bpBDf = .d1(bpBefore), bpBP = .pv(bpBefore),
         bpAStat = .st(bpAfter), bpADf = .d1(bpAfter), bpAP = .pv(bpAfter),
         wMin = min(w), wMax = max(w), wRatio = max(w) / min(w),
         r2 = s$r.squared, n = nrow(d))`;
  const r = flat((await app.webr.run(rCode)).result);

  const terms = r.strs('terms');
  const est = r.nums('est');
  const sed = r.nums('se');
  const olsEst = r.nums('olsEst');
  const olsSe = r.nums('olsSe');
  const tv = r.nums('t');
  const pv = r.nums('p');
  // OLS beside WLS, because the question a reader has is whether the weighting moved
  // anything — and with correctly specified heteroskedasticity it should move the
  // standard errors far more than the coefficients.
  await app.results.appendTable(
    {
      columns: ['', 'B (WLS)', 'Std. Error (WLS)', 'B (OLS)', 'Std. Error (OLS)', 't', 'Sig.'],
      rows: terms.map((tm, i) => [
        tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm),
        f(est[i], 3),
        f(sed[i], 3),
        f(olsEst[i], 3),
        f(olsSe[i], 3),
        f(tv[i], 3),
        fmtP(pv[i]),
      ]),
      rowHeaders: true,
    },
    {
      caption:
        `Weighted Least Squares — dependent: ${label(meta, dv)} (N = ${int(r.num1('n'))}, `
        + `weights ${supplied ? `from ${label(meta, weightVar)}` : 'estimated by FGLS'})`,
      // Only the WLS half is declared. The OLS columns beside it are context for reading
      // this table, not a second model — declaring them would put the same unweighted fit
      // into a comparison twice under two names.
      model: {
        label: 'WLS',
        dv: label(meta, dv),
        terms: terms.map((tm) => (tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm))),
        est,
        se: sed,
        p: pv,
        n: r.num1('n'),
        stats: [{ label: 'R²', value: r.num1('r2') }],
      },
    },
  );

  await app.results.appendTable(
    {
      columns: ['', 'Breusch–Pagan χ²', 'df', 'Sig.'],
      rows: [
        ['Before — unweighted OLS', f(r.num1('bpBStat'), 3), int(r.num1('bpBDf')), fmtP(r.num1('bpBP'))],
        ['After — the weighted model', f(r.num1('bpAStat'), 3), int(r.num1('bpADf')), fmtP(r.num1('bpAP'))],
      ],
      rowHeaders: true,
    },
    { caption: 'Did the weighting work? (H₀: homoskedastic)' },
  );

  const before = r.num1('bpBP');
  const after = r.num1('bpAP');
  const fixed = Number.isFinite(before) && Number.isFinite(after) && before < 0.05 && after >= 0.05;
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['R Square (weighted)', f(r.num1('r2'), 3)],
        ['Smallest weight', f(r.num1('wMin'), 4)],
        ['Largest weight', f(r.num1('wMax'), 4)],
        ['Largest / smallest', f(r.num1('wRatio'), 1)],
      ],
      rowHeaders: true,
    },
    { caption: 'Weights' },
  );

  await app.results.appendText(
    (fixed
      ? '**It worked**: the unweighted model is heteroskedastic and the weighted one is not. '
      : Number.isFinite(before) && before >= 0.05
        ? '**There was little to fix** — the unweighted model already looks homoskedastic, so '
          + 'WLS buys you nothing here and plain OLS is the simpler honest answer. '
        : '**The weighting did not clear it up.** Leftover heteroskedasticity usually means the '
          + 'variance depends on something other than these predictors, or on them in a different '
          + 'shape. Robust (HC) regression is the fallback: it does not need the variance to be '
          + 'modelled correctly. ')
    + 'WLS and robust standard errors answer the same problem differently. Robust SEs leave the '
    + 'estimates alone and repair the inference; WLS changes the estimates, giving the noisy '
    + 'observations less weight, and is more efficient **when the variance model is right**. That '
    + 'conditional is the whole trade: a wrong variance model makes things worse, which is why the '
    + 'before/after test above is printed rather than assumed.'
    + (supplied
      ? ''
      : ' Here the weights were estimated by regressing log(e²) on the same predictors — so they '
        + 'are themselves estimates, and the standard errors do not know that.'),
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

/**
 * Joint restrictions on an OLS fit — "are these coefficients all zero?" and "is this
 * combination of them equal to that?".
 *
 * The subset case goes through `anova(restricted, unrestricted)` rather than naming
 * coefficients, for two reasons: it is exactly the restricted-vs-unrestricted SSR
 * comparison the textbooks derive, and it drops a factor's dummies as a BLOCK, which a
 * coefficient-name restriction would get wrong the moment a predictor is categorical.
 *
 * Arbitrary restrictions need coefficient names, so those go to `car::linearHypothesis`
 * — free here, since AER already pulls car into this plugin's closure. When a name does
 * not match, the error is reported next to the list of names that WOULD have matched;
 * guessing a spelling is the whole difficulty of that input.
 */
export async function joint(app, { dv, ivs, testVars, restrictions }) {
  const ivNames = asArr(ivs);
  const testNames = asArr(testVars).filter((n) => ivNames.includes(n));
  const rules = String(restrictions || '')
    .split(/[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!dv || !ivNames.length) return void app.results.appendError('Pick an outcome and the full model’s predictors.');
  if (!testNames.length && !rules.length) {
    return void app.results.appendError(
      'Nothing to test. Either tick the predictors to test jointly against zero, or type a restriction like "educ = exper".',
    );
  }
  const dropped = asArr(testVars).filter((n) => !ivNames.includes(n));
  const meta = metaMap(await app.data.getVariableMeta());
  const keep = ivNames.filter((n) => !testNames.includes(n));
  const fullRhs = ivNames.map((n) => term(meta, n)).join(' + ');
  const restRhs = keep.length ? keep.map((n) => term(meta, n)).join(' + ') : '1';
  const rCode = `
    .ivs <- as.data.frame(ivs, check.names = FALSE); names(.ivs) <- ${rNames(ivNames)}
    d <- data.frame(.y = dv, .ivs, check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    full <- lm(as.formula(${rStr(`.y ~ ${fullRhs}`)}), data = d)
    ${testNames.length
      ? `rest <- lm(as.formula(${rStr(`.y ~ ${restRhs}`)}), data = d)
    a <- anova(rest, full)
    subF <- a[["F"]][2]; subDf <- a[["Df"]][2]; subRes <- a[["Res.Df"]][2]
    subP <- a[["Pr(>F)"]][2]; rssR <- a[["RSS"]][1]; rssU <- a[["RSS"]][2]`
      : `subF <- NA_real_; subDf <- NA_real_; subRes <- NA_real_; subP <- NA_real_
    rssR <- NA_real_; rssU <- NA_real_`}
    ${rules.length
      ? `library(car)
    lh <- tryCatch(linearHypothesis(full, c(${rules.map((s) => rStr(s)).join(', ')})),
                   error = function(err) conditionMessage(err))
    if (is.character(lh)) {
      lhF <- NA_real_; lhDf <- NA_real_; lhRes <- NA_real_; lhP <- NA_real_; lhErr <- lh
    } else {
      lhF <- lh[["F"]][2]; lhDf <- lh[["Df"]][2]; lhRes <- lh[["Res.Df"]][2]
      lhP <- lh[["Pr(>F)"]][2]; lhErr <- ""
    }`
      : `lhF <- NA_real_; lhDf <- NA_real_; lhRes <- NA_real_; lhP <- NA_real_; lhErr <- ""`}
    list(subF = subF, subDf = subDf, subRes = subRes, subP = subP, rssR = rssR, rssU = rssU,
         lhF = lhF, lhDf = lhDf, lhRes = lhRes, lhP = lhP, lhErr = lhErr,
         coefNames = names(coef(full)), r2 = summary(full)$r.squared, n = nrow(d))`;
  const r = flat((await app.webr.run(rCode)).result);
  const n = int(r.num1('n'));

  if (dropped.length) {
    await app.results.appendText(
      `Ignored — not in the full model: ${dropped.map((d2) => label(meta, d2)).join(', ')}. ` +
        'A coefficient can only be restricted if the model estimates it.',
    );
  }

  if (testNames.length) {
    await app.results.appendTable(
      {
        columns: ['', 'Value'],
        rows: [
          ['Restriction', `${testNames.map((nm) => label(meta, nm)).join(' = ')} = 0`],
          ['Restrictions (df)', int(r.num1('subDf'))],
          ['RSS — restricted', f(r.num1('rssR'), 3)],
          ['RSS — unrestricted', f(r.num1('rssU'), 3)],
          ['F', f(r.num1('subF'), 3)],
          ['df', `${int(r.num1('subDf'))}, ${int(r.num1('subRes'))}`],
          ['Sig.', fmtP(r.num1('subP'))],
        ],
        rowHeaders: true,
      },
      { caption: `Joint Significance — ${testNames.length} coefficient${testNames.length === 1 ? '' : 's'} (N = ${n}, full-model R² = ${f(r.num1('r2'), 3)})` },
    );
    await app.results.appendText(
      'A significant F rejects the restriction: **together** these predictors carry information about ' +
        'the outcome, even if no single one of them is significant on its own. That gap between the ' +
        'joint test and the individual t-tests is the point of running it — collinear predictors ' +
        'routinely share a real effect that neither can claim alone.',
    );
  }

  const lhErr = r.strs('lhErr')[0] || '';
  if (rules.length && lhErr) {
    await app.results.appendError(
      `Could not apply the restriction: ${lhErr}\n\nCoefficient names in this model: ${r.strs('coefNames').join(', ')}`,
    );
  } else if (rules.length) {
    await app.results.appendTable(
      {
        columns: ['', 'Value'],
        rows: [
          ['Restrictions', rules.join('; ')],
          ['F', f(r.num1('lhF'), 3)],
          ['df', `${int(r.num1('lhDf'))}, ${int(r.num1('lhRes'))}`],
          ['Sig.', fmtP(r.num1('lhP'))],
        ],
        rowHeaders: true,
      },
      // Named as a Wald test because that is what car::linearHypothesis computes, and
      // because the word was already a search keyword here while nothing in the output
      // said it — the same shape as a "hausman" keyword over a run that reported no
      // Hausman test. A keyword is a promise; this is the output keeping it.
      { caption: `Linear Restriction Test — Wald (N = ${n})` },
    );
    await app.results.appendText(
      'H₀ is the restriction as written. A significant F says the data reject it — the coefficients ' +
        'are **not** equal, or they do **not** sum to the value you named. This is a **Wald test**: it ' +
        'asks how far the unrestricted estimates fall from the restriction, measured against their own ' +
        'covariance matrix, without refitting the model under it.',
    );
  }
}

/**
 * Chow's test for a structural break, as the nested F it actually is: one regression
 * for everyone against a fully interacted one that lets every slope and the intercept
 * differ by group. Reported with the interacted coefficients, because "the samples
 * differ" is only half an answer — the useful half is WHICH coefficient differs.
 *
 * Generalises past two groups for free, and inherits Chow's own assumption: it reads a
 * variance difference between groups as a coefficient difference, so a significant
 * result on heteroskedastic data is worth a second look.
 */
export async function chow(app, { dv, ivs, group }) {
  const ivNames = asArr(ivs);
  if (!dv || !ivNames.length || !group) {
    return void app.results.appendError('Pick an outcome, predictors, and the variable to break across.');
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const rhs = ivNames.map((n) => term(meta, n)).join(' + ');
  const rCode = `
    .ivs <- as.data.frame(ivs, check.names = FALSE); names(.ivs) <- ${rNames(ivNames)}
    d <- data.frame(.y = dv, .ivs, .g = as.factor(group), check.names = FALSE)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    d$.g <- droplevels(d$.g)
    if (nlevels(d$.g) < 2) stop("The break variable needs at least 2 groups with data.")
    rest <- lm(as.formula(${rStr(`.y ~ ${rhs}`)}), data = d)
    unres <- lm(as.formula(${rStr(`.y ~ .g * (${rhs})`)}), data = d)
    a <- anova(rest, unres)
    co <- summary(unres)$coefficients
    gn <- table(d$.g)
    list(F = a[["F"]][2], df1 = a[["Df"]][2], df2 = a[["Res.Df"]][2], p = a[["Pr(>F)"]][2],
         rssR = a[["RSS"]][1], rssU = a[["RSS"]][2],
         terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3], pv = co[, 4],
         groups = names(gn), counts = as.integer(gn),
         k = nlevels(d$.g), n = nrow(d))`;
  const r = flat((await app.webr.run(rCode)).result);
  const k = int(r.num1('k'));
  const n = int(r.num1('n'));

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Groups', `${k} (${r.strs('groups').map((g, i) => `${g}: n = ${r.nums('counts')[i]}`).join(', ')})`],
        ['Coefficients allowed to differ', int(r.num1('df1'))],
        ['RSS — one regression for all', f(r.num1('rssR'), 3)],
        ['RSS — separate by group', f(r.num1('rssU'), 3)],
        ['Chow F', f(r.num1('F'), 3)],
        ['df', `${int(r.num1('df1'))}, ${int(r.num1('df2'))}`],
        ['Sig.', fmtP(r.num1('p'))],
      ],
      rowHeaders: true,
    },
    { caption: `Chow Test — break in ${label(meta, dv)} across ${label(meta, group)} (N = ${n})` },
  );

  const terms = r.strs('terms');
  const est = r.nums('est');
  const sed = r.nums('se');
  const tv = r.nums('t');
  const pv = r.nums('pv');
  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 't', 'Sig.'],
      rows: terms.map((tm, i) => [
        tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm.replace(/^\.g/, `${label(meta, group)}=`)),
        f(est[i], 3),
        f(sed[i], 3),
        f(tv[i], 3),
        fmtP(pv[i]),
      ]),
      rowHeaders: true,
    },
    { caption: 'Unrestricted model — every slope free to differ by group' },
  );

  await app.results.appendText(
    'A significant **Chow F** rejects one-regression-fits-all: at least one coefficient differs across ' +
      `${label(meta, group)}. Which one is in the table below it — a row named for the group is that ` +
      'group’s *difference* from the reference, so a significant interaction row is the coefficient ' +
      'that broke, and a significant plain group row is a shift in the intercept alone. ' +
      'One caution: Chow’s test assumes the error variance is the same in every group, so it can read a ' +
      'variance difference as a coefficient difference — check Specification tests first if you suspect one.',
  );
}

// --- shared rendering --------------------------------------------------------

async function coeffTable(app, meta, r, caption, plots, declare = {}) {
  const terms = r.strs('terms', plots);
  const est = r.nums('est');
  const se = r.nums('se');
  const t = r.nums('t');
  const p = r.nums('p');
  const rowName = (tm) => (tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm));
  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 't / z', 'Sig.'],
      rows: terms.map((tm, i) => [
        rowName(tm),
        f(est[i], 3),
        f(se[i], 3),
        f(t[i], 3),
        fmtP(p[i]),
      ]),
      rowHeaders: true,
    },
    {
      caption,
      // All four estimators here declare their estimates the same way, which is the
      // point of Compare models: OLS from one plugin and 2SLS from this one line up in
      // adjacent columns because both describe themselves in the same terms.
      model: {
        label: declare.label || 'Model',
        dv: declare.dv,
        terms: terms.map(rowName),
        est,
        se,
        p,
        n: declare.n,
        stats: declare.stats,
      },
    },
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
