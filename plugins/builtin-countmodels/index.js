/**
 * @file plugins/builtin-countmodels/index.js
 * Built-in plugin: **count regression** — Poisson and negative binomial GLMs for
 * count outcomes (events, incidents, bill/protest counts, visits). Reports
 * coefficients with **incidence-rate ratios** (exp B), the standard count-model
 * interpretation, plus an overdispersion check that points to NB when Poisson's
 * equal-mean-variance assumption fails.
 *
 * Poisson is base R `glm`; negative binomial is `MASS::glm.nb`.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, ci, labelOf, metaMap, rStr, unpackR: flat, prettyTerm, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-countmodels',
  name: 'Count models',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Regression',
  keywords: ['poisson', 'negative binomial', 'count', 'glm', 'rate', 'incidence', 'overdispersion', 'irr'],
  disciplines: ['Sport Performance Analysis', 'Public Health', 'Criminology', 'Political Science'],

  howto:
    'GUI: Regression ▸ Poisson regression… (or Negative binomial regression…), pick a count outcome and predictors. You get coefficients with incidence-rate ratios (exp B) plus an overdispersion check.\n' +
    'Syntax: run builtin-countmodels.poisson {"dv": "events", "ivs": ["age", "treatment"]}\n' +
    'Syntax: run builtin-countmodels.negbin {"dv": "events", "ivs": ["age", "treatment"]}\n' +
    '  • dv — non-negative count outcome.\n' +
    '  • ivs — one or more predictors. (negbin is the over-dispersed alternative to poisson.)' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'count-poisson',
      title: 'Poisson regression',
      category: 'Regression',
      keywords: ['poisson', 'count', 'events', 'rate', 'incidence', 'irr', 'exposure', 'overdispersion'],
      needs: ['builtin-countmodels'],
      seeAlso: ['count-negbin', 'regression-linear'],
      questions: [
        'My outcome is a count of events — which regression?',
        'How do I model number of visits or citations?',
      ],
    },
    {
      id: 'count-negbin',
      title: 'Negative binomial regression',
      category: 'Regression',
      keywords: ['negative binomial', 'negbin', 'overdispersion', 'count', 'events', 'irr'],
      needs: ['builtin-countmodels'],
      seeAlso: ['count-poisson'],
      questions: [
        'My counts are over-dispersed — what do I use instead of Poisson?',
        'What does the extra parameter buy me?',
      ],
    },
  ],
  rPackages: ['MASS'],
  menu: [
    {
      howto: 'count-poisson',
      label: 'Poisson regression…',
      run: 'poisson',
      order: 40,
      inputs: COUNT_INPUTS('Count outcome'),
    },
    {
      howto: 'count-negbin',
      label: 'Negative binomial regression…',
      run: 'negbin',
      order: 50,
      inputs: COUNT_INPUTS('Count outcome'),
    },
  ],
};

function COUNT_INPUTS(dvLabel) {
  return [
    { name: 'dv', kind: 'variables', label: dvLabel, hint: 'A count of events per case; whole numbers, never negative.', multiple: false, types: ['numeric'], unique: true },
    { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think drive the event count up or down.', multiple: true, unique: true },
    {
      name: 'plots',
      kind: 'choice',
      label: 'Plots',
      hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
      multiple: true,
      optional: true,
      options: [
        { value: 'coef', label: 'Incidence-rate-ratio plot (log axis)' },
      ],
      default: [],
    },
  ];
}

export async function poisson(app, inputs) {
  await fitCount(app, inputs, false);
}

export async function negbin(app, inputs) {
  await fitCount(app, inputs, true);
}

/**
 * @param {object} app
 * @param {{dv: string, ivs: string[]}} inputs
 * @param {boolean} nb - negative binomial vs Poisson
 */
async function fitCount(app, { dv: dvName, ivs: ivNames, plots }, nb) {
  if (!dvName || !ivNames || !ivNames.length) {
    await app.results.appendError('Count model: choose a count outcome and at least one predictor.');
    return;
  }
  if (nb) await app.webr.installPackages(['MASS']);
  const meta = metaMap(await app.data.getVariableMeta());
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `.dv ~ ${ivNames.map(term).join(' + ')}`;
  const fitCall = nb
    ? `MASS::glm.nb(as.formula(${rStr(formula)}), data = d)`
    : `glm(as.formula(${rStr(formula)}), data = d, family = poisson())`;
  const rCode = `
    ${nb ? 'suppressMessages(library(MASS))' : ''}
    dv <- as.numeric(dv)
    if (any(dv[is.finite(dv)] < 0, na.rm = TRUE)) stop("count outcome must be non-negative")
    d <- cbind(.dv = dv, ivs); d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- ${fitCall}
    s <- summary(fit); co <- s$coefficients
    ci <- suppressMessages(confint.default(fit))
    disp <- sum(residuals(fit, type = "pearson")^2) / fit$df.residual
    ${nb
      ? 'ctZ <- NA_real_; ctP <- NA_real_; ctEst <- NA_real_'
      : `# Cameron & Trivedi's regression-based overdispersion test, which is what
    # AER::dispersiontest() computes with its default trafo. Written out in base R
    # (four lines) rather than pulling AER in: AER's dependency closure is 63 packages,
    # and every user who enables Count models would download it for this one z.
    # Checked against AER::dispersiontest to machine precision before it shipped.
    .yv <- if (is.null(fit$y)) model.response(model.frame(fit)) else fit$y
    .mu <- fitted(fit)
    .aux <- ((.yv - .mu)^2 - .yv) / .mu
    ctZ <- sqrt(length(.aux)) * mean(.aux) / sd(.aux)
    ctEst <- mean(.aux) + 1
    ctP <- pnorm(ctZ, lower.tail = FALSE)`}
    list(terms = rownames(co), est = co[, 1], se = co[, 2], z = co[, 3], p = co[, 4],
         lo = ci[, 1], hi = ci[, 2], dispersion = disp, n = nrow(d),
         ctZ = ctZ, ctP = ctP, ctEst = ctEst,
         theta = if (${nb ? 'TRUE' : 'FALSE'}) fit$theta else NA_real_)`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p'), lo = r.nums('lo'), hi = r.nums('hi');

  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 'z', 'Sig.', 'IRR (exp B)', '95% CI (IRR)'],
      rows: terms.map((t, i) => [
        t === '(Intercept)' ? '(Constant)' : prettyTerm(t),
        f(est[i], 3), f(se[i], 3), f(z[i], 3), fmtP(p[i]),
        f(Math.exp(est[i]), 3), ci(Math.exp(lo[i]), Math.exp(hi[i])),
      ]),
      rowHeaders: true,
    },
    { caption: `${nb ? 'Negative Binomial' : 'Poisson'} Regression — outcome: ${labelOf(meta.get(dvName), dvName)} (N = ${r.num1('n')})` },
  );
  if ([].concat(plots ?? []).includes('coef')) {
    // IRRs on a log axis: a rate ratio of 0.5 and one of 2 are the same size of effect
    // in opposite directions, and the null is 1, not 0.
    const model = coefficientForest({
      terms: terms.map((t) => prettyTerm(t)),
      est: est.map(Math.exp),
      lo: lo.map(Math.exp),
      hi: hi.map(Math.exp),
      title: 'Incidence-rate ratios (95% CI)',
      xTitle: 'IRR',
      valueHeading: 'IRR [95% CI]',
      ratio: true,
    });
    if (model) await app.results.appendChart(model);
  }

  const disp = r.num1('dispersion');

  // A Pearson ratio is a rule of thumb; the test is what settles it. Both are shown,
  // because the ratio is the quantity people quote and the test is the one with a
  // p-value attached.
  if (!nb && Number.isFinite(r.num1('ctZ'))) {
    await app.results.appendTable(
      {
        columns: ['', 'Value'],
        rows: [
          ['Pearson dispersion (rule of thumb)', f(disp, 3)],
          ['Dispersion estimate', f(r.num1('ctEst'), 3)],
          ['z', f(r.num1('ctZ'), 3)],
          ['Sig. (one-sided, overdispersion)', fmtP(r.num1('ctP'))],
        ],
        rowHeaders: true,
      },
      { caption: 'Overdispersion Test (Cameron–Trivedi) — H₀: variance equals mean' },
    );
  }

  const ctP = r.num1('ctP');
  const note = nb
    ? `Negative binomial (θ = ${f(r.num1('theta'), 3)}) allows variance > mean. IRRs are exp(B): an IRR of 1.2 means a 20% higher expected count per unit.`
    : (Number.isFinite(ctP)
      ? ctP < 0.05
        ? '**The test rejects equal mean and variance** — this data is overdispersed, the Poisson standard errors are too small, and the honest fit is **Negative binomial**. '
        : 'The test does not reject equal mean and variance, so Poisson\'s central assumption holds here and its standard errors can be read as they stand. '
      : '') +
      `Pearson dispersion = ${f(disp, 2)}; a value near 1 is what Poisson assumes. ` +
      'IRRs are exp(B): an IRR of 1.2 means a 20% higher expected count per unit.';
  await app.results.appendText(note);
}

// --- helpers -----------------------------------------------------------------
