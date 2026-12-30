/**
 * @file plugins/builtin-compare/index.js
 * Built-in plugin: the **Comparison** menu — compare means.
 *
 * Four classic tests, each a declarative menu item with its own inputs:
 *  - One-sample t-test (a variable's mean vs. a value)
 *  - Independent-samples t-test (a numeric outcome across two groups; Levene's
 *    test, then the equal-variances and Welch rows — SPSS's two-row table)
 *  - Paired-samples t-test (two variables on the same cases)
 *  - One-way ANOVA (a numeric outcome across 3+ groups)
 *
 * Computed in base R (t.test / aov); the host renders SPSS-style tables. The host
 * binds each declared input into R by name (single variable → vector, grouping
 * variable → vector, the test value → a scalar).
 */

/**
 * Weighted-statistics helpers as R source (#174f).
 *
 * The weight is a **frequency weight**: a case with w = 2.5 counts as two and a
 * half cases. Every N below is `sum(w)` and every variance divides by
 * `sum(w) - 1` — SPSS's WEIGHT BY, and what a survey weight means in a methods
 * course, where labs 9 onward are all run weighted.
 *
 * The t and F statistics are then the ordinary textbook formulas over those
 * weighted means, variances and Ns. They are written out rather than handed to
 * `t.test`/`aov`, which take no frequency weights (`lm(weights=)` are ANALYTIC
 * weights — same point estimates, wrong residual degrees of freedom). With every
 * weight at 1 each helper falls through to R's own function, so switching
 * weighting off reproduces the previous output exactly.
 *
 * Verified against case expansion: with integer weights every figure below
 * equals the unweighted figure computed on the physically replicated data.
 */
const WEIGHTED_R = `
  wclean <- function(w, n) {
    if (is.null(w)) return(rep(1, n))
    w <- suppressWarnings(as.numeric(w))
    w[!is.finite(w) | w <= 0] <- NA
    w
  }
  wmean <- function(x, w) if (all(w == 1)) mean(x) else sum(w * x) / sum(w)
  wvar  <- function(x, w) {
    if (all(w == 1)) return(if (length(x) > 1) var(x) else NA_real_)
    n <- sum(w); if (n <= 1) return(NA_real_)
    m <- sum(w * x) / n
    sum(w * (x - m)^2) / (n - 1)
  }
  wsd <- function(x, w) sqrt(wvar(x, w))
  # Two-sample t from group Ns, means and variances — the pooled and Welch forms
  # side by side, so both rows of SPSS's table come from one place.
  wt2 <- function(n1, m1, v1, n2, m2, v2, conf = 0.95, pooled) {
    d <- m1 - m2
    if (pooled) {
      sp2 <- ((n1 - 1) * v1 + (n2 - 1) * v2) / (n1 + n2 - 2)
      se <- sqrt(sp2 * (1 / n1 + 1 / n2)); df <- n1 + n2 - 2
    } else {
      se <- sqrt(v1 / n1 + v2 / n2)
      df <- (v1 / n1 + v2 / n2)^2 / ((v1 / n1)^2 / (n1 - 1) + (v2 / n2)^2 / (n2 - 1))
    }
    t <- d / se; tq <- qt(1 - (1 - conf) / 2, df)
    list(t = t, df = df, p = 2 * pt(-abs(t), df), se = se,
         lo = d - tq * se, hi = d + tq * se, diff = d)
  }
`;

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
// The chart-model builders come from the same place as the formatters: one builder for
// "the means, with their uncertainty" and one for "each pair, as a difference against
// zero", shared with the ANOVA plugin so the two cannot drift into two different charts.
const { fmtP, fixed: f, rounded: int, ci, metaMap: metaMapOf, unpackR: flat, bucketRaw, cellChartModel, pairsForestModel, SUBJECT_LINE_LIMIT } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-compare',
  name: 'Compare Means',
  version: '0.3.0',
  apiVersion: '0.1.0',
  category: 'Comparison',
  keywords: ['t-test', 't test', 'anova', 'means', 'compare', 'group', 'welch', 'levene', 'equal variances'],
  disciplines: ['Sport Performance Analysis', 'Psychology', 'Public Health', 'Nutrition, Food & Dietetics', 'Education', 'Gerontology'],

  howto:
    'GUI: Comparison ▸ pick a test (One-sample / Independent-samples / Paired-samples t-test, or One-way ANOVA), then choose the variables. You get SPSS-style group/test tables with effect sizes.\n' +
    'Syntax: run builtin-compare.oneSample {"x": "score", "mu": 0, "plots": ["dist"]}\n' +
    '  • x — numeric test variable; mu — reference value (default 0).\n' +
    'Syntax: run builtin-compare.independent {"y": "score", "g": "group", "g1": "A", "g2": "B", "plots": ["means", "dist"]}\n' +
    '  • y — numeric outcome; g — grouping variable; g1 / g2 — the two groups to compare (the difference is g1 − g2). Omit g1/g2 and it uses the first two groups.\n' +
    'Syntax: run builtin-compare.paired {"x1": "pre", "x2": "post", "plots": ["subjects", "diff"]}\n' +
    '  • x1 / x2 — two numeric measures on the same cases. Output follows SPSS: Paired\n' +
    "    Statistics, Paired Samples Correlations, then the test with Cohen's d.\n" +
    'Syntax: run builtin-compare.oneway {"y": "score", "g": "group", "groups": ["A", "B", "C"], "plots": ["means", "tukey"]}\n' +
    '  • y — numeric outcome; g — factor; groups — optional subset of groups to include (default all).\n' +
    '  • plots — optional, and nothing is drawn unless you ask: "means" (group means with 95%\n' +
    '    CI error bars), "dist" (a box plot of the same groups, which shows the overlap a bar\n' +
    '    of means hides), "tukey" (every pair as a difference against a zero line — the honest\n' +
    '    answer to "how much?", since two means whose error bars overlap can still differ),\n' +
    '    "subjects" (a line per case, paired test), "diff" (the differences, with zero marked).\n' +
    '    The charts are drawn from the individual observations, so a WEIGHTED run skips them\n' +
    '    and says so rather than putting an unweighted picture beside a weighted table.\n' +
    '  • One-way output follows SPSS block for block: Descriptives, Test of Homogeneity of Variances\n' +
    '    (Levene, mean-centred), ANOVA, ANOVA Effect Sizes (η², ε², ω²), Robust Tests (Welch and\n' +
    '    Brown-Forsythe), Tukey post-hoc. SPSS adds 95% CIs on the effect sizes and a random-effects\n' +
    '    ω²; we print point estimates. SPSS only prints its Tukey table when Post Hoc is ticked.\n' +
    '  • Every test takes an optional weight — a survey weight read as a frequency weight, so N and df follow its sum.',
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'compare-one-sample',
      title: 'One-sample t-test',
      category: 'Comparison',
      keywords: ['one sample', 't-test', 'ttest', 'mu', 'reference value', 'test value', 'mean', 'compare to'],
      needs: ['builtin-compare'],
      seeAlso: ['compare-independent', 'compare-paired'],
      questions: [
        'Is this group\'s mean different from a target value?',
        'What should I set mu to?',
        'Is testing against zero the right default for my variable?',
      ],
    },
    {
      id: 'compare-independent',
      title: 'Independent-samples t-test',
      category: 'Comparison',
      keywords: ['independent samples', 't-test', 'ttest', 'two groups', 'between subjects', 'levene', 'welch', 'equal variances', 'difference'],
      needs: ['builtin-compare'],
      seeAlso: ['compare-paired', 'compare-oneway', 'assumptions-levene'],
      questions: [
        'Do two separate groups differ on a number?',
        'Levene\'s test is significant — which row do I read?',
        'Why did swapping my two groups flip the sign?',
      ],
    },
    {
      id: 'compare-paired',
      title: 'Paired-samples t-test',
      category: 'Comparison',
      keywords: ['paired', 'dependent', 't-test', 'before after', 'pre post', 'repeated', 'same subjects', 'matched'],
      needs: ['builtin-compare'],
      seeAlso: ['compare-independent', 'nonparametric-wilcoxon', 'plots-before-after'],
      questions: [
        'Before and after on the same cases — did it change?',
        'Should I treat these two measures as paired or independent?',
        'Why is pairing worth it?',
      ],
    },
    {
      id: 'compare-oneway',
      title: 'One-way ANOVA',
      category: 'Comparison',
      keywords: ['anova', 'one way', 'oneway', 'f test', 'three groups', 'k groups', 'between subjects', 'post hoc'],
      needs: ['builtin-compare'],
      seeAlso: ['compare-independent', 'anova-factorial', 'nonparametric-kruskal'],
      questions: [
        'Three or more groups — do their means differ?',
        'F is significant, but which groups differ?',
        'Why not just run a t-test on every pair?',
      ],
    },
  ],
  rPackages: [],
  menu: [
    {
      howto: 'compare-one-sample',
      label: 'One-sample t-test…',
      run: 'oneSample',
      order: 10,
      inputs: [
        { name: 'x', kind: 'variables', label: 'Test variable', hint: 'The numeric measure whose mean you want to test.', multiple: false, types: ['numeric'] },
        { name: 'mu', kind: 'number', label: 'Test value', hint: 'The reference value to compare the mean against.', default: 0 },
        { name: 'weight', kind: 'variables', label: 'Weight cases by (optional)', optional: true, multiple: false, types: ['numeric'], hint: 'A survey weight (e.g. WTSSNR), so the test describes the population rather than the sample. Cancel this to count each case once; the caption names the weight used.' },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the table. Each one arrives as a live chart — the error bars, the data points and the mark are controls on the chart itself.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Distribution, with the test value marked' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'compare-independent',
      label: 'Independent-samples t-test…',
      run: 'independent',
      order: 20,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric measure whose mean you want to compare.', multiple: false, types: ['numeric'], unique: true },
        { name: 'g', kind: 'variables', label: 'Grouping variable', hint: 'The variable that identifies the groups; pick the two to compare next.', multiple: false, types: ['factor', 'string'], unique: true },
        { name: 'g1', kind: 'level', of: 'g', label: 'Group 1', hint: 'The first group. The mean difference is reported as Group 1 minus Group 2.' },
        { name: 'g2', kind: 'level', of: 'g', exclude: 'g1', label: 'Group 2', hint: 'The second group, compared against Group 1.' },
        { name: 'weight', kind: 'variables', label: 'Weight cases by (optional)', optional: true, multiple: false, types: ['numeric'], hint: 'A survey weight (e.g. WTSSNR), so the test describes the population rather than the sample. Cancel this to count each case once; the caption names the weight used.' },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the table. Each one arrives as a live chart — the error bars, the data points and the mark are controls on the chart itself.',
          multiple: true,
          optional: true,
          options: [
            { value: 'means', label: 'Group means with error bars' },
            { value: 'dist', label: 'Distribution by group' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'compare-paired',
      label: 'Paired-samples t-test…',
      run: 'paired',
      order: 30,
      inputs: [
        { name: 'x1', kind: 'variables', label: 'Variable 1', hint: 'The first of two measures on the same cases.', multiple: false, types: ['numeric'], unique: true },
        { name: 'x2', kind: 'variables', label: 'Variable 2', hint: 'The second measure, compared against the first.', multiple: false, types: ['numeric'], unique: true },
        { name: 'weight', kind: 'variables', label: 'Weight cases by (optional)', optional: true, multiple: false, types: ['numeric'], hint: 'A survey weight (e.g. WTSSNR), so the test describes the population rather than the sample. Cancel this to count each case once; the caption names the weight used.' },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the table. Each one arrives as a live chart — the error bars, the data points and the mark are controls on the chart itself.',
          multiple: true,
          optional: true,
          options: [
            { value: 'subjects', label: 'One line per case (before-after)' },
            { value: 'diff', label: 'Distribution of the differences' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'compare-oneway',
      label: 'One-way ANOVA…',
      run: 'oneway',
      order: 40,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome', hint: 'The numeric measure whose mean you want to compare.', multiple: false, types: ['numeric'], unique: true },
        { name: 'g', kind: 'variables', label: 'Factor', hint: 'The variable that splits cases into three or more groups.', multiple: false, types: ['factor', 'string'], unique: true },
        { name: 'groups', kind: 'level', of: 'g', multiple: true, optional: true, label: 'Groups to include (optional)', hint: 'Leave empty to use every group, or pick which groups to compare (e.g. 3 of 5 categories).' },
        { name: 'weight', kind: 'variables', label: 'Weight cases by (optional)', optional: true, multiple: false, types: ['numeric'], hint: 'A survey weight (e.g. WTSSNR), so the test describes the population rather than the sample. Cancel this to count each case once; the caption names the weight used.' },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the table. Each one arrives as a live chart — the error bars, the data points and the mark are controls on the chart itself.',
          multiple: true,
          optional: true,
          options: [
            { value: 'means', label: 'Group means with error bars' },
            { value: 'dist', label: 'Distribution by group' },
            { value: 'tukey', label: 'Pairwise differences (Tukey 95% CI)' },
          ],
          default: [],
        },
      ],
    },
  ],
};

// --- One-sample t-test -------------------------------------------------------

export async function oneSample(app, { x: name, mu, weight, plots }) {
  if (!name) return;
  const meta = await metaMap(app);
  const want = new Set([].concat(plots ?? []));
  // A chart drawn from the raw observations cannot honour a case weight — the host
  // computes its own summary from the values it is given. Rather than put an unweighted
  // picture beside a weighted table, the chart is skipped and says so.
  const rawOK = want.size > 0 && !weight;
  const rCode = `
    ${WEIGHTED_R}
    w <- wclean(${weight ? 'weight' : 'NULL'}, length(x))
    x <- as.numeric(x)
    ok <- is.finite(x) & !is.na(w); x <- x[ok]; w <- w[ok]
    if (length(x) < 2) stop("need at least 2 non-missing values")
    if (!is.finite(mu)) mu <- 0
    n <- sum(w); m <- wmean(x, w); s <- wsd(x, w)
    se <- s / sqrt(n); df <- n - 1
    t <- (m - mu) / se; tq <- qt(.975, df)
    list(n = n, mean = m, sd = s, mu = mu,
         diff = m - mu, t = t, df = df,
         p = 2 * pt(-abs(t), df), d = (m - mu) / s,
         lo = (m - mu) - tq * se, hi = (m - mu) + tq * se,
         rawX = ${rawOK && want.has('dist') ? 'x' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  await app.results.appendTable(
    {
      columns: ['Test value', 'N', 'Mean', 'SD', 'Mean diff.', 't', 'df', 'Sig. (2-tailed)', "Cohen's d", '95% CI of diff.'],
      rows: [[
        f(r.num1('mu'), 3), int(r.num1('n')), f(r.num1('mean'), 3), f(r.num1('sd'), 3), f(r.num1('diff'), 3),
        f(r.num1('t'), 3), fmtDf(r.num1('df')), fmtP(r.num1('p')), f(r.num1('d'), 3), ci(r.num1('lo'), r.num1('hi')),
      ]],
    },
    { caption: `One-Sample t-Test — ${label(meta, name)}${wSuffix(meta, weight)}` },
  );
  await weightNote(app, weight);

  if (want.has('dist')) {
    const raw = r.nums('rawX');
    if (!rawOK) await rawChartSkipped(app);
    else if (raw.length) {
      // The test asks whether the mean sits away from a value; the figure that answers it
      // is the distribution with BOTH marked, so the reader sees the gap in the units
      // they came for rather than as a t.
      await app.results.appendChart({
        kind: 'histogram',
        title: `${label(meta, name)} — distribution`,
        values: raw,
        axes: { x: { title: label(meta, name) }, y: { title: 'Count' } },
        guides: [
          { axis: 'x', at: r.num1('mu'), label: 'Test value' },
          { axis: 'x', at: r.num1('mean'), label: 'Mean' },
        ],
      });
    }
  }
}

// --- Independent-samples t-test (Levene + pooled + Welch) --------------------

/**
 * Independent-samples t-test — SPSS's two-row **Independent Samples Test** table
 * (#174l).
 *
 * This printed Welch only. That is the safer default, but it teaches the wrong
 * lesson: a methods lab walks students through reading F and Sig from "Levene's
 * Test for Equality of Variances" and *then* choosing which t row to read, and
 * the whole point of there being two rows is the choice. Levene's did exist, in
 * a separate Assumptions plugin — which is precisely the arrangement that hides
 * why the rows differ.
 *
 * The Levene here is **mean-centred**, because that is what SPSS's T-TEST
 * procedure reports and what the answer key will say. The standalone Assumptions
 * plugin runs the median-centred (Brown–Forsythe) variant, which is more robust
 * and gives a slightly different F — so the footnote says which is which rather
 * than leaving two numbers in one app unexplained.
 *
 * @param {object} app
 * @param {{y: string, g: string, weight?: string|null}} inputs
 */
export async function independent(app, { y: yName, g: gName, g1, g2, weight, plots }) {
  if (!yName || !gName) return;
  const meta = await metaMap(app);
  // The two groups are chosen in the dialog (SPSS's "Define Groups"), so a variable
  // with 3+ categories can be compared two-at-a-time. Inlined as R string literals;
  // when absent (an older script) fall back to the first two levels — the pre-picker
  // behaviour — so old logs replay unchanged.
  const want = new Set([].concat(plots ?? []));
  const rawOK = want.size > 0 && !weight;

  const g1want = g1 != null ? JSON.stringify(String(g1)) : 'NULL';
  const g2want = g2 != null ? JSON.stringify(String(g2)) : 'NULL';
  const rCode = `
    ${WEIGHTED_R}
    w <- wclean(${weight ? 'weight' : 'NULL'}, length(y))
    y <- as.numeric(y); g <- as.factor(g)
    ok <- is.finite(y) & !is.na(g) & !is.na(w); y <- y[ok]; g <- g[ok]; w <- w[ok]
    all_lv <- levels(g)
    g1w <- ${g1want}; g2w <- ${g2want}
    lv1 <- if (!is.null(g1w) && g1w %in% all_lv) g1w else all_lv[1]
    lv2 <- if (!is.null(g2w) && g2w %in% all_lv) g2w else all_lv[2]
    if (is.na(lv1) || is.na(lv2)) stop("the grouping variable needs at least 2 groups")
    if (lv1 == lv2) stop("pick two different groups to compare")
    keep <- g == lv1 | g == lv2; y <- y[keep]; g <- droplevels(g[keep]); w <- w[keep]
    lv <- c(lv1, lv2)  # explicit order: Group 1 first, so the difference is g1 - g2
    i1 <- g == lv[1]; i2 <- g == lv[2]
    n1 <- sum(w[i1]); n2 <- sum(w[i2])
    if (n1 < 2 || n2 < 2) stop("each group needs at least 2 cases")
    m1 <- wmean(y[i1], w[i1]); m2 <- wmean(y[i2], w[i2])
    v1 <- wvar(y[i1], w[i1]);  v2 <- wvar(y[i2], w[i2])
    tp <- wt2(n1, m1, v1, n2, m2, v2, 0.95, TRUE)
    tw <- wt2(n1, m1, v1, n2, m2, v2, 0.95, FALSE)

    # Levene's test IS a one-way ANOVA on each case's absolute deviation from its
    # own group's centre; centring on the MEAN is SPSS's t-test variant. The
    # ANOVA is written out so the weighted degrees of freedom are sum(w) - k,
    # which is what a frequency weight means — lm(weights=) would give n - k.
    z <- abs(y - ifelse(i1, m1, m2))
    zm1 <- wmean(z[i1], w[i1]); zm2 <- wmean(z[i2], w[i2])
    zgm <- wmean(z, w)
    ssb <- n1 * (zm1 - zgm)^2 + n2 * (zm2 - zgm)^2
    ssw <- (n1 - 1) * wvar(z[i1], w[i1]) + (n2 - 1) * wvar(z[i2], w[i2])
    ldf1 <- 1; ldf2 <- n1 + n2 - 2
    levF <- (ssb / ldf1) / (ssw / ldf2)
    levP <- pf(levF, ldf1, ldf2, lower.tail = FALSE)

    .sp <- sqrt(((n1 - 1) * v1 + (n2 - 1) * v2) / (n1 + n2 - 2))
    list(levels = lv, n = c(n1, n2), mean = c(m1, m2), sd = c(sqrt(v1), sqrt(v2)),
         levF = levF, levP = levP,
         tp = tp$t, dfp = tp$df, pp = tp$p, plo = tp$lo, phi = tp$hi, sep = tp$se,
         tw = tw$t, dfw = tw$df, pw = tw$p, wlo = tw$lo, whi = tw$hi, sew = tw$se,
         diff = tp$diff, d = tp$diff / .sp,
         rawY = ${rawOK ? 'y' : 'numeric(0)'},
         rawG = ${rawOK ? 'as.integer(g == lv[2]) + 1L' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const lv = r.strs('levels');
  const ws = wSuffix(meta, weight);
  await app.results.appendTable(
    {
      columns: ['Group', 'N', 'Mean', 'SD'],
      rows: lv.map((l, i) => [valueLabel(meta, gName, l), int(r.nums('n')[i]), f(r.nums('mean')[i], 3), f(r.nums('sd')[i], 3)]),
      rowHeaders: true,
    },
    { caption: `Group Statistics — ${label(meta, yName)} by ${label(meta, gName)}${ws}` },
  );

  const diff = f(r.num1('diff'), 3);
  await app.results.appendTable(
    {
      columns: [
        '',
        "Levene's F",
        'Levene Sig.',
        't',
        'df',
        'Sig. (2-tailed)',
        'Mean diff.',
        'Std. Error diff.',
        '95% CI of diff.',
      ],
      rows: [
        [
          'Equal variances assumed',
          f(r.num1('levF'), 3),
          fmtP(r.num1('levP')),
          f(r.num1('tp'), 3),
          fmtDf(r.num1('dfp')),
          fmtP(r.num1('pp')),
          diff,
          f(r.num1('sep'), 3),
          ci(r.num1('plo'), r.num1('phi')),
        ],
        [
          'Equal variances not assumed',
          '',
          '',
          f(r.num1('tw'), 3),
          fmtDf(r.num1('dfw')),
          fmtP(r.num1('pw')),
          diff,
          f(r.num1('sew'), 3),
          ci(r.num1('wlo'), r.num1('whi')),
        ],
      ],
      rowHeaders: true,
    },
    { caption: `Independent-Samples Test${ws}` },
  );
  const sig = r.num1('levP') < 0.05;
  await app.results.appendText(
    `Read Levene's test first. Here Sig. = ${fmtP(r.num1('levP'))}, so the variances ` +
      `${sig ? 'differ' : 'can be treated as equal'} — report the **equal variances ` +
      `${sig ? 'not ' : ''}assumed** row. Cohen's d = ${f(r.num1('d'), 3)} (pooled SD).\n\n` +
      "_Levene's is centred on the group means here, matching SPSS's t-test output. " +
      'Assumptions ▸ Homogeneity of variance runs the median-centred (Brown–Forsythe) ' +
      'variant, which is more robust and will give a slightly different F._',
  );
  await weightNote(app, weight);

  if (want.has('means') || want.has('dist')) {
    if (!rawOK) {
      await rawChartSkipped(app);
    } else {
      const lv = r.strs('levels');
      const byGroup = bucketRaw(r.nums('rawY'), r.nums('rawG'), 2);
      const labels = lv.map((l) => valueLabel(meta, gName, l));
      if (want.has('means')) {
        await app.results.appendChart(cellChartModel({
          cells: ['1', '2'],
          means: r.nums('mean'),
          raw: byGroup,
          labelFor: (_fi, lvl) => labels[Number(lvl) - 1] ?? lvl,
          title: `Mean ${label(meta, yName)} by ${label(meta, gName)}`,
          xTitle: label(meta, gName),
          yTitle: `Mean ${label(meta, yName)}`,
        }));
      }
      if (want.has('dist')) {
        // The means plot answers "how far apart?"; this one answers "could I have told
        // by looking?" — two groups that differ on average can overlap almost entirely,
        // and a bar chart of means is exactly the figure that hides it.
        await app.results.appendChart({
          kind: 'box',
          title: `${label(meta, yName)} by ${label(meta, gName)}`,
          groups: labels.map((lab, i) => ({ key: `g${i}`, label: lab, values: byGroup[i] })),
          axes: { x: { title: label(meta, gName) }, y: { title: label(meta, yName) } },
          view: { showPoints: true },
        });
      }
    }
  }
}

// --- Paired-samples t-test ---------------------------------------------------

export async function paired(app, { x1: n1, x2: n2, weight, plots }) {
  if (!n1 || !n2) return;
  const meta = await metaMap(app);
  const want = new Set([].concat(plots ?? []));
  const rawOK = want.size > 0 && !weight;
  const rCode = `
    ${WEIGHTED_R}
    w <- wclean(${weight ? 'weight' : 'NULL'}, length(x1))
    x1 <- as.numeric(x1); x2 <- as.numeric(x2)
    ok <- is.finite(x1) & is.finite(x2) & !is.na(w); x1 <- x1[ok]; x2 <- x2[ok]; w <- w[ok]
    if (length(x1) < 2) stop("need at least 2 complete pairs")
    d <- x1 - x2
    n <- sum(w); md <- wmean(d, w); sdd <- wsd(d, w)
    se <- sdd / sqrt(n); df <- n - 1
    t <- md / se; tq <- qt(.975, df)
    # The correlation between the two measures — SPSS's Paired Samples Correlations
    # table, which it prints between the descriptives and the test. It is not decoration:
    # a paired test is worth running precisely BECAUSE the two measures are related, and
    # r is what says how much the pairing bought. The weighted form is the same
    # covariance over the same weighted means the rest of this block already uses.
    v1 <- wvar(x1, w); v2 <- wvar(x2, w)
    cov12 <- if (all(w == 1)) stats::cov(x1, x2) else
      sum(w * (x1 - wmean(x1, w)) * (x2 - wmean(x2, w))) / (n - 1)
    rPair <- if (v1 > 0 && v2 > 0) cov12 / sqrt(v1 * v2) else NA_real_
    # Significance of r, from the same n the test uses.
    rT <- if (is.na(rPair) || abs(rPair) >= 1 || n <= 2) NA_real_ else
      rPair * sqrt((n - 2) / (1 - rPair^2))
    rP <- if (is.na(rT)) NA_real_ else 2 * pt(-abs(rT), n - 2)

    list(n = n, m1 = wmean(x1, w), m2 = wmean(x2, w), sd1 = wsd(x1, w), sd2 = wsd(x2, w),
         diff = md, sddiff = sdd, t = t, df = df, rPair = rPair, rP = rP,
         p = 2 * pt(-abs(t), df), lo = md - tq * se, hi = md + tq * se,
         rawX1 = ${rawOK && want.has('subjects') ? 'x1' : 'numeric(0)'},
         rawX2 = ${rawOK && want.has('subjects') ? 'x2' : 'numeric(0)'},
         rawD = ${rawOK && want.has('diff') ? 'd' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const ws = wSuffix(meta, weight);
  await app.results.appendTable(
    {
      columns: ['', 'N', 'Mean', 'SD'],
      rows: [
        [label(meta, n1), int(r.num1('n')), f(r.num1('m1'), 3), f(r.num1('sd1'), 3)],
        [label(meta, n2), int(r.num1('n')), f(r.num1('m2'), 3), f(r.num1('sd2'), 3)],
      ],
      rowHeaders: true,
    },
    { caption: `Paired Statistics${ws}` },
  );
  if (Number.isFinite(r.num1('rPair'))) {
    await app.results.appendTable(
      {
        columns: ['', 'N', 'Correlation', 'Sig.'],
        rows: [[
          `${label(meta, n1)} & ${label(meta, n2)}`,
          int(r.num1('n')), f(r.num1('rPair'), 3), fmtP(r.num1('rP')),
        ]],
        rowHeaders: true,
      },
      { caption: `Paired Samples Correlations${ws}` },
    );
  }
  await app.results.appendTable(
    {
      columns: ['Mean diff.', 'SD diff.', 't', 'df', 'Sig. (2-tailed)', "Cohen's d", '95% CI of diff.'],
      rows: [[
        f(r.num1('diff'), 3), f(r.num1('sddiff'), 3), f(r.num1('t'), 3), fmtDf(r.num1('df')), fmtP(r.num1('p')),
        f(r.num1('diff') / r.num1('sddiff'), 3), ci(r.num1('lo'), r.num1('hi')),
      ]],
    },
    { caption: `Paired-Samples t-Test — ${label(meta, n1)} vs ${label(meta, n2)}${ws}` },
  );
  await weightNote(app, weight);

  if (want.has('subjects') || want.has('diff')) {
    if (!rawOK) {
      await rawChartSkipped(app);
      return;
    }
  }
  if (want.has('subjects')) {
    const a = r.nums('rawX1');
    const b = r.nums('rawX2');
    if (a.length && a.length === b.length) {
      // The figure a paired design exists for: whether the cases moved TOGETHER. Two
      // means and a p-value cannot show that a third of the sample went the other way.
      if (a.length > SUBJECT_LINE_LIMIT) {
        await app.results.appendText(
          `_Per-case lines skipped: ${int(a.length)} pairs would be an unreadable thicket `
          + `(the limit is ${SUBJECT_LINE_LIMIT}). The distribution of the differences shows `
          + 'the same thing at this size._',
        );
      } else {
        await app.results.appendChart({
          kind: 'paired',
          title: `${label(meta, n1)} → ${label(meta, n2)}`,
          conditions: [{ key: 'c1', label: label(meta, n1) }, { key: 'c2', label: label(meta, n2) }],
          subjects: a.map((v, i) => ({ key: `s${i}`, label: `Case ${i + 1}`, values: [v, b[i]] })),
          axes: { x: { title: '' }, y: { title: label(meta, n1) } },
        });
      }
    }
  }
  if (want.has('diff')) {
    const d = r.nums('rawD');
    if (d.length) {
      // The quantity the test is actually about, with zero marked: a paired t asks
      // whether THIS distribution sits off zero, and this is that distribution.
      await app.results.appendChart({
        kind: 'histogram',
        title: `Differences (${label(meta, n1)} − ${label(meta, n2)})`,
        values: d,
        axes: { x: { title: 'Difference' }, y: { title: 'Count' } },
        guides: [
          { axis: 'x', at: 0, label: 'No change' },
          { axis: 'x', at: r.num1('diff'), label: 'Mean difference' },
        ],
      });
    }
  }
}

// --- One-way ANOVA -----------------------------------------------------------

export async function oneway(app, { y: yName, g: gName, groups, weight, plots }) {
  if (!yName || !gName) return;
  const meta = await metaMap(app);
  // Optional group subset (empty = all groups). Inlined as an R character vector so a
  // 5-category factor can be run on, say, 3 of its groups.
  const sel = Array.isArray(groups) && groups.length
    ? `c(${groups.map((v) => JSON.stringify(String(v))).join(', ')})`
    : 'character(0)';
  const want = new Set([].concat(plots ?? []));
  const rawOK = (want.has('means') || want.has('dist')) && !weight;

  const rCode = `
    ${WEIGHTED_R}
    w <- wclean(${weight ? 'weight' : 'NULL'}, length(y))
    y <- as.numeric(y); g <- as.factor(g)
    ok <- is.finite(y) & !is.na(g) & !is.na(w); y <- y[ok]; g <- g[ok]; w <- w[ok]
    sel <- ${sel}
    if (length(sel)) { keep <- as.character(g) %in% sel; y <- y[keep]; g <- g[keep]; w <- w[keep] }
    g <- droplevels(g)
    if (nlevels(g) < 2) stop("need at least 2 groups")
    lvs <- levels(g)
    gn  <- sapply(lvs, function(k) sum(w[g == k]))
    gm  <- sapply(lvs, function(k) wmean(y[g == k], w[g == k]))
    gv  <- sapply(lvs, function(k) wvar(y[g == k], w[g == k]))
    gsd <- sqrt(gv)
    # The one-way ANOVA written from group Ns, means and variances, so a frequency
    # weight lands in the degrees of freedom (sum(w) - k) where it belongs. At
    # w = 1 these are aov()'s own sums of squares.
    gmean <- wmean(y, w)
    ssb <- sum(gn * (gm - gmean)^2)
    ssw <- sum((gn - 1) * gv)
    k <- nlevels(g)
    df1 <- k - 1; df2 <- sum(gn) - k
    msb <- ssb / df1; msw <- ssw / df2
    Fval <- msb / msw
    p <- pf(Fval, df1, df2, lower.tail = FALSE)

    # Tukey HSD, from the same weighted quantities: the studentised-range interval
    # around each pairwise difference. ptukey/qtukey are base R, so the p-values
    # and the critical value are not hand-rolled — only the inputs are weighted.
    # The two sides are returned SEPARATELY rather than pasted into one string: the
    # host has the value labels and R does not, so pasting here is what printed "1-0"
    # in the post-hoc table while the descriptives above it said "high school".
    tukI <- character(0); tukJ <- character(0); tse <- numeric(0)
    tdiff <- numeric(0); tlo <- numeric(0); tup <- numeric(0); tp <- numeric(0)
    if (k >= 2) for (a in 1:(k - 1)) for (b in (a + 1):k) {
      d <- gm[b] - gm[a]
      se <- sqrt(msw / 2 * (1 / gn[a] + 1 / gn[b]))
      q <- abs(d) / se
      tukI <- c(tukI, lvs[b]); tukJ <- c(tukJ, lvs[a]); tse <- c(tse, se)
      tdiff <- c(tdiff, d)
      tlo <- c(tlo, d - qtukey(.95, k, df2) * se)
      tup <- c(tup, d + qtukey(.95, k, df2) * se)
      tp  <- c(tp, ptukey(q, k, df2, lower.tail = FALSE))
    }
    # --- Levene's test, mean-centred ------------------------------------------
    # The same variant the independent-samples t-test above reports, which is the one
    # SPSS prints and the one an answer key will say: a one-way ANOVA on the absolute
    # deviation from each group's own mean. (The Assumptions plugin runs the
    # median-centred Brown-Forsythe variant, which is more robust and gives a slightly
    # different F — the footnote below says which is which.)
    z    <- abs(y - gm[as.character(g)])
    zm   <- wmean(z, w)
    zgm  <- sapply(lvs, function(q) wmean(z[g == q], w[g == q]))
    zgv  <- sapply(lvs, function(q) wvar(z[g == q], w[g == q]))
    lssb <- sum(gn * (zgm - zm)^2)
    lssw <- sum((gn - 1) * zgv)
    levF <- if (lssw > 0) (lssb / df1) / (lssw / df2) else NA_real_
    levP <- if (is.na(levF)) NA_real_ else pf(levF, df1, df2, lower.tail = FALSE)

    # --- Robust tests, for when Levene says the variances differ ---------------
    # Welch and Brown-Forsythe both need every group to have a positive variance and
    # at least two cases; with a constant group the weights are infinite, so the pair
    # is reported as missing rather than as a number nobody could reproduce.
    robust_ok <- all(is.finite(gv)) && all(gv > 0) && all(gn > 1) && k >= 2
    welF <- NA_real_; welDf2 <- NA_real_; welP <- NA_real_
    bfF  <- NA_real_; bfDf2  <- NA_real_; bfP  <- NA_real_
    if (robust_ok) {
      wi    <- gn / gv
      swi   <- sum(wi)
      ybarW <- sum(wi * gm) / swi
      lam   <- sum((1 - wi / swi)^2 / (gn - 1)) / (k^2 - 1)
      welF   <- (sum(wi * (gm - ybarW)^2) / df1) / (1 + 2 * (k - 2) * lam)
      welDf2 <- 1 / (3 * lam)
      welP   <- pf(welF, df1, welDf2, lower.tail = FALSE)

      ci_   <- (1 - gn / sum(gn)) * gv
      bfF   <- ssb / sum(ci_)
      cw    <- ci_ / sum(ci_)
      bfDf2 <- 1 / sum(cw^2 / (gn - 1))
      bfP   <- pf(bfF, df1, bfDf2, lower.tail = FALSE)
    }

    # --- Effect sizes ----------------------------------------------------------
    # eta^2 is the share of total variance between groups and is biased upward;
    # epsilon^2 and omega^2 subtract the within-groups noise the F test already
    # measured, so they are the ones to quote. SPSS prints the same three (plus a
    # random-effects omega^2) with confidence intervals; these are the point
    # estimates only — see the footnote.
    sst  <- ssb + ssw
    eta2 <- ssb / sst
    eps2 <- (ssb - df1 * msw) / sst
    om2  <- (ssb - df1 * msw) / (sst + msw)

    list(levels = lvs, gn = gn, gmean = gm, gsd = gsd,
         df1 = df1, df2 = df2, ssb = ssb, ssw = ssw, msb = msb, msw = msw,
         Fval = Fval, p = p, eta2 = eta2, eps2 = eps2, om2 = om2,
         levF = levF, levP = levP,
         welF = welF, welDf2 = welDf2, welP = welP,
         bfF = bfF, bfDf2 = bfDf2, bfP = bfP,
         tukI = tukI, tukJ = tukJ, tukSE = tse,
         tukDiff = tdiff, tukLo = tlo, tukUp = tup, tukP = tp,
         rawY = ${rawOK ? 'y' : 'numeric(0)'},
         rawG = ${rawOK ? 'match(as.character(g), lvs)' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const lv = r.strs('levels');
  const ws = wSuffix(meta, weight);
  await app.results.appendTable(
    {
      columns: ['Group', 'N', 'Mean', 'SD'],
      rows: lv.map((l, i) => [valueLabel(meta, gName, l), int(r.nums('gn')[i]), f(r.nums('gmean')[i], 3), f(r.nums('gsd')[i], 3)]),
      rowHeaders: true,
    },
    { caption: `Descriptives — ${label(meta, yName)} by ${label(meta, gName)}${ws}` },
  );
  const ssb = r.num1('ssb');
  const ssw = r.num1('ssw');
  const df1 = r.num1('df1');
  const df2 = r.num1('df2');

  // SPSS's order, so the two outputs can be read side by side: Descriptives, then
  // homogeneity, then the ANOVA, then effect sizes, then the robust tests, then the
  // post-hoc comparisons.
  if (Number.isFinite(r.num1('levF'))) {
    await app.results.appendTable(
      {
        columns: ['', 'Levene Statistic', 'df1', 'df2', 'Sig.'],
        rows: [['Based on Mean', f(r.num1('levF'), 3), int(df1), int(df2), fmtP(r.num1('levP'))]],
        rowHeaders: true,
      },
      { caption: `Test of Homogeneity of Variances — ${label(meta, yName)}${ws}` },
    );
  }

  await app.results.appendTable(
    {
      columns: ['', 'Sum of Squares', 'df', 'Mean Square', 'F', 'Sig.'],
      rows: [
        ['Between Groups', f(ssb, 3), int(df1), f(r.num1('msb'), 3), f(r.num1('Fval'), 3), fmtP(r.num1('p'))],
        ['Within Groups', f(ssw, 3), int(df2), f(r.num1('msw'), 3), '', ''],
        ['Total', f(ssb + ssw, 3), int(df1 + df2), '', '', ''],
      ],
      rowHeaders: true,
    },
    { caption: `ANOVA${ws}` },
  );
  await app.results.appendTable(
    {
      columns: ['', 'Point Estimate'],
      rows: [
        ['Eta-squared', f(r.num1('eta2'), 3)],
        ['Epsilon-squared', f(r.num1('eps2'), 3)],
        ['Omega-squared (fixed-effect)', f(r.num1('om2'), 3)],
      ],
      rowHeaders: true,
    },
    { caption: `ANOVA Effect Sizes${ws}` },
  );

  if (Number.isFinite(r.num1('welF'))) {
    await app.results.appendTable(
      {
        columns: ['', 'Statistic', 'df1', 'df2', 'Sig.'],
        rows: [
          ['Welch', f(r.num1('welF'), 3), int(df1), f(r.num1('welDf2'), 3), fmtP(r.num1('welP'))],
          ['Brown-Forsythe', f(r.num1('bfF'), 3), int(df1), f(r.num1('bfDf2'), 3), fmtP(r.num1('bfP'))],
        ],
        rowHeaders: true,
      },
      { caption: `Robust Tests of Equality of Means — ${label(meta, yName)}${ws}` },
    );
  }

  const tukI = r.strs('tukI');
  if (tukI.length) {
    const tukJ = r.strs('tukJ');
    const diff = r.nums('tukDiff');
    const tp = r.nums('tukP');
    // SPSS's column set, and its star: the mean difference is flagged when the Tukey-
    // adjusted p clears .05, with the footnote that says so. The difference carries
    // the star, not the p, because that is where a reader looks for it.
    const starred = (v, i) => `${f(v, 3)}${tp[i] < 0.05 ? '*' : ''}`;
    await app.results.appendTable(
      {
        columns: ['(I) Group', '(J) Group', 'Mean Difference (I-J)', 'Std. Error', 'Sig.', '95% Confidence Interval'],
        rows: tukI.map((a, i) => [
          valueLabel(meta, gName, a),
          valueLabel(meta, gName, tukJ[i]),
          starred(diff[i], i),
          f(r.nums('tukSE')[i], 3),
          fmtP(tp[i]),
          ci(r.nums('tukLo')[i], r.nums('tukUp')[i]),
        ]),
        rowHeaders: true,
      },
      { caption: `Multiple Comparisons — ${label(meta, yName)}${ws}` },
    );
    await app.results.appendText(
      '\* The mean difference is significant at the 0.05 level. Each pair is listed **once**, '
      + 'as (I) minus (J); SPSS lists every pair twice, the second being the same difference '
      + 'with its sign flipped.',
    );
  }
  await app.results.appendText(
    "**Levene's test** asks whether the groups' spreads are equal. If its Sig. is above "
    + '.05 read the ANOVA above; if it is below, read **Welch** instead, which does not '
    + 'assume equal variances (Brown-Forsythe is the same idea with a different '
    + 'correction). This Levene is mean-centred, matching the t-test above and SPSS; the '
    + 'Assumptions plugin runs the median-centred variant and will give a slightly '
    + 'different F.\n\n'
    + '**η²** is the share of total variance lying between groups and is biased upward; '
    + '**ε²** and **ω²** subtract the within-group noise and are the ones to quote. SPSS '
    + 'prints these three with 95% confidence intervals and adds a random-effects ω²; '
    + 'these are the point estimates only.',
  );
  await weightNote(app, weight);

  // --- charts ---------------------------------------------------------------
  const lvs = r.strs('levels');
  const gLabels = lvs.map((l) => valueLabel(meta, gName, l));
  if (want.has('means') || want.has('dist')) {
    if (!rawOK) {
      await rawChartSkipped(app);
    } else {
      const byGroup = bucketRaw(r.nums('rawY'), r.nums('rawG'), lvs.length);
      if (want.has('means')) {
        await app.results.appendChart(cellChartModel({
          cells: lvs.map((_, i) => String(i + 1)),
          means: r.nums('gmean'),
          raw: byGroup,
          labelFor: (_fi, lvl) => gLabels[Number(lvl) - 1] ?? lvl,
          title: `Mean ${label(meta, yName)} by ${label(meta, gName)}`,
          xTitle: label(meta, gName),
          yTitle: `Mean ${label(meta, yName)}`,
        }));
      }
      if (want.has('dist')) {
        await app.results.appendChart({
          kind: 'box',
          title: `${label(meta, yName)} by ${label(meta, gName)}`,
          groups: gLabels.map((lab, i) => ({ key: `g${i}`, label: lab, values: byGroup[i] })),
          axes: { x: { title: label(meta, gName) }, y: { title: label(meta, yName) } },
          view: { showPoints: true },
        });
      }
    }
  }
  if (want.has('tukey')) {
    // The post-hoc table, as the figure it always wanted to be. Nothing new is computed:
    // these are the same studentised-range intervals printed above, which is the point —
    // "which groups differ, and by how much" is a question about differences, and a plot
    // of group MEANS makes the reader estimate them by eye. Two means whose error bars
    // overlap can still differ significantly.
    const diff = r.nums('tukDiff');
    const lo = r.nums('tukLo');
    const hi = r.nums('tukUp');
    const tI = r.strs('tukI');
    const tJ = r.strs('tukJ');
    const pairs = diff.map((d, i) => ({
      label: `${valueLabel(meta, gName, tI[i])} − ${valueLabel(meta, gName, tJ[i])}`,
      diff: d,
      lo: lo[i],
      hi: hi[i],
    }));
    if (pairs.length) {
      await app.results.appendChart(pairsForestModel({
        pairs,
        title: `Pairwise differences in ${label(meta, yName)} (Tukey HSD)`,
        xTitle: `Difference in mean ${label(meta, yName)}`,
        valueHeading: 'Difference [95% CI]',
      }));
    }
  }
}

// --- helpers -----------------------------------------------------------------

/** The " — weighted by X" a caption carries so no result is ambiguous about which
 * population it describes. There is no global weight mode to forget you left on. */
function wSuffix(meta, weight) {
  return weight ? ` — weighted by ${meta.get(weight)?.label ?? weight}` : '';
}

/** Say what the weight did to N, once, under the tables it changed. */
async function weightNote(app, weight) {
  if (!weight) return;
  await app.results.appendText(
    `_N is the sum of ${weight}, not a head count, and the degrees of freedom follow it: ` +
      'the weight is read as a frequency weight, so a case weighted 2.5 counts as two and a half cases._',
  );
}

/**
 * Variable metadata as a Map, fetched. The stdlib's `metaMap` shapes an array that the
 * caller already has; this one does the host round-trip too, which is why it stays local.
 */
const metaMap = async (app) => metaMapOf(await app.data.getVariableMeta());

function label(meta, name) {
  return meta.get(name)?.label || name;
}

/**
 * Why a chart is missing when a weight is on.
 *
 * The raw-observation charts hand the host the values and let it compute the summary —
 * that is what makes the error bars a control rather than a baked decision. The host has
 * no weights, so under a case weight those charts would describe the SAMPLE while the
 * table beside them describes the population. Saying so is better than drawing it, and
 * far better than drawing it silently.
 */
async function rawChartSkipped(app) {
  await app.results.appendText(
    '_Charts skipped: they are drawn from the individual observations, which cannot carry '
    + 'the case weight — an unweighted picture beside a weighted table would contradict it. '
    + 'Run without the weight to see the distributions._',
  );
}

function valueLabel(meta, name, code) {
  return meta.get(name)?.valueLabels?.[code] ?? code;
}

const fmtDf = (d) => (Number.isFinite(d) ? (Number.isInteger(d) ? String(d) : d.toFixed(2)) : '—');
