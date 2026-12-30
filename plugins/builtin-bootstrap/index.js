/**
 * @file plugins/builtin-bootstrap/index.js
 * Built-in plugin: Resampling ▸ Bootstrap the mean.
 *
 * Resamples a numeric variable with replacement `reps` times, takes each
 * resample's mean, and **emits those means as a new (active) dataset** via
 * `app.data.create` — so you can immediately plot/describe the bootstrap
 * distribution. Also reports the observed mean, bootstrap SE, and a 95%
 * percentile CI. The "analyses are data sources too" pattern.
 *
 * Declarative plugin: the manifest declares the variable + resample-count inputs;
 * the host binds them in R as `x` (a vector) and `reps` (a number).
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, ci, labelOf, metaMap, rStr, rounded, unpackR } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-bootstrap',
  name: 'Bootstrap',
  version: '0.2.0',
  apiVersion: '0.1.0',
  category: 'Resampling',
  keywords: ['resample', 'bootstrap', 'ci', 'confidence'],
  disciplines: ['Sport Performance Analysis', 'Psychology', 'Social Science', 'Public Health'],

  howto:
    'GUI: Resampling ▸ pick a method (Bootstrap the mean / a statistic / a correlation, Permutation test, or Power by simulation). You get the estimate, bootstrap SE, and a 95% percentile CI (the mean bootstrap also emits the resample means as a new dataset).\n' +
    'Syntax: run builtin-bootstrap.run {"x": "income", "reps": 2000}\n' +
    'Syntax: run builtin-bootstrap.bootStatistic {"x": "income", "stat": "mean", "reps": 2000}\n' +
    'Syntax: run builtin-bootstrap.permutation {"y": "score", "group": "condition", "stat": "mean", "reps": 5000}\n' +
    '  • x / y — the numeric variable; reps — number of resamples (default 2000) or permutations (5000).\n' +
    '  • stat — bootStatistic: "mean"|"median"|"sd"|"var"|"IQR"|"trim"; permutation: "mean"|"median".\n' +
    '  • other actions: Bootstrap a correlation — run builtin-bootstrap.bootCorr {"x": "x", "y": "y", "reps": 2000}; Power by simulation — run builtin-bootstrap.power {"n": 30, "d": 0.5, "alpha": 0.05, "reps": 2000}.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'bootstrap-mean',
      title: 'Bootstrap the mean',
      category: 'Resampling',
      keywords: ['bootstrap', 'resample', 'mean', 'confidence interval', 'percentile', 'standard error', 'reps', 'simulation'],
      needs: ['builtin-bootstrap'],
      seeAlso: ['bootstrap-statistic', 'bootstrap-permutation', 'descriptives-explore'],
      questions: [
        'How do I get uncertainty without relying on a formula?',
        'How do I resample the data itself?',
      ],
    },
    {
      id: 'bootstrap-statistic',
      title: 'Bootstrap a statistic',
      category: 'Resampling',
      keywords: ['bootstrap', 'median', 'sd', 'variance', 'iqr', 'trimmed', 'statistic', 'confidence interval', 'resample'],
      needs: ['builtin-bootstrap'],
      seeAlso: ['bootstrap-mean', 'bootstrap-correlation'],
      questions: [
        'Can I bootstrap something other than the mean?',
        'How do I resample a statistic of my choice?',
      ],
    },
    {
      id: 'bootstrap-correlation',
      title: 'Bootstrap a correlation',
      category: 'Resampling',
      keywords: ['bootstrap', 'correlation', 'confidence interval', 'resample', 'r'],
      needs: ['builtin-bootstrap'],
      seeAlso: ['correlation-bivariate', 'bootstrap-statistic'],
      questions: [
        'How do I get a resampled interval for a correlation?',
      ],
    },
    {
      id: 'bootstrap-permutation',
      title: 'Permutation test (two groups)',
      category: 'Resampling',
      keywords: ['permutation', 'randomisation', 'randomization', 'exact', 'shuffle', 'two groups', 'nonparametric', 'resample'],
      needs: ['builtin-bootstrap'],
      seeAlso: ['compare-independent', 'nonparametric-mannwhitney', 'bootstrap-mean'],
      questions: [
        'How do I test a group difference by shuffling the labels?',
        'What does a permutation test actually do?',
      ],
    },
    {
      id: 'bootstrap-power',
      title: 'Power by simulation (t-test)',
      category: 'Resampling',
      keywords: ['power', 'simulation', 'sample size', 'effect size', 'planning', 'ttest', 'design', 'n'],
      needs: ['builtin-bootstrap'],
      seeAlso: ['compare-independent', 'bootstrap-permutation'],
      questions: [
        'How often would a study of this size detect the effect?',
        'How do I estimate power by simulating it?',
      ],
    },
  ],
  rPackages: ['boot'],
  menu: [
    {
      howto: 'bootstrap-mean',
      label: 'Bootstrap the mean…',
      run: 'run',
      order: 10,
      inputs: [
        { name: 'x', kind: 'variables', hint: 'The numeric variable whose mean you want a robust interval for.', types: ['numeric'], multiple: false },
        { name: 'reps', kind: 'number', label: 'Number of resamples', hint: 'How many bootstrap samples to draw; more gives a smoother estimate.', default: 2000 },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want. Showing the sampling distribution is the whole argument of the method.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Bootstrap distribution, with the interval marked' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'bootstrap-statistic',
      label: 'Bootstrap a statistic…',
      run: 'bootStatistic',
      order: 20,
      inputs: [
        { name: 'x', kind: 'variables', label: 'Variable', hint: 'The numeric variable to summarize and get an interval for.', multiple: false, types: ['numeric'] },
        {
          name: 'stat',
          kind: 'choice',
          label: 'Statistic',
          hint: 'Which summary number to bootstrap an interval around.',
          default: 'mean',
          options: [
            { value: 'mean', label: 'Mean' },
            { value: 'median', label: 'Median' },
            { value: 'sd', label: 'Std. deviation' },
            { value: 'var', label: 'Variance' },
            { value: 'IQR', label: 'IQR' },
            { value: 'trim', label: 'Trimmed mean (10%)' },
          ],
        },
        { name: 'reps', kind: 'number', label: 'Number of resamples', hint: 'How many bootstrap samples to draw; more gives a smoother estimate.', default: 2000 },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want. Showing the sampling distribution is the whole argument of the method.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Bootstrap distribution, with the interval marked' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'bootstrap-correlation',
      label: 'Bootstrap a correlation…',
      run: 'bootCorr',
      order: 30,
      inputs: [
        { name: 'x', kind: 'variables', label: 'Variable X', hint: 'One of the two numeric variables to correlate.', multiple: false, types: ['numeric'], unique: true },
        { name: 'y', kind: 'variables', label: 'Variable Y', hint: 'The other numeric variable to correlate with the first.', multiple: false, types: ['numeric'], unique: true },
        { name: 'reps', kind: 'number', label: 'Number of resamples', hint: 'How many bootstrap samples to draw; more gives a smoother estimate.', default: 2000 },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want. Showing the sampling distribution is the whole argument of the method.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Bootstrap distribution, with the interval marked' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'bootstrap-permutation',
      label: 'Permutation test (2 groups)…',
      run: 'permutation',
      order: 40,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Outcome (numeric)', hint: 'The numeric measure whose group difference you want to test.', multiple: false, types: ['numeric'], unique: true },
        { name: 'group', kind: 'variables', label: 'Group', hint: 'The variable that splits cases into groups; pick the two to compare next.', multiple: false, types: ['factor', 'string', 'numeric'], unique: true },
        { name: 'g1', kind: 'level', of: 'group', label: 'Group 1', hint: 'The first group to compare. A variable with more than two groups can now be compared two at a time instead of being refused.' },
        { name: 'g2', kind: 'level', of: 'group', exclude: 'g1', label: 'Group 2', hint: 'The second group, compared against Group 1.' },
        {
          name: 'stat',
          kind: 'choice',
          label: 'Compare',
          hint: 'Whether to compare the groups by their means or medians.',
          default: 'mean',
          options: [
            { value: 'mean', label: 'Difference in means' },
            { value: 'median', label: 'Difference in medians' },
          ],
        },
        { name: 'reps', kind: 'number', label: 'Number of permutations', hint: 'How many random label-shuffles to run; more sharpens the p-value.', default: 5000 },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want. Showing the sampling distribution is the whole argument of the method.',
          multiple: true,
          optional: true,
          options: [
            { value: 'dist', label: 'Permutation distribution, with the observed difference marked' },
          ],
          default: [],
        },
      ],
    },
    {
      howto: 'bootstrap-power',
      label: 'Power by simulation (t-test)…',
      run: 'power',
      order: 50,
      inputs: [
        { name: 'n', kind: 'number', label: 'N per group', hint: 'How many cases you plan to have in each group.', default: 30 },
        { name: 'd', kind: 'number', label: "Effect size (Cohen's d)", hint: 'The size of the difference you expect to detect.', default: 0.5 },
        { name: 'alpha', kind: 'number', label: 'Alpha', hint: 'The significance cutoff, usually 0.05.', default: 0.05 },
        { name: 'reps', kind: 'number', label: 'Simulations', hint: 'How many studies to simulate; more steadies the power estimate.', default: 2000 },
      ],
    },
  ],
};

/**
 * @param {object} app
 * @param {{x: string, reps: number}} inputs
 */
export async function run(app, { x: name, reps, plots }) {
  const wantDist = [].concat(plots ?? []).includes('dist');
  if (!name) return;
  const meta = new Map((await app.data.getVariableMeta()).map((m) => [m.name, m]));
  const label = meta.get(name)?.label || name;

  const rCode = `
    x <- as.numeric(x); x <- x[is.finite(x)]
    n <- length(x)
    if (n < 2) stop("need at least 2 non-missing values")
    B <- if (is.finite(reps) && reps >= 100) as.integer(min(round(reps), 100000)) else 2000L
    boot <- replicate(B, mean(sample(x, n, replace = TRUE)))
    list(boot = boot, observed = mean(x), se = sd(boot),
         ci_lo = unname(quantile(boot, .025)), ci_hi = unname(quantile(boot, .975)),
         n = n, reps = B)`;

  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = normalizeResult(result);

  // Emit the bootstrap distribution as a new (active) dataset.
  await app.data.create({
    name: `Bootstrap mean of ${name}`,
    variables: [
      { name: 'boot_mean', type: 'numeric', measurementLevel: 'scale', label: `Bootstrap mean of ${label}` },
    ],
    columns: { boot_mean: r.boot },
  });

  // A one-argument shorthand for this block's three-decimal cells; the formatting
  // itself is the stdlib's. Shadowed the file's own f() before that was shared.
  const f3 = (v) => f(v, 3);
  await app.results.appendTable(
    {
      columns: ['N', 'Observed mean', 'Bootstrap SE', '95% CI (percentile)'],
      rows: [[rounded(r.n), f3(r.observed), f3(r.se), `[${f3(r.ci_lo)}, ${f3(r.ci_hi)}]`]],
    },
    { caption: `Bootstrap of the mean — ${label} (${(r.reps || reps).toLocaleString()} resamples)` },
  );

  if (wantDist) {
    // The sampling distribution IS the argument. A bootstrap interval printed as two
    // numbers asks the reader to take the shape on trust — whether it is symmetric,
    // whether it is skewed, whether the interval sits where the mass is. With the
    // bounds as guides, the figure makes its own case.
    const reps = r.boot || [];
    if (reps.length) {
      await app.results.appendChart({
        kind: 'histogram',
        title: `Bootstrap distribution of the mean — ${label}`,
        values: reps,
        axes: { x: { title: 'Resampled mean' }, y: { title: 'Resamples' } },
        guides: [
          { axis: 'x', at: r.observed, label: 'Observed' },
          { axis: 'x', at: r.ci_lo, label: 'Lower' },
          { axis: 'x', at: r.ci_hi, label: 'Upper' },
        ],
      });
    }
  }
  await app.results.appendText(
    `The ${(r.reps || reps).toLocaleString()} resampled means are now a dataset, **Bootstrap mean of ${name}** ` +
      '(the active dataset). Plot it with **Graphs ▸ Histogram** on `boot_mean`.',
  );
}

// --- helpers -----------------------------------------------------------------

function normalizeResult(rList) {
  const r = unpackR(rList);
  return {
    boot: r.nums('boot'),
    observed: r.num1('observed'),
    se: r.num1('se'),
    ci_lo: r.num1('ci_lo'),
    ci_hi: r.num1('ci_hi'),
    n: r.num1('n'),
    reps: r.num1('reps'),
  };
}

// --- Bootstrap any statistic (+ BCa CI via the boot package) ------------------

const STAT_LABEL = {
  mean: 'Mean',
  median: 'Median',
  sd: 'Std. deviation',
  var: 'Variance',
  IQR: 'IQR',
  trim: 'Trimmed mean (10%)',
};

/**
 * @param {object} app
 * @param {{x: string, stat: string, reps: number}} inputs
 */
export async function bootStatistic(app, { x: name, stat, reps, plots }) {
  const wantDist = [].concat(plots ?? []).includes('dist');
  if (!name) return;
  await app.webr.installPackages(['boot']);
  const meta = metaMap(await app.data.getVariableMeta());
  const rCode = `
    suppressMessages(library(boot))
    x <- as.numeric(x); x <- x[is.finite(x)]; n <- length(x)
    if (n < 3) stop("need at least 3 non-missing values")
    B <- as.integer(min(max(if (is.finite(reps)) reps else 2000, 200), 100000))
    fn <- switch(${rStr(stat)},
      median = function(d, i) median(d[i]),
      sd     = function(d, i) sd(d[i]),
      var    = function(d, i) var(d[i]),
      IQR    = function(d, i) IQR(d[i]),
      trim   = function(d, i) mean(d[i], trim = 0.1),
      function(d, i) mean(d[i]))
    b <- boot(x, fn, R = B)
    bca <- tryCatch(boot.ci(b, type = "bca")$bca[4:5], error = function(e) c(NA_real_, NA_real_))
    list(observed = b$t0, se = sd(b$t), lo = bca[1], hi = bca[2], n = n, reps = B,
         boot = ${wantDist ? 'as.numeric(b$t)' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = unpackR(result);
  await app.results.appendTable(
    {
      columns: [STAT_LABEL[stat] || 'Statistic', 'Bootstrap SE', '95% CI (BCa)', 'N', 'Resamples'],
      rows: [[f(r.num1('observed'), 3), f(r.num1('se'), 3), ci(r.num1('lo'), r.num1('hi')), f(r.num1('n'), 0), f(r.num1('reps'), 0)]],
    },
    { caption: `Bootstrap — ${STAT_LABEL[stat] || stat} of ${labelOf(meta.get(name), name)}` },
  );

  if (wantDist) {
    // The sampling distribution IS the argument. A bootstrap interval printed as two
    // numbers asks the reader to take the shape on trust — whether it is symmetric,
    // whether it is skewed, whether the interval sits where the mass is. With the
    // bounds as guides, the figure makes its own case.
    const reps = r.nums('boot');
    if (reps.length) {
      await app.results.appendChart({
        kind: 'histogram',
        title: `Bootstrap distribution — ${STAT_LABEL[stat] || stat}`,
        values: reps,
        axes: { x: { title: `Resampled ${STAT_LABEL[stat] || stat}` }, y: { title: 'Resamples' } },
        guides: [
          { axis: 'x', at: r.num1('observed'), label: 'Observed' },
          { axis: 'x', at: r.num1('lo'), label: 'Lower' },
          { axis: 'x', at: r.num1('hi'), label: 'Upper' },
        ],
      });
    }
  }
  await app.results.appendText(
    'The CI is **bias-corrected and accelerated (BCa)** — generally the most accurate bootstrap interval, and unlike a textbook formula it needs no assumption about the statistic’s sampling distribution.',
  );
}

/**
 * @param {object} app
 * @param {{x: string, y: string, reps: number}} inputs
 */
export async function bootCorr(app, { x: xName, y: yName, reps, plots }) {
  const wantDist = [].concat(plots ?? []).includes('dist');
  if (!xName || !yName) return;
  await app.webr.installPackages(['boot']);
  const meta = metaMap(await app.data.getVariableMeta());
  const rCode = `
    suppressMessages(library(boot))
    ok <- is.finite(x) & is.finite(y); d <- data.frame(x = x[ok], y = y[ok])
    if (nrow(d) < 4) stop("need at least 4 complete pairs")
    B <- as.integer(min(max(if (is.finite(reps)) reps else 2000, 200), 100000))
    b <- boot(d, function(dat, i) cor(dat$x[i], dat$y[i]), R = B)
    bca <- tryCatch(boot.ci(b, type = "bca")$bca[4:5], error = function(e) c(NA_real_, NA_real_))
    list(observed = b$t0, se = sd(b$t), lo = bca[1], hi = bca[2], n = nrow(d), reps = B,
         boot = ${wantDist ? 'as.numeric(b$t)' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = unpackR(result);
  await app.results.appendTable(
    {
      columns: ['Pearson r', 'Bootstrap SE', '95% CI (BCa)', 'N pairs', 'Resamples'],
      rows: [[f(r.num1('observed'), 3), f(r.num1('se'), 3), ci(r.num1('lo'), r.num1('hi')), f(r.num1('n'), 0), f(r.num1('reps'), 0)]],
    },
    { caption: `Bootstrap correlation — ${labelOf(meta.get(xName), xName)} & ${labelOf(meta.get(yName), yName)}` },
  );

  if (wantDist) {
    // The sampling distribution IS the argument. A bootstrap interval printed as two
    // numbers asks the reader to take the shape on trust — whether it is symmetric,
    // whether it is skewed, whether the interval sits where the mass is. With the
    // bounds as guides, the figure makes its own case.
    const reps = r.nums('boot');
    if (reps.length) {
      await app.results.appendChart({
        kind: 'histogram',
        title: 'Bootstrap distribution of r',
        values: reps,
        axes: { x: { title: 'Resampled r' }, y: { title: 'Resamples' } },
        guides: [
          { axis: 'x', at: r.num1('observed'), label: 'Observed' },
          { axis: 'x', at: r.num1('lo'), label: 'Lower' },
          { axis: 'x', at: r.num1('hi'), label: 'Upper' },
        ],
      });
    }
  }
}

// --- Permutation / randomization test ----------------------------------------

/**
 * @param {object} app
 * @param {{y: string, group: string, stat: string, reps: number}} inputs
 */
export async function permutation(app, { y: yName, group: gName, g1, g2, stat, reps, plots }) {
  const wantDist = [].concat(plots ?? []).includes('dist');
  const g1want = g1 != null && g1 !== '' ? JSON.stringify(String(g1)) : 'NULL';
  const g2want = g2 != null && g2 !== '' ? JSON.stringify(String(g2)) : 'NULL';
  if (!yName || !gName) return;
  const meta = metaMap(await app.data.getVariableMeta());
  const rCode = `
    g <- as.factor(group); ok <- is.finite(y) & !is.na(g)
    y <- y[ok]; g <- droplevels(g[ok]); lv <- levels(g)
    if (length(lv) < 2) stop("the grouping variable needs at least 2 groups")
    g1w <- ${g1want}; g2w <- ${g2want}
    lv1 <- if (!is.null(g1w) && g1w %in% lv) g1w else lv[1]
    lv2 <- if (!is.null(g2w) && g2w %in% lv) g2w else lv[2]
    if (is.na(lv1) || is.na(lv2)) stop("the grouping variable needs at least 2 groups")
    if (lv1 == lv2) stop("pick two different groups to compare")
    keep <- g == lv1 | g == lv2
    y <- y[keep]; g <- factor(as.character(g[keep]), levels = c(lv1, lv2)); lv <- levels(g)
    a <- y[g == lv[1]]; b <- y[g == lv[2]]; na <- length(a)
    pool <- c(a, b); N <- length(pool)
    .fmed <- function(idx) median(pool[idx]) - median(pool[-idx])
    .fmean <- function(idx) mean(pool[idx]) - mean(pool[-idx])
    diff <- if (${rStr(stat)} == "median") .fmed else .fmean
    obs <- diff(seq_len(na))
    B <- as.integer(min(max(if (is.finite(reps)) reps else 5000, 1000), 200000))
    perm <- replicate(B, diff(sample(N, na)))
    p <- (1 + sum(abs(perm) >= abs(obs))) / (B + 1)
    list(lv = as.character(lv), n1 = length(a), n2 = length(b), m1 = mean(a), m2 = mean(b),
         obs = obs, p = p, reps = B,
         perm = ${wantDist ? 'as.numeric(perm)' : 'numeric(0)'})`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = unpackR(result);
  const lv = r.strs('lv');
  const what = stat === 'median' ? 'medians' : 'means';
  await app.results.appendTable(
    {
      columns: ['Group', 'N', stat === 'median' ? 'Median' : 'Mean'],
      rows: [
        [labelLevel(meta.get(gName), gName, lv[0]), f(r.num1('n1'), 0), f(r.num1('m1'), 3)],
        [labelLevel(meta.get(gName), gName, lv[1]), f(r.num1('n2'), 0), f(r.num1('m2'), 3)],
      ],
    },
    { caption: `Permutation test — ${labelOf(meta.get(yName), yName)} by ${labelOf(meta.get(gName), gName)}` },
  );

  if (wantDist) {
    // The null distribution the p-value counts against, with the observed difference
    // standing in it. This is the one figure that makes a permutation test explain
    // itself: everything to the right of the line is the tail being counted.
    const perm = r.nums('perm');
    if (perm.length) {
      await app.results.appendChart({
        kind: 'histogram',
        title: 'Permutation distribution (null)',
        values: perm,
        axes: { x: { title: 'Difference under the null' }, y: { title: 'Permutations' } },
        guides: [{ axis: 'x', at: r.num1('obs'), label: 'Observed' }],
      });
    }
  }
  await app.results.appendTable(
    {
      columns: [`Observed difference in ${what}`, 'Permutation p (two-sided)', 'Permutations'],
      rows: [[f(r.num1('obs'), 3), fmtP(r.num1('p')), f(r.num1('reps'), 0)]],
    },
    { caption: 'Randomization Test' },
  );
  await app.results.appendText(
    'The p-value is the share of random label-shufflings whose group difference is at least as large as the observed one — no normality or equal-variance assumption required.',
  );
}

// --- Power by simulation (two-sample t-test) ----------------------------------

/**
 * @param {object} app
 * @param {{n: number, d: number, alpha: number, reps: number}} inputs
 */
export async function power(app, { n, d, alpha, reps }) {
  const rCode = `
    n0 <- max(2L, as.integer(if (is.finite(n)) n else 30))
    d <- as.numeric(if (is.finite(d)) d else 0.5)
    alpha <- as.numeric(if (is.finite(alpha) && alpha > 0 && alpha < 1) alpha else 0.05)
    B <- as.integer(min(max(if (is.finite(reps)) reps else 2000, 200), 50000))
    simpow <- function(nn, BB) mean(replicate(BB, t.test(rnorm(nn, d), rnorm(nn))$p.value < alpha))
    power0 <- simpow(n0, B)
    nstar <- NA_integer_
    if (d != 0) {                       # binary-search n for ~80% power
      lo <- 2L; hi <- 2000L
      for (it in 1:11) {
        mid <- as.integer((lo + hi) / 2)
        if (simpow(mid, 1200L) >= 0.80) { nstar <- mid; hi <- mid } else lo <- mid + 1L
      }
    }
    list(n = n0, d = d, alpha = alpha, power = power0, reps = B, nstar = nstar)`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = unpackR(result);
  const nstar = r.num1('nstar');
  await app.results.appendTable(
    {
      columns: ['N per group', "Effect size (d)", 'Alpha', 'Simulated power', 'Simulations'],
      rows: [[f(r.num1('n'), 0), f(r.num1('d'), 2), f(r.num1('alpha'), 3), f(r.num1('power'), 3), f(r.num1('reps'), 0)]],
    },
    { caption: 'Power Analysis (simulation) — two-sample t-test' },
  );
  await app.results.appendText(
    `Estimated by simulating ${r.num1('reps').toLocaleString()} studies and counting how often p < α. ` +
      (Number.isFinite(nstar)
        ? `To reach **80% power** at this effect size you'd need roughly **${Math.round(nstar)} per group** (≈ ${Math.round(nstar) * 2} total).`
        : 'Increase N (or the effect size) and re-run to reach a higher power.'),
  );
}

// --- shared helpers for the resampling actions -------------------------------

function labelLevel(meta, name, level) {
  const vl = meta?.valueLabels?.[level];
  return vl ? `${vl}` : `${name} = ${level}`;
}

/** Flatten an R list (`{names, values}` or plain) into typed accessors. */
