/**
 * @file plugins/builtin-manova/index.js
 * Built-in plugin: Multivariate ▸ MANOVA — several numeric outcomes tested at
 * once against a grouping factor. Reports the four multivariate tests (Pillai's
 * trace, Wilks' lambda, Hotelling–Lawley, Roy's largest root) with approximate F,
 * then the per-outcome univariate ANOVAs as a follow-up.
 *
 * Base R (`manova`) — no extra packages. User-missing recoded to NA; listwise.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, rounded: int, metaMap, unpackR: flat } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-manova',
  name: 'MANOVA',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Multivariate',
  keywords: ['manova', 'multivariate', 'pillai', 'wilks', 'hotelling', 'roy'],
  disciplines: ['Psychology', 'Education'],
  howto:
    'GUI: Multivariate ▸ MANOVA…, then pick two or more numeric outcomes and a grouping factor. ' +
    'You get the four multivariate tests (Pillai, Wilks, Hotelling–Lawley, Roy) plus per-outcome ANOVAs.\n' +
    'Syntax: run builtin-manova.run {"dvs": ["score1", "score2"], "group": "treatment"}\n' +
    '  • dvs — two or more numeric outcomes compared at once.\n' +
    '  • group — the factor that sorts cases into groups.' +
    '\n' +
    '  • plots — optional, and nothing is drawn unless you ask. The dialog lists\n'
    + '    what this analysis offers; every chart arrives live, with its error bars,\n'
    + '    marks and palette as controls on the chart itself.',

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'manova-multivariate',
      title: 'MANOVA',
      category: 'Multivariate',
      keywords: ['manova', 'multivariate', 'pillai', 'wilks', 'hotelling', 'roy', 'several outcomes', 'anova', 'groups'],
      needs: ['builtin-manova'],
      seeAlso: ['compare-oneway', 'anova-factorial'],
      questions: [
        'I have several outcomes — do I run an ANOVA on each?',
        'How do I compare groups on several outcomes at once?',
      ],
    },
  ],
  rPackages: [],
  menu: [
    {
      howto: 'manova-multivariate',
      label: 'MANOVA…',
      run: 'run',
      order: 20,
      inputs: [
        { name: 'dvs', kind: 'variables', label: 'Outcomes (2+ numeric)', hint: 'The numeric measures to compare across groups all at once.', multiple: true, types: ['numeric'], unique: true },
        { name: 'group', kind: 'variables', label: 'Factor', hint: 'The variable that sorts cases into the groups being compared.', types: ['factor', 'string', 'numeric'], unique: true },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the tables.',
          multiple: true,
          optional: true,
          options: [
            { value: 'profile', label: 'Profile of group means across the outcomes' },
          ],
          default: [],
        },
      ],
    },
  ],
};

export async function run(app, { dvs, group, plots }) {
  const dvNames = Array.isArray(dvs) ? dvs : dvs ? [dvs] : [];
  if (dvNames.length < 2 || !group) {
    await app.results.appendError('MANOVA needs at least 2 numeric outcomes and a factor.');
    return;
  }
  const meta = metaMap(await app.data.getVariableMeta());

  const rCode = `
    Y <- as.matrix(as.data.frame(dvs, check.names = FALSE))
    g <- as.factor(group)
    ok <- stats::complete.cases(Y) & !is.na(g)
    Y <- Y[ok, , drop = FALSE]; g <- droplevels(g[ok])
    if (nlevels(g) < 2) stop("need at least 2 groups")
    fit <- manova(Y ~ g)
    ext <- function(tt) summary(fit, test = tt)$stats[1, ]
    pil <- ext("Pillai"); wil <- ext("Wilks"); hl <- ext("Hotelling-Lawley"); roy <- ext("Roy")
    ua <- summary.aov(fit)
    .tab <- function(z) if (is.data.frame(z)) z else z[[1]]
    uF <- sapply(ua, function(z) .tab(z)["g", "F value"])
    uP <- sapply(ua, function(z) .tab(z)["g", "Pr(>F)"])
    # Group means per outcome, for the profile plot. Standardised as well as raw: the
    # outcomes of a MANOVA are usually on different scales, and a raw profile is then a
    # chart about which variable has the biggest units.
    mu <- sapply(seq_len(ncol(Y)), function(j) tapply(Y[, j], g, mean))
    zz <- scale(Y)
    muZ <- sapply(seq_len(ncol(zz)), function(j) tapply(zz[, j], g, mean))
    list(
      muLevels = levels(g), muVals = as.numeric(mu), muZVals = as.numeric(muZ),
      stat = c(pil[2], wil[2], hl[2], roy[2]),
      approxF = c(pil[3], wil[3], hl[3], roy[3]),
      df1 = c(pil[4], wil[4], hl[4], roy[4]),
      df2 = c(pil[5], wil[5], hl[5], roy[5]),
      p = c(pil[6], wil[6], hl[6], roy[6]),
      uF = unname(uF), uP = unname(uP), n = nrow(Y), k = nlevels(g)
    )`;

  const r = flat((await app.webr.run(rCode)).result);
  const tests = ["Pillai's Trace", "Wilks' Lambda", 'Hotelling–Lawley Trace', "Roy's Largest Root"];
  const stat = r.nums('stat');
  const aF = r.nums('approxF');
  const df1 = r.nums('df1');
  const df2 = r.nums('df2');
  const p = r.nums('p');
  await app.results.appendTable(
    {
      columns: ['Test', 'Value', 'Approx. F', 'Hypothesis df', 'Error df', 'Sig.'],
      rows: tests.map((t, i) => [t, f(stat[i], 3), f(aF[i], 3), int(df1[i]), int(df2[i]), fmtP(p[i])]),
      rowHeaders: true,
    },
    { caption: `Multivariate Tests — effect: ${label(meta, group)} (N = ${int(r.num1('n'))})` },
  );

  const uF = r.nums('uF');
  const uP = r.nums('uP');
  await app.results.appendTable(
    {
      columns: ['Outcome', 'F', 'Sig.'],
      rows: dvNames.map((nm, i) => [label(meta, nm), f(uF[i], 3), fmtP(uP[i])]),
      rowHeaders: true,
    },
    { caption: 'Univariate ANOVAs (follow-up, per outcome)' },
  );

  if ([].concat(plots ?? []).includes('profile')) {
    // The multivariate profile: each group's means across the outcomes, one line per
    // group. The univariate F table above tests each outcome separately; the profile is
    // what a MANOVA is actually about — whether the groups differ in SHAPE across them.
    //
    // Standardised, because the outcomes are usually on different scales and a raw
    // profile would be a chart about which variable has the biggest units. The caption
    // says so rather than leaving the reader to infer it from the axis.
    const levels = r.strs('muLevels');
    const z = r.nums('muZVals');
    const k = levels.length;
    if (k && z.length === k * dvNames.length) {
      await app.results.appendChart({
        kind: 'categorical',
        title: `Profile of ${label(meta, group)} across the outcomes (standardized)`,
        // Offers the radar mark (#212). Earned by the line above it: the values are
        // z-scores, so every outcome shares one scale and a single ring is honest. The
        // flag is exactly that claim and nothing more — drop the standardisation and it
        // has to go too, because the radar would then be a chart about which outcome has
        // the biggest units, drawn as a shape that looks like a finding.
        profile: true,
        categories: dvNames.map((d) => ({ key: d, label: label(meta, d) })),
        series: levels.map((lv, gi) => ({
          key: `g${gi}`,
          label: String(meta.get(group)?.valueLabels?.[lv] ?? lv),
          // muZ is a k-by-p matrix flattened column-major: group gi, outcome j -> j*k + gi
          values: dvNames.map((_d, j) => z[j * k + gi]),
        })),
        axes: { x: { title: 'Outcome' }, y: { title: 'Mean (z-scored)' } },
        guides: [{ axis: 'y', at: 0, label: 'Overall mean' }],
        view: { mark: 'line', legend: 'right' },
      });
    }
  }
  await app.results.appendText('A significant multivariate test means the groups differ on the outcomes jointly; the univariate ANOVAs show which outcomes drive it (consider a multiple-comparison correction).');
}

// --- helpers -----------------------------------------------------------------

function label(meta, name) {
  return meta.get(name)?.label || name;
}
