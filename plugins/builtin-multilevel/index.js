/**
 * @file plugins/builtin-multilevel/index.js
 * Built-in plugin: **multilevel / mixed-effects models** — for clustered or
 * nested data where ordinary regression's independence assumption fails:
 * students in schools, patients in clinics, repeated measures within people,
 * respondents within countries. Random effects partition the variance across
 * levels and give correct standard errors.
 *
 *  - **Linear mixed model** — `lmerTest::lmer`, with Satterthwaite degrees of
 *    freedom and p-values for the fixed effects, random-effect variances, and
 *    the intraclass correlation (ICC).
 *  - **Logistic mixed model** — `lme4::glmer` for a binary outcome, reported as
 *    odds ratios with a latent-scale ICC.
 *
 * A random intercept is always included for the grouping variable; one fixed
 * predictor can additionally get a random slope.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, ci, labelOf, metaMap, rStr, unpackR: flat, prettyTerm, levelLabel: lvl, coefficientForest, reportDispersion } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-multilevel',
  name: 'Multilevel models',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Regression',
  keywords: ['multilevel', 'mixed effects', 'hierarchical', 'lmer', 'glmer', 'random effects', 'random intercept', 'random slope', 'icc', 'nested', 'clustered', 'hlm'],
  disciplines: ['Sport Performance Analysis', 'Education', 'Sociology', 'Public Health', 'Family & Consumer Sciences'],

  howto:
    'GUI: Regression ▸ Linear mixed model… or Logistic mixed model…, then pick an outcome, fixed predictors, and a grouping variable. ' +
    'You get fixed effects (Satterthwaite df), random-effect variances, and the ICC (odds ratios for logistic).\n' +
    'Syntax: run builtin-multilevel.linear {"y": "achievement", "fixed": ["ses"], "group": "school"}\n' +
    'Syntax: run builtin-multilevel.logistic {"y": "passed", "fixed": ["ses"], "group": "school"}\n' +
    '  • y — outcome (binary for logistic); fixed — one or more fixed-effect predictors; group — the cluster variable (random intercept).\n' +
    '  • slope — (linear only) optional predictor given a random slope across groups.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'multilevel-linear',
      title: 'Linear mixed model',
      category: 'Regression',
      keywords: ['multilevel', 'mixed', 'hierarchical', 'random effects', 'icc', 'nested', 'school', 'cluster', 'random intercept', 'random slope'],
      needs: ['builtin-multilevel'],
      seeAlso: ['multilevel-logistic', 'clusterse-robust'],
      questions: [
        'My cases are nested in groups — why are my standard errors too small?',
        'Pupils in schools, measurements in patients — which model?',
      ],
    },
    {
      id: 'multilevel-count',
      title: 'Count mixed model (Poisson / negative binomial)',
      category: 'Regression',
      keywords: ['count', 'poisson', 'negative binomial', 'glmm', 'mixed', 'rate', 'offset',
        'exposure', 'overdispersion', 'incidence rate ratio', 'irr', 'events', 'repeated counts'],
      needs: ['builtin-multilevel'],
      seeAlso: ['multilevel-linear', 'multilevel-logistic'],
      questions: [
        'A count measured repeatedly on the same units — which model?',
        'Injuries per season across clubs — what fits that?',
      ],
    },
    {
      id: 'multilevel-logistic',
      title: 'Logistic mixed model',
      category: 'Regression',
      keywords: ['multilevel logistic', 'mixed', 'binary', 'random effects', 'odds ratio', 'nested', 'cluster', 'glmm'],
      needs: ['builtin-multilevel'],
      seeAlso: ['multilevel-linear', 'logistic-binary'],
      questions: [
        'A nested structure with a binary outcome — which model?',
        'Why are my odds ratios unlike ordinary logistic?',
      ],
    },
  ],
  rPackages: ['lme4', 'lmerTest'],
  menu: [
    {
      howto: 'multilevel-linear',
      label: 'Linear mixed model…',
      run: 'linear',
      order: 100,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric measure you want to explain.', multiple: false, types: ['numeric'], unique: true },
        { name: 'fixed', kind: 'variables', label: 'Fixed-effect predictors', hint: 'Predictors whose average effect you want to estimate.', multiple: true, unique: true },
        { name: 'group', kind: 'variables', label: 'Grouping variable (random intercept)', hint: 'The cluster each case belongs to, such as school or clinic.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'slope', kind: 'variables', label: 'Random slope for (optional)', hint: 'A predictor whose effect is allowed to vary across groups.', multiple: false, types: ['numeric'], optional: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Coefficient plot (estimates with 95% CI)' },
            { value: 're', label: 'Random effects (caterpillar plot)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'multilevel-logistic',
      label: 'Logistic mixed model…',
      run: 'logistic',
      order: 110,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Binary outcome', hint: 'The yes/no outcome to model; must have exactly two categories.', multiple: false, unique: true },
        { name: 'yes', kind: 'level', of: 'y', preferLast: true, label: 'Which category is being modelled?', hint: 'Odds ratios describe the odds of THIS category. With 1 = Yes / 2 = No coding, pick Yes — otherwise every effect is reported upside down.' },
        { name: 'fixed', kind: 'variables', label: 'Fixed-effect predictors', hint: 'Predictors whose average effect you want to estimate.', multiple: true, unique: true },
        { name: 'group', kind: 'variables', label: 'Grouping variable (random intercept)', hint: 'The cluster each case belongs to, such as school or clinic.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Odds-ratio plot (log axis)' },
            { value: 're', label: 'Random effects (caterpillar plot)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'multilevel-count',
      label: 'Count mixed model (Poisson / NB)…',
      run: 'count',
      order: 115,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Count outcome', hint: 'A whole number of things that happened — tackles, injuries, visits. Not a rate, and not negative.', multiple: false, types: ['numeric'], unique: true },
        { name: 'fixed', kind: 'variables', label: 'Fixed-effect predictors', hint: 'Predictors whose average effect you want to estimate.', multiple: true, unique: true },
        { name: 'group', kind: 'variables', label: 'Grouping variable (random intercept)', hint: 'The cluster each case belongs to — player, match, team, clinic.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        {
          name: 'offset',
          kind: 'variables',
          label: 'Exposure (optional)',
          hint: 'How much opportunity each case had — minutes played, possessions, person-years. Supply it and every effect becomes a RATE ratio instead of a count ratio.',
          multiple: false,
          types: ['numeric'],
          optional: true,
          unique: true,
        },
        {
          name: 'family',
          kind: 'choice',
          label: 'Distribution',
          hint: 'Start with Poisson. If the dispersion it reports is well above 1, come back and choose negative binomial.',
          options: [
            { value: 'poisson', label: 'Poisson' },
            { value: 'nb', label: 'Negative binomial (overdispersed counts)' },
          ],
          default: 'poisson',
        },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Rate-ratio plot (log axis)' },
            { value: 're', label: 'Random effects (caterpillar plot)' },
          ],
          default: [],
        },
      ],
    },
  ],
};

// --- Linear mixed model ------------------------------------------------------

export async function linear(app, { y: yName, fixed: fixedNames, group: groupName, slope: slopeName, plots }) {
  if (!yName || !fixedNames || !fixedNames.length || !groupName) {
    await app.results.appendError('Linear mixed model: choose an outcome, at least one predictor, and a grouping variable.');
    return;
  }
  await app.webr.installPackages(['lme4', 'lmerTest']);
  const meta = metaMap(await app.data.getVariableMeta());
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const want = new Set([].concat(plots ?? []));
  const wantRE = want.has('re');
  const ranPart = slopeName ? `(1 + \`${slopeName}\` | .g)` : `(1 | .g)`;
  const formula = `.y ~ ${fixedNames.map(term).join(' + ')} + ${ranPart}`;
  const rCode = `
    suppressMessages(library(lmerTest))
    d <- data.frame(.y = as.numeric(y)); d <- cbind(d, fixed); d$.g <- factor(group)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- lmer(as.formula(${rStr(formula)}), data = d)
    s <- summary(fit); co <- s$coefficients
    vc <- as.data.frame(VarCorr(fit))
    gvar <- vc$vcov[vc$grp != "Residual" & (is.na(vc$var2)) & vc$var1 == "(Intercept)"][1]
    rvar <- vc$vcov[vc$grp == "Residual"][1]
    # The per-group deviations and their conditional SDs — what a caterpillar plot is.
    # Only computed when one was asked for: condVar carries an n-by-n array per group.
    reLab <- character(0); reEst <- numeric(0); reSe <- numeric(0)
    if (${wantRE ? 'TRUE' : 'FALSE'}) {
      rr <- lme4::ranef(fit, condVar = TRUE)$.g
      pv <- attr(rr, "postVar")
      reLab <- rownames(rr); reEst <- rr[, 1]
      reSe <- sqrt(as.numeric(pv[1, 1, ]))
    }
    list(reLab = reLab, reEst = reEst, reSe = reSe, terms = rownames(co), est = co[, "Estimate"], se = co[, "Std. Error"],
         df = co[, "df"], t = co[, "t value"], p = co[, "Pr(>|t|)"],
         reGrp = vc$grp, reTerm = vc$var1, reVar = vc$vcov, reSd = vc$sdcor,
         icc = gvar / (gvar + rvar), nobs = nobs(fit), ngrp = as.numeric(ngrps(fit)),
         aic = AIC(fit), bic = BIC(fit))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), df = r.nums('df'), tv = r.nums('t'), p = r.nums('p');

  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 'df', 't', 'Sig.', '95% CI'],
      rows: terms.map((t, i) => [prettyTerm(t), f(est[i], 3), f(se[i], 3), f(df[i], 1), f(tv[i], 2), fmtP(p[i]), ci(est[i] - 1.96 * se[i], est[i] + 1.96 * se[i])]),
      rowHeaders: true,
    },
    { caption: `Linear Mixed Model — outcome: ${labelOf(meta.get(yName), yName)} (N = ${r.num1('nobs')}, groups = ${r.num1('ngrp')})` },
  );

  const rg = r.strs('reGrp'), rt = r.strs('reTerm'), rv = r.nums('reVar'), rsd = r.nums('reSd');
  await app.results.appendTable(
    {
      columns: ['Group', 'Term', 'Variance', 'Std. Dev.'],
      rows: rg.map((g, i) => [g === '.g' ? labelOf(meta.get(groupName), groupName) : g, rt[i] == null || rt[i] === 'NA' ? '' : prettyTerm(rt[i]), f(rv[i], 4), f(rsd[i], 4)]),
      rowHeaders: true,
    },
    { caption: 'Random Effects' },
  );
  if (want.has('coef')) {
    const model = coefficientForest({
      terms: terms.map((t) => prettyTerm(t)),
      est,
      lo: est.map((b, i) => b - 1.96 * se[i]),
      hi: est.map((b, i) => b + 1.96 * se[i]),
      title: 'Fixed effects (95% CI)',
      xTitle: 'B',
    });
    if (model) await app.results.appendChart(model);
  }

  if (want.has('re')) {
    // A caterpillar plot: each group's own deviation from the average, with the interval
    // that says how well that deviation is pinned down. This is the figure a multilevel
    // model is FOR — a variance component is one number for "groups differ", and the
    // caterpillar is which ones, by how much, and how sure.
    const reLab = r.strs('reLab');
    const reEst = r.nums('reEst');
    const reSe = r.nums('reSe');
    const order = reEst.map((v, i) => i).sort((a, b) => reEst[a] - reEst[b]);
    const model = coefficientForest({
      terms: order.map((i) => reLab[i]),
      est: order.map((i) => reEst[i]),
      lo: order.map((i) => reEst[i] - 1.96 * reSe[i]),
      hi: order.map((i) => reEst[i] + 1.96 * reSe[i]),
      title: `Random intercepts by ${labelOf(meta.get(groupName), groupName)}`,
      xTitle: 'Deviation from the average',
      valueHeading: 'Deviation [95% CI]',
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [['ICC (intercept)', f(r.num1('icc'), 3)], ['AIC', f(r.num1('aic'), 1)], ['BIC', f(r.num1('bic'), 1)]],
      rowHeaders: true,
    },
    { caption: 'Model Summary' },
  );
  await app.results.appendText(
    `The **ICC** (${f(r.num1('icc'), 3)}) is the share of outcome variance between groups — i.e. how much clustering there is; values well above 0 justify the multilevel model. Fixed-effect p-values use Satterthwaite degrees of freedom (lmerTest).` +
      (slopeName ? ` A random slope for ${labelOf(meta.get(slopeName), slopeName)} lets that effect vary across groups.` : ''),
  );
}

// --- Logistic mixed model ----------------------------------------------------

export async function logistic(app, { y: yName, yes, fixed: fixedNames, group: groupName, plots }) {
  const want = yes != null && yes !== '' ? JSON.stringify(String(yes)) : 'NULL';
  if (!yName || !fixedNames || !fixedNames.length || !groupName) {
    await app.results.appendError('Logistic mixed model: choose a binary outcome, at least one predictor, and a grouping variable.');
    return;
  }
  await app.webr.installPackages(['lme4']);
  const meta = metaMap(await app.data.getVariableMeta());
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const wantPlots = new Set([].concat(plots ?? []));
  const wantRE = wantPlots.has('re');
  const formula = `.y ~ ${fixedNames.map(term).join(' + ')} + (1 | .g)`;
  const rCode = `
    suppressMessages(library(lme4))
    ${BIN01_R}
    .yb <- bin01(y, ${want})
    d <- data.frame(.y = as.integer(.yb)); d <- cbind(d, fixed); d$.g <- factor(group)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- glmer(as.formula(${rStr(formula)}), data = d, family = binomial())
    s <- summary(fit); co <- s$coefficients
    vc <- as.data.frame(VarCorr(fit)); gvar <- vc$vcov[vc$grp != "Residual"][1]
    # The per-group deviations and their conditional SDs — what a caterpillar plot is.
    # Only computed when one was asked for: condVar carries an n-by-n array per group.
    reLab <- character(0); reEst <- numeric(0); reSe <- numeric(0)
    if (${wantRE ? 'TRUE' : 'FALSE'}) {
      rr <- lme4::ranef(fit, condVar = TRUE)$.g
      pv <- attr(rr, "postVar")
      reLab <- rownames(rr); reEst <- rr[, 1]
      reSe <- sqrt(as.numeric(pv[1, 1, ]))
    }
    list(reLab = reLab, reEst = reEst, reSe = reSe, terms = rownames(co), est = co[, "Estimate"], se = co[, "Std. Error"],
         z = co[, "z value"], p = co[, "Pr(>|z|)"],
         gvar = gvar, icc = gvar / (gvar + (pi^2) / 3), nobs = nobs(fit), ngrp = as.numeric(ngrps(fit)),
         ypos = attr(.yb, "pos"))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p');

  await app.results.appendTable(
    {
      columns: ['', 'B (log-odds)', 'Std. Error', 'z', 'Sig.', 'OR (exp B)', '95% CI (OR)'],
      rows: terms.map((t, i) => [
        t === '(Intercept)' ? '(Constant)' : prettyTerm(t), f(est[i], 3), f(se[i], 3), f(z[i], 2), fmtP(p[i]),
        f(Math.exp(est[i]), 3), ci(Math.exp(est[i] - 1.96 * se[i]), Math.exp(est[i] + 1.96 * se[i])),
      ]),
      rowHeaders: true,
    },
    {
      caption: `Logistic Mixed Model — outcome: ${labelOf(meta.get(yName), yName)}, `
        + `modelling ${lvl(meta.get(yName), r.str1('ypos'))} `
        + `(N = ${r.num1('nobs')}, groups = ${r.num1('ngrp')})`,
    },
  );
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        [`Random intercept variance (${labelOf(meta.get(groupName), groupName)})`, f(r.num1('gvar'), 4)],
        ['Latent-scale ICC', f(r.num1('icc'), 3)],
      ],
      rowHeaders: true,
    },
    { caption: 'Random Effects' },
  );
  if (wantPlots.has('coef')) {
    // Odds ratios, so the axis is logarithmic and the null sits at 1 — halving and
    // doubling the odds are the same distance from no effect, and only a log axis
    // draws them that way.
    const model = coefficientForest({
      terms: terms.map((t) => prettyTerm(t)),
      est: est.map(Math.exp),
      lo: est.map((b, i) => Math.exp(b - 1.96 * se[i])),
      hi: est.map((b, i) => Math.exp(b + 1.96 * se[i])),
      title: 'Fixed effects (odds ratios, 95% CI)',
      xTitle: 'Odds ratio',
      ratio: true,
    });
    if (model) await app.results.appendChart(model);
  }

  if (wantPlots.has('re')) {
    // A caterpillar plot: each group's own deviation from the average, with the interval
    // that says how well that deviation is pinned down. This is the figure a multilevel
    // model is FOR — a variance component is one number for "groups differ", and the
    // caterpillar is which ones, by how much, and how sure.
    const reLab = r.strs('reLab');
    const reEst = r.nums('reEst');
    const reSe = r.nums('reSe');
    const order = reEst.map((v, i) => i).sort((a, b) => reEst[a] - reEst[b]);
    const model = coefficientForest({
      terms: order.map((i) => reLab[i]),
      est: order.map((i) => reEst[i]),
      lo: order.map((i) => reEst[i] - 1.96 * reSe[i]),
      hi: order.map((i) => reEst[i] + 1.96 * reSe[i]),
      title: `Random intercepts by ${labelOf(meta.get(groupName), groupName)}`,
      xTitle: 'Deviation from the average',
      valueHeading: 'Deviation [95% CI]',
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }

  await app.results.appendText(
    'Odds ratios are **conditional** (within-group) effects: the odds multiplier for a one-unit change, holding the group random effect fixed. The latent-scale ICC uses the standard logistic residual variance (π²/3 ≈ 3.29).',
  );
}

// --- helpers -----------------------------------------------------------------

// Recode against a NAMED positive level, carrying it back so the caption can say which
// category is being modelled (#187). `want` NULL keeps the old rule (higher code), so
// recorded scripts replay unchanged.

// --- Count mixed model -------------------------------------------------------

/**
 * Poisson / negative-binomial GLMM — counts with a random intercept (#224).
 *
 * The largest measured gap in CrossTab's coverage of sport performance analysis, and
 * not only there. Tabulating the extraction data of a 2025 scoping review of GLMM
 * reporting in sports sciences (55 studies), the response distributions were binary
 * 31%, **Poisson or negative-binomial 24%**, normal 15%, ordinal 11%, multinomial 7%.
 * CrossTab had the binary and the normal; it had single-level Poisson in
 * `builtin-countmodels` and mixed linear/logistic here, and not the intersection —
 * which is the second commonest thing the field fits.
 *
 * ## The offset is the point, not a refinement
 *
 * A count is only interpretable against the exposure that produced it. Twelve tackles
 * in ninety minutes and twelve in twenty are not the same performance, and a model of
 * the raw count says they are. The offset puts the exposure on the right-hand side
 * with its coefficient fixed at one, which turns the model from "how many" into "how
 * many per unit", and makes every coefficient a RATE ratio rather than a count ratio.
 *
 * It is optional because some counts genuinely have no exposure — matches in a fixed
 * season, items on a fixed checklist — but where one exists and is omitted, every
 * effect is confounded with how much opportunity each case had.
 *
 * ## Overdispersion is reported whether or not you asked
 *
 * In the same 55 studies, **50 never evaluated it** (#229). It is the Poisson
 * assumption that actually fails, it fails in the direction that narrows intervals,
 * and the fix — negative binomial — is one control away.
 */
export async function count(app, { y: yName, fixed: fixedNames, group: groupName, offset: offsetName, family = 'poisson', plots }) {
  if (!yName || !fixedNames || !fixedNames.length || !groupName) {
    await app.results.appendError('Count mixed model: choose a count outcome, at least one predictor, and a grouping variable.');
    return;
  }
  const nb = String(family) === 'nb';
  await app.webr.installPackages(['lme4']);
  const meta = metaMap(await app.data.getVariableMeta());
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const wantPlots = new Set([].concat(plots ?? []));
  const wantRE = wantPlots.has('re');
  const hasOffset = !!offsetName;
  const formula = `.y ~ ${fixedNames.map(term).join(' + ')}${hasOffset ? ' + offset(log(.off))' : ''} + (1 | .g)`;

  const rCode = `
    suppressMessages(library(lme4))
    d <- data.frame(.y = as.numeric(y)); d <- cbind(d, fixed); d$.g <- factor(group)
    ${hasOffset ? 'd$.off <- as.numeric(offset)' : ''}
    d <- d[stats::complete.cases(d), , drop = FALSE]
    # A count that is negative or fractional is not a count, and Poisson will either
    # refuse it or quietly model something else. Caught here so the message names the
    # data rather than surfacing as an lme4 error about weights.
    bad <- sum(d$.y < 0 | d$.y != round(d$.y))
    ${hasOffset ? 'badOff <- sum(d$.off <= 0)' : 'badOff <- 0'}
    if (bad > 0 || badOff > 0) {
      list(err = 1, bad = bad, badOff = badOff)
    } else {
      fit <- ${nb
    ? 'lme4::glmer.nb(as.formula(' + rStr(formula) + '), data = d)'
    : 'glmer(as.formula(' + rStr(formula) + '), data = d, family = poisson())'}
      s <- summary(fit); co <- s$coefficients
      vc <- as.data.frame(VarCorr(fit)); gvar <- vc$vcov[vc$grp != "Residual"][1]

      # Overdispersion, by the Pearson statistic over residual degrees of freedom —
      # the usual check for a GLMM, and the one 91% of the sports literature omits.
      rp <- residuals(fit, type = "pearson")
      rdf <- stats::df.residual(fit)
      disp <- sum(rp^2) / rdf

      # ICC on the LOG scale (Nakagawa): the distribution-specific variance for a
      # Poisson with a log link is log(1 + 1/lambda), not the logistic pi^2/3. Using
      # the logistic constant here is a common and silent error.
      lam <- exp(mean(stats::predict(fit, type = "link")))
      dvar <- log(1 + 1 / lam)
      theta <- ${nb ? 'tryCatch(as.numeric(lme4::getME(fit, "glmer.nb.theta")), error = function(e) NA_real_)' : 'NA_real_'}

      reLab <- character(0); reEst <- numeric(0); reSe <- numeric(0)
      if (${wantRE ? 'TRUE' : 'FALSE'}) {
        rr <- lme4::ranef(fit, condVar = TRUE)$.g
        pv <- attr(rr, "postVar")
        reLab <- rownames(rr); reEst <- rr[, 1]
        reSe <- sqrt(as.numeric(pv[1, 1, ]))
      }
      list(err = 0, reLab = reLab, reEst = reEst, reSe = reSe,
           terms = rownames(co), est = co[, "Estimate"], se = co[, "Std. Error"],
           z = co[, "z value"], p = co[, "Pr(>|z|)"],
           gvar = gvar, icc = gvar / (gvar + dvar), disp = disp, rdf = rdf, theta = theta,
           nobs = nobs(fit), ngrp = as.numeric(ngrps(fit)), meanY = mean(d$.y))
    }`;
  const r = flat(await app.webr.runOrThrow(rCode));
  if (r.num1('err') === 1) {
    const bits = [];
    if (r.num1('bad') > 0) bits.push(`${r.num1('bad')} value${r.num1('bad') === 1 ? ' is' : 's are'} negative or fractional`);
    if (r.num1('badOff') > 0) bits.push(`${r.num1('badOff')} exposure value${r.num1('badOff') === 1 ? ' is' : 's are'} zero or negative`);
    await app.results.appendError(
      `Count mixed model: ${bits.join(', and ')}. A count is a whole number of things that happened, `
      + 'and an exposure is how much opportunity there was — if the outcome is already a rate, model the '
      + 'count and put the denominator in the exposure box instead.',
    );
    return;
  }

  const terms = r.strs('terms'); const est = r.nums('est');
  const se = r.nums('se'); const z = r.nums('z'); const p = r.nums('p');
  const unit = hasOffset ? 'rate ratio' : 'count ratio';

  await app.results.appendTable(
    {
      columns: ['', 'B (log)', 'Std. Error', 'z', 'Sig.', `IRR (exp B)`, '95% CI (IRR)'],
      rows: terms.map((t, i) => [
        t === '(Intercept)' ? '(Constant)' : prettyTerm(t), f(est[i], 3), f(se[i], 3), f(z[i], 2), fmtP(p[i]),
        f(Math.exp(est[i]), 3), ci(Math.exp(est[i] - 1.96 * se[i]), Math.exp(est[i] + 1.96 * se[i])),
      ]),
      rowHeaders: true,
    },
    {
      caption: `${nb ? 'Negative-Binomial' : 'Poisson'} Mixed Model — outcome: ${labelOf(meta.get(yName), yName)}`
        + (hasOffset ? `, per ${labelOf(meta.get(offsetName), offsetName)}` : '')
        + ` (N = ${r.num1('nobs')}, groups = ${r.num1('ngrp')})`,
    },
  );

  const rows = [
    [`Random intercept variance (${labelOf(meta.get(groupName), groupName)})`, f(r.num1('gvar'), 4)],
    ['ICC (log scale)', f(r.num1('icc'), 3)],
    ['Dispersion (Pearson χ² / df)', f(r.num1('disp'), 3)],
    ['Mean of the outcome', f(r.num1('meanY'), 3)],
  ];
  if (nb && Number.isFinite(r.num1('theta'))) rows.push(['θ (negative-binomial)', f(r.num1('theta'), 3)]);
  await app.results.appendTable({ columns: ['', 'Value'], rows, rowHeaders: true }, { caption: 'Random Effects and Fit' });

  await reportDispersion(app, { disp: r.num1('disp'), nb, where: 'count mixed model' });

  if (!hasOffset) {
    await app.results.appendText(
      '_No **exposure** was given, so these are ratios of COUNTS rather than of rates. That is right '
      + 'when every case had the same opportunity, and misleading when they did not — twelve tackles in '
      + 'ninety minutes and twelve in twenty are the same count and a very different performance. If an '
      + 'exposure exists (minutes, possessions, matches, person-years), put it in the exposure box and '
      + 'every effect below becomes a rate ratio._',
    );
  }

  if (wantPlots.has('coef')) {
    const model = coefficientForest({
      terms: terms.map((t) => prettyTerm(t)),
      est: est.map(Math.exp),
      lo: est.map((b, i) => Math.exp(b - 1.96 * se[i])),
      hi: est.map((b, i) => Math.exp(b + 1.96 * se[i])),
      title: `Fixed effects (${unit}s, 95% CI)`,
      xTitle: 'Incidence rate ratio',
      ratio: true,
    });
    if (model) await app.results.appendChart(model);
  }
  if (wantPlots.has('re')) {
    const reLab = r.strs('reLab'); const reEst = r.nums('reEst'); const reSe = r.nums('reSe');
    const order = reEst.map((v, i) => i).sort((a, b) => reEst[a] - reEst[b]);
    const model = coefficientForest({
      terms: order.map((i) => reLab[i]),
      est: order.map((i) => reEst[i]),
      lo: order.map((i) => reEst[i] - 1.96 * reSe[i]),
      hi: order.map((i) => reEst[i] + 1.96 * reSe[i]),
      title: `Random intercepts by ${labelOf(meta.get(groupName), groupName)}`,
      xTitle: 'Deviation from the average (log scale)',
      valueHeading: 'Deviation [95% CI]',
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }
}

const BIN01_R = `bin01 <- function(v, want = NULL){ ch <- as.character(v); u <- sort(unique(ch[!is.na(ch)]))
  if (length(u) != 2) stop("binary outcome must have exactly two values")
  pos <- if (!is.null(want) && want %in% u) want else if (identical(u, c("0","1"))) "1" else u[2]
  structure(as.integer(ch == pos), pos = pos) }`;

