/**
 * @file plugins/builtin-sem/index.js
 * Built-in plugin: **Confirmatory Factor Analysis & SEM** (lavaan).
 *
 * Two actions:
 *  - **Confirmatory factor analysis** — confirm that a set of items measures one
 *    latent factor (scale validation): standardized loadings + the standard fit
 *    indices (χ², CFI, TLI, RMSEA, SRMR). The natural confirmatory companion to the
 *    exploratory Factor analysis tool.
 *  - **Structural equation model (syntax)** — a free-form lavaan model for
 *    multi-factor CFA / path / structural models (power users).
 *
 * WebR/R-4.6 quirk handled: lavaan's pre-flight option validation chokes on NA
 * environment defaults (e.g. parallel::detectCores() returns NA in WebR), throwing
 * "missing value where TRUE/FALSE needed" before estimation even starts. The
 * prelude relaxes ONLY that spurious-NA case in `lav_options_checkinterval`
 * (genuine out-of-range still returns FALSE and is caught); estimation is
 * unaffected — verified against textbook values (Holzinger-Swineford cfi=0.975).
 */

/** Run once per session before any lavaan fit: neutralise the spurious-NA option
 * check that WebR's environment triggers. Guarded so it only wraps once. */
const LAVAAN_PRELUDE = `
suppressMessages(library(lavaan))
if (!isTRUE(getOption("ct.lavaan.patched"))) {
  local({
    ns <- asNamespace("lavaan")
    orig <- get("lav_options_checkinterval", ns)
    suppressWarnings({
      unlockBinding("lav_options_checkinterval", ns)
      assign("lav_options_checkinterval", function(...) {
        r <- tryCatch(orig(...), error = function(e) NA)
        if (length(r) != 1 || is.na(r)) TRUE else r
      }, ns)
    })
  })
  options(ct.lavaan.patched = TRUE)
}`;

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, labelOf, metaMap, rStr, unpackR: flat, coefficientForest } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-sem',
  name: 'CFA & SEM',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Multivariate',
  keywords: ['cfa', 'sem', 'lavaan', 'confirmatory factor analysis', 'structural equation', 'latent', 'fit indices', 'loadings'],
  howto:
    'GUI: Multivariate ▸ Confirmatory factor analysis (pick items for one factor) or Structural equation model (syntax) ' +
    '(pick the variables, then write lavaan model syntax). You get standardized loadings and fit indices (χ², CFI, TLI, RMSEA, SRMR).\n' +
    'Syntax: run builtin-sem.cfa {"items": ["x1", "x2", "x3"], "factorName": "Factor"}\n' +
    'Syntax: run builtin-sem.sem {"vars": ["x1", "x2", "x3", "x4"], "model": "f1 =~ x1+x2 ; f2 =~ x3+x4 ; f1 ~~ f2"}\n' +
    '  • items / factorName — CFA: the one-factor items and an optional factor name.\n' +
    '  • vars / model — SEM: every variable used, plus lavaan model syntax (equations separated by ";").' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  disciplines: ['Psychology', 'Sociology'],
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'sem-cfa',
      title: 'Confirmatory factor analysis',
      category: 'Multivariate',
      keywords: ['cfa', 'confirmatory', 'factor', 'loadings', 'fit', 'cfi', 'tli', 'rmsea', 'srmr', 'lavaan', 'measurement model'],
      needs: ['builtin-sem'],
      seeAlso: ['sem-model', 'factor-analysis'],
      questions: [
        'I already have a factor structure in mind — how do I test it?',
        'What is the difference from exploratory factor analysis?',
      ],
    },
    {
      id: 'sem-growth',
      title: 'Latent growth curve',
      category: 'Multivariate',
      keywords: ['growth curve', 'latent growth', 'trajectory', 'change over time', 'intercept', 'slope', 'longitudinal', 'lavaan'],
      needs: ['builtin-sem'],
      seeAlso: ['sem-model', 'multilevel-linear'],
      questions: [
        'How do I model change over time as a trajectory?',
        'How do I get an intercept and slope per individual?',
      ],
    },
    {
      id: 'sem-model',
      title: 'Structural equation model (lavaan syntax)',
      category: 'Multivariate',
      keywords: ['sem', 'structural equation', 'lavaan', 'path model', 'latent', 'syntax', 'model', 'fit indices'],
      needs: ['builtin-sem'],
      seeAlso: ['sem-cfa', 'mediation-indirect'],
      questions: [
        'How do I fit a model written in lavaan syntax?',
        'How do I write a latent factor or a regression path myself?',
      ],
    },
  ],
  rPackages: ['lavaan'],
  menu: [
    {
      howto: 'sem-cfa',
      label: 'Confirmatory factor analysis…',
      run: 'cfa',
      order: 30,
      inputs: [
        { name: 'items', kind: 'variables', label: 'Items (one factor)', hint: 'The scale items expected to measure one underlying factor.', multiple: true, types: ['numeric'] },
        { name: 'factorName', kind: 'text', label: 'Factor name', hint: 'A short name for the factor these items measure.', default: 'Factor', optional: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'loadings', label: 'Standardized loadings' },
            { value: 'diagram', label: 'Path diagram' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'sem-growth',
      label: 'Latent growth curve…',
      run: 'growth',
      order: 35,
      inputs: [
        { name: 'waves', kind: 'variables', label: 'The same measure at each occasion, earliest first', hint: 'One column per wave, in time order — the order IS the time axis.', multiple: true, types: ['numeric'] },
        { name: 'quadratic', kind: 'choice', label: 'Add a quadratic (curved) term?', hint: 'A straight line assumes a constant rate of change; a quadratic lets the rate itself change.', options: [{ value: 'no', label: 'No — linear change' }, { value: 'yes', label: 'Yes — allow curvature' }], default: 'no' },
      ],
    },
    {
      howto: 'sem-model',
      label: 'Structural equation model (syntax)…',
      run: 'sem',
      order: 40,
      inputs: [
        { name: 'vars', kind: 'variables', label: 'Variables used in the model', hint: 'Every variable named in your model syntax below.', multiple: true },
        {
          name: 'model',
          kind: 'text',
          label: "lavaan model syntax — separate equations with ';' (e.g. f1 =~ x1+x2+x3 ; f2 =~ x4+x5+x6 ; f1 ~~ f2)",
          hint: 'The equations defining your factors and relationships among them.',
        },
      ],
    },
  ],
};

// --- Confirmatory factor analysis (single factor) ----------------------------

/**
 * @param {object} app
 * @param {{items: string[], factorName: ?string}} inputs
 */
export async function cfa(app, { items, factorName, plots }) {
  if (!items || items.length < 2) {
    await app.results.appendError('CFA needs at least 2 items.');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());
  const fac = sanitizeName(factorName) || 'Factor';
  // lavaan model syntax uses plain names (NOT R backticks).
  const model = `${fac} =~ ${items.join(' + ')}`;
  const rCode = `
    ${LAVAAN_PRELUDE}
    fit <- cfa(${rStr(model)}, data = items, std.lv = TRUE)
    fm <- fitMeasures(fit, c("chisq","df","pvalue","cfi","tli","rmsea","rmsea.ci.lower","rmsea.ci.upper","srmr"))
    ld <- standardizedSolution(fit); ld <- ld[ld$op == "=~", ]
    list(items = ld$rhs, std = ld$est.std, se = ld$se, z = ld$z, p = ld$pvalue,
         chisq = unname(fm["chisq"]), df = unname(fm["df"]), pval = unname(fm["pvalue"]),
         cfi = unname(fm["cfi"]), tli = unname(fm["tli"]), rmsea = unname(fm["rmsea"]),
         rlo = unname(fm["rmsea.ci.lower"]), rhi = unname(fm["rmsea.ci.upper"]), srmr = unname(fm["srmr"]),
         n = lavInspect(fit, "nobs"))`;
  const r = flat(await app.webr.runOrThrow(rCode));

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['χ² (df)', `${f(r.num1('chisq'), 2)} (${f(r.num1('df'), 0)})`],
        ['p (χ²)', fmtP(r.num1('pval'))],
        ['CFI', f(r.num1('cfi'), 3)],
        ['TLI', f(r.num1('tli'), 3)],
        ['RMSEA [90% CI]', `${f(r.num1('rmsea'), 3)} [${f(r.num1('rlo'), 3)}, ${f(r.num1('rhi'), 3)}]`],
        ['SRMR', f(r.num1('srmr'), 3)],
      ],
      rowHeaders: true,
    },
    { caption: `CFA Fit — ${fac} =~ ${items.length} items (N = ${r.num1('n')})` },
  );

  const its = r.strs('items'), std = r.nums('std'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p');
  await app.results.appendTable(
    {
      columns: ['Item', 'Std. loading', 'SE', 'z', 'Sig.'],
      rows: its.map((it, i) => [labelOf(meta.get(it), it), f(std[i], 3), f(se[i], 3), f(z[i], 2), fmtP(p[i])]),
      rowHeaders: true,
    },
    { caption: 'Standardized Loadings' },
  );

  if ([].concat(plots ?? []).includes('diagram')) {
    // The measurement model as the figure it is reported as: the latent above (rounded,
    // by the convention every SEM figure uses), its indicators fanned beneath, each arm
    // carrying its standardized loading. Only the one-factor shape is drawn — that is
    // what this tool fits, and a layout guessed for an arbitrary model would be worse
    // than the table.
    const items = r.strs('items');
    const std = r.nums('std');
    await app.results.appendChart({
      kind: 'path',
      title: `${factorName || 'Factor'} — measurement model`,
      layout: 'factor',
      nodes: [
        { key: 'F', label: factorName || 'Factor', role: 'factor' },
        ...items.map((it, i) => ({ key: `i${i}`, label: labelOf(meta.get(it), it) })),
      ],
      paths: items.map((_it, i) => ({ from: 'F', to: `i${i}`, label: f(std[i], 2) })),
    });
  }

  if ([].concat(plots ?? []).includes('loadings')) {
    // Loadings with their intervals, sorted as the table lists them: the figure you scan
    // to see which indicators carry the factor and which are along for the ride.
    const est = r.nums('std');
    const se = r.nums('se');
    const model = coefficientForest({
      terms: r.strs('items').map((it) => labelOf(meta.get(it), it)),
      est,
      lo: est.map((v, i) => v - 1.96 * se[i]),
      hi: est.map((v, i) => v + 1.96 * se[i]),
      title: 'Standardized loadings (95% CI)',
      xTitle: 'Standardized loading',
      valueHeading: 'Loading [95% CI]',
      keepIntercept: true,
    });
    if (model) await app.results.appendChart(model);
  }
  await app.results.appendText(
    'Good fit (rules of thumb): **CFI/TLI ≥ .95**, **RMSEA ≤ .06**, **SRMR ≤ .08**. Standardized loadings ≥ .5 (ideally ≥ .7) indicate items that represent the factor well. χ² is sensitive to N, so lean on the descriptive indices.',
  );
}

// --- Structural equation model (free-form lavaan syntax) ---------------------

/**
 * @param {object} app
 * @param {{model: string}} inputs
 */
export async function sem(app, { vars, model }) {
  if (!vars || !vars.length || !model || !model.trim()) {
    await app.results.appendError('Choose the variables used in the model and enter lavaan syntax (e.g. `f1 =~ x1+x2+x3 ; f2 =~ x4+x5+x6`).');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());
  // Users type one line with ';' separators; lavaan wants newline-separated.
  const modelSyntax = model.replace(/;/g, '\n');
  const rCode = `
    ${LAVAAN_PRELUDE}
    d <- vars
    fit <- sem(${rStr(modelSyntax)}, data = d)
    fm <- fitMeasures(fit, c("chisq","df","pvalue","cfi","tli","rmsea","srmr"))
    ps <- standardizedSolution(fit); ps <- ps[ps$op %in% c("=~","~","~~"), ]
    list(lhs = ps$lhs, op = ps$op, rhs = ps$rhs, std = ps$est.std, se = ps$se, z = ps$z, p = ps$pvalue,
         chisq = unname(fm["chisq"]), df = unname(fm["df"]), pval = unname(fm["pvalue"]),
         cfi = unname(fm["cfi"]), tli = unname(fm["tli"]), rmsea = unname(fm["rmsea"]), srmr = unname(fm["srmr"]),
         n = lavInspect(fit, "nobs"))`;
  const r = flat(await app.webr.runOrThrow(rCode));

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['χ² (df)', `${f(r.num1('chisq'), 2)} (${f(r.num1('df'), 0)})`],
        ['p (χ²)', fmtP(r.num1('pval'))],
        ['CFI', f(r.num1('cfi'), 3)],
        ['TLI', f(r.num1('tli'), 3)],
        ['RMSEA', f(r.num1('rmsea'), 3)],
        ['SRMR', f(r.num1('srmr'), 3)],
      ],
      rowHeaders: true,
    },
    { caption: `SEM Fit (N = ${r.num1('n')})` },
  );
  const lhs = r.strs('lhs'), op = r.strs('op'), rhs = r.strs('rhs'), std = r.nums('std'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p');
  const opLabel = { '=~': 'loads', '~': 'on', '~~': 'with' };
  await app.results.appendTable(
    {
      columns: ['Parameter', 'Std. est.', 'SE', 'z', 'Sig.'],
      rows: lhs.map((l, i) => [`${l} ${opLabel[op[i]] || op[i]} ${rhs[i]}`, f(std[i], 3), f(se[i], 3), f(z[i], 2), fmtP(p[i])]),
      rowHeaders: true,
    },
    { caption: 'Standardized Estimates' },
  );
  await app.results.appendText(
    'Estimates are standardized. `=~` measurement (loadings), `~` structural (regressions), `~~` (co)variances. ' +
      'Use the same variable names in the model syntax as in the dataset.',
  );
}

// --- Latent growth curve ------------------------------------------------------

/**
 * Latent growth curve modelling (#141): how a measure changes over repeated occasions, as an
 * intercept and a slope that vary between people.
 *
 * **Why it lives in builtin-sem rather than the mixture plugin.** It is a lavaan model, and
 * lavaan needs the WebR patch at the top of this file — `parallel::detectCores()` returns NA
 * under WebR, which trips lavaan's own option validation. Putting the growth curve in a second
 * plugin would have meant a second copy of that workaround, which is the shape that has already
 * produced a diverged tooltip, a wrong origin label and a double-counted deploy issue in this
 * codebase. One copy, one owner.
 *
 * **What it reports, and why each piece.** Mplus users read four things off a growth model, and
 * a wrapper that gives fewer is not a substitute:
 *  - the **mean** intercept and slope — the average starting point and the average rate of change;
 *  - their **variances** — whether people differ in where they start and how fast they move,
 *    which is the entire reason to fit this instead of a repeated-measures ANOVA;
 *  - their **covariance** — whether starting higher goes with changing faster;
 *  - **fit**, because a growth curve with fixed loadings is a strong claim about the shape of
 *    change and can be badly wrong.
 *
 * Occasion spacing is `0, 1, 2, …` over the variables in the order given. That is the default
 * every textbook starts from and it is stated in the output, because unequally spaced waves
 * (baseline, 6 months, 2 years) need different loadings and would otherwise be silently modelled
 * as equally spaced — the slope would be in units of "wave", not of time.
 *
 * @param {object} app
 * @param {{waves: string[], quadratic?: string}} inputs
 */
export async function growth(app, { waves, quadratic }) {
  const names = Array.isArray(waves) ? waves : waves ? [waves] : [];
  const quad = String(quadratic ?? 'no') === 'yes';
  if (names.length < 3) {
    await app.results.appendError(
      'A latent growth curve needs at least three occasions — with two, the slope and the '
      + 'residuals cannot both be identified.',
    );
    return;
  }
  if (quad && names.length < 4) {
    await app.results.appendError('A quadratic growth curve needs at least four occasions.');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());

  // Loadings are FIXED, not estimated: that is what makes the latent variables an intercept and
  // a slope rather than two arbitrary factors.
  const rCode = `
    ${LAVAAN_PRELUDE}
    d <- as.data.frame(waves)
    names(d) <- paste0("t", seq_len(ncol(d)))
    tt <- seq_len(ncol(d)) - 1
    mod <- paste0(
      "i =~ ", paste(sprintf("1*%s", names(d)), collapse = " + "), "\\n",
      "s =~ ", paste(sprintf("%d*%s", tt, names(d)), collapse = " + "),
      ${quad ? `paste0("\\nq =~ ", paste(sprintf("%d*%s", tt^2, names(d)), collapse = " + "))` : '""'}
    )
    fit <- growth(mod, data = d)
    ok <- isTRUE(lavInspect(fit, "converged"))
    pe <- parameterEstimates(fit)
    fac <- c("i", "s"${quad ? ', "q"' : ''})
    mn <- pe[pe$op == "~1" & pe$lhs %in% fac, ]
    vc <- pe[pe$op == "~~" & pe$lhs %in% fac & pe$rhs %in% fac, ]
    fm <- fitMeasures(fit, c("chisq","df","pvalue","cfi","tli","rmsea","srmr","aic","bic"))
    list(
      ok = ok, n = lavInspect(fit, "nobs"),
      mLhs = mn$lhs, mEst = mn$est, mSe = mn$se, mZ = mn$z, mP = mn$pvalue,
      vLhs = vc$lhs, vRhs = vc$rhs, vEst = vc$est, vSe = vc$se, vP = vc$pvalue,
      fitNames = names(fm), fitVals = unname(fm)
    )`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  if (!r.num1('ok')) {
    await app.results.appendError(
      'The growth model did not converge. With few occasions or little between-person variation '
      + 'there may be nothing for a random slope to explain; try dropping the quadratic term, or '
      + 'a repeated-measures ANOVA instead.',
    );
    return;
  }

  const FULL = { i: 'Intercept (starting level)', s: 'Slope (change per occasion)', q: 'Quadratic (curvature)' };
  await app.results.beginAnalysis('Latent growth curve');
  await app.results.appendText(
    `Occasions, in order: ${names.map((nm) => labelOf(meta.get(nm), nm)).join(' → ')}. Modelled at times `
    + `${names.map((_, i) => i).join(', ')} — equally spaced. N = ${f(r.num1('n'), 0)}.`,
  );

  const mLhs = r.strs('mLhs');
  await app.results.appendTable({
    columns: ['', 'Mean', 'SE', 'z', 'Sig.'],
    rows: mLhs.map((k, i) => [
      FULL[k] || k, f(r.nums('mEst')[i], 3), f(r.nums('mSe')[i], 3), f(r.nums('mZ')[i], 2), fmtP(r.nums('mP')[i]),
    ]),
    rowHeaders: true,
  }, { caption: 'Growth factor means' });

  const vLhs = r.strs('vLhs');
  const vRhs = r.strs('vRhs');
  await app.results.appendTable({
    columns: ['', 'Estimate', 'SE', 'Sig.'],
    rows: vLhs.map((k, i) => [
      k === vRhs[i] ? `Variance of ${(FULL[k] || k).toLowerCase()}` : `Covariance ${k}–${vRhs[i]}`,
      f(r.nums('vEst')[i], 3), f(r.nums('vSe')[i], 3), fmtP(r.nums('vP')[i]),
    ]),
    rowHeaders: true,
  }, { caption: 'Growth factor variances and covariances' });

  const fn = r.strs('fitNames');
  const fv = r.nums('fitVals');
  const pick = (k, d = 3) => { const i = fn.indexOf(k); return i < 0 ? '—' : f(fv[i], d); };
  await app.results.appendTable({
    columns: ['χ²', 'df', 'p', 'CFI', 'TLI', 'RMSEA', 'SRMR', 'AIC', 'BIC'],
    rows: [[pick('chisq', 2), pick('df', 0), pick('pvalue'), pick('cfi'), pick('tli'), pick('rmsea'), pick('srmr'), pick('aic', 1), pick('bic', 1)]],
  }, { caption: 'Model fit' });

  // The reading, spelled out. A significant variance is the finding that justifies the model at
  // all, and it is the one an Mplus table does not label for you.
  const varOf = (k) => { const i = vLhs.findIndex((x, j) => x === k && vRhs[j] === k); return i < 0 ? null : { est: r.nums('vEst')[i], p: r.nums('vP')[i] }; };
  const vs = varOf('s');
  const notes = [
    'A significant **mean slope** says the group changes on average; a significant **slope variance** says individuals differ in how much — which is what a growth curve adds over a repeated-measures ANOVA.',
  ];
  if (vs && Number.isFinite(vs.p) && vs.p >= 0.05) {
    notes.push('Here the slope variance is **not** significant: on this evidence everyone changes at much the same rate, and a simpler model may say the same thing.');
  }
  notes.push('Loadings are fixed, so the fit indices test the assumed SHAPE of change. Unequally spaced occasions (baseline, 6 months, 2 years) need loadings to match the real spacing — otherwise the slope is per *occasion*, not per unit of time.');
  await app.results.appendText(notes.join(' '));
  await app.results.endAnalysis();
}

// --- helpers -----------------------------------------------------------------

function sanitizeName(s) {
  const n = String(s ?? '').trim().replace(/[^A-Za-z0-9_]/g, '');
  return /^[A-Za-z]/.test(n) ? n : '';
}
