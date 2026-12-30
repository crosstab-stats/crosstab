/**
 * @file plugins/builtin-survival/index.js
 * Built-in plugin: **survival analysis** (time-to-event) — the core toolkit for
 * gerontology, public health, criminology (recidivism), event-history sociology
 * and any "how long until X happens, accounting for cases that haven't yet"
 * question. Right-censoring is handled throughout.
 *
 *  - **Kaplan–Meier & log-rank** — non-parametric survival curves by group, median
 *    survival with 95% CI, the log-rank test of equal survival, and a plotted
 *    survival curve.
 *  - **Cox proportional hazards** — semi-parametric regression of the hazard on
 *    covariates, reported as hazard ratios, with the concordance (C) index, the
 *    likelihood-ratio test, and a `cox.zph` check of the proportional-hazards
 *    assumption.
 *
 * Uses R's `survival` package directly.
 */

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
  id: 'builtin-survival',
  name: 'Survival analysis',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Survival',
  keywords: ['survival', 'kaplan-meier', 'kaplan meier', 'log-rank', 'cox', 'proportional hazards', 'hazard ratio', 'time to event', 'censoring', 'event history'],
  disciplines: ['Sport Performance Analysis', 'Public Health', 'Gerontology', 'Nutrition, Food & Dietetics', 'Sociology'],

  howto:
    'GUI: Survival ▸ Kaplan–Meier & log-rank… or Cox proportional hazards…, then pick a time variable and an event indicator (1 = event, 0 = censored). You get survival curves with median survival, or hazard ratios.\n' +
    'Syntax: run builtin-survival.kaplanMeier {"time": "months", "status": "died", "group": "treatment"}\n' +
    'Syntax: run builtin-survival.cox {"time": "months", "status": "died", "preds": ["age", "treatment"]}\n' +
    '  • time — follow-up time until the event or censoring.\n' +
    '  • status — event indicator (1 = event, 0 = censored).\n' +
    '  • group — optional grouping variable (Kaplan–Meier); preds — covariates (Cox).' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'survival-km',
      title: 'Kaplan–Meier and log-rank',
      category: 'Survival',
      keywords: ['kaplan meier', 'survival', 'log-rank', 'censored', 'time to event', 'median survival', 'curve', 'follow-up'],
      needs: ['builtin-survival'],
      seeAlso: ['survival-cox'],
      questions: [
        'How do I draw a survival curve?',
        'Does the log-rank test say my groups differ?',
        'I have time-to-event data — what now?',
      ],
    },
    {
      id: 'survival-cox',
      title: 'Cox proportional hazards',
      category: 'Survival',
      keywords: ['cox', 'proportional hazards', 'hazard ratio', 'survival', 'covariates', 'censored', 'regression', 'time to event'],
      needs: ['builtin-survival'],
      seeAlso: ['survival-km'],
      questions: [
        'What is the effect of a covariate on the hazard?',
        'How do I run a regression on time-to-event data?',
      ],
    },
  ],
  rPackages: ['survival'],
  menu: [
    {
      howto: 'survival-km',
      label: 'Kaplan–Meier & log-rank…',
      run: 'kaplanMeier',
      order: 10,
      inputs: [
        { name: 'time', kind: 'variables', label: 'Time to event', hint: 'Follow-up time until the event or censoring.', multiple: false, types: ['numeric'], unique: true },
        { name: 'status', kind: 'variables', label: 'Event indicator', hint: 'Marks whether the event happened or the case was censored.', multiple: false, unique: true },
        { name: 'event', kind: 'level', of: 'status', preferLast: true, label: 'Which category means the EVENT happened?', hint: 'Everything else counts as censored. Get this backwards and the curves describe survival from the wrong state — with 1 = died / 2 = alive, pick died.' },
        { name: 'group', kind: 'variables', label: 'Compare groups (optional)', hint: 'Splits cases into groups whose survival curves are compared.', multiple: false, types: ['factor', 'string'], optional: true, unique: true },
      ],
    },
    {
      howto: 'survival-cox',
      label: 'Cox proportional hazards…',
      run: 'cox',
      order: 20,
      inputs: [
        { name: 'time', kind: 'variables', label: 'Time to event', hint: 'Follow-up time until the event or censoring.', multiple: false, types: ['numeric'], unique: true },
        { name: 'status', kind: 'variables', label: 'Event indicator', hint: 'Marks whether the event happened or the case was censored.', multiple: false, unique: true },
        { name: 'event', kind: 'level', of: 'status', preferLast: true, label: 'Which category means the EVENT happened?', hint: 'Everything else counts as censored. Hazard ratios are ratios of the hazard of THIS outcome.' },
        { name: 'preds', kind: 'variables', label: 'Predictors', hint: 'The variables you think speed up or slow down the event.', multiple: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Hazard-ratio plot (log axis)' },
          ],
          default: [],
        },
      ],
    },
  ],
};

// --- Kaplan–Meier & log-rank -------------------------------------------------

export async function kaplanMeier(app, { time: timeName, status: statusName, event, group: groupName }) {
  if (!timeName || !statusName) {
    await app.results.appendError('Kaplan–Meier: choose a time variable and an event indicator.');
    return;
  }
  // NULL for a script recorded before the picker: R keeps the old rule (0/1 → 1, else
  // the higher code), so old logs replay to the same curves — now with the level named.
  const eventWant = event != null && event !== '' ? JSON.stringify(String(event)) : 'NULL';
  await app.webr.installPackages(['survival']);
  const meta = metaMap(await app.data.getVariableMeta());
  const hasGroup = !!groupName;
  const rhs = hasGroup ? 'grp' : '1';
  // Ask R for the CURVE, not a picture of the curve. `survfit` already holds every
  // number the figure needs (time, surv, lower, upper, n.censor); rendering it to an
  // svglite device threw that away and handed back pixels, which is why the plot had
  // no palette, no legend placement and no re-editability. The strata are returned as
  // one flat set of vectors plus an index, because that is what crosses the WebR
  // boundary cleanly — a list-of-lists does not survive the flattening.
  const rCode = `
    suppressMessages(library(survival))
    ${STATUS01_R}
    .time <- as.numeric(time); .st <- status01(status, ${eventWant})
    ${hasGroup ? 'grp <- factor(group)' : ''}
    d <- data.frame(.time = .time, .st = .st${hasGroup ? ', grp = grp' : ''})
    d <- d[stats::complete.cases(d) & d$.time >= 0, , drop = FALSE]
    sf <- survfit(Surv(.time, .st) ~ ${rhs}, data = d)
    tb <- summary(sf)$table
    if (is.null(dim(tb))) tb <- t(as.matrix(tb))
    rn <- rownames(tb); if (is.null(rn)) rn <- "Overall"
    stratum <- if (is.null(sf$strata)) rep(1L, length(sf$time)) else rep(seq_along(sf$strata), sf$strata)
    stratumNames <- if (is.null(sf$strata)) "Overall" else sub("^[^=]*=", "", names(sf$strata))
    lo <- if (is.null(sf$lower)) rep(NA_real_, length(sf$time)) else sf$lower
    hi <- if (is.null(sf$upper)) rep(NA_real_, length(sf$time)) else sf$upper
    lr <- NULL
    if (${hasGroup ? 'TRUE' : 'FALSE'} && nlevels(d$grp) > 1) {
      sd <- survdiff(Surv(.time, .st) ~ grp, data = d)
      lr <- list(chi = sd$chisq, df = length(sd$n) - 1, p = pchisq(sd$chisq, length(sd$n) - 1, lower.tail = FALSE))
    }
    list(groups = sub("^[^=]*=", "", rn), n = tb[, "records"], events = tb[, "events"],
         median = tb[, "median"], lcl = tb[, "0.95LCL"], ucl = tb[, "0.95UCL"],
         lrChi = if (is.null(lr)) NA_real_ else lr$chi, lrDf = if (is.null(lr)) NA_real_ else lr$df,
         lrP = if (is.null(lr)) NA_real_ else lr$p,
         eventLevel = attr(.st, "event"),
         curveT = sf$time, curveS = sf$surv, curveLo = lo, curveHi = hi,
         curveCens = sf$n.censor, curveStratum = stratum, curveNames = stratumNames)`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const groups = r.strs('groups'), nn = r.nums('n'), ev = r.nums('events'), med = r.nums('median'), lcl = r.nums('lcl'), ucl = r.nums('ucl');

  await app.results.appendTable(
    {
      columns: [hasGroup ? labelOf(meta.get(groupName), groupName) : '', 'N', 'Events', 'Median survival', '95% CI'],
      rows: groups.map((g, i) => [hasGroup ? lvl(meta.get(groupName), g) : 'Overall', String(nn[i]), String(ev[i]), f(med[i], 3), ci(lcl[i], ucl[i])]),
      rowHeaders: true,
    },
    {
      caption: `Kaplan–Meier — time: ${labelOf(meta.get(timeName), timeName)}, `
        + `event = ${lvl(meta.get(statusName), r.str1('eventLevel'))} `
        + `(${labelOf(meta.get(statusName), statusName)}); everything else is censored`,
    },
  );
  const curves = kmCurves(r, hasGroup ? (g) => lvl(meta.get(groupName), g) : () => 'Overall');
  if (curves.length) {
    await app.results.appendChart({
      kind: 'steps',
      title: 'Kaplan–Meier survival',
      markLabel: 'Censoring marks',
      axes: { x: { title: labelOf(meta.get(timeName), timeName) }, y: { title: 'Survival probability' } },
      series: curves,
      view: { yAxisMin: 0, yAxisMax: 1 },
    });
  }

  if (Number.isFinite(r.num1('lrChi'))) {
    await app.results.appendTable(
      { columns: ['', 'Chi-Square', 'df', 'Sig.'], rows: [['Log-rank (Mantel–Cox)', f(r.num1('lrChi'), 3), f(r.num1('lrDf'), 0), fmtP(r.num1('lrP'))]], rowHeaders: true },
      { caption: 'Test of Equality of Survival Distributions' },
    );
    await app.results.appendText(
      'The **log-rank** test compares the whole survival curves across groups (H₀: identical survival). The plotted curves show *when* groups diverge; median survival is the time by which half the cases have had the event. "+" marks are censored cases.',
    );
  }
}

// --- Cox proportional hazards ------------------------------------------------

export async function cox(app, { time: timeName, status: statusName, event, preds: predNames, plots }) {
  if (!timeName || !statusName || !predNames || !predNames.length) {
    await app.results.appendError('Cox regression: choose a time variable, an event indicator, and at least one predictor.');
    return;
  }
  await app.webr.installPackages(['survival']);
  const meta = metaMap(await app.data.getVariableMeta());
  // Declared HERE as well as in kaplanMeier, which is where it only used to exist: the
  // template below interpolates it, so every Cox run threw `eventWant is not defined`
  // while building its R string — before the fit, before the data, before anything a
  // user could see a reason for. Found by running the function in a test (#chart work),
  // the same way the ANOVA's missing valueLabel was.
  const eventWant = event != null && event !== '' ? JSON.stringify(String(event)) : 'NULL';
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `Surv(.time, .st) ~ ${predNames.map(term).join(' + ')}`;
  const rCode = `
    suppressMessages(library(survival))
    ${STATUS01_R}
    .time <- as.numeric(time); .st <- status01(status, ${eventWant})
    d <- data.frame(.time = .time, .st = .st)
    d <- cbind(d, preds)
    d <- d[stats::complete.cases(d) & d$.time >= 0, , drop = FALSE]
    fit <- coxph(as.formula(${rStr(formula)}), data = d)
    s <- summary(fit); co <- s$coefficients; ci_ <- s$conf.int
    zph <- tryCatch(cox.zph(fit), error = function(e) NULL)
    zt <- if (is.null(zph)) NULL else zph$table
    list(terms = rownames(co), coef = co[, "coef"], hr = co[, "exp(coef)"], se = co[, "se(coef)"],
         z = co[, "z"], p = co[, "Pr(>|z|)"], lo = ci_[, "lower .95"], hi = ci_[, "upper .95"],
         n = s$n, nevent = s$nevent, concordance = unname(s$concordance["C"]),
         lrTest = unname(s$logtest["test"]), lrDf = unname(s$logtest["df"]), lrP = unname(s$logtest["pvalue"]),
         zphTerms = if (is.null(zt)) character(0) else rownames(zt),
         eventLevel = attr(.st, "event"),
         zphChi = if (is.null(zt)) numeric(0) else zt[, "chisq"], zphP = if (is.null(zt)) numeric(0) else zt[, "p"])`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), coef = r.nums('coef'), hr = r.nums('hr'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p'), lo = r.nums('lo'), hi = r.nums('hi');

  await app.results.appendTable(
    {
      columns: ['', 'B (log-HR)', 'SE', 'z', 'Sig.', 'Hazard ratio', '95% CI (HR)'],
      rows: terms.map((t, i) => [prettyTerm(t), f(coef[i], 3), f(se[i], 3), f(z[i], 2), fmtP(p[i]), f(hr[i], 3), ci(lo[i], hi[i])]),
      rowHeaders: true,
    },
    {
      caption: `Cox Proportional Hazards — time: ${labelOf(meta.get(timeName), timeName)}, `
        + `event = ${lvl(meta.get(statusName), r.str1('eventLevel'))} `
        + `(N = ${r.num1('n')}, events = ${r.num1('nevent')})`,
    },
  );
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Concordance (C)', f(r.num1('concordance'), 3)],
        ['Likelihood-ratio test χ² (df)', `${f(r.num1('lrTest'), 2)} (${f(r.num1('lrDf'), 0)})`],
        ['p (model)', fmtP(r.num1('lrP'))],
      ],
      rowHeaders: true,
    },
    { caption: 'Model Fit' },
  );

  if ([].concat(plots ?? []).includes('coef')) {
    // Hazard ratios on a log axis against 1 — the figure a Cox model is published with,
    // beside the survival curves the KM run already draws.
    const model = coefficientForest({
      terms: terms.map((t) => prettyTerm(t)),
      est: hr,
      lo,
      hi,
      title: 'Hazard ratios (95% CI)',
      xTitle: 'Hazard ratio',
      valueHeading: 'HR [95% CI]',
      ratio: true,
    });
    if (model) await app.results.appendChart(model);
  }


  const zt = r.strs('zphTerms'), zc = r.nums('zphChi'), zp = r.nums('zphP');
  if (zt.length) {
    await app.results.appendTable(
      {
        columns: ['', 'Chi-Square', 'Sig.'],
        rows: zt.map((t, i) => [t === 'GLOBAL' ? 'GLOBAL' : prettyTerm(t), f(zc[i], 3), fmtP(zp[i])]),
        rowHeaders: true,
      },
      { caption: 'Proportional-Hazards Assumption (cox.zph)' },
    );
    await app.results.appendText(
      'Hazard ratio > 1 means higher hazard (shorter time to event); HR < 1 is protective. **Concordance** is the share of case pairs whose predicted and actual ordering agree (like AUC; .5 = chance). For the **cox.zph** check, a *small* p (especially GLOBAL) flags a violation of proportional hazards — the effect changes over time — so interpret that term cautiously.',
    );
  }
}

// --- helpers -----------------------------------------------------------------

/**
 * R helper: coerce an event indicator to 0/1 against a NAMED event level, and carry that
 * level back on the result so the caller can say which category it treated as the event.
 *
 * Which category means "the event" decides what the curves are curves OF. Before #187
 * this was `u[2]` — the higher code — with nothing printed to say so, which is fine for
 * 0/1 data and exactly wrong for `1 = died, 2 = alive`: the survival curve then described
 * survival from being *alive*, and no part of the output mentioned it. `want` NULL keeps
 * the old rule, so recorded scripts replay to the same numbers; what changes for them is
 * that the caption now names the level.
 */
const STATUS01_R = `status01 <- function(v, want = NULL){
  ch <- as.character(v)
  if (is.logical(v)) ch <- ifelse(v, "TRUE", "FALSE")
  u <- sort(unique(ch[!is.na(ch)]))
  if (length(u) == 1) return(structure(as.integer(ch == u[1]), event = u[1]))
  if (length(u) != 2) stop("event indicator must have two values (e.g. 0 = censored, 1 = event)")
  ev <- if (!is.null(want) && want %in% u) want else if (identical(u, c("0","1"))) "1" else if (is.logical(v)) "TRUE" else u[2]
  structure(as.integer(ch == ev), event = ev) }`;

/**
 * Reshape `survfit`'s flat vectors into one step series per stratum.
 *
 * Two things R's own `plot.survfit` does implicitly and we now must do explicitly:
 *
 *  - **Every curve starts at (0, 1).** `survfit` reports only the times where the
 *    estimate CHANGES, so its first row is the first event. Start the path there and
 *    the curve appears to begin partway down, understating survival across the whole
 *    stretch before the first death.
 *  - **Censoring times are marks, not steps.** A censored case leaves the risk set
 *    without changing the estimate, so it earns a tick on the line and no drop.
 *
 * @param {*} r flattened R result
 * @param {(name:string)=>string} labelFor maps a stratum name to a display label
 */
function kmCurves(r, labelFor) {
  const t = r.nums('curveT');
  const s = r.nums('curveS');
  const lo = r.nums('curveLo');
  const hi = r.nums('curveHi');
  const cens = r.nums('curveCens');
  const strata = r.nums('curveStratum');
  const names = r.strs('curveNames');
  if (!t.length) return [];

  const series = names.map((nm, i) => ({
    key: `k${i}`,
    label: labelFor(nm),
    points: [{ x: 0, y: 1, lo: 1, hi: 1 }],
    marks: [],
  }));
  for (let i = 0; i < t.length; i++) {
    const sv = series[(strata[i] || 1) - 1];
    if (!sv || !Number.isFinite(t[i]) || !Number.isFinite(s[i])) continue;
    sv.points.push({
      x: t[i],
      y: s[i],
      lo: Number.isFinite(lo[i]) ? lo[i] : undefined,
      hi: Number.isFinite(hi[i]) ? hi[i] : undefined,
    });
    if (cens[i] > 0) sv.marks.push({ x: t[i], y: s[i] });
  }
  return series.filter((sv) => sv.points.length > 1);
}

