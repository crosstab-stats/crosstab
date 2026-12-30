/**
 * @file plugins/builtin-causal/index.js
 * Built-in plugin: **causal inference designs** — the quasi-experimental toolkit
 * that program evaluation, public policy and applied micro lean on to estimate
 * effects from observational data:
 *
 *  - **Difference-in-differences (DiD)** — the treat×post interaction in an OLS
 *    model (ATT under the parallel-trends assumption), with heteroskedasticity-
 *    robust (HC1) standard errors.
 *  - **Regression discontinuity (RDD)** — local-polynomial estimation at a cutoff
 *    via `rdrobust` (the reference implementation: data-driven bandwidth,
 *    triangular kernel, bias-corrected robust inference).
 *  - **Matching** — nearest-neighbour / propensity-score matching via `MatchIt`,
 *    with the ATT estimated on the matched sample (HC1 SE) and a covariate-balance
 *    table (standardized mean differences before vs after).
 *
 * All three use the canonical R packages directly — no hand-rolled estimators.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fmtPInline, fixed: f, ci, labelOf, metaMap, rStr, unpackR: flat, prettyTerm, levelLabel: lvl } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-causal',
  name: 'Causal inference',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Regression',
  keywords: ['causal', 'difference-in-differences', 'did', 'regression discontinuity', 'rdd', 'matching', 'propensity score', 'matchit', 'rdrobust', 'att', 'treatment effect', 'quasi-experimental'],
  disciplines: ['Economics', 'Public Policy & Administration', 'Public Health'],
  howto:
    'GUI: Regression ▸ pick a design (Difference-in-differences, Regression discontinuity, or Matching). You get the estimated treatment effect with robust inference (and a balance table for matching).\n' +
    'Syntax: run builtin-causal.did {"y": "outcome", "treat": "treated", "post": "after", "covs": ["age"]}\n' +
    'Syntax: run builtin-causal.rdd {"y": "outcome", "run": "score", "cutoff": 0, "bw": 0}\n' +
    'Syntax: run builtin-causal.matching {"y": "outcome", "treat": "treated", "covs": ["age", "sex"], "distance": "glm"}\n' +
    '  • y — the numeric outcome; treat / post — 1 = treated / 1 = after indicators; covs — covariates.\n' +
    '  • run / cutoff / bw — running variable, threshold, and bandwidth (0 = automatic); distance — "glm" (propensity) or "mahalanobis".' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'causal-did',
      title: 'Difference-in-differences',
      category: 'Regression',
      keywords: ['difference in differences', 'did', 'treatment effect', 'policy', 'before after', 'control group', 'parallel trends'],
      needs: ['builtin-causal'],
      seeAlso: ['causal-rdd', 'causal-matching'],
      questions: [
        'How do I compare the change in a treated group with an untreated one?',
        'Both groups changed — how do I separate the treatment from the period?',
      ],
    },
    {
      id: 'causal-rdd',
      title: 'Regression discontinuity',
      category: 'Regression',
      keywords: ['regression discontinuity', 'rdd', 'cutoff', 'threshold', 'running variable', 'bandwidth', 'treatment effect', 'eligibility'],
      needs: ['builtin-causal'],
      seeAlso: ['causal-did', 'causal-matching'],
      questions: [
        'Treatment was decided by a cut-off — how do I use that?',
        'How do I measure the jump in outcome at a threshold?',
      ],
    },
    {
      id: 'causal-matching',
      title: 'Matching (propensity / nearest neighbour)',
      category: 'Regression',
      keywords: ['matching', 'propensity score', 'nearest neighbour', 'nearest neighbor', 'balance', 'covariates', 'treatment effect', 'observational'],
      needs: ['builtin-causal'],
      seeAlso: ['causal-did', 'causal-rdd'],
      questions: [
        'How do I build a comparison group that looks like my treated cases?',
        'How do I pair each treated case with similar untreated ones?',
      ],
    },
  ],
  rPackages: ['sandwich', 'lmtest', 'MatchIt', 'rdrobust'],
  menu: [
    {
      howto: 'causal-did',
      label: 'Difference-in-differences…',
      run: 'did',
      order: 70,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric result you expect the treatment to change.', multiple: false, types: ['numeric'], unique: true },
        { name: 'treat', kind: 'variables', label: 'Treatment group', hint: 'Marks who got the treatment versus the comparison group.', multiple: false, unique: true },
        { name: 'treated', kind: 'level', of: 'treat', preferLast: true, label: 'Which category is TREATED?', hint: 'The other category is the comparison group. Get this backwards and the estimated effect changes sign.' },
        { name: 'post', kind: 'variables', label: 'Post period', hint: 'Marks observations measured after treatment began.', multiple: false, unique: true },
        { name: 'after', kind: 'level', of: 'post', preferLast: true, label: 'Which category is AFTER treatment began?', hint: 'The other category is the before period.' },
        { name: 'covs', kind: 'variables', label: 'Covariates (optional)', hint: 'Extra controls to adjust for, if you have any.', multiple: true, optional: true, unique: true },
      ],
    },
    {
      howto: 'causal-rdd',
      label: 'Regression discontinuity…',
      run: 'rdd',
      order: 80,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric result that may jump at the cutoff.', multiple: false, types: ['numeric'], unique: true },
        { name: 'run', kind: 'variables', label: 'Running / forcing variable', hint: 'The score that decides treatment once it crosses the cutoff.', multiple: false, types: ['numeric'], unique: true },
        { name: 'cutoff', kind: 'number', label: 'Cutoff', hint: 'The threshold value on the running variable that assigns treatment.', default: 0 },
        { name: 'bw', kind: 'number', label: 'Bandwidth (blank/0 = automatic)', hint: 'How far from the cutoff to look; leave 0 to choose it for you.', default: 0, optional: true },
      ],
    },
    {
      howto: 'causal-matching',
      label: 'Matching (propensity / nearest neighbour)…',
      run: 'matching',
      order: 90,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric result compared between treated and matched controls.', multiple: false, types: ['numeric'], unique: true },
        { name: 'treat', kind: 'variables', label: 'Treatment', hint: 'Marks who got the treatment versus the comparison group.', multiple: false, unique: true },
        { name: 'treated', kind: 'level', of: 'treat', preferLast: true, label: 'Which category is TREATED?', hint: 'The other category is the pool matched controls are drawn from.' },
        { name: 'covs', kind: 'variables', label: 'Covariates to balance on', hint: 'Background traits to make the two groups comparable on.', multiple: true, unique: true },
        { name: 'distance', kind: 'choice', label: 'Distance', hint: 'How closeness between cases is measured when matching.', default: 'glm', options: [
          { value: 'glm', label: 'Propensity score (logistic)' },
          { value: 'mahalanobis', label: 'Mahalanobis distance' },
        ] },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'love', label: 'Covariate balance (love plot)' },
          ],
          default: [],
        },
      ],
    },
  ],
};

// --- Difference-in-differences ----------------------------------------------

export async function did(app, { y: yName, treat: treatName, treated, post: postName, after, covs: covNames }) {
  const want = (v) => (v != null && v !== '' ? JSON.stringify(String(v)) : 'NULL');
  if (!yName || !treatName || !postName) {
    await app.results.appendError('DiD: choose an outcome, a treatment-group indicator, and a post-period indicator.');
    return;
  }
  await app.webr.installPackages(['sandwich', 'lmtest']);
  const meta = metaMap(await app.data.getVariableMeta());
  const covs = covNames || [];
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const covPart = covs.length ? ' + ' + covs.map(term).join(' + ') : '';
  const rCode = `
    suppressMessages({library(sandwich); library(lmtest)})
    .t <- bin01(treat, ${want(treated)}); .p <- bin01(post, ${want(after)})
    .tpos <- attr(.t, "pos"); .ppos <- attr(.p, "pos")
    d <- data.frame(.y = as.numeric(y), .t = .t, .p = .p)
    ${covs.length ? 'd <- cbind(d, covs)' : ''}
    d <- d[stats::complete.cases(d), , drop = FALSE]
    fit <- lm(as.formula(paste0(".y ~ .t*.p", ${rStr(covPart)})), data = d)
    ctab <- coeftest(fit, vcov = vcovHC(fit, type = "HC1"))
    rn <- rownames(ctab)
    list(terms = rn, est = ctab[, 1], se = ctab[, 2], t = ctab[, 3], p = ctab[, 4],
         n = nrow(d), iIdx = which(rn == ".t:.p"), tpos = .tpos, ppos = .ppos)`;
  const r = flat(await app.webr.runOrThrow([bin01R(), rCode].join('\n')));
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), tv = r.nums('t'), p = r.nums('p');
  const iIdx = r.num1('iIdx') - 1;

  await app.results.appendTable(
    {
      columns: ['', 'B', 'Robust SE', 't', 'Sig.', '95% CI'],
      rows: terms.map((t, i) => [didLabel(t, treatName, postName, meta), f(est[i], 3), f(se[i], 3), f(tv[i], 2), fmtP(p[i]), ci(est[i] - 1.96 * se[i], est[i] + 1.96 * se[i])]),
      rowHeaders: true,
    },
    {
      caption: `Difference-in-Differences — outcome: ${labelOf(meta.get(yName), yName)}, `
        + `treated = ${lvl(meta.get(treatName), r.str1('tpos'))}, `
        + `after = ${lvl(meta.get(postName), r.str1('ppos'))} (N = ${r.num1('n')})`,
    },
  );
  if (Number.isFinite(iIdx) && iIdx >= 0) {
    await app.results.appendText(
      `**DiD estimate (ATT) = ${f(est[iIdx], 3)}** (robust SE ${f(se[iIdx], 3)}, ${fmtPInline(p[iIdx])}) — the treatment×post interaction. ` +
        'Valid under **parallel trends**: absent treatment, the two groups would have moved in parallel. Standard errors are heteroskedasticity-robust (HC1).',
    );
  }
}

// --- Regression discontinuity (rdrobust) ------------------------------------

export async function rdd(app, { y: yName, run: runName, cutoff, bw }) {
  if (!yName || !runName) {
    await app.results.appendError('RDD: choose an outcome and a running variable.');
    return;
  }
  await app.webr.installPackages(['rdrobust']);
  const meta = metaMap(await app.data.getVariableMeta());
  const c0 = Number.isFinite(cutoff) ? cutoff : 0;
  const hArg = Number.isFinite(bw) && bw > 0 ? `, h = ${bw}` : '';
  const rCode = `
    suppressMessages(library(rdrobust))
    yy <- as.numeric(y); xx <- as.numeric(run)
    ok <- is.finite(yy) & is.finite(xx); yy <- yy[ok]; xx <- xx[ok]
    rd <- rdrobust(yy, xx, c = ${c0}${hArg})
    list(labels = rownames(rd$coef), coef = rd$coef[, 1], se = rd$se[, 1], z = rd$z[, 1], p = rd$pv[, 1],
         ciL = rd$ci[, 1], ciU = rd$ci[, 2], h = rd$bws[1, 1], nLeft = rd$N_h[1], nRight = rd$N_h[2],
         order = rd$p, kernel = rd$kernel)`;
  const r = flat(await app.webr.runOrThrow(rCode));
  const labels = r.strs('labels'), coef = r.nums('coef'), se = r.nums('se'), z = r.nums('z'), p = r.nums('p'), ciL = r.nums('ciL'), ciU = r.nums('ciU');

  await app.results.appendTable(
    {
      columns: ['Estimator', 'RD effect', 'Std. Error', 'z', 'Sig.', '95% CI'],
      rows: labels.map((lab, i) => [lab, f(coef[i], 4), f(se[i], 4), f(z[i], 2), fmtP(p[i]), ci(ciL[i], ciU[i])]),
      rowHeaders: true,
    },
    { caption: `Regression Discontinuity — outcome: ${labelOf(meta.get(yName), yName)} at cutoff ${c0}` },
  );
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Bandwidth (h)', f(r.num1('h'), 4)],
        ['Effective N (left / right of cutoff)', `${r.num1('nLeft')} / ${r.num1('nRight')}`],
        ['Polynomial order', f(r.num1('order'), 0)],
        ['Kernel', r.str1('kernel')],
      ],
      rowHeaders: true,
    },
    { caption: 'Specification' },
  );
  await app.results.appendText(
    'The RD effect is the jump in the outcome at the cutoff — a **local** effect for cases near the threshold. Prefer the **Robust** row for inference (bias-corrected, `rdrobust`). It assumes units cannot precisely manipulate the running variable around the cutoff.',
  );
}

// --- Matching (MatchIt) ------------------------------------------------------

export async function matching(app, { y: yName, treat: treatName, treated, covs: covNames, distance, plots }) {
  const want = (v) => (v != null && v !== '' ? JSON.stringify(String(v)) : 'NULL');
  if (!yName || !treatName || !covNames || !covNames.length) {
    await app.results.appendError('Matching: choose an outcome, a treatment indicator, and at least one covariate.');
    return;
  }
  await app.webr.installPackages(['MatchIt', 'sandwich', 'lmtest']);
  const meta = metaMap(await app.data.getVariableMeta());
  const dist = distance === 'mahalanobis' ? 'mahalanobis' : 'glm';
  const term = (n) => (meta.get(n)?.categorical ? `factor(\`${n}\`)` : `\`${n}\``);
  const formula = `.t ~ ${covNames.map(term).join(' + ')}`;
  const rCode = `
    suppressMessages({library(MatchIt); library(sandwich); library(lmtest)})
    .t <- bin01(treat, ${want(treated)})
    .tpos <- attr(.t, "pos")
    d <- data.frame(.y = as.numeric(y), .t = .t)
    d <- cbind(d, covs)
    d <- d[stats::complete.cases(d), , drop = FALSE]
    mo <- matchit(as.formula(${rStr(formula)}), data = d, method = "nearest", distance = ${rStr(dist)})
    md <- match.data(mo)
    fit <- lm(.y ~ .t, data = md, weights = md$weights)
    ctab <- coeftest(fit, vcov = vcovHC(fit, type = "HC1"))
    s <- summary(mo)
    ball <- s$sum.all; bmat <- s$sum.matched
    smdCol <- "Std. Mean Diff."
    list(att = ctab[".t", 1], se = ctab[".t", 2], t = ctab[".t", 3], p = ctab[".t", 4],
         nTreatAll = sum(d$.t == 1), nCtrlAll = sum(d$.t == 0), nMatched = nrow(md), tpos = .tpos,
         covNames = rownames(ball), smdBefore = ball[, smdCol], smdAfter = bmat[, smdCol])`;
  const r = flat(await app.webr.runOrThrow([bin01R(), rCode].join('\n')));

  await app.results.appendTable(
    {
      columns: ['', 'Estimate', 'Robust SE', 't', 'Sig.', '95% CI'],
      rows: [['ATT (treated − matched control)', f(r.num1('att'), 3), f(r.num1('se'), 3), f(r.num1('t'), 2), fmtP(r.num1('p')), ci(r.num1('att') - 1.96 * r.num1('se'), r.num1('att') + 1.96 * r.num1('se'))]],
      rowHeaders: true,
    },
    {
      caption: `Matching — ATT on ${labelOf(meta.get(yName), yName)}, `
        + `treated = ${lvl(meta.get(treatName), r.str1('tpos'))} `
        + `(${r.num1('nTreatAll')} treated, ${r.num1('nMatched')} in matched sample)`,
    },
  );

  const cn = r.strs('covNames'), sb = r.nums('smdBefore'), sa = r.nums('smdAfter');
  await app.results.appendTable(
    {
      columns: ['Covariate', 'Std. mean diff. (before)', 'Std. mean diff. (after)'],
      rows: cn.map((c, i) => [c === 'distance' ? 'Propensity score' : prettyTerm(c), f(Math.abs(sb[i]), 3), f(Math.abs(sa[i]), 3)]),
      rowHeaders: true,
    },
    { caption: 'Covariate Balance (|standardized mean difference|)' },
  );

  if ([].concat(plots ?? []).includes('love')) {
    // A love plot: every covariate's imbalance before and after matching, against the 0.1
    // line the literature treats as acceptable. This is the figure a referee looks for
    // first, because matching's whole claim is "these groups are now comparable" — and
    // the table version makes you compare twenty pairs of numbers by eye.
    const order = cn.map((_c, i) => i).sort((x, y) => Math.abs(sb[y]) - Math.abs(sb[x]));
    await app.results.appendChart({
      kind: 'categorical',
      title: 'Covariate balance, before and after matching',
      categories: order.map((i) => ({
        key: `c${i}`,
        label: cn[i] === 'distance' ? 'Propensity score' : prettyTerm(cn[i]),
      })),
      series: [
        { key: 'before', label: 'Before', values: order.map((i) => Math.abs(sb[i])) },
        { key: 'after', label: 'After', values: order.map((i) => Math.abs(sa[i])) },
      ],
      axes: { x: { title: 'Covariate' }, y: { title: '|Standardized mean difference|' } },
      guides: [{ axis: 'y', at: 0.1, label: 'Conventional threshold (0.1)' }],
      view: { mark: 'bar', stack: 'none', legend: 'right' },
    });
  }
  await app.results.appendText(
    'Matching estimates the **ATT** by pairing each treated case with a similar control. Good balance = standardized mean differences **after** matching well below 0.1; if some remain large, the estimate may still be confounded. Matching only adjusts for the covariates you supply (no hidden confounders).',
  );
}

// --- helpers -----------------------------------------------------------------

/** R helper: coerce a vector to 0/1 (two distinct values → low=0, high=1). */
function bin01R() {
  // Recode against a NAMED positive level and carry it back, so the caption can say
  // which category was treated as 1 (#187). `want` NULL keeps the old rule — the higher
  // of the two codes — so recorded scripts replay to the same estimates.
  return `bin01 <- function(v, want = NULL){ ch <- as.character(v); u <- sort(unique(ch[!is.na(ch)]))
    if (length(u) != 2) stop("indicator must have exactly two values (e.g. 0/1)")
    pos <- if (!is.null(want) && want %in% u) want else u[2]
    structure(as.integer(ch == pos), pos = pos) }`;
}

function didLabel(term, treatName, postName, meta) {
  const tl = labelOf(meta.get(treatName), treatName), pl = labelOf(meta.get(postName), postName);
  const map = { '(Intercept)': '(Constant)', '.t': tl, '.p': pl, '.t:.p': `${tl} × ${pl} (DiD)` };
  return map[term] || prettyTerm(term);
}
