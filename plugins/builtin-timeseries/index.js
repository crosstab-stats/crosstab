/**
 * @file plugins/builtin-timeseries/index.js
 * Built-in plugin: Time Series ▸ the econometrician's starting kit, run on a
 * numeric column taken in row order as the series:
 *  - **Correlogram** — ACF & PACF plots + a Ljung–Box test for autocorrelation.
 *  - **Stationarity** — ADF via `urca::ur.df` with a choice of form (none / drift /
 *    drift+trend) and lag count, reported against its critical values; plus KPSS
 *    (tseries) asking the opposite question about the matching shape of series.
 *  - **Decomposition** — STL into trend / seasonal / remainder (needs a seasonal
 *    frequency, e.g. 12 for monthly, 4 for quarterly).
 *  - **ARIMA forecast** — auto.arima picks the model (forecast), then forecasts h
 *    steps with 95% intervals and a plot.
 *
 * Takes a series as the column in its current row order;
 * non-finite values are dropped.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, fixed: f, rounded: int, metaMap, rStr, unpackR: flat, cleanSvg } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-timeseries',
  name: 'Time Series',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Time Series',
  keywords: ['time series', 'acf', 'pacf', 'arima', 'forecast', 'stationarity', 'adf', 'kpss', 'stl', 'decomposition', 'autocorrelation'],
  disciplines: ['Sport Performance Analysis', 'Economics', 'Public Policy & Administration', 'Environmental Studies'],

  howto:
    'GUI: Time Series ▸ Correlogram… / Stationarity tests… / Decomposition… / ARIMA forecast…, then pick a numeric series (taken in row order). You get ACF/PACF, ADF & KPSS tests, an STL split, or a forecast.\n' +
    'Syntax: run builtin-timeseries.correlogram {"series": "value", "maxlag": 0}\n' +
    'Syntax: run builtin-timeseries.stationarity {"series": "value", "form": "drift", "lags": 2}\n' +
    'Syntax: run builtin-timeseries.decompose {"series": "value", "frequency": 12}\n' +
    'Syntax: run builtin-timeseries.arima {"series": "value", "h": 10, "frequency": 1}\n' +
    '  • series — the numeric column, in time order.\n' +
    '  • frequency — steps per seasonal cycle (12 monthly, 4 quarterly); h — forecast horizon.\n' +
    '  • form — "drift" (default) | "trend" | "none": what the ADF regression includes. A\n' +
    '    trending series needs "trend", or the test mistakes the trend for a unit root.\n' +
    '  • lags — fix the number of lagged differences; omit it and AIC chooses.',
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'ts-correlogram',
      title: 'Correlogram (ACF / PACF)',
      category: 'Time Series',
      keywords: ['acf', 'pacf', 'autocorrelation', 'correlogram', 'lag', 'time series', 'serial correlation'],
      needs: ['builtin-timeseries'],
      seeAlso: ['ts-stationarity', 'ts-arima'],
      questions: [
        'How much does my series resemble itself one step back?',
        'Does my data need to be sorted by time first?',
      ],
    },
    {
      id: 'ts-stationarity',
      title: 'Stationarity tests (ADF, KPSS)',
      category: 'Time Series',
      keywords: ['stationarity', 'adf', 'kpss', 'unit root', 'dickey fuller', 'ur.df', 'urca', 'drift', 'critical values', 'tau', 'phi', 'random walk', 'differencing', 'trend', 'time series'],
      needs: ['builtin-timeseries'],
      seeAlso: ['ts-correlogram', 'ts-arima', 'cointegration-johansen'],
      questions: [
        'Is my series stationary?',
        'Is the mean or variance drifting?',
      ],
    },
    {
      id: 'ts-decompose',
      title: 'Decomposition (STL)',
      category: 'Time Series',
      keywords: ['decomposition', 'stl', 'seasonal', 'trend', 'remainder', 'frequency', 'seasonality', 'time series'],
      needs: ['builtin-timeseries'],
      seeAlso: ['ts-arima', 'plots-trends'],
      questions: [
        'How do I split a series into trend and seasonal parts?',
        'What frequency should I set for monthly data?',
      ],
    },
    {
      id: 'ts-arima',
      title: 'ARIMA forecast (auto)',
      category: 'Time Series',
      keywords: ['arima', 'forecast', 'prediction', 'auto arima', 'horizon', 'time series', 'seasonal', 'projection'],
      needs: ['builtin-timeseries'],
      seeAlso: ['ts-stationarity', 'ts-decompose'],
      questions: [
        'How do I forecast this series forward?',
        'What horizon should I set?',
      ],
    },
  ],
  rPackages: ['tseries', 'urca', 'forecast', 'svglite'],
  menu: [
    {
      howto: 'ts-correlogram',
      label: 'Correlogram (ACF / PACF)…',
      run: 'correlogram',
      order: 10,
      inputs: [
        { name: 'series', kind: 'variables', label: 'Series', hint: 'The numeric column to analyze, taken in row order over time.', types: ['numeric'] },
        { name: 'maxlag', kind: 'number', label: 'Max lag (0 = auto)', hint: 'How many past time steps to check; 0 picks a sensible default.', default: 0 },
      ],
    },
    {
      howto: 'ts-stationarity',
      label: 'Stationarity tests (ADF, KPSS)…',
      run: 'stationarity',
      order: 20,
      inputs: [
        { name: 'series', kind: 'variables', label: 'Series', hint: 'The numeric column to test for a stable mean over time.', types: ['numeric'] },
        {
          name: 'form',
          kind: 'choice',
          label: 'Form of the test',
          hint: 'What the series is allowed to do under the alternative: wander around zero, around a constant, or around a trend line.',
          options: [
            { value: 'drift', label: 'With drift — a constant (the usual default)' },
            { value: 'trend', label: 'With drift and trend — a trending series' },
            { value: 'none', label: 'Neither — a series centred on zero' },
          ],
          default: 'drift',
          optional: true,
        },
        {
          name: 'lags',
          kind: 'number',
          label: 'Lags (blank = chosen by AIC)',
          hint: 'How many lagged differences to include. Leave blank and the test picks the number by AIC.',
          optional: true,
        },
      ],
    },
    {
      howto: 'ts-decompose',
      label: 'Decomposition (STL)…',
      run: 'decompose',
      order: 30,
      inputs: [
        { name: 'series', kind: 'variables', label: 'Series', hint: 'The numeric column to split into trend, season, and remainder.', types: ['numeric'] },
        { name: 'frequency', kind: 'number', label: 'Seasonal frequency (e.g. 12 monthly, 4 quarterly)', hint: 'How many time steps make one full cycle, like 12 for monthly.', default: 12 },
      ],
    },
    {
      howto: 'ts-arima',
      label: 'ARIMA forecast (auto)…',
      run: 'arima',
      order: 40,
      inputs: [
        { name: 'series', kind: 'variables', label: 'Series', hint: 'The numeric column to fit a model to and project forward.', types: ['numeric'] },
        { name: 'h', kind: 'number', label: 'Forecast horizon (steps)', hint: 'How many future time steps to predict.', default: 10 },
        { name: 'frequency', kind: 'number', label: 'Seasonal frequency (1 = non-seasonal)', hint: 'How many steps make one cycle; use 1 if there is no season.', default: 1 },
      ],
    },
  ],
};

export async function correlogram(app, { series, maxlag }) {
  if (!series) return void app.results.appendError('Pick a series.');
  const meta = metaMap(await app.data.getVariableMeta());
  const ml = Number.isFinite(maxlag) && maxlag >= 1 ? Math.round(maxlag) : null;
  // Layer-2 correlograms: compute ACF/PACF values (plot = FALSE) and emit bar charts
  // the host renders with live controls; no svglite for these two.
  const rCode = `
    x <- series[is.finite(series)]
    af <- acf(x, lag.max = ${ml || 'NULL'}, plot = FALSE)
    pf <- pacf(x, lag.max = ${ml || 'NULL'}, plot = FALSE)
    lb <- Box.test(x, lag = min(20, length(x) - 1), type = "Ljung-Box")
    list(
      acf = as.numeric(af$acf), acfLag = as.numeric(af$lag),
      pacf = as.numeric(pf$acf), pacfLag = as.numeric(pf$lag),
      ci = qnorm(0.975) / sqrt(length(x)), n = length(x),
      lbStat = unname(lb$statistic), lbDf = unname(lb$parameter), lbP = lb$p.value)`;
  const r = flat((await app.webr.run(rCode)).result);
  const seriesLabel = label(meta, series);
  await app.results.appendText(`**Correlogram — ${seriesLabel}** (N = ${int(r.num1('n'))})`);
  const round3 = (v) => Math.round(v * 1000) / 1000;
  const corrChart = (title, seriesLbl, vals, lags) => ({
    kind: 'categorical',
    title,
    categories: lags.map((L) => ({ key: String(Math.round(L)), label: String(Math.round(L)) })),
    series: [{ key: 'r', label: seriesLbl, values: vals.map(round3) }],
    axes: { x: { title: 'Lag' }, y: { title: 'Correlation' } },
    view: { mark: 'bar', legend: 'none' },
  });
  const acf = r.nums('acf');
  const pacf = r.nums('pacf');
  if (acf.length) await app.results.appendChart(corrChart(`ACF — ${seriesLabel}`, 'ACF', acf, r.nums('acfLag')));
  if (pacf.length) await app.results.appendChart(corrChart(`PACF — ${seriesLabel}`, 'Partial ACF', pacf, r.nums('pacfLag')));
  const ci = r.num1('ci');
  if (Number.isFinite(ci)) {
    await app.results.appendText(`_95% significance bound ≈ ±${round3(ci)}; bars beyond it indicate autocorrelation._`);
  }
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Ljung–Box Q', f(r.num1('lbStat'), 3)],
        ['df', int(r.num1('lbDf'))],
        ['Sig.', fmtP(r.num1('lbP'))],
      ],
      rowHeaders: true,
    },
    { caption: 'Ljung–Box test (H₀: no autocorrelation)' },
  );
}

/**
 * ADF via `urca::ur.df` rather than `tseries::adf.test`, because the FORM of the test is
 * a modelling choice and adf.test does not offer one: it always fits drift and trend, and
 * interpolates a p-value off a table. A random walk with drift and one without are
 * different hypotheses about an economic series, and this is where you say which you mean.
 *
 * ur.df reports critical values rather than a p-value, which is also the honest primitive
 * — so the table prints the 1/5/10% values and a verdict, not a manufactured p.
 *
 * The two tails are not the same: a tau statistic rejects when it falls BELOW its critical
 * value (left tail), while the phi joint statistics are F-like and reject when they rise
 * above (right tail). Getting that backwards inverts every conclusion, which is why the
 * direction is chosen per statistic from its own name.
 */
export async function stationarity(app, { series, form, lags }) {
  if (!series) return void app.results.appendError('Pick a series.');
  const meta = metaMap(await app.data.getVariableMeta());
  const type = ['none', 'drift', 'trend'].includes(form) ? form : 'drift';
  const fixed = Number.isFinite(lags) && lags >= 0;
  const k = fixed ? Math.round(lags) : null;
  // KPSS asks the opposite question, so it has to be asked about the same shape of series:
  // "stationary around a trend" when a trend is in the ADF, "around a level" otherwise.
  const kpssNull = type === 'trend' ? 'Trend' : 'Level';
  const rCode = `
    x <- series[is.finite(series)]
    library(tseries); library(urca)
    # Schwert's rule for the maximum lag to search when the user has not fixed one.
    .maxlag <- max(1L, floor(12 * (length(x) / 100)^0.25))
    .maxlag <- min(.maxlag, max(1L, floor((length(x) - 2) / 3)))
    res <- ${fixed
      ? `ur.df(x, type = ${rStr(type)}, lags = ${k})`
      : `ur.df(x, type = ${rStr(type)}, lags = .maxlag, selectlags = "AIC")`}
    tst <- res@teststat; cv <- res@cval
    usedLag <- tryCatch(as.integer(res@lags), error = function(err) NA_integer_)
    kp <- suppressWarnings(kpss.test(x, null = ${rStr(kpssNull)}))
    list(statNames = rownames(cv), stat = as.numeric(tst[1, ]),
         cv1 = unname(cv[, 1]), cv5 = unname(cv[, 2]), cv10 = unname(cv[, 3]),
         usedLag = usedLag, maxLag = .maxlag,
         kpssStat = unname(kp$statistic), kpssP = kp$p.value, n = length(x))`;
  const r = flat((await app.webr.run(rCode)).result);

  const names = r.strs('statNames');
  const stat = r.nums('stat');
  const cv5 = r.nums('cv5');
  // What each statistic is actually testing, in words rather than in urca's shorthand.
  const MEANING = {
    tau1: ['τ (unit root)', 'a unit root — the series is non-stationary'],
    tau2: ['τ (unit root)', 'a unit root — the series is non-stationary'],
    tau3: ['τ (unit root)', 'a unit root — the series is non-stationary'],
    phi1: ['φ₁ (unit root and no drift)', 'a unit root AND no drift — a driftless random walk'],
    phi2: ['φ₂ (unit root, no drift, no trend)', 'a random walk with no drift and no trend'],
    phi3: ['φ₃ (unit root and no trend)', 'a unit root AND no trend'],
  };
  await app.results.appendTable(
    {
      columns: ['Statistic', 'Value', '1%', '5%', '10%', 'At 5%', 'Null hypothesis'],
      rows: names.map((nm, i) => {
        const leftTail = nm.startsWith('tau');
        const rejects = leftTail ? stat[i] < cv5[i] : stat[i] > cv5[i];
        const [shown, h0] = MEANING[nm] || [nm, ''];
        return [
          shown,
          f(stat[i], 3),
          f(r.nums('cv1')[i], 2),
          f(cv5[i], 2),
          f(r.nums('cv10')[i], 2),
          rejects ? 'reject' : 'do not reject',
          h0,
        ];
      }),
      rowHeaders: true,
    },
    {
      caption:
        `Augmented Dickey–Fuller — ${label(meta, series)} `
        + `(${type === 'none' ? 'no drift or trend' : type === 'drift' ? 'with drift' : 'with drift and trend'}, `
        + `${Number.isFinite(r.num1('usedLag')) ? `${int(r.num1('usedLag'))} lag${r.num1('usedLag') === 1 ? '' : 's'}` : 'lags'}`
        + `${fixed ? ' fixed' : ' by AIC'}, N = ${int(r.num1('n'))})`,
    },
  );
  await app.results.appendTable(
    {
      columns: ['Test', 'Statistic', 'Sig.', 'Null hypothesis'],
      rows: [['KPSS', f(r.num1('kpssStat'), 3), fmtP(r.num1('kpssP')), `stationary around a ${kpssNull.toLowerCase()}`]],
      rowHeaders: true,
    },
    { caption: 'KPSS — the same question from the other side' },
  );

  const tauIdx = names.findIndex((nm) => nm.startsWith('tau'));
  const tauRejects = tauIdx >= 0 && stat[tauIdx] < cv5[tauIdx];
  await app.results.appendText(
    'The **τ** row is the unit-root test: a value **below** the critical value rejects the unit '
    + 'root, so a large negative number is evidence of stationarity. '
    + (names.some((nm) => nm.startsWith('phi'))
      ? 'The **φ** rows are joint F-type tests and go the other way — they reject when the value is '
        + '*above* the critical value. '
      : '')
    + `Here τ = ${f(stat[tauIdx], 3)} against a 5% critical value of ${f(cv5[tauIdx], 2)}, which `
    + `**${tauRejects ? 'rejects' : 'does not reject'}** the unit root. `
    + 'KPSS asks the opposite question, so the clean verdicts are: stationary when τ rejects and '
    + 'KPSS does not, non-stationary when τ does not reject and KPSS does. When they agree with '
    + 'each other, the series is telling you something awkward and the usual next step is to '
    + 'difference it and test again.'
    + (type === 'drift'
      ? ' The form is the modelling choice here: a series that trends needs the trend form, or the '
        + 'test will mistake a trend for a unit root.'
      : ''),
  );
}

export async function decompose(app, { series, frequency }) {
  if (!series) return void app.results.appendError('Pick a series.');
  const meta = metaMap(await app.data.getVariableMeta());
  const freq = Number.isFinite(frequency) ? Math.round(frequency) : 12;
  const rCode = `
    x <- series[is.finite(series)]
    f <- ${freq}
    if (f < 2) stop("STL needs a seasonal frequency >= 2")
    if (length(x) < 2 * f) stop(paste0("need at least two full periods (", 2 * f, " observations) for frequency ", f))
    ts1 <- ts(x, frequency = f)
    fit <- stl(ts1, s.window = "periodic")
    library(svglite); .d <- svgstring(width = 6.6, height = 5.2, pointsize = 10)
    plot(fit); dev.off()
    list(svg = .d(), n = length(x))`;
  const r = flat((await app.webr.run(rCode)).result);
  await app.results.appendText(`**STL Decomposition — ${label(meta, series)}** (frequency ${freq}, N = ${int(r.num1('n'))})`);
  if (/<svg[\s>]/i.test(r.str1('svg'))) await app.results.appendPlot(cleanSvg(r.str1('svg')), { title: `STL Decomposition — ${label(meta, series)}` });
}

export async function arima(app, { series, h, frequency }) {
  if (!series) return void app.results.appendError('Pick a series.');
  const meta = metaMap(await app.data.getVariableMeta());
  const horizon = Number.isFinite(h) && h >= 1 ? Math.round(h) : 10;
  const freq = Number.isFinite(frequency) && frequency >= 1 ? Math.round(frequency) : 1;
  const rCode = `
    x <- series[is.finite(series)]
    ts1 <- ts(x, frequency = ${freq})
    library(forecast)
    fit <- auto.arima(ts1)
    fc <- forecast(fit, h = ${horizon})
    # The figure IS these vectors. plot(fc) drew them and the numbers were discarded;
    # the host draws the same shape from the data, so it stays editable and needs no
    # re-fit to re-render. histY is the half the table never needed.
    list(order = paste(arimaorder(fit), collapse = ", "), aic = fit$aic,
         point = as.numeric(fc$mean), lo = as.numeric(fc$lower[, ncol(fc$lower)]),
         hi = as.numeric(fc$upper[, ncol(fc$upper)]),
         histY = as.numeric(x), level = as.numeric(tail(fc$level, 1)))`;
  const r = flat((await app.webr.run(rCode)).result);
  await app.results.appendTable(
    {
      columns: ['', 'Value'],
      rows: [
        ['Model (p,d,q)(P,D,Q)', r.str1('order')],
        ['AIC', f(r.num1('aic'), 2)],
      ],
      rowHeaders: true,
    },
    { caption: `ARIMA — ${label(meta, series)}` },
  );
  const point = r.nums('point');
  const lo = r.nums('lo');
  const hi = r.nums('hi');
  await app.results.appendTable(
    {
      columns: ['Step', 'Forecast', '95% Low', '95% High'],
      rows: point.map((pt, i) => [String(i + 1), f(pt, 3), f(lo[i], 3), f(hi[i], 3)]),
      rowHeaders: true,
    },
    { caption: 'Forecast' },
  );
  // A `band` model rather than a baked SVG: a line with an uncertainty ribbon, which is
  // what a forecast figure is. Two series, because the history is OBSERVED and the
  // forecast is not — drawing them as one line would state that the model fitted the
  // future as well as the past.
  const histY = r.nums('histY');
  if (histY.length && point.length) {
    const level = Number.isFinite(r.num1('level')) ? r.num1('level') : 95;
    const n = histY.length;
    await app.results.appendChart({
      kind: 'band',
      title: `ARIMA forecast — ${label(meta, series)}`,
      series: [
        {
          key: 'observed',
          label: 'Observed',
          points: histY.map((y, i) => ({ x: i + 1, y })),
        },
        {
          key: 'forecast',
          label: `Forecast (${f(level, 0)}% interval)`,
          // Anchored on the last observation so the two series meet instead of leaving
          // a gap at the join — the forecast starts where the data stops.
          points: [
            { x: n, y: histY[n - 1], lo: histY[n - 1], hi: histY[n - 1] },
            ...point.map((y, i) => ({ x: n + i + 1, y, lo: lo[i], hi: hi[i] })),
          ],
        },
      ],
      axes: { x: { title: 'Time' }, y: { title: label(meta, series) } },
    });
  }
}

// --- helpers -----------------------------------------------------------------

function label(meta, name) {
  return meta.get(name)?.label || name;
}
