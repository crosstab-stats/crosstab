/**
 * @file plugins/builtin-mediation/index.js
 * Built-in plugin: **mediation & moderation** — the two "how/when does X affect
 * Y" questions that dominate social and health psychology.
 *
 *  - **Mediation** — does X affect Y *through* a mediator M? A path model
 *    (lavaan) decomposing the total effect into direct (X→Y) and indirect
 *    (X→M→Y) components, with the indirect effect's standard error from the
 *    delta method (optionally bootstrap), plus the proportion mediated.
 *  - **Moderation** — does the X→Y effect *depend on* a moderator W? An OLS model
 *    with an X×W interaction, plus **simple slopes** of X at low / mean / high W
 *    (mean ± 1 SD) to probe the interaction.
 *
 * Mediation uses lavaan directly; the moderation simple-slope estimates and SEs
 * are linear combinations of the OLS coefficients (validated against
 * interactions::sim_slopes).
 */

/** Shared lavaan WebR shim — neutralises the spurious-NA option check. */
const LAVAAN_PRELUDE = `
suppressMessages(library(lavaan))
if (!isTRUE(getOption("ct.lavaan.patched"))) {
  local({ ns <- asNamespace("lavaan"); orig <- get("lav_options_checkinterval", ns)
    suppressWarnings({ unlockBinding("lav_options_checkinterval", ns)
      assign("lav_options_checkinterval", function(...) { r <- tryCatch(orig(...), error = function(e) NA)
        if (length(r) != 1 || is.na(r)) TRUE else r }, ns) }) })
  options(ct.lavaan.patched = TRUE) }`;

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fmtPInline, fixed: f, ci, metaMap, rStr, unpackR: flat, prettyTerm, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-mediation',
  name: 'Mediation & moderation',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Regression',
  keywords: ['mediation', 'moderation', 'indirect effect', 'simple slopes', 'interaction', 'process', 'path analysis', 'lavaan', 'sobel'],
  disciplines: ['Psychology', 'Family & Consumer Sciences', 'Communication'],
  howto:
    'GUI: Regression ▸ Mediation (X → M → Y)… or Moderation (X × W)…, then pick the roles. ' +
    'Mediation decomposes the total effect into direct/indirect; moderation gives the X×W interaction with simple slopes.\n' +
    'Syntax: run builtin-mediation.mediation {"x": "stress", "m": "coping", "y": "wellbeing", "se": "delta"}\n' +
    'Syntax: run builtin-mediation.moderation {"y": "wellbeing", "x": "stress", "w": "support"}\n' +
    '  • mediation: x / m / y — predictor, mediator, outcome; covs — optional controls; se — "delta" (default) | "bootstrap".\n' +
    '  • moderation: y / x / w — outcome, focal predictor, moderator; covs — optional controls.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'mediation-indirect',
      title: 'Mediation (X → M → Y)',
      category: 'Regression',
      keywords: ['mediation', 'indirect', 'direct', 'total effect', 'mediator', 'path', 'bootstrap', 'sobel', 'decompose'],
      needs: ['builtin-mediation'],
      seeAlso: ['mediation-moderation'],
      questions: [
        'Does X affect Y through M?',
        'How do I split a total effect into direct and indirect?',
      ],
    },
    {
      id: 'mediation-moderation',
      title: 'Moderation (X × W)',
      category: 'Regression',
      keywords: ['moderation', 'interaction', 'moderator', 'simple slopes', 'depends on', 'conditional effect'],
      needs: ['builtin-mediation'],
      seeAlso: ['mediation-indirect', 'regression-linear'],
      questions: [
        'Does the effect of X depend on something else?',
        'How do I get simple slopes for an interaction?',
      ],
    },
  ],
  rPackages: ['lavaan'],
  menu: [
    {
      howto: 'mediation-indirect',
      label: 'Mediation (X → M → Y)…',
      run: 'mediation',
      order: 120,
      inputs: [
        { name: 'x', kind: 'variables', label: 'Predictor (X)', hint: 'The cause whose effect you want to trace through the mediator.', multiple: false, types: ['numeric'], unique: true },
        { name: 'm', kind: 'variables', label: 'Mediator (M)', hint: 'The in-between variable you think carries the effect of X.', multiple: false, types: ['numeric'], unique: true },
        { name: 'y', kind: 'variables', label: 'Outcome (Y)', hint: 'The final result that X is thought to influence.', multiple: false, types: ['numeric'], unique: true },
        { name: 'covs', kind: 'variables', label: 'Covariates (numeric, optional)', hint: 'Extra controls to adjust the paths for, if any.', multiple: true, types: ['numeric'], optional: true, unique: true },
        { name: 'se', kind: 'choice', label: 'Indirect-effect inference', hint: 'How to test the indirect effect; bootstrap is more accurate but slower.', default: 'delta', options: [
          { value: 'delta', label: 'Delta method (fast)' },
          { value: 'bootstrap', label: 'Bootstrap (1000 resamples, slower)' },
        ] },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'effects', label: 'Effects with 95% CI' },
            { value: 'diagram', label: 'Path diagram' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'mediation-moderation',
      label: 'Moderation (X × W)…',
      run: 'moderation',
      order: 130,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome (Y)', hint: 'The numeric result you want to explain.', multiple: false, types: ['numeric'], unique: true },
        { name: 'x', kind: 'variables', label: 'Focal predictor (X)', hint: 'The predictor whose effect you think depends on the moderator.', multiple: false, types: ['numeric'], unique: true },
        { name: 'w', kind: 'variables', label: 'Moderator (W)', hint: 'The variable that may strengthen or weaken X\'s effect.', multiple: false, types: ['numeric'], unique: true },
        { name: 'covs', kind: 'variables', label: 'Covariates (optional)', hint: 'Extra controls to adjust for, if any.', multiple: true, optional: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'slopes', label: 'Simple slopes' },
          ],
          default: [],
        },
      ],
    },
  ],
};

// --- Mediation (lavaan) ------------------------------------------------------

export async function mediation(app, { x: xName, m: mName, y: yName, covs: covNames, se, plots }) {
  if (!xName || !mName || !yName) {
    await app.results.appendError('Mediation: choose a predictor (X), a mediator (M), and an outcome (Y).');
    return;
  }
  await app.webr.installPackages(['lavaan']);
  const meta = metaMap(await app.data.getVariableMeta());
  const covs = covNames || [];
  const covTok = covs.map((_, i) => `C${i + 1}`);
  const covMk = covs.map((n, i) => `d$${covTok[i]} <- as.numeric(covs[[${rStr(n)}]])`).join('\n');
  const covPart = covTok.length ? ' + ' + covTok.join(' + ') : '';
  const boot = se === 'bootstrap';
  const model = `M ~ a*X${covPart}\nY ~ b*M + cp*X${covPart}\nindirect := a*b\ntotal := cp + a*b\nprop := (a*b)/(cp + a*b)`;
  const semCall = boot
    ? `sem(${rStr(model)}, data = d, se = "bootstrap", bootstrap = 1000L)`
    : `sem(${rStr(model)}, data = d)`;
  const ciType = boot ? '"perc"' : '"standard"';
  const rCode = `
    ${LAVAAN_PRELUDE}
    d <- data.frame(X = as.numeric(x), M = as.numeric(m), Y = as.numeric(y))
    ${covMk}
    d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- ${semCall}
    pe <- parameterEstimates(fit, boot.ci.type = ${ciType})
    ord <- c("a", "b", "cp", "indirect", "total", "prop")
    pe <- pe[match(ord, pe$label), ]
    list(label = pe$label, est = pe$est, se = pe$se, z = pe$z, p = pe$pvalue,
         lo = pe$ci.lower, hi = pe$ci.upper, n = lavInspect(fit, "nobs"))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const lab = r.strs('label'), est = r.nums('est'), sev = r.nums('se'), z = r.nums('z'), p = r.nums('p'), lo = r.nums('lo'), hi = r.nums('hi');
  const nameMap = {
    a: `a: ${shortLabel(meta, xName)} → ${shortLabel(meta, mName)}`,
    b: `b: ${shortLabel(meta, mName)} → ${shortLabel(meta, yName)}`,
    cp: `c′ (direct): ${shortLabel(meta, xName)} → ${shortLabel(meta, yName)}`,
    indirect: 'Indirect (a × b)',
    total: 'Total effect',
    prop: 'Proportion mediated',
  };

  await app.results.appendTable(
    {
      columns: ['Path', 'Estimate', 'Std. Error', 'z', 'Sig.', '95% CI'],
      rows: lab.map((l, i) => [nameMap[l] || l, f(est[i], 3), f(sev[i], 3), f(z[i], 2), fmtP(p[i]), ci(lo[i], hi[i])]),
      rowHeaders: true,
    },
    { caption: `Mediation — ${shortLabel(meta, xName)} → ${shortLabel(meta, mName)} → ${shortLabel(meta, yName)} (N = ${r.num1('n')}${boot ? ', bootstrap' : ''})` },
  );

  if ([].concat(plots ?? []).includes('diagram')) {
    // The figure a mediation model is published as. The coefficients are in the table
    // above; what the diagram adds is the structure — which path is which — that a
    // column of labels like "a: X -> M" asks the reader to rebuild in their head.
    const byLabel = new Map(lab.map((l, i) => [l, { est: est[i], p: p[i] }]));
    const arm = (key) => {
      const e = byLabel.get(key);
      return e ? `${key} = ${f(e.est, 3)}${Number.isFinite(e.p) && e.p < 0.05 ? '*' : ''}` : key;
    };
    await app.results.appendChart({
      kind: 'path',
      title: `${shortLabel(meta, xName)} → ${shortLabel(meta, mName)} → ${shortLabel(meta, yName)}`,
      layout: 'mediation',
      nodes: [
        { key: 'x', label: shortLabel(meta, xName), role: 'x' },
        { key: 'm', label: shortLabel(meta, mName), role: 'm' },
        { key: 'y', label: shortLabel(meta, yName), role: 'y' },
      ],
      paths: [
        { from: 'x', to: 'm', label: arm('a') },
        { from: 'm', to: 'y', label: arm('b') },
        // The direct effect is dashed: it is what is LEFT of X on Y once M is in the
        // model, and drawing it like the others invites reading it as the total.
        { from: 'x', to: 'y', label: arm('cp').replace(/^cp/, 'c′'), dashed: true },
      ],
    });
    await app.results.appendText(
      '_A star marks a path significant at .05. The dashed arm is the **direct** effect — '
      + 'what is left of X on Y once M is in the model — not the total._',
    );
  }

  if ([].concat(plots ?? []).includes('effects')) {
    // Direct, indirect and total on one axis against zero. The indirect effect is the
    // whole claim of a mediation model and it is the one whose interval is asymmetric
    // when bootstrapped — which a table of three rows makes you notice and a figure
    // makes obvious.
    const model = coefficientForest({
      terms: lab.map((l) => nameMap[l] || l),
      est,
      lo,
      hi,
      title: `Effects (95% CI${boot ? ', bootstrap' : ''})`,
      xTitle: `Effect on ${shortLabel(meta, yName)}`,
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }
  await app.results.appendText(
    `The **indirect effect (a × b)** is the part of X's effect that runs through the mediator; a significant indirect effect is the evidence for mediation. **c′** is the remaining direct effect. ` +
      (boot ? 'Bootstrap percentile CIs are used (recommended — the indirect effect is not normally distributed).' : 'Standard errors are delta-method (Sobel-type); for the indirect effect, **bootstrap** CIs are generally preferred — re-run with that option if needed.'),
  );
}

// --- Moderation (OLS + simple slopes) ---------------------------------------

export async function moderation(app, { y: yName, x: xName, w: wName, covs: covNames, plots }) {
  if (!yName || !xName || !wName) {
    await app.results.appendError('Moderation: choose an outcome (Y), a focal predictor (X), and a moderator (W).');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const covs = covNames || [];
  const covTok = covs.map((_, i) => `C${i + 1}`);
  const covMk = covs.map((n, i) => {
    const fac = meta.get(n)?.categorical;
    return `d$${covTok[i]} <- ${fac ? `factor(covs[[${rStr(n)}]])` : `as.numeric(covs[[${rStr(n)}]])`}`;
  }).join('\n');
  const covPart = covTok.length ? ' + ' + covTok.join(' + ') : '';
  const rCode = `
    d <- data.frame(Y = as.numeric(y), X = as.numeric(x), W = as.numeric(w))
    ${covMk}
    d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- lm(as.formula(paste0("Y ~ X*W", ${rStr(covPart)})), data = d)
    s <- summary(fit); co <- s$coefficients; b <- coef(fit); V <- vcov(fit)
    wm <- mean(d$W); wsd <- sd(d$W); lv <- c(wm - wsd, wm, wm + wsd)
    bX <- b[["X"]]; bXW <- b[["X:W"]]
    vXX <- V["X", "X"]; vII <- V["X:W", "X:W"]; vXI <- V["X", "X:W"]
    slope <- bX + bXW * lv; sse <- sqrt(vXX + lv^2 * vII + 2 * lv * vXI)
    df <- df.residual(fit); tt <- slope / sse; pp <- 2 * pt(-abs(tt), df)
    list(terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3], p = co[, 4],
         levels = lv, wlabels = c("Low (−1 SD)", "Mean", "High (+1 SD)"),
         slope = slope, sslope = sse, st = tt, sp = pp, df = df, n = nrow(d))`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const terms = r.strs('terms'), est = r.nums('est'), sev = r.nums('se'), tv = r.nums('t'), p = r.nums('p');

  await app.results.appendTable(
    {
      columns: ['', 'B', 'Std. Error', 't', 'Sig.'],
      rows: terms.map((t, i) => [modTerm(t, meta, xName, wName), f(est[i], 3), f(sev[i], 3), f(tv[i], 2), fmtP(p[i])]),
      rowHeaders: true,
    },
    { caption: `Moderation — ${shortLabel(meta, yName)} regressed on ${shortLabel(meta, xName)} × ${shortLabel(meta, wName)} (N = ${r.num1('n')})` },
  );

  const wl = r.strs('wlabels'), lv = r.nums('levels'), sl = r.nums('slope'), sse = r.nums('sslope'), st = r.nums('st'), sp = r.nums('sp');
  await app.results.appendTable(
    {
      columns: [`Moderator (${shortLabel(meta, wName)})`, 'Value', `Slope of ${shortLabel(meta, xName)}`, 'Std. Error', 't', 'Sig.'],
      rows: wl.map((w, i) => [w, f(lv[i], 3), f(sl[i], 3), f(sse[i], 3), f(st[i], 2), fmtP(sp[i])]),
      rowHeaders: true,
    },
    { caption: 'Simple Slopes of X at Levels of W' },
  );

  if ([].concat(plots ?? []).includes('slopes')) {
    // The figure moderation is reported with: X's effect at low, average and high W,
    // each with its own interval. A slope whose interval clears zero at high W and not
    // at low W IS the moderation, stated in the units people asked about.
    const model = coefficientForest({
      terms: wl,
      est: sl,
      lo: sl.map((v, i) => v - 1.96 * sse[i]),
      hi: sl.map((v, i) => v + 1.96 * sse[i]),
      title: `Effect of ${shortLabel(meta, xName)} at levels of ${shortLabel(meta, wName)}`,
      xTitle: `Slope of ${shortLabel(meta, xName)} on ${shortLabel(meta, yName)}`,
      valueHeading: 'Simple slope [95% CI]',
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }
  const interP = (() => { const idx = terms.indexOf('X:W'); return idx >= 0 ? p[idx] : NaN; })();
  await app.results.appendText(
    `The **X × W interaction** ${Number.isFinite(interP) ? `(${fmtPInline(interP)}) ` : ''}is the moderation effect: a significant interaction means X's effect on Y changes with W. The simple slopes show X's effect at low, average, and high W (mean ± 1 SD) — read them to describe *how* the effect changes.`,
  );
}

// --- helpers -----------------------------------------------------------------

function shortLabel(meta, name) {
  return meta.get(name)?.label || name;
}

function modTerm(term, meta, xName, wName) {
  const map = {
    '(Intercept)': '(Constant)',
    X: shortLabel(meta, xName),
    W: shortLabel(meta, wName),
    'X:W': `${shortLabel(meta, xName)} × ${shortLabel(meta, wName)}`,
  };
  return map[term] || prettyTerm(term);
}
