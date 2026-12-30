/**
 * @file plugins/builtin-changepoint/index.js
 * Built-in plugin: **where did the trend change?** (#220)
 *
 * Driven by a coach's question, quoted almost verbatim: *"let's see the cumulative
 * defensive challenges of the match over time… now where did the slope significantly
 * change? That's the answer — defensive challenges accelerated 12–14 min into H1."*
 * The same question is asked of sales, symptom diaries, river gauges and reaction
 * times, so it is here rather than inside the sports plugin, which calls it.
 *
 * ## Two methods, and the choice between them is not a preference
 *
 * - **Segmented regression** (`segmented`) fits lines that JOIN. One continuous curve
 *   with a kink in it. This is the right model whenever the series physically cannot
 *   jump — a cumulative count, a running total, a gradually changing rate.
 * - **Bai–Perron** (`strucchange::breakpoints`) fits segments that are allowed to be
 *   discontinuous: separate regressions, so the level can step at the break. Right for
 *   a genuine regime change — a policy start date, a new measurement instrument.
 *
 * Picking wrong is not cosmetic, and `spike/validate-changepoint-R.R` demonstrates it
 * rather than asserting it. On a series with a continuous kink at x = 40, Bai–Perron
 * puts the break at 35 with a 95% interval of [34, 36] — confidently, precisely wrong,
 * because a step plus a shallower slope mimics a kink and costs less RSS. Segmented
 * puts it at 38.5 ± 1.5, which contains the truth. The plugin says which model a reader
 * is in, every time, because the two reports look alike and are not.
 *
 * ## The thing that makes "significantly" honest
 *
 * A break is found by trying every candidate split and keeping the best. The F test at
 * the winning split is therefore not a test of anything — it is the maximum of ~n tests
 * reported as though it were one, and it finds a break in pure noise most of the time.
 * supF (Andrews) and Davies' test both correct for exactly that search, and this plugin
 * leads with them. Neither analysis will report a location without first reporting
 * whether there is anything there to locate.
 */

const { fmtP, fmtPInline, fixed: f, labelOf, metaMap, ci: ciAt, unpackR: flat, reportDispersion } = globalThis.ctStd;

/** Slopes and break locations can both be small; four places keeps a rate per minute
 * from printing as 0.00. */
const ci = (lo, hi) => ciAt(lo, hi, 4);

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-changepoint',
  name: 'Change detection',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Time Series',
  keywords: [
    'changepoint', 'change point', 'breakpoint', 'break point', 'structural break',
    'structural change', 'segmented regression', 'piecewise regression', 'broken stick',
    'bai-perron', 'bai perron', 'supf', 'davies test', 'regime change',
    'slope change', 'trend change', 'interrupted time series', 'knot', 'join point',
  ],
  disciplines: ['Sport Performance Analysis', 'Economics', 'Environmental Studies', 'Public Health'],

  howto:
    'GUI: Time Series ▸ Change in slope (segmented)… for a series that bends but cannot jump '
    + '(a cumulative count, a rate); Time Series ▸ Structural breaks (Bai–Perron)… for one that '
    + 'can step to a new level. Both report whether a break exists before reporting where.\n'
    + 'Syntax: run builtin-changepoint.segmented {"y": "rate", "x": "minute", "breaks": 1}\n'
    + '        run builtin-changepoint.breaks {"y": "rate", "x": "minute", "maxBreaks": 5}\n'
    + '  • y — the numeric series.\n'
    + '  • x — optional; the time or position variable. Omitted, rows are used in order.\n'
    + '  • breaks / maxBreaks — how many changes to allow.',

  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'changepoint-choosing',
      title: 'Which change detection do I want?',
      category: 'Time Series',
      keywords: ['changepoint', 'breakpoint', 'segmented', 'bai-perron', 'slope change', 'structural break', 'choose', 'which'],
      needs: ['builtin-changepoint'],
      seeAlso: ['trend-mann-kendall', 'ts-stationarity'],
      questions: [
        'Which change-point analysis do I want?',
        'Can my series jump, or does it bend?',
      ],
    },
    {
      id: 'changepoint-segmented',
      title: 'Change in slope (segmented regression)',
      category: 'Time Series',
      keywords: ['segmented', 'piecewise', 'slope change', 'kink', 'davies', 'join point', 'broken stick'],
      needs: ['builtin-changepoint'],
      seeAlso: ['changepoint-choosing'],
      questions: [
        'Where does the slope of my series change?',
        'How do I fit two lines that join?',
      ],
    },
    {
      id: 'changepoint-breaks',
      title: 'Structural breaks (Bai–Perron)',
      category: 'Time Series',
      keywords: ['bai-perron', 'structural break', 'supf', 'regime', 'breakpoints', 'bic'],
      needs: ['builtin-changepoint'],
      seeAlso: ['changepoint-choosing'],
      questions: [
        'Where does my series step to a new level?',
        'How do I find structural breaks?',
      ],
    },
  ],
  rPackages: ['segmented', 'strucchange'],
  menu: [
    {
      label: 'Change in slope (segmented)…',
      run: 'segmented',
      order: 92,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Series', hint: 'The numeric measure whose slope may change.', multiple: false, types: ['numeric'], unique: true },
        { name: 'x', kind: 'variables', label: 'Time or position (optional)', hint: 'Minute, year, session. Leave blank to use the order of the rows.', multiple: false, types: ['numeric'], optional: true, unique: true },
        { name: 'breaks', kind: 'number', label: 'Number of changes to fit', hint: 'How many kinks to allow. One unless you have a reason.', default: 1, min: 1, max: 5 },
        {
          name: 'family',
          kind: 'choice',
          label: 'What kind of measure is it?',
          hint: 'A count per interval is not normally distributed, and treating it as one gives intervals that are too narrow where counts are small.',
          options: [
            { value: 'gaussian', label: 'A measurement — temperature, score, price' },
            { value: 'poisson', label: 'A COUNT per interval — events per minute, cases per week' },
          ],
          default: 'gaussian',
        },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the table.',
          multiple: true,
          optional: true,
          options: [{ value: 'fit', label: 'Series with the fitted segments' }],
          default: ['fit'],
        },
      ],
    },
    {
      label: 'Structural breaks (Bai–Perron)…',
      run: 'breaks',
      order: 93,
      inputs: [
        { name: 'y', kind: 'variables', label: 'Series', hint: 'The numeric measure that may step to a new level.', multiple: false, types: ['numeric'], unique: true },
        { name: 'x', kind: 'variables', label: 'Time or position (optional)', hint: 'Leave blank to use the order of the rows.', multiple: false, types: ['numeric'], optional: true, unique: true },
        { name: 'maxBreaks', kind: 'number', label: 'Most breaks to consider', hint: 'BIC chooses how many there actually are, up to this.', default: 5, min: 1, max: 9 },
        {
          name: 'minSeg',
          kind: 'number',
          label: 'Shortest segment, as a fraction of the series',
          hint: 'A break needs room either side to be estimable. 0.15 means each segment is at least 15% of the data.',
          default: 0.15,
          min: 0.05,
          max: 0.45,
          step: 0.05,
        },
        {
          name: 'plots',
          kind: 'choice',
          label: 'Plots',
          hint: 'Tick the chart you want beside the table.',
          multiple: true,
          optional: true,
          options: [{ value: 'fit', label: 'Series with the breaks marked' }],
          default: ['fit'],
        },
      ],
    },
  ],
};

/**
 * The series and its time axis, as R-ready numbers.
 *
 * `x` is optional everywhere: a series already in time order needs no index column, and
 * demanding one would be busywork. When it is given, the pair is sorted by x and rows
 * where either is missing are dropped — a break location read off an unsorted series is
 * meaningless, and nothing on screen would say so.
 */
async function seriesFor(app, yName, xName) {
  const cols = await app.data.getColumns({ variables: xName ? [yName, xName] : [yName] });
  const yRaw = (cols[yName] || []).map(Number);
  const xRaw = xName ? (cols[xName] || []).map(Number) : yRaw.map((_v, i) => i + 1);
  const pairs = [];
  for (let i = 0; i < yRaw.length; i++) {
    if (Number.isFinite(yRaw[i]) && Number.isFinite(xRaw[i])) pairs.push([xRaw[i], yRaw[i]]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  return { x: pairs.map((p) => p[0]), y: pairs.map((p) => p[1]), dropped: yRaw.length - pairs.length };
}

/** A line saying what was left out, or nothing. Silence about dropped rows is how an
 * N that does not match the dataset goes unnoticed. */
function droppedNote(dropped, total) {
  if (!dropped) return null;
  return `_${dropped} of ${total} ${dropped === 1 ? 'row was' : 'rows were'} left out for a missing value in the series or its time variable._`;
}

// =============================================================================
// Segmented regression — lines that JOIN
// =============================================================================

export async function segmented(app, { y: yName, x: xName, breaks = 1, family = 'gaussian', plots }) {
  if (!yName) { await app.results.appendError('Change in slope: choose a numeric series.'); return; }
  const nBreaks = Math.max(1, Math.min(5, Math.round(Number(breaks) || 1)));
  const { x, y, dropped } = await seriesFor(app, yName, xName);
  // Each segment needs enough points to have a slope at all. Three per segment is the
  // floor at which the fit is defined; it is not a floor at which it is any good, and
  // the report says so rather than the dialog pretending otherwise.
  if (y.length < 3 * (nBreaks + 1)) {
    await app.results.appendError(
      `Change in slope: ${y.length} usable points is too few for ${nBreaks} ${nBreaks === 1 ? 'change' : 'changes'} `
      + `— ${3 * (nBreaks + 1)} is the minimum, and far more is wanted for the answer to mean anything.`,
    );
    return;
  }
  const poisson = String(family) === 'poisson';
  if (poisson && y.some((v) => v < 0 || !Number.isInteger(v))) {
    await app.results.appendError(
      'Change in slope: a count cannot be negative or fractional. Either the series is not '
      + 'counts — choose "a measurement" instead — or it is a RATE that has already been '
      + 'divided by something, in which case count the events and model the exposure.',
    );
    return;
  }
  await app.webr.installPackages(['segmented']);
  const meta = metaMap(await app.data.getVariableMeta());
  const yLab = labelOf(meta.get(yName), yName);
  const xLab = xName ? labelOf(meta.get(xName), xName) : 'Position in the series';
  const wantFit = [].concat(plots ?? []).includes('fit');

  // Starting values spread evenly through the range. `segmented` is iterative and needs
  // somewhere to start; evenly spaced is the neutral choice and makes the run
  // reproducible, which a random start would not be.
  const rCode = `
    suppressMessages(library(segmented))
    x <- c(${x.join(',')}); y <- c(${y.join(',')})
    # A count per interval is Poisson, not Gaussian, and the difference is not academic
    # where counts are small: an OLS fit to counts of 0-3 has intervals far too narrow
    # and can predict a negative rate. On the log link the "slope" is a multiplicative
    # rate change per unit of x, which is reported as such below.
    lin <- ${poisson ? 'glm(y ~ x, family = poisson())' : 'lm(y ~ x)'}
    psi0 <- as.numeric(quantile(x, probs = seq(0, 1, length.out = ${nBreaks} + 2)[-c(1, ${nBreaks} + 2)]))
    # Davies' test FIRST, and on the straight-line model: it asks whether the
    # difference in slopes is non-zero while allowing for the breakpoint having been
    # searched for. Reported whether or not the fit below converges, because "there is
    # no evidence of a change" is a complete answer and the commonest true one.
    dv <- try(davies.test(lin, seg.Z = ~x), silent = TRUE)
    daviesP <- if (inherits(dv, "try-error")) NA_real_ else as.numeric(dv$p.value)

    set.seed(1)
    sg <- try(segmented(lin, seg.Z = ~x, psi = list(x = psi0)), silent = TRUE)
    ok <- !inherits(sg, "try-error") && !is.null(sg$psi)
    if (ok) {
      ps <- sg$psi
      sl <- slope(sg)$x
      sm <- summary(sg)
      # The segmented package spells the same quantity two ways in two tables of the
      # SAME object: slope() gives "St.Err." and psi gives "St.Err", trailing dot and
      # no trailing dot. Checked in both 2.1-4 (WebR) and 2.3.0 (desktop), so it is a
      # stable quirk rather than version drift — and reading one with the other's
      # spelling is "subscript out of bounds" from inside R, which is what it did.
      #
      # No regex and no backslashes on purpose: this whole block is a JS template
      # literal, where a backslash escape is eaten before R ever sees it. The first
      # version wrote sub("\\.$", ...) and arrived as sub(".$", ...), which strips the
      # last character of EVERY name and quietly matches the wrong column.
      colOf <- function(m, want) {
        norm <- function(s) ifelse(substring(s, nchar(s)) == ".", substring(s, 1, nchar(s) - 1), s)
        i <- which(norm(colnames(m)) == norm(want))
        if (!length(i)) stop(paste0("segmented: no column like '", want,
                                    "' in ", paste(colnames(m), collapse = ", ")))
        as.numeric(m[, i[1]])
      }
      ciOf <- function(m, side) {
        i <- grep(paste0(").", side), colnames(m), fixed = TRUE)
        if (!length(i)) rep(NA_real_, nrow(m)) else as.numeric(m[, i[1]])
      }
      list(ok = 1, daviesP = daviesP,
           psi = colOf(ps, "Est."), psiSE = colOf(ps, "St.Err"),
           slope = colOf(sl, "Est."), slopeSE = colOf(sl, "St.Err"),
           slopeLo = ciOf(sl, "l"), slopeHi = ciOf(sl, "u"),
           # A glm has no R-squared or sigma. Deviance explained is the nearest honest
           # equivalent and is labelled as itself rather than dressed up as R-squared.
           r2 = ${poisson ? 'as.numeric(1 - sg$deviance / sg$null.deviance)' : 'as.numeric(sm$r.squared)'},
           sigma = ${poisson ? 'as.numeric(sg$deviance / sg$df.residual)' : 'as.numeric(sm$sigma)'},
           n = length(y),
           linSlope = as.numeric(coef(lin)[2]),
           linR2 = ${poisson ? 'as.numeric(1 - lin$deviance / lin$null.deviance)' : 'as.numeric(summary(lin)$r.squared)'},
           # Durbin-Watson by hand rather than pulling in lmtest for one number. The
           # residuals of a cumulative series are a random walk and this is what shows
           # it: near 0 means heavily positively autocorrelated.
           dw = as.numeric(sum(diff(residuals(sg))^2) / sum(residuals(sg)^2)),
           fx = ${wantFit ? 'as.numeric(x)' : 'numeric(0)'},
           fy = ${wantFit ? 'as.numeric(y)' : 'numeric(0)'},
           ff = ${wantFit ? 'as.numeric(fitted(sg))' : 'numeric(0)'})
    } else {
      list(ok = 0, daviesP = daviesP, n = length(y),
           msg = if (inherits(sg, "try-error")) as.character(sg) else "no breakpoint found")
    }`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);

  const daviesP = r.num1('daviesP');
  if (r.num1('ok') !== 1) {
    await app.results.appendNotice(
      `No change in slope could be fitted for ${yLab}. ${r.str1('msg')}\n\n`
      + 'That is usually the honest answer rather than a failure: a series with no bend in it '
      + 'has no bend to estimate, and the iteration has nowhere to settle.'
      + (Number.isFinite(daviesP) ? ` Davies' test for a change in slope gives ${fmtP(daviesP)}.` : ''),
    );
    return;
  }

  const psi = r.nums('psi');
  const psiSE = r.nums('psiSE');
  const slopes = r.nums('slope');
  const slopeLo = r.nums('slopeLo');
  const slopeHi = r.nums('slopeHi');

  // The TEST before the location. A reader who sees a breakpoint with a tight interval
  // will believe it, so whether there is anything there goes first and in its own table.
  // A Poisson fit is reported in its own units. Calling a log-link coefficient a
  // "slope" and an R-squared-shaped number "R squared" would be two quiet lies in the
  // same table — the first is a rate MULTIPLIER per unit of x, the second is deviance
  // explained, and a reader comparing either against an OLS run would be misled.
  const fitLabel = poisson ? 'Deviance explained' : 'R²';
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        [`Davies' test for a change in ${poisson ? 'the rate' : 'slope'}`,
          Number.isFinite(daviesP) ? fmtP(daviesP) : '—'],
        [poisson ? 'Straight-line trend (no break), per unit' : 'Straight-line slope (no break)',
          poisson ? `×${f(Math.exp(r.num1('linSlope')), 4)}` : f(r.num1('linSlope'), 4)],
        [`${fitLabel} — straight line`, f(r.num1('linR2'), 4)],
        [`${fitLabel} — with the change`, f(r.num1('r2'), 4)],
        [poisson ? 'Dispersion (deviance / df)' : 'Residual SD', f(r.num1('sigma'), 4)],
        ['N', f(r.num1('n'), 0)],
      ],
      rowHeaders: true,
    },
    {
      caption: `Is there a change in ${poisson ? 'the rate' : 'slope'}? — ${yLab} against ${xLab}`
        + (poisson ? ' (Poisson)' : ''),
    },
  );

  // Overdispersion is the Poisson assumption that actually fails in practice, and it
  // fails in the direction that flatters the result. Through the shared reporter
  // (#229) rather than a local copy, so the threshold and the advice are the same
  // sentence everywhere CrossTab fits a count.
  if (poisson) await reportDispersion(app, { disp: r.num1('sigma'), where: 'this segmented fit' });
  const dropNote = droppedNote(dropped, dropped + y.length);
  if (dropNote) await app.results.appendText(dropNote);

  // Symmetry with the Bai-Perron path, and the negative control is what exposed its
  // absence: on a straight line this still printed a change at minute 11.5 with an
  // interval of [-1.8, 24.8] and said nothing, while Davies sat at .236 in a table
  // above. A location with a confidence interval is persuasive on its own, and a
  // reader who has scrolled past the test will act on it.
  if (Number.isFinite(daviesP) && daviesP > 0.05) {
    await app.results.appendText(
      `⚠️ _Davies' test is ${fmtPInline(daviesP)}, so there is **no evidence that the slope changes at all**. `
      + 'What follows is where a change would be if there were one — the fit always returns a best '
      + 'location, because that is what fitting does. An interval far wider than the plausible range, '
      + 'or one running outside the data, is the same message said twice._',
    );
  }

  await app.results.appendTable(
    {
      columns: ['Change', `${xLab} at the change`, 'Std. error', 'Approx. 95% CI'],
      rows: psi.map((p, i) => [
        String(i + 1),
        f(p, 3),
        f(psiSE[i], 3),
        ci(p - 1.96 * psiSE[i], p + 1.96 * psiSE[i]),
      ]),
    },
    { caption: poisson ? 'Where the rate changes' : 'Where the slope changes' },
  );

  const segLabel = (i) => (i === 0 ? `Before ${f(psi[0], 3)}`
    : i === slopes.length - 1 ? `After ${f(psi[psi.length - 1], 3)}`
      : `${f(psi[i - 1], 3)} to ${f(psi[i], 3)}`);
  await app.results.appendTable(
    poisson
      ? {
        // On the log link the useful numbers are multiplicative: the rate at each
        // segment's start, how fast it compounds per unit, and the ratio between
        // consecutive trends. "+0.34 per minute" would be meaningless here.
        columns: ['Segment', 'Rate trend, per unit', '95% CI', 'Versus the previous trend'],
        rows: slopes.map((sl, i) => [
          segLabel(i),
          `×${f(Math.exp(sl), 4)}`,
          ci(Math.exp(slopeLo[i]), Math.exp(slopeHi[i])),
          i === 0 ? '—' : `×${f(Math.exp(slopes[i] - slopes[i - 1]), 4)}`,
        ]),
      }
      : {
        columns: ['Segment', 'Slope', '95% CI', 'Change from the previous slope'],
        rows: slopes.map((sl, i) => [
          segLabel(i),
          f(sl, 4),
          ci(slopeLo[i], slopeHi[i]),
          i === 0 ? '—' : `${slopes[i] - slopes[i - 1] >= 0 ? '+' : ''}${f(slopes[i] - slopes[i - 1], 4)}`,
        ]),
      },
    {
      caption: poisson
        ? 'The trend either side, as a rate multiplier — this is the size of the effect'
        : 'The slope either side — this is the size of the effect',
    },
  );

  // Autocorrelation, said plainly, because the single commonest way to misuse this is
  // to run it on a cumulative total.
  const dw = r.num1('dw');
  if (Number.isFinite(dw) && dw < 1) {
    await app.results.appendText(
      `⚠️ _The residuals are strongly positively autocorrelated (Durbin-Watson ${f(dw, 2)}, where ~2 means `
      + 'independent). The breakpoint itself is still informative, but the standard error and the p-value '
      + 'above are too small — possibly by a lot.*\n\n'
      + '**If this is a cumulative total, that is the cause and the fix is to stop using one.** A running '
      + 'total\'s errors accumulate by construction, so its residuals are a random walk and every interval '
      + 'computed from them is too narrow. Difference it first: analyse the count or the rate per interval, '
      + 'which asks the same question — *when did the rate change?* — of data that can answer it._',
    );
  }

  await app.results.appendText(
    "_Lines that **join**. This fit has no steps in it: each segment begins where the last one ended, "
    + 'which is the right model for a quantity that cannot jump. If yours can — a new instrument, a rule '
    + 'change, a policy start — use **Structural breaks (Bai–Perron)** instead, which lets the level step. '
    + 'The two are not interchangeable: on a continuous kink, Bai–Perron reports a confident interval that '
    + 'can exclude the true location._',
  );

  if (wantFit) {
    const fx = r.nums('fx');
    const fy = r.nums('fy');
    const ff = r.nums('ff');
    if (fx.length) {
      // `band` rather than `scatter`: two named series, so the OBSERVED series and the
      // FITTED segments are visibly different things rather than one line implying the
      // model and the data are the same object. The breaks are guides — grey and dashed,
      // which is the host's way of saying "not data".
      await app.results.appendChart({
        kind: 'band',
        title: `${yLab} against ${xLab}, with the fitted change`,
        series: [
          { key: 'observed', label: yLab, points: fx.map((xv, i) => ({ x: xv, y: fy[i] })) },
          { key: 'fit', label: 'Fitted segments', points: fx.map((xv, i) => ({ x: xv, y: ff[i] })) },
        ],
        guides: psi.map((p, i) => ({ axis: 'x', at: p, label: psi.length > 1 ? `Change ${i + 1}` : 'Change' })),
        axes: { x: { title: xLab }, y: { title: yLab } },
      });
    }
  }
}

// =============================================================================
// Bai–Perron — segments that may STEP
// =============================================================================

export async function breaks(app, { y: yName, x: xName, maxBreaks = 5, minSeg = 0.15, plots }) {
  if (!yName) { await app.results.appendError('Structural breaks: choose a numeric series.'); return; }
  const h = Math.max(0.05, Math.min(0.45, Number(minSeg) || 0.15));
  const mMax = Math.max(1, Math.min(9, Math.round(Number(maxBreaks) || 5)));
  const { x, y, dropped } = await seriesFor(app, yName, xName);
  if (y.length < 10) {
    await app.results.appendError(`Structural breaks: ${y.length} usable points is too few to look for a break.`);
    return;
  }
  await app.webr.installPackages(['strucchange']);
  const meta = metaMap(await app.data.getVariableMeta());
  const yLab = labelOf(meta.get(yName), yName);
  const xLab = xName ? labelOf(meta.get(xName), xName) : 'Position in the series';
  const wantFit = [].concat(plots ?? []).includes('fit');

  const rCode = `
    suppressMessages(library(strucchange))
    x <- c(${x.join(',')}); y <- c(${y.join(',')})
    # supF FIRST. The F statistic at the best split is the maximum of ~n tests and is
    # significant in pure noise most of the time; supF is the distribution of that
    # maximum, which is the only thing that makes the word "significant" mean anything
    # once you have searched every candidate point.
    fs <- Fstats(y ~ x)
    sc <- sctest(fs, type = "supF")

    bp <- breakpoints(y ~ x, h = ${h})
    idx <- bp$breakpoints
    found <- !(length(idx) == 1 && is.na(idx[1]))
    bs <- summary(bp)
    bic <- as.numeric(bs$RSS["BIC", ])
    rss <- as.numeric(bs$RSS["RSS", ])

    out <- list(
      supF = as.numeric(sc$statistic), supP = as.numeric(sc$p.value),
      n = length(y), bic = bic, rss = rss, mMax = length(bic) - 1,
      found = as.integer(found))
    if (found) {
      cf <- coef(bp)
      cis <- confint(bp)$confint
      out$idx <- as.numeric(idx)
      out$atX <- as.numeric(x[idx])
      # confint gives INDICES; a reader wants them on their own time axis.
      out$loX <- as.numeric(x[pmax(1, cis[, 1])])
      out$hiX <- as.numeric(x[pmin(length(x), cis[, 3])])
      out$segInt <- as.numeric(cf[, 1])
      out$segSlope <- as.numeric(cf[, 2])
      out$ff <- ${wantFit ? 'as.numeric(fitted(bp))' : 'numeric(0)'}
    }
    out$fx <- ${wantFit ? 'as.numeric(x)' : 'numeric(0)'}
    out$fy <- ${wantFit ? 'as.numeric(y)' : 'numeric(0)'}
    out`;
  const { result } = await app.webr.run(rCode);
  if (!result) throw new Error('R returned no result');
  const r = flat(result);

  const supP = r.num1('supP');
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['supF statistic', f(r.num1('supF'), 3)],
        ['p (supF)', fmtP(supP)],
        ['N', f(r.num1('n'), 0)],
        ['Shortest segment allowed', `${f(h * 100, 0)}% of the series`],
      ],
      rowHeaders: true,
    },
    { caption: `Is there a structural break at all? — ${yLab} against ${xLab}` },
  );
  const dropNote = droppedNote(dropped, dropped + y.length);
  if (dropNote) await app.results.appendText(dropNote);

  // BIC over the number of breaks, which is how the count was chosen. Shown because
  // "BIC picked 2" is not a finding a reader can check, and the curve is often flat
  // between 1 and 3 — in which case the count is a judgement, not a result.
  const bic = r.nums('bic');
  if (bic.length) {
    const best = bic.indexOf(Math.min(...bic));
    await app.results.appendTable(
      {
        columns: ['Breaks', 'BIC', 'RSS', ''],
        rows: bic.map((b, i) => [String(i), f(b, 2), f(r.nums('rss')[i], 3), i === best ? '← chosen' : '']),
      },
      { caption: 'How many breaks? BIC over each number considered' },
    );
  }

  if (r.num1('found') !== 1) {
    await app.results.appendNotice(
      `No breaks were selected for ${yLab}: BIC preferred a single unbroken line. `
      + 'That is a result, not a failure to find one.',
    );
    return;
  }

  const atX = r.nums('atX');
  const loX = r.nums('loX');
  const hiX = r.nums('hiX');
  await app.results.appendTable(
    {
      columns: ['Break', `${xLab} at the break`, '95% CI'],
      rows: atX.map((v, i) => [String(i + 1), f(v, 3), ci(loX[i], hiX[i])]),
    },
    { caption: 'Where the breaks are' },
  );

  const segInt = r.nums('segInt');
  const segSlope = r.nums('segSlope');
  await app.results.appendTable(
    {
      columns: ['Segment', 'Intercept', 'Slope'],
      rows: segSlope.map((s, i) => [
        i === 0 ? `Up to ${f(atX[0], 3)}`
          : i === segSlope.length - 1 ? `After ${f(atX[atX.length - 1], 3)}`
            : `${f(atX[i - 1], 3)} to ${f(atX[i], 3)}`,
        f(segInt[i], 4),
        f(s, 4),
      ]),
    },
    { caption: 'One regression per segment — the level may step between them' },
  );

  if (supP > 0.05) {
    await app.results.appendText(
      `⚠️ _supF is ${fmtPInline(supP)}, so there is **no evidence of a break** once the search is `
      + 'accounted for. BIC still picks the best-fitting number of breaks, because that is what it does — '
      + 'it compares models, it does not test whether any of them is needed. The locations below are where '
      + 'a break WOULD be if there were one._',
    );
  }

  await app.results.appendText(
    '_Segments that **step**. Each is its own regression, so the level can jump at a break — right for a '
    + 'regime change, wrong for anything continuous. On a series that bends without jumping, this method '
    + 'trades a step against a shallower slope and can report a location that is precise and wrong: on the '
    + "validation fixture with a true kink at 40, it gives 35 with an interval of [34, 36]. Use **Change in "
    + 'slope (segmented)** for those._',
  );

  if (wantFit) {
    const fx = r.nums('fx');
    const fy = r.nums('fy');
    const ff = r.nums('ff');
    if (fx.length) {
      await app.results.appendChart({
        kind: 'band',
        title: `${yLab} against ${xLab}, with the breaks marked`,
        series: [
          { key: 'observed', label: yLab, points: fx.map((xv, i) => ({ x: xv, y: fy[i] })) },
          ...(ff.length
            ? [{ key: 'fit', label: 'Fitted segments', points: fx.map((xv, i) => ({ x: xv, y: ff[i] })) }]
            : []),
        ],
        guides: atX.map((v, i) => ({ axis: 'x', at: v, label: atX.length > 1 ? `Break ${i + 1}` : 'Break' })),
        axes: { x: { title: xLab }, y: { title: yLab } },
      });
    }
  }
}
