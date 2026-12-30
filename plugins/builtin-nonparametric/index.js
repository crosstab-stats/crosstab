/**
 * @file plugins/builtin-nonparametric/index.js
 * Built-in plugin: the **Nonparametric** menu — rank-based tests, the
 * ordinal/non-normal partners to the t-tests and ANOVA in Comparison.
 *
 *  - Mann-Whitney U (two independent groups)
 *  - Wilcoxon signed-rank (two paired variables)
 *  - Kruskal-Wallis (three or more independent groups)
 *
 * Base R (wilcox.test / kruskal.test) plus a manual rank/Z computation so the
 * output matches SPSS: a ranks table, the test statistic, the normal-approx Z,
 * the asymptotic p, and an effect size (r = |Z|/√N, or ε² for Kruskal-Wallis).
 * User-missing codes are recoded to NA first.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, rounded: int, metaMap: metaMapOf, unpackR: flat, bucketRaw, SUBJECT_LINE_LIMIT } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-nonparametric',
  name: 'Nonparametric Tests',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Nonparametric',
  keywords: ['mann-whitney', 'wilcoxon', 'kruskal-wallis', 'rank', 'ordinal', 'nonparametric'],
  disciplines: ['Sport Performance Analysis', 'Psychology', 'Public Health', 'Nutrition, Food & Dietetics', 'Gerontology', 'Sociology'],

  howto:
    'GUI: Nonparametric ▸ Mann-Whitney U / Wilcoxon signed-rank / Kruskal-Wallis…, then pick the variables. ' +
    'You get a ranks table, the test statistic, normal-approx Z, asymptotic p, and an effect size.\n' +
    'Syntax: run builtin-nonparametric.mannWhitney {"y": "score", "g": "group"}\n' +
    'Syntax: run builtin-nonparametric.wilcoxon {"x1": "before", "x2": "after"}\n' +
    'Syntax: run builtin-nonparametric.kruskal {"y": "score", "g": "group"}\n' +
    '  • mannWhitney / kruskal: y — test variable; g — grouping variable (2 groups vs 3+).\n' +
    '  • wilcoxon: x1 / x2 — two paired measures on the same cases.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'nonparametric-mannwhitney',
      title: 'Mann-Whitney U (two groups)',
      category: 'Nonparametric',
      keywords: ['mann whitney', 'mannwhitney', 'u test', 'rank', 'nonparametric', 'two groups', 'distribution free', 'ordinal'],
      needs: ['builtin-nonparametric'],
      seeAlso: ['compare-independent', 'nonparametric-kruskal', 'regression-assumptions'],
      questions: [
        'Two groups, but the data is not normal — what do I run?',
        'What is the rank-based version of the independent-samples t-test?',
      ],
    },
    {
      id: 'nonparametric-wilcoxon',
      title: 'Wilcoxon signed-rank (paired)',
      category: 'Nonparametric',
      keywords: ['wilcoxon', 'signed rank', 'paired', 'nonparametric', 'before after', 'same subjects', 'rank'],
      needs: ['builtin-nonparametric'],
      seeAlso: ['compare-paired', 'nonparametric-mannwhitney'],
      questions: [
        'Paired measures that are not normal — what do I run?',
        'What is the rank-based version of the paired t-test?',
      ],
    },
    {
      id: 'nonparametric-kruskal',
      title: 'Kruskal-Wallis (k groups)',
      category: 'Nonparametric',
      keywords: ['kruskal', 'wallis', 'k groups', 'nonparametric', 'rank', 'anova alternative', 'three groups', 'ordinal'],
      needs: ['builtin-nonparametric'],
      seeAlso: ['compare-oneway', 'nonparametric-mannwhitney'],
      questions: [
        'Three or more groups without assuming normality — what do I run?',
        'What is the rank-based version of one-way ANOVA?',
      ],
    },
  ],
  rPackages: [],
  menu: [
    {
      howto: 'nonparametric-mannwhitney',
      label: 'Mann-Whitney U (2 groups)…',
      run: 'mannWhitney',
      order: 10,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Test variable', hint: 'The numeric or ordinal measure whose ranks you compare.', multiple: false, types: ['numeric'], unique: true },
        { name: 'g', kind: 'variables', label: 'Groups', hint: 'The variable that splits cases into groups; pick the two to compare next.', multiple: false, types: ['factor', 'string'], unique: true },
        { name: 'g1', kind: 'level', of: 'g', label: 'Group 1', hint: 'The first group to compare. A variable with more than two groups can now be compared two at a time rather than being refused.' },
        { name: 'g2', kind: 'level', of: 'g', exclude: 'g1', label: 'Group 2', hint: 'The second group, compared against Group 1.' },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want. A rank test is read off the distributions, so that is what these draw.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Distribution by group (box plot)' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'nonparametric-wilcoxon',
      label: 'Wilcoxon signed-rank (paired)…',
      run: 'wilcoxon',
      order: 20,
      inputs: [
        { name: 'x1', kind: 'variables', label: 'Variable 1', hint: 'The first of two repeated measures on the same cases.', multiple: false, types: ['numeric'], unique: true },
        { name: 'x2', kind: 'variables', label: 'Variable 2', hint: 'The second measure, compared against the first.', multiple: false, types: ['numeric'], unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want beside the table.',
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
      howto: 'nonparametric-kruskal',
      label: 'Kruskal-Wallis (k groups)…',
      run: 'kruskal',
      order: 30,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Test variable', hint: 'The numeric or ordinal measure whose ranks you compare.', multiple: false, types: ['numeric'], unique: true },
        { name: 'g', kind: 'variables', label: 'Groups', hint: 'The variable that splits cases into three or more groups.', multiple: false, types: ['factor', 'string'], unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the charts you want. A rank test is read off the distributions, so that is what these draw.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Distribution by group (box plot)' },
          ],
          default: [],
        },
      ],
    },
  ],
};

// --- Mann-Whitney U ----------------------------------------------------------

export async function mannWhitney(app, { y: yName, g: gName, g1, g2, plots }) {
  if (!yName || !gName) return;
  const wantDist = [].concat(plots ?? []).includes('dist');
  const g1want = g1 != null && g1 !== '' ? JSON.stringify(String(g1)) : 'NULL';
  const g2want = g2 != null && g2 !== '' ? JSON.stringify(String(g2)) : 'NULL';
  const meta = await metaMap(app);
  const rCode = `
    y <- as.numeric(y); g <- as.factor(g)
    ok <- is.finite(y) & !is.na(g); y <- y[ok]; g <- droplevels(g[ok])
    lv <- levels(g)
    if (length(lv) < 2) stop("the grouping variable needs at least 2 groups")
    # Two of k, chosen in the dialog — a three-category variable used to be refused
    # outright, so the only way to test two of its groups was to recode the data (#187).
    g1w <- ${g1want}; g2w <- ${g2want}
    lv1 <- if (!is.null(g1w) && g1w %in% lv) g1w else lv[1]
    lv2 <- if (!is.null(g2w) && g2w %in% lv) g2w else lv[2]
    if (lv1 == lv2) stop("pick two different groups to compare")
    keep <- g == lv1 | g == lv2
    y <- y[keep]; g <- factor(as.character(g[keep]), levels = c(lv1, lv2)); lv <- levels(g)
    # Ranks are computed AFTER the subset: a Mann-Whitney on two of five groups must
    # rank within those two, not inherit ranks from cases that are not in the test.
    rk <- rank(y)
    n1 <- sum(g == lv[1]); n2 <- sum(g == lv[2]); N <- n1 + n2
    R1 <- sum(rk[g == lv[1]]); R2 <- sum(rk[g == lv[2]])
    U1 <- R1 - n1 * (n1 + 1) / 2; U <- min(U1, n1 * n2 - U1)
    mU <- n1 * n2 / 2
    tt <- table(rk); tieTerm <- sum(tt^3 - tt)
    sU <- sqrt((n1 * n2 / 12) * ((N + 1) - tieTerm / (N * (N - 1))))
    Z <- (U1 - mU) / sU
    p <- 2 * pnorm(-abs(Z))
    list(levels = lv, n = c(n1, n2), meanRank = c(R1 / n1, R2 / n2), sumRank = c(R1, R2),
         U = U, W = min(R1, R2), Z = Z, p = p, r = abs(Z) / sqrt(N),
         rawY = ${wantDist ? 'y' : 'numeric(0)'},
         rawG = ${wantDist ? 'as.integer(g == lv[2]) + 1L' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const lv = r.strs('levels');
  await app.results.appendTable(
    {
      columns: ['Group', 'N', 'Mean Rank', 'Sum of Ranks'],
      rows: lv.map((l, i) => [valueLabel(meta, gName, l), int(r.nums('n')[i]), f(r.nums('meanRank')[i], 2), f(r.nums('sumRank')[i], 2)]),
      rowHeaders: true,
    },
    { caption: `Ranks — ${label(meta, yName)} by ${label(meta, gName)}` },
  );
  await app.results.appendTable(
    {
      columns: ['Mann-Whitney U', 'Wilcoxon W', 'Z', 'Asymp. Sig. (2-tailed)', 'Effect size r'],
      rows: [[f(r.num1('U'), 1), f(r.num1('W'), 1), f(r.num1('Z'), 3), fmtP(r.num1('p')), f(r.num1('r'), 3)]],
    },
    { caption: 'Mann-Whitney U Test' },
  );

  if (wantDist) {
    // A rank test is a statement about the DISTRIBUTIONS, so the figure is the
    // distributions. A bar of means would be the one chart that contradicts the test
    // being run — the whole reason to reach for a rank test is that the mean is not
    // the summary you trust here.
    const raw = bucketRaw(r.nums('rawY'), r.nums('rawG'), 2);
    const groups = lv.map((l) => valueLabel(meta, gName, l))
      .map((lab, i) => ({ key: `g${i}`, label: String(lab), values: raw[i] || [] }))
      .filter((g) => g.values.length);
    if (groups.length) {
      await app.results.appendChart({
        kind: 'box',
        title: `${label(meta, yName)} by ${label(meta, gName)}`,
        groups,
        axes: { x: { title: label(meta, gName) }, y: { title: label(meta, yName) } },
        view: { showPoints: groups.every((g) => g.values.length <= 60) },
      });
    }
  }
}

// --- Wilcoxon signed-rank ----------------------------------------------------

export async function wilcoxon(app, { x1: n1, x2: n2, plots }) {
  if (!n1 || !n2) return;
  const wantP = new Set([].concat(plots ?? []));
  const wantPairs = wantP.has('subjects');
  const wantDiff = wantP.has('diff');
  const meta = await metaMap(app);
  const rCode = `
    x1 <- as.numeric(x1); x2 <- as.numeric(x2)
    ok <- is.finite(x1) & is.finite(x2); x1 <- x1[ok]; x2 <- x2[ok]
    d <- x2 - x1; nz <- d[d != 0]; ties <- sum(d == 0)
    n <- length(nz)
    if (n < 1) stop("no non-tied pairs to test")
    rk <- rank(abs(nz))
    neg <- d < 0 & d != 0; pos <- d > 0
    nNeg <- sum(neg); nPos <- sum(pos)
    sumNeg <- sum(rank(abs(nz))[nz < 0]); sumPos <- sum(rank(abs(nz))[nz > 0])
    Tstat <- min(sumNeg, sumPos)
    mT <- n * (n + 1) / 4
    tg <- table(rk); tieTerm <- sum(tg^3 - tg)
    sT <- sqrt(n * (n + 1) * (2 * n + 1) / 24 - tieTerm / 48)
    Z <- (sumPos - mT) / sT
    p <- 2 * pnorm(-abs(Z))
    list(nNeg = nNeg, nPos = nPos, ties = ties,
         mrNeg = if (nNeg) sum(rank(abs(nz))[nz < 0]) / nNeg else 0,
         mrPos = if (nPos) sum(rank(abs(nz))[nz > 0]) / nPos else 0,
         srNeg = sumNeg, srPos = sumPos, Z = Z, p = p, r = abs(Z) / sqrt(n),
         rawX1 = ${wantPairs ? 'x1' : 'numeric(0)'}, rawX2 = ${wantPairs ? 'x2' : 'numeric(0)'},
         rawD = ${wantDiff ? 'd' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  await app.results.appendTable(
    {
      columns: ['', 'N', 'Mean Rank', 'Sum of Ranks'],
      rows: [
        ['Negative ranks', int(r.num1('nNeg')), f(r.num1('mrNeg'), 2), f(r.num1('srNeg'), 2)],
        ['Positive ranks', int(r.num1('nPos')), f(r.num1('mrPos'), 2), f(r.num1('srPos'), 2)],
        ['Ties', int(r.num1('ties')), '', ''],
      ],
      rowHeaders: true,
    },
    { caption: `Ranks — ${label(meta, n2)} − ${label(meta, n1)}` },
  );
  await app.results.appendTable(
    {
      columns: ['Z', 'Asymp. Sig. (2-tailed)', 'Effect size r'],
      rows: [[f(r.num1('Z'), 3), fmtP(r.num1('p')), f(r.num1('r'), 3)]],
    },
    { caption: `Wilcoxon Signed-Rank Test — ${label(meta, n1)} vs ${label(meta, n2)}` },
  );

  if (wantPairs) {
    const a = r.nums('rawX1');
    const b = r.nums('rawX2');
    if (a.length && a.length === b.length) {
      if (a.length > SUBJECT_LINE_LIMIT) {
        await app.results.appendText(
          `_Per-case lines skipped: ${int(a.length)} pairs would be an unreadable thicket `
          + `(the limit is ${SUBJECT_LINE_LIMIT})._`,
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
  if (wantDiff) {
    const d = r.nums('rawD');
    if (d.length) {
      // The signed differences are what the test ranks, so this is the test's own
      // quantity — with zero marked, which is the hypothesis.
      await app.results.appendChart({
        kind: 'histogram',
        title: `Differences (${label(meta, n2)} − ${label(meta, n1)})`,
        values: d,
        axes: { x: { title: 'Difference' }, y: { title: 'Count' } },
        guides: [{ axis: 'x', at: 0, label: 'No change' }],
      });
    }
  }
}

// --- Kruskal-Wallis ----------------------------------------------------------

export async function kruskal(app, { y: yName, g: gName, plots }) {
  const wantDist = [].concat(plots ?? []).includes('dist');
  if (!yName || !gName) return;
  const meta = await metaMap(app);
  const rCode = `
    y <- as.numeric(y); g <- as.factor(g)
    ok <- is.finite(y) & !is.na(g); y <- y[ok]; g <- droplevels(g[ok])
    k <- nlevels(g); N <- length(y)
    if (k < 2) stop("need at least 2 groups")
    kt <- kruskal.test(y ~ g)
    rk <- rank(y)
    list(levels = levels(g), n = as.integer(tapply(y, g, length)),
         meanRank = as.numeric(tapply(rk, g, mean)),
         H = unname(kt$statistic), df = unname(kt$parameter), p = kt$p.value,
         eps2 = max(0, (unname(kt$statistic) - k + 1) / (N - k)),
         rawY = ${wantDist ? 'y' : 'numeric(0)'},
         rawG = ${wantDist ? 'match(as.character(g), levels(g))' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);
  const lv = r.strs('levels');
  await app.results.appendTable(
    {
      columns: ['Group', 'N', 'Mean Rank'],
      rows: lv.map((l, i) => [valueLabel(meta, gName, l), int(r.nums('n')[i]), f(r.nums('meanRank')[i], 2)]),
      rowHeaders: true,
    },
    { caption: `Ranks — ${label(meta, yName)} by ${label(meta, gName)}` },
  );
  await app.results.appendTable(
    {
      columns: ['Kruskal-Wallis H', 'df', 'Asymp. Sig.', 'Effect size ε²'],
      rows: [[f(r.num1('H'), 3), int(r.num1('df')), fmtP(r.num1('p')), f(r.num1('eps2'), 3)]],
    },
    { caption: 'Kruskal-Wallis Test' },
  );

  if (wantDist) {
    // A rank test is a statement about the DISTRIBUTIONS, so the figure is the
    // distributions. A bar of means would be the one chart that contradicts the test
    // being run — the whole reason to reach for a rank test is that the mean is not
    // the summary you trust here.
    const raw = bucketRaw(r.nums('rawY'), r.nums('rawG'), lv.length);
    const groups = lv.map((l) => valueLabel(meta, gName, l))
      .map((lab, i) => ({ key: `g${i}`, label: String(lab), values: raw[i] || [] }))
      .filter((g) => g.values.length);
    if (groups.length) {
      await app.results.appendChart({
        kind: 'box',
        title: `${label(meta, yName)} by ${label(meta, gName)}`,
        groups,
        axes: { x: { title: label(meta, gName) }, y: { title: label(meta, yName) } },
        view: { showPoints: groups.every((g) => g.values.length <= 60) },
      });
    }
  }
}

// --- helpers -----------------------------------------------------------------

/**
 * Variable metadata as a Map, fetched. The stdlib's `metaMap` shapes an array that the
 * caller already has; this one does the host round-trip too, which is why it stays local.
 */
const metaMap = async (app) => metaMapOf(await app.data.getVariableMeta());
function label(meta, name) {
  return meta.get(name)?.label || name;
}
function valueLabel(meta, name, code) {
  return meta.get(name)?.valueLabels?.[code] ?? code;
}
