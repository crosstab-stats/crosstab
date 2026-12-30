/**
 * @file plugins/builtin-limdep/index.js
 * Built-in plugin: **limited / censored / selected dependent variables** — three
 * regressions for outcomes that OLS handles badly.
 *
 *  - **Quantile regression** (`quantreg::rq`) — model conditional quantiles, not
 *    just the mean; shows how a predictor's effect differs across the low, middle
 *    and high end of the outcome (e.g. effects on the wage distribution).
 *  - **Tobit / censored regression** (`AER::tobit`) — for outcomes piled up at a
 *    floor or ceiling (bottom-coded income, hours, scores at the cap).
 *  - **Heckman selection** (`sampleSelection::heckit`) — corrects for sample
 *    selection / non-random missingness in the outcome (the classic wage-offer
 *    problem), reporting the inverse-Mills term and ρ.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, labelOf, metaMap, rStr, unpackR: flat, prettyTerm, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-limdep',
  name: 'Quantile / Tobit / Heckman',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Regression',
  keywords: ['quantile regression', 'tobit', 'censored', 'heckman', 'selection', 'rq', 'limited dependent', 'quantreg', 'inverse mills'],
  disciplines: ['Economics', 'Public Policy & Administration'],
  howto:
    'GUI: Regression ▸ Quantile regression…, Tobit (censored) regression…, or Heckman selection model…, then choose the variables. You get the relevant coefficient table.\n' +
    'Syntax: run builtin-limdep.quantile {"y": "wage", "ivs": ["educ"], "taus": "0.25, 0.5, 0.75"}\n' +
    '  • quantile: y — outcome; ivs — predictors; taus — comma-separated quantiles.\n' +
    'Syntax: run builtin-limdep.tobit {"y": "hours", "ivs": ["age"], "left": 0, "right": 0}\n' +
    '  • tobit: left/right — lower/upper censoring limits (0/blank = none).\n' +
    'Syntax: run builtin-limdep.heckman {"y": "wage", "outIv": ["educ"], "sel": "working", "selIv": ["kids"]}\n' +
    '  • heckman: sel — selection indicator (1 = observed); outIv/selIv — outcome / selection predictors.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'limdep-quantile',
      title: 'Quantile regression',
      category: 'Regression',
      keywords: ['quantile', 'median regression', 'tau', 'percentile', 'distribution', 'robust', 'tails'],
      needs: ['builtin-limdep'],
      seeAlso: ['limdep-tobit', 'regression-linear'],
      questions: [
        'I care about the median, not the mean — which regression?',
        'How do I model the top or bottom of the distribution?',
      ],
    },
    {
      id: 'limdep-tobit',
      title: 'Tobit (censored) regression',
      category: 'Regression',
      keywords: ['tobit', 'censored', 'censoring', 'floor', 'ceiling', 'limit', 'bounded', 'corner solution'],
      needs: ['builtin-limdep'],
      seeAlso: ['limdep-quantile', 'limdep-heckman'],
      questions: [
        'My outcome piles up at zero — which model?',
        'What do I use for a censored outcome?',
      ],
    },
    {
      id: 'limdep-heckman',
      title: 'Heckman selection model',
      category: 'Regression',
      keywords: ['heckman', 'selection', 'sample selection', 'selection bias', 'two step', 'inverse mills', 'observed'],
      needs: ['builtin-limdep'],
      seeAlso: ['limdep-tobit'],
      questions: [
        'My outcome is only observed for some cases — is that a problem?',
        'How do I correct for selection?',
      ],
    },
  ],
  rPackages: ['quantreg', 'AER', 'sampleSelection'],
  menu: [
    {
      howto: 'limdep-quantile',
      label: 'Quantile regression…',
      run: 'quantile',
      order: 150,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome whose distribution you want to model.', multiple: false, types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think shape the outcome.', multiple: true, unique: true },
        { name: 'taus', kind: 'text', label: 'Quantiles (comma-separated)', hint: 'Which points of the outcome to model, like .25, .5, .75.', default: '0.25, 0.5, 0.75' },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'path', label: 'Coefficient path across quantiles' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'limdep-tobit',
      label: 'Tobit (censored) regression…',
      run: 'tobit',
      order: 160,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The outcome that piles up at a floor or ceiling.', multiple: false, types: ['numeric'], unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think predict the outcome.', multiple: true, unique: true },
        { name: 'left', kind: 'number', label: 'Lower censoring limit (blank = none)', hint: 'The floor value many cases are stuck at, if any.', default: 0, optional: true },
        { name: 'right', kind: 'number', label: 'Upper censoring limit (blank = none)', hint: 'The ceiling value many cases are stuck at, if any.', default: 0, optional: true },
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
      howto: 'limdep-heckman',
      label: 'Heckman selection model…',
      run: 'heckman',
      order: 170,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome (observed only when selected)', hint: 'The outcome you only see for selected cases.', multiple: false, types: ['numeric'], unique: true },
        { name: 'outIv', kind: 'variables', label: 'Outcome predictors', hint: 'The variables you think predict the outcome itself.', multiple: true, unique: true },
        { name: 'sel', kind: 'variables', label: 'Selection indicator (1 = observed)', hint: 'Marks who is observed: 1 if selected, 0 if not.', multiple: false, unique: true },
        { name: 'selIv', kind: 'variables', label: 'Selection predictors', hint: 'The variables you think drive whether a case is observed.', multiple: true, unique: true },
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
  ],
};

const term = (n, meta) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);

// --- Quantile regression -----------------------------------------------------

export async function quantile(app, { y: yName, ivs: ivNames, taus, plots }) {
  if (!yName || !ivNames || !ivNames.length) {
    await app.results.appendError('Quantile regression: choose an outcome and at least one predictor.');
    return;
  }
  await app.webr.installPackages(['quantreg']);
  const meta = metaMap(await app.data.getVariableMeta());
  const tauList = String(taus || '').split(',').map((x) => Number(x.trim())).filter((x) => x > 0 && x < 1);
  const tv = tauList.length ? tauList : [0.25, 0.5, 0.75];
  const formula = `.y ~ ${ivNames.map((n) => term(n, meta)).join(' + ')}`;
  const rCode = `
    suppressMessages(library(quantreg))
    d <- data.frame(.y = as.numeric(y)); d <- cbind(d, ivs); d <- d[stats::complete.cases(d), , drop = FALSE]
    taus <- c(${tv.join(', ')})
    fit <- rq(as.formula(${rStr(formula)}), tau = taus, data = d)
    ss <- summary(fit, se = "nid"); if (inherits(ss, "summary.rq")) ss <- list(ss)
    est <- sapply(ss, function(s) s$coefficients[, 1]); pv <- sapply(ss, function(s) s$coefficients[, 4])
    sev <- sapply(ss, function(s) s$coefficients[, 2])
    if (is.null(dim(est))) { est <- t(as.matrix(est)); pv <- t(as.matrix(pv)); sev <- t(as.matrix(sev)) }
    list(terms = rownames(ss[[1]]$coefficients), taus = taus, est = as.numeric(est),
         se = as.numeric(sev), p = as.numeric(pv), n = nrow(d))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), taus2 = r.nums('taus'), est = r.nums('est'), p = r.nums('p');
  const nT = terms.length;

  await app.results.appendTable(
    {
      columns: ['', ...taus2.map((t) => `τ = ${t}`)],
      rows: terms.map((tm, i) => [tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm),
        ...taus2.map((_, j) => withStars(est[j * nT + i], p[j * nT + i]))]),
      rowHeaders: true,
    },
    { caption: `Quantile Regression — outcome: ${labelOf(meta.get(yName), yName)} (N = ${r.num1('n')})` },
  );
  if ([].concat(plots ?? []).includes('path')) {
    // The signature figure of quantile regression, and the one the table above makes you
    // read sideways: one predictor's coefficient ACROSS the quantiles, with its interval.
    // A flat path says the effect is the same everywhere; a sloping one is the finding —
    // a policy that helps the bottom of the distribution more than the top.
    const se = r.nums('se');
    for (const [i, tm] of terms.entries()) {
      if (/^\(?Intercept\)?$/i.test(tm)) continue;
      await app.results.appendChart({
        kind: 'band',
        title: `${prettyTerm(tm)} across quantiles`,
        series: [{
          key: `q${i}`,
          label: prettyTerm(tm),
          points: taus2.map((tau, j) => ({
            x: tau,
            y: est[j * nT + i],
            lo: est[j * nT + i] - 1.96 * se[j * nT + i],
            hi: est[j * nT + i] + 1.96 * se[j * nT + i],
          })),
        }],
        guides: [{ axis: 'y', at: 0, label: 'No effect' }],
        axes: { x: { title: 'Quantile (τ)' }, y: { title: `Coefficient on ${prettyTerm(tm)}` } },
      });
    }
  }

  await app.results.appendText(
    'Each column is a separate regression at that quantile of the outcome. Comparing a predictor\'s coefficient across quantiles shows whether its effect is larger at the bottom vs the top of the distribution (e.g. a policy that helps low earners more than high earners). Stars: * p<.05, ** p<.01.',
  );
}

// --- Tobit -------------------------------------------------------------------

export async function tobit(app, { y: yName, ivs: ivNames, left, right, plots }) {
  if (!yName || !ivNames || !ivNames.length) {
    await app.results.appendError('Tobit: choose an outcome and at least one predictor.');
    return;
  }
  await app.webr.installPackages(['AER']);
  const meta = metaMap(await app.data.getVariableMeta());
  const L = Number.isFinite(left) ? left : null;
  const R = Number.isFinite(right) && right !== 0 && right > (L ?? -Infinity) ? right : null;
  const leftArg = L != null ? `left = ${L}` : 'left = -Inf';
  const rightArg = R != null ? `right = ${R}` : 'right = Inf';
  const formula = `.y ~ ${ivNames.map((n) => term(n, meta)).join(' + ')}`;
  const rCode = `
    suppressMessages(library(AER))
    d <- data.frame(.y = as.numeric(y)); d <- cbind(d, ivs); d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- AER::tobit(as.formula(${rStr(formula)}), ${leftArg}, ${rightArg}, data = d)
    s <- summary(fit); co <- s$coefficients
    nLeft <- if (is.finite(${L != null ? L : '-Inf'})) sum(d$.y <= ${L != null ? L : '-Inf'}) else 0
    nRight <- if (is.finite(${R != null ? R : 'Inf'})) sum(d$.y >= ${R != null ? R : 'Inf'}) else 0
    list(terms = rownames(co), est = co[, 1], se = co[, 2], z = co[, 3], p = co[, 4],
         n = nrow(d), nLeft = nLeft, nRight = nRight)`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p');

  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 'z', 'Sig.'],
      rows: terms.map((t, i) => [tobitTerm(t), f(est[i], 4), f(se[i], 4), f(z[i], 2), fmtP(p[i])]),
      rowHeaders: true,
    },
    { caption: `Tobit Regression — outcome: ${labelOf(meta.get(yName), yName)} (N = ${r.num1('n')}; censored: ${r.num1('nLeft')} low, ${r.num1('nRight')} high)` },
  );
  if ([].concat(plots ?? []).includes('coef')) {
    const model = coefficientForest({
      terms: terms.map((t) => prettyTerm(t)),
      est,
      lo: est.map((b, i) => b - 1.96 * se[i]),
      hi: est.map((b, i) => b + 1.96 * se[i]),
      title: 'Coefficients (95% CI)',
      xTitle: 'B',
    });
    if (model) await app.results.appendChart(model);
  }

  await app.results.appendText(
    'Tobit models a **latent** outcome that is observed only within the censoring limits; coefficients are on that latent scale (the direction and significance read like OLS). Use it when many cases pile up exactly at a floor or ceiling. `Log(scale)` is the log residual SD.',
  );
}

// --- Heckman -----------------------------------------------------------------

export async function heckman(app, { y: yName, outIv: outNames, sel: selName, selIv: selNames, plots }) {
  if (!yName || !outNames || !outNames.length || !selName || !selNames || !selNames.length) {
    await app.results.appendError('Heckman: choose an outcome + its predictors, a selection indicator, and selection predictors.');
    return;
  }
  await app.webr.installPackages(['sampleSelection']);
  const meta = metaMap(await app.data.getVariableMeta());
  const allIv = Array.from(new Set([...outNames, ...selNames]));
  const srcOf = (n) => (outNames.includes(n) ? 'outIv' : 'selIv');
  const mk = allIv.map((n) => `d[[${rStr(n)}]] <- ${srcOf(n)}[[${rStr(n)}]]`).join('\n');
  const selF = `.sel ~ ${selNames.map((n) => term(n, meta)).join(' + ')}`;
  const outF = `.y ~ ${outNames.map((n) => term(n, meta)).join(' + ')}`;
  const nSel = selNames.length + 1;
  const nOut = outNames.length + 1;
  const rCode = `
    suppressMessages(library(sampleSelection))
    d <- data.frame(.y = as.numeric(y), .sel = as.integer(as.numeric(sel) > 0))
    ${mk}
    fit <- heckit(as.formula(${rStr(selF)}), as.formula(${rStr(outF)}), data = d)
    co <- coef(summary(fit))
    list(terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3], p = co[, 4],
         nSel = ${nSel}, nOut = ${nOut}, n = nrow(d))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), t = r.nums('t'), p = r.nums('p');
  const section = (i) => (i < nSel ? 'Selection: ' : i < nSel + nOut ? 'Outcome: ' : '');

  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 't', 'Sig.'],
      rows: terms.map((t2, i) => [`${section(i)}${heckLabel(t2)}`, f(est[i], 4), f(se[i], 4), f(t[i], 2), fmtP(p[i])]),
      rowHeaders: true,
    },
    { caption: `Heckman Selection — outcome: ${labelOf(meta.get(yName), yName)} (N = ${r.num1('n')})` },
  );
  if ([].concat(plots ?? []).includes('coef')) {
    const model = coefficientForest({
      terms: terms.map((t, i) => `${section(i)}${prettyTerm(t)}`),
      est,
      lo: est.map((b, i) => b - 1.96 * se[i]),
      hi: est.map((b, i) => b + 1.96 * se[i]),
      title: 'Coefficients (95% CI)',
      xTitle: 'B',
    });
    if (model) await app.results.appendChart(model);
  }

  await app.results.appendText(
    'The **selection** equation models who is observed; the **outcome** equation is corrected for that selection. A significant **invMillsRatio** (or **ρ** far from 0) means selection bias was present and OLS on the observed cases alone would be biased. ρ is the correlation between the two equations\' errors.',
  );
}

// --- helpers -----------------------------------------------------------------

function withStars(b, p) {
  if (!Number.isFinite(b)) return '—';
  const s = !Number.isFinite(p) ? '' : p < 0.01 ? '**' : p < 0.05 ? '*' : '';
  return `${b.toFixed(3)}${s}`;
}

function tobitTerm(t) {
  if (t === '(Intercept)') return '(Constant)';
  if (/^Log\(scale\)$/.test(t)) return 'Log(scale)';
  return prettyTerm(t);
}

function heckLabel(t) {
  if (t === '(Intercept)') return '(Constant)';
  if (t === 'invMillsRatio') return 'inverse Mills ratio (λ)';
  if (t === 'sigma') return 'σ';
  if (t === 'rho') return 'ρ';
  return prettyTerm(t);
}
