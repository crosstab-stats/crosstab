/**
 * @file plugins/builtin-ordinal/index.js
 * Built-in plugin: **ordinal & multinomial logistic regression** — the two
 * workhorse models for categorical outcomes with more than two categories, and a
 * conspicuous gap next to the existing binary Logistic tool.
 *
 *  - **Ordinal logistic (proportional odds)** — `MASS::polr`. For ordered
 *    outcomes (Likert agreement, education bands, self-rated health). Reports
 *    coefficients as **odds ratios** under the proportional-odds assumption,
 *    plus the category thresholds.
 *  - **Multinomial logistic** — `nnet::multinom`. For unordered outcomes (party
 *    chosen, mode of transport, diagnosis). Reports one set of coefficients per
 *    non-reference category as **relative-risk ratios** (exp B).
 *
 * Both report a likelihood-ratio χ² against the null model and McFadden's
 * pseudo-R².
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
  id: 'builtin-ordinal',
  name: 'Ordinal & multinomial',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Regression',
  keywords: ['ordinal', 'multinomial', 'logistic', 'polr', 'proportional odds', 'multinom', 'likert', 'rrr', 'relative risk ratio', 'categorical outcome'],
  disciplines: ['Social Science', 'Sociology', 'Psychology', 'Political Science'],
  howto:
    'GUI: Regression ▸ Ordinal logistic regression… or Multinomial logistic regression…, then pick the outcome and predictors. ' +
    'Ordinal reports odds ratios (proportional odds) plus thresholds; multinomial reports relative-risk ratios per category.\n' +
    'Syntax: run builtin-ordinal.ordinal {"dv": "satisfaction", "ivs": ["age", "income"]}\n' +
    'Syntax: run builtin-ordinal.multinomial {"dv": "party", "ivs": ["age", "income"]}\n' +
    '  • dv — the categorical outcome (ordered for ordinal, unordered for multinomial).\n' +
    '  • ivs — one or more predictors.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'ordinal-ordinal',
      title: 'Ordinal logistic regression',
      category: 'Regression',
      keywords: ['ordinal', 'proportional odds', 'ordered', 'likert', 'threshold', 'cumulative', 'odds ratio', 'satisfaction'],
      needs: ['builtin-ordinal'],
      seeAlso: ['ordinal-multinomial', 'logistic-binary'],
      questions: [
        'My outcome is a Likert scale — which regression?',
        'How do I model ordered categories?',
      ],
    },
    {
      id: 'ordinal-mixed',
      title: 'Ordinal and multinomial with repeated measures',
      category: 'Regression',
      keywords: ['ordinal mixed', 'multinomial mixed', 'clmm', 'mblogit', 'glmm', 'repeated measures',
        'random intercept', 'clustered', 'proportional odds', 'relative risk ratio'],
      needs: ['builtin-ordinal'],
      seeAlso: ['ordinal-ordinal', 'ordinal-multinomial', 'multilevel-count'],
      questions: [
        'The same people rated more than once — which ordinal model?',
        'What if my rows are not independent?',
      ],
    },
    {
      id: 'ordinal-multinomial',
      title: 'Multinomial logistic regression',
      category: 'Regression',
      keywords: ['multinomial', 'unordered', 'categories', 'relative risk', 'rrr', 'party', 'choice', 'nominal outcome'],
      needs: ['builtin-ordinal'],
      seeAlso: ['ordinal-ordinal', 'logistic-binary'],
      questions: [
        'My outcome has unordered categories — which regression?',
        'Which party, which brand, which diagnosis — what model is that?',
      ],
    },
  ],
  rPackages: ['MASS', 'brant', 'nnet', 'ordinal', 'mclogit'],
  menu: [
    {
      howto: 'ordinal-ordinal',
      label: 'Ordinal logistic regression…',
      run: 'ordinal',
      order: 30,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Ordered outcome', hint: 'The ranked outcome to model, such as a Likert agreement scale.', multiple: false, unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think shift the outcome up or down.', multiple: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Odds-ratio plot (log axis)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'ordinal-multinomial',
      label: 'Multinomial logistic regression…',
      run: 'multinomial',
      order: 35,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Unordered outcome', hint: 'The category outcome with no natural order, like party chosen.', multiple: false, unique: true },
        { name: 'base', kind: 'level', of: 'dv', label: 'Reference category', hint: 'Every other category is compared against this one, so it decides what each relative-risk ratio means. Defaults to the first category.' },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think predict which category cases fall into.', multiple: true, unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the tables. Each one is a live chart you can restyle afterwards.',
          multiple: true,
          optional: true,
          options: [
            { value: 'coef', label: 'Odds-ratio plot (log axis)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'ordinal-mixed',
      label: 'Ordinal mixed model (repeated measures)…',
      run: 'ordinalMixed',
      order: 140,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Ordered outcome', hint: 'The ranked outcome, measured more than once per unit.', multiple: false, unique: true },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think shift the outcome up or down.', multiple: true, unique: true },
        { name: 'group', kind: 'variables', label: 'Grouping variable (random intercept)', hint: 'What was measured repeatedly — player, patient, pupil, club.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [{ value: 'coef', label: 'Odds-ratio plot (log axis)' }],
          default: [],
        },
      ],
    },
    {
      howto: 'ordinal-mixed',
      label: 'Multinomial mixed model (repeated measures)…',
      run: 'multinomialMixed',
      order: 145,
      inputs: [
        { name: 'dv', kind: 'variables', label: 'Unordered outcome', hint: 'The category outcome, measured more than once per unit.', multiple: false, unique: true },
        { name: 'base', kind: 'level', of: 'dv', label: 'Reference category', hint: 'Every other category is compared against this one. Defaults to the first.' },
        { name: 'ivs', kind: 'variables', label: 'Predictors', hint: 'The variables you think predict which category cases fall into.', multiple: true, unique: true },
        { name: 'group', kind: 'variables', label: 'Grouping variable (random intercept)', hint: 'What was measured repeatedly.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
      ],
    },
  ],
};

// --- Ordinal logistic (proportional odds) ------------------------------------

/**
 * @param {object} app
 * @param {{dv: string, ivs: string[]}} inputs
 */
export async function ordinal(app, { dv: dvName, ivs: ivNames, plots }) {
  if (!dvName || !ivNames || !ivNames.length) {
    await app.results.appendError('Ordinal regression: choose an ordered outcome and at least one predictor.');
    return;
  }
  await app.webr.installPackages(['MASS', 'brant']);
  const meta = metaMap(await app.data.getVariableMeta());
  const dvMeta = meta.get(dvName);
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `.y ~ ${ivNames.map(term).join(' + ')}`;
  const rCode = `
    suppressMessages(library(MASS))
    .y <- factor(dv, levels = sort(unique(dv[!is.na(dv)])), ordered = TRUE)
    if (nlevels(.y) < 3) stop("ordinal regression needs at least 3 ordered categories (use binary Logistic for 2)")
    d <- ivs; d[[".y"]] <- .y; d <- d[stats::complete.cases(d), , drop = FALSE]; d <- droplevels(d)
    fit <- polr(as.formula(${rStr(formula)}), data = d, Hess = TRUE)
    fit0 <- polr(.y ~ 1, data = d, Hess = TRUE)
    s <- summary(fit); ct_ <- s$coefficients
    isThr <- grepl("\\\\|", rownames(ct_))
    co <- ct_[!isThr, , drop = FALSE]; thr <- ct_[isThr, , drop = FALSE]
    ll1 <- logLik(fit); ll0 <- logLik(fit0)
    lr <- as.numeric(2 * (ll1 - ll0)); lrdf <- attr(ll1, "df") - attr(ll0, "df")

    # Brant's test of the proportional-odds assumption — the one this model rests on.
    # It fits a binary logit at every cut-point and asks whether the coefficients agree,
    # so it can legitimately fail to compute: a sparse cut-point leaves one of those
    # logits unidentified. Allowed to fail, and reported as unavailable when it does.
    # brant() also prints its own table; capture.output keeps that out of the console.
    .bt <- tryCatch({
      suppressMessages(library(brant))
      invisible(capture.output(.m <- brant(fit)))
      .m
    }, error = function(err) NULL, warning = function(w) NULL)
    brantRows <- if (is.null(.bt)) character(0) else rownames(.bt)
    brantX2 <- if (is.null(.bt)) numeric(0) else unname(.bt[, 1])
    brantDf <- if (is.null(.bt)) numeric(0) else unname(.bt[, 2])
    brantP <- if (is.null(.bt)) numeric(0) else unname(.bt[, 3])

    list(terms = rownames(co), est = co[, 1], se = co[, 2], t = co[, 3],
         thrNames = rownames(thr), thrEst = thr[, 1], thrSe = thr[, 2],
         lr = lr, lrdf = lrdf, lrp = pchisq(lr, lrdf, lower.tail = FALSE),
         brantRows = brantRows, brantX2 = brantX2, brantDf = brantDf, brantP = brantP,
         mcfadden = as.numeric(1 - ll1 / ll0), aic = AIC(fit), n = nrow(d),
         usedLevels = levels(d$.y))`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), t = r.nums('t');
  const p = t.map((v) => 2 * normSf(Math.abs(v)));

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['LR χ² (df)', `${f(r.num1('lr'), 2)} (${f(r.num1('lrdf'), 0)})`],
        ['p (model)', fmtP(r.num1('lrp'))],
        ["McFadden's R²", f(r.num1('mcfadden'), 3)],
        ['AIC', f(r.num1('aic'), 1)],
      ],
      rowHeaders: true,
    },
    { caption: `Ordinal Logistic (Proportional Odds) — outcome: ${labelOf(dvMeta, dvName)} (N = ${r.num1('n')})` },
  );

  await app.results.appendTable(
    {
      columns: ['', 'B (log-odds)', 'Std. Error', 'z', 'Sig.', 'OR (exp B)', '95% CI (OR)'],
      rows: terms.map((tm, i) => [
        prettyTerm(tm), f(est[i], 3), f(se[i], 3), f(t[i], 3), fmtP(p[i]),
        f(Math.exp(est[i]), 3), ci(Math.exp(est[i] - 1.96 * se[i]), Math.exp(est[i] + 1.96 * se[i])),
      ]),
      rowHeaders: true,
    },
    { caption: 'Coefficients' },
  );

  if ([].concat(plots ?? []).includes('coef')) {
    // exp(B) with a log axis: an ordinal model is read as odds ratios, and halving the
    // odds has to look like the mirror of doubling them.
    const model = coefficientForest({
      terms: terms.map((tm) => prettyTerm(tm)),
      est: est.map(Math.exp),
      lo: est.map((b, i) => Math.exp(b - 1.96 * se[i])),
      hi: est.map((b, i) => Math.exp(b + 1.96 * se[i])),
      title: 'Odds ratios (95% CI)',
      xTitle: 'Odds ratio',
      ratio: true,
    });
    if (model) await app.results.appendChart(model);
  }


  const thrNames = r.strs('thrNames'), thrEst = r.nums('thrEst'), thrSe = r.nums('thrSe');
  await app.results.appendTable(
    {
      columns: ['Threshold', 'Estimate', 'Std. Error'],
      rows: thrNames.map((tn, i) => [prettyThreshold(tn, dvMeta), f(thrEst[i], 3), f(thrSe[i], 3)]),
      rowHeaders: true,
    },
    { caption: 'Category Thresholds (cutpoints)' },
  );

  // The order the model actually used. Levels are sorted, which is right for a
  // numerically coded scale (1 = poor, 2 = fair, 3 = good) and ALPHABETICAL for a text
  // one — so "poor"/"fair"/"good" is modelled as fair < good < poor, and every
  // coefficient describes a scale nobody has. It has always behaved this way and it has
  // always been silent; printing the order turns a wrong answer into a visibly wrong one.
  const usedLv = r.strs('usedLevels');
  if (usedLv.length) {
    await app.results.appendText(
      `_Categories were ordered **${usedLv.join(' < ')}**. If that is not your scale, this model is `
      + 'answering a different question — recode the outcome numerically in scale order and run it '
      + 'again. Sorted order is correct for numeric codes and alphabetical for text._',
    );
  }

  // --- Brant: is the assumption this whole model rests on actually true? -----------
  const bRows = r.strs('brantRows');
  if (bRows.length) {
    const bX2 = r.nums('brantX2');
    const bDf = r.nums('brantDf');
    const bP = r.nums('brantP');
    await app.results.appendTable(
      {
        columns: ['', 'Chi-square', 'df', 'Sig.'],
        rows: bRows.map((nm, i) => [
          /omnibus/i.test(nm) ? 'Omnibus (the whole model)' : prettyTerm(nm),
          f(bX2[i], 3),
          f(bDf[i], 0),
          fmtP(bP[i]),
        ]),
        rowHeaders: true,
      },
      { caption: 'Test of the Proportional-Odds Assumption (Brant) — H₀: the assumption holds' },
    );
    const omni = bRows.findIndex((nm) => /omnibus/i.test(nm));
    const failed = omni >= 0 && bP[omni] < 0.05;
    await app.results.appendText(
      failed
        ? '**The Omnibus row rejects proportional odds**, so the single set of coefficients above is '
          + 'not describing every cut-point. Any predictor row that is also significant is one of the '
          + 'offenders. The usual answer is multinomial logistic, which spends more parameters and '
          + 'assumes nothing about the ordering — run it from this same menu and compare.'
        : 'The Omnibus row does **not** reject proportional odds, so reading one set of odds ratios '
          + 'across all cut-points is defensible for this data. That is a failure to reject, not proof: '
          + 'with a small sample the test has little power to detect a violation.',
    );
  } else {
    await app.results.appendText(
      '_Brant’s test of proportional odds could not be computed here — it fits a separate logit at '
      + 'every cut-point, and one of those is unidentified for this data (usually a sparse category). '
      + 'Collapsing adjacent categories often makes it computable._',
    );
  }

  await app.results.appendText(
    'Odds ratios are **proportional**: each predictor has the same effect on the odds of being in a higher category across all cutpoints (the proportional-odds assumption). An OR > 1 means higher values shift the outcome toward higher categories.',
  );
}

// --- Multinomial logistic ----------------------------------------------------

/**
 * @param {object} app
 * @param {{dv: string, ivs: string[]}} inputs
 */
export async function multinomial(app, { dv: dvName, base, ivs: ivNames, plots }) {
  // The reference category the other categories are compared against. NULL keeps the
  // old rule — the first level in sort order — so recorded scripts replay unchanged.
  const baseWant = base != null && base !== '' ? rStr(String(base)) : 'NULL';
  if (!dvName || !ivNames || !ivNames.length) {
    await app.results.appendError('Multinomial regression: choose an outcome and at least one predictor.');
    return;
  }
  await app.webr.installPackages(['nnet']);
  const meta = metaMap(await app.data.getVariableMeta());
  const dvMeta = meta.get(dvName);
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `.y ~ ${ivNames.map(term).join(' + ')}`;
  const rCode = `
    suppressMessages(library(nnet))
    .lv <- sort(unique(as.character(dv[!is.na(dv)])))
    .b <- ${baseWant}
    # relevel by putting the chosen category first: multinom() treats level 1 as the
    # baseline, so this is the whole of "choose the reference".
    if (!is.null(.b) && .b %in% .lv) .lv <- c(.b, .lv[.lv != .b])
    .y <- factor(as.character(dv), levels = .lv)
    if (nlevels(.y) < 3) stop("multinomial needs at least 3 outcome categories (use binary Logistic for 2)")
    d <- ivs; d[[".y"]] <- .y; d <- d[stats::complete.cases(d), , drop = FALSE]; d <- droplevels(d)
    fit <- multinom(as.formula(${rStr(formula)}), data = d, trace = FALSE)
    fit0 <- multinom(.y ~ 1, data = d, trace = FALSE)
    s <- summary(fit)
    B <- s$coefficients; SE <- s$standard.errors
    if (is.null(dim(B))) { B <- t(as.matrix(B)); SE <- t(as.matrix(SE)); rownames(B) <- levels(.y)[2]; rownames(SE) <- levels(.y)[2] }
    ll1 <- logLik(fit); ll0 <- logLik(fit0)
    lr <- as.numeric(2 * (ll1 - ll0)); lrdf <- attr(ll1, "df") - attr(ll0, "df")
    list(reference = levels(.y)[1], classes = rownames(B), coefTerms = colnames(B),
         B = as.numeric(t(B)), SE = as.numeric(t(SE)),
         lr = lr, lrdf = lrdf, lrp = pchisq(lr, lrdf, lower.tail = FALSE),
         mcfadden = as.numeric(1 - ll1 / ll0), aic = AIC(fit), n = nrow(d))`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const reference = r.strs('reference')[0];
  const classes = r.strs('classes'), coefTerms = r.strs('coefTerms');
  const B = r.nums('B'), SE = r.nums('SE');
  const nT = coefTerms.length;

  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['LR χ² (df)', `${f(r.num1('lr'), 2)} (${f(r.num1('lrdf'), 0)})`],
        ['p (model)', fmtP(r.num1('lrp'))],
        ["McFadden's R²", f(r.num1('mcfadden'), 3)],
        ['AIC', f(r.num1('aic'), 1)],
      ],
      rowHeaders: true,
    },
    { caption: `Multinomial Logistic — outcome: ${labelOf(dvMeta, dvName)}, reference = ${lvl(dvMeta, reference)} (N = ${r.num1('n')})` },
  );

  classes.forEach((cls, ci_) => {
    const rows = coefTerms.map((tm, j) => {
      const b = B[ci_ * nT + j], s = SE[ci_ * nT + j], z = b / s, pv = 2 * normSf(Math.abs(z));
      return [
        tm === '(Intercept)' ? '(Constant)' : prettyTerm(tm), f(b, 3), f(s, 3), f(z, 3), fmtP(pv),
        f(Math.exp(b), 3), ci(Math.exp(b - 1.96 * s), Math.exp(b + 1.96 * s)),
      ];
    });
    app.results.appendTable(
      {
        columns: ['', 'B (log-odds)', 'Std. Error', 'z', 'Sig.', 'RRR (exp B)', '95% CI (RRR)'],
        rows,
        rowHeaders: true,
      },
      { caption: `Outcome: ${lvl(dvMeta, cls)} (vs ${lvl(dvMeta, reference)})` },
    );
  });
  if ([].concat(plots ?? []).includes('coef')) {
    // One plot per contrast, matching the one table per contrast above: the blocks are
    // not on a common footing — each is "this category versus the reference" — so a
    // single axis across them would invite a comparison the model does not support.
    for (const [ci_, cls] of classes.entries()) {
      const idx = coefTerms.map((_, j) => ci_ * nT + j);
      const model = coefficientForest({
        terms: coefTerms.map((tm) => prettyTerm(tm)),
        est: idx.map((k) => Math.exp(B[k])),
        lo: idx.map((k) => Math.exp(B[k] - 1.96 * SE[k])),
        hi: idx.map((k) => Math.exp(B[k] + 1.96 * SE[k])),
        title: `${lvl(dvMeta, cls)} vs ${lvl(dvMeta, reference)} (RRR, 95% CI)`,
        xTitle: 'Relative-risk ratio',
        valueHeading: 'RRR [95% CI]',
        ratio: true,
      });
      if (model) await app.results.appendChart(model);
    }
  }

  await app.results.appendText(
    `Each block contrasts one outcome category against the reference (**${lvl(dvMeta, reference)}**). **RRR** (relative-risk ratio, exp B) > 1 means the predictor raises the chance of that category relative to the reference. Coefficients are not comparable across blocks the way ordinal ORs are.`,
  );
}

// --- helpers -----------------------------------------------------------------

function prettyThreshold(name, dvMeta) {
  const parts = String(name).split('|');
  return parts.length === 2 ? `${lvl(dvMeta, parts[0])} | ${lvl(dvMeta, parts[1])}` : name;
}

function normSf(z) {
  // upper-tail standard normal survival function via erfc approximation
  return 0.5 * erfc(z / Math.SQRT2);
}

function erfc(x) {
  // Numerical Recipes erfc, ~1e-7 accuracy — adequate for p-values.
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? ans : 2 - ans;
}

// --- Mixed (random-intercept) variants ---------------------------------------

/**
 * Ordinal and multinomial outcomes measured REPEATEDLY (#225).
 *
 * The two single-level models above assume every row is an independent case. They are
 * routinely applied where that is false — the same players rated across matches, the
 * same patients across visits, the same pupils across terms — and the cost is the
 * usual one for ignoring clustering: standard errors too small, because repeated
 * observations of one unit carry less information than the same number of independent
 * ones.
 *
 * Ordinal and multinomial together make up **18% of GLMM use in sports science** (11%
 * and 7% of the 55 studies in a 2025 scoping review of GLMM reporting), and CrossTab
 * had neither with random effects.
 *
 * ## Why they live here and not in `builtin-multilevel`
 *
 * Dependencies. `requiredRPackages()` unions across every ACTIVATED plugin, so putting
 * these beside the linear and logistic mixed models would make everyone fitting a
 * simple random-intercept model carry `ordinal` and `mclogit` too. Keeping them next
 * to their single-level siblings puts the closure with the people who want it, and
 * puts "Ordinal logistic" and "Ordinal mixed" next to each other in the menu, which is
 * where a reader looks for the second having found the first.
 */
export async function ordinalMixed(app, { dv, ivs, group: groupName, plots }) {
  if (!dv || !ivs || !ivs.length || !groupName) {
    await app.results.appendError('Ordinal mixed model: choose an ordered outcome, at least one predictor, and a grouping variable.');
    return;
  }
  await app.webr.installPackages(['ordinal']);
  const meta = metaMap(await app.data.getVariableMeta());
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const wantPlots = new Set([].concat(plots ?? []));
  const formula = `.y ~ ${ivs.map(term).join(' + ')} + (1 | .g)`;
  const rCode = `
    suppressMessages(library(ordinal))
    d <- ivs; d[[".y"]] <- ordered(dv); d[[".g"]] <- factor(group)
    d <- d[stats::complete.cases(d), , drop = FALSE]; d <- droplevels(d)
    k <- nlevels(d$.y)
    if (k < 3) {
      list(err = 1, k = k)
    } else {
      fit <- ordinal::clmm(as.formula(${rStr(formula)}), data = d)
      s <- summary(fit); co <- s$coefficients
      # clmm stacks thresholds and slopes in one table; the thresholds are the k-1
      # cut points and are reported apart from the effects, which is the only way the
      # table reads as what it is.
      nm <- rownames(co)
      isThr <- seq_len(nrow(co)) <= (k - 1)
      # ordinal::VarCorr returns a LIST of matrices, one per grouping factor - not
      # lme4's data frame. Reading it the lme4 way gives numeric(0), and an if() on a
      # zero-length condition is an error rather than FALSE, so the fallback never ran
      # and the whole analysis died with "argument is of length zero". Hence ok():
      # every guard here tests length BEFORE finiteness.
      ok <- function(v) length(v) == 1 && is.finite(v)
      gvar <- tryCatch(as.numeric(ordinal::VarCorr(fit)[[1]])[1], error = function(e) NA_real_)
      if (!ok(gvar)) gvar <- tryCatch(as.numeric(fit$ST[[1]][1, 1])^2, error = function(e) NA_real_)
      if (!ok(gvar)) gvar <- NA_real_
      list(err = 0, k = k, levels = levels(d$.y),
           terms = nm[!isThr], est = co[!isThr, 1], se = co[!isThr, 2],
           z = co[!isThr, 3], p = co[!isThr, 4],
           thrName = nm[isThr], thrEst = co[isThr, 1], thrSe = co[isThr, 2],
           gvar = gvar, icc = gvar / (gvar + (pi^2) / 3),
           nobs = nrow(d), ngrp = nlevels(d$.g), logLik = as.numeric(stats::logLik(fit)))
    }`;
  const r = flat(await app.webr.runOrThrow(rCode));
  if (r.num1('err') === 1) {
    await app.results.appendError(
      `Ordinal mixed model: the outcome has ${r.num1('k')} categories. An ordered outcome needs at least `
      + 'three — with two, the model IS a logistic mixed model, which is in Regression ▸ Logistic mixed model.',
    );
    return;
  }
  const terms = r.strs('terms'); const est = r.nums('est'); const se = r.nums('se');
  await app.results.appendTable(
    {
      columns: ['', 'B (log-odds)', 'Std. Error', 'z', 'Sig.', 'OR (exp B)', '95% CI (OR)'],
      rows: terms.map((t, i) => [
        prettyTerm(t), f(est[i], 3), f(se[i], 3), f(r.nums('z')[i], 2), fmtP(r.nums('p')[i]),
        f(Math.exp(est[i]), 3), ci(Math.exp(est[i] - 1.96 * se[i]), Math.exp(est[i] + 1.96 * se[i])),
      ]),
      rowHeaders: true,
    },
    {
      caption: `Ordinal Mixed Model (proportional odds) — outcome: ${labelOf(meta.get(dv), dv)} `
        + `(N = ${r.num1('nobs')}, groups = ${r.num1('ngrp')})`,
    },
  );
  await app.results.appendTable(
    {
      columns: ['Cut point', 'Estimate', 'Std. Error'],
      rows: r.strs('thrName').map((t, i) => [t, f(r.nums('thrEst')[i], 3), f(r.nums('thrSe')[i], 3)]),
    },
    { caption: 'Thresholds — where the ordered categories divide' },
  );
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        [`Random intercept variance (${labelOf(meta.get(groupName), groupName)})`, f(r.num1('gvar'), 4)],
        ['Latent-scale ICC', f(r.num1('icc'), 3)],
        ['Log-likelihood', f(r.num1('logLik'), 2)],
      ],
      rowHeaders: true,
    },
    { caption: 'Random Effects' },
  );
  // The order the model actually used, stated. Levels come out in sorted order, which
  // is correct for numerically coded scales (1 = poor, 2 = fair) and ALPHABETICAL for
  // string ones — so "poor, fair, good" is read as "fair < good < poor" and every
  // coefficient is about a scale nobody has. It is the convention the single-level
  // model has always used and it is silent, which is the problem; printing the order
  // turns a wrong answer into an obviously wrong one.
  const used = r.strs('levels');
  if (used.length) {
    await app.results.appendText(
      `_Categories were ordered **${used.join(' < ')}**. If that is not your scale, the model is `
      + 'answering a different question: recode the outcome numerically (1, 2, 3 in scale order) '
      + 'and run it again. Sorted order is right for numeric codes and alphabetical for text._',
    );
  }

  await app.results.appendText(
    '_**Proportional odds** is assumed: one odds ratio per predictor, taken to apply equally at every '
    + 'cut point. It is the assumption that makes this model readable and the one most often untrue — if '
    + 'a predictor separates "poor from fair" much more strongly than "good from excellent", a single OR '
    + 'averages the two and reports neither. There is no Brant test for the mixed version, so the honest '
    + 'check is to fit the single-level **Ordinal logistic regression**, which does report one, and carry '
    + 'that verdict across._',
  );
  if (wantPlots.has('coef')) {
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
}

/** Multinomial with a random intercept — `mclogit::mblogit`. */
export async function multinomialMixed(app, { dv, base, ivs, group: groupName }) {
  if (!dv || !ivs || !ivs.length || !groupName) {
    await app.results.appendError('Multinomial mixed model: choose an outcome, at least one predictor, and a grouping variable.');
    return;
  }
  await app.webr.installPackages(['mclogit']);
  const meta = metaMap(await app.data.getVariableMeta());
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const want = base != null && base !== '' ? rStr(String(base)) : 'NULL';
  const formula = `.y ~ ${ivs.map(term).join(' + ')}`;
  const rCode = `
    suppressMessages(library(mclogit))
    d <- ivs; d[[".y"]] <- factor(dv); d[[".g"]] <- factor(group)
    d <- d[stats::complete.cases(d), , drop = FALSE]; d <- droplevels(d)
    ref <- ${want}
    if (!is.null(ref) && ref %in% levels(d$.y)) d$.y <- stats::relevel(d$.y, ref = ref)
    k <- nlevels(d$.y)
    if (k < 3) {
      list(err = 1, k = k)
    } else {
      fit <- mclogit::mblogit(as.formula(${rStr(formula)}), random = ~ 1 | .g, data = d)
      s <- summary(fit); co <- s$coefficients
      list(err = 0, k = k, ref = levels(d$.y)[1],
           terms = rownames(co), est = co[, 1], se = co[, 2], z = co[, 3], p = co[, 4],
           nobs = nrow(d), ngrp = nlevels(d$.g))
    }`;
  const r = flat(await app.webr.runOrThrow(rCode));
  if (r.num1('err') === 1) {
    await app.results.appendError(
      `Multinomial mixed model: the outcome has ${r.num1('k')} categories. With two, the model IS a `
      + 'logistic mixed model — Regression ▸ Logistic mixed model.',
    );
    return;
  }
  const terms = r.strs('terms'); const est = r.nums('est'); const se = r.nums('se');
  await app.results.appendTable(
    {
      columns: ['', 'B (log)', 'Std. Error', 'z', 'Sig.', 'RRR (exp B)', '95% CI (RRR)'],
      rows: terms.map((t, i) => [
        prettyTerm(t), f(est[i], 3), f(se[i], 3), f(r.nums('z')[i], 2), fmtP(r.nums('p')[i]),
        f(Math.exp(est[i]), 3), ci(Math.exp(est[i] - 1.96 * se[i]), Math.exp(est[i] + 1.96 * se[i])),
      ]),
      rowHeaders: true,
    },
    {
      caption: `Multinomial Mixed Model — outcome: ${labelOf(meta.get(dv), dv)}, `
        + `against "${r.str1('ref')}" (N = ${r.num1('nobs')}, groups = ${r.num1('ngrp')})`,
    },
  );
  await app.results.appendText(
    `_Every row compares one outcome category against **${r.str1('ref')}**, so a relative-risk ratio of 1.5 `
    + 'means that category becomes half again as likely relative to the reference, not in absolute terms. '
    + 'Change the reference and every number changes with it — which is a property of the model and not a '
    + 'result, so say which reference you used when you report it._',
  );
}
