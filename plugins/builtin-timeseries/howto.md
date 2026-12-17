# builtin-timeseries — how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: ts-correlogram
Autocorrelation at each lag — how much a series resembles itself one step back, two steps back, and so on.

**Analyze ▸ Time Series ▸ Correlogram (ACF / PACF)…**, then pick the numeric **series**. Rows are taken **in row order**, so the data must already be sorted by time. Set **maxlag** or leave it at 0 to choose automatically.

Slowly decaying autocorrelation usually means the series is not stationary — [check that directly](howto:ts-stationarity) before modelling it. Spikes at seasonal lags (12, 4) say there is a seasonal cycle to account for.

Syntax:

`run builtin-timeseries.correlogram {"series": "value", "maxlag": 0}`

--- id: ts-stationarity
Most time-series methods assume the series is **stationary** — that its mean and variance are not drifting.

**Analyze ▸ Time Series ▸ Stationarity tests (ADF, KPSS)…**, then pick the series.

The two tests are set up opposite ways round, which catches people out: **ADF**'s null is that the series has a unit root (non-stationary), while **KPSS**'s null is that it IS stationary. Agreement between them is reassuring; disagreement usually means the evidence is weak either way.

**Pick the form before you read the result — it can change the answer completely.** The ADF regression can include nothing, a constant (drift), or a constant and a trend, and that choice is a statement about what the series is allowed to be doing:

- **With drift** is the usual default: the series wanders around some constant level.
- **With drift and trend** is for a series that climbs or falls steadily. If a series trends and you test it with the drift form, the test will mistake the trend for a unit root and tell you it is non-stationary when it is nothing of the kind.
- **Neither** is for a series already centred on zero, such as a return or a differenced series.

Because the form changes the test, it changes the critical values too — roughly −1.95, −2.87 and −3.42 at 5% for the three forms. The output prints the 1%, 5% and 10% values alongside the statistic rather than a p-value, which is what the test actually produces; `tseries::adf.test` interpolates a p-value off a table, and the critical values are the honest primitive.

**Which way each row rejects is not the same.** The **τ** row rejects the unit root when it falls *below* its critical value — a large negative number is evidence of stationarity. The **φ** rows are joint F-type tests and reject when they rise *above* theirs. The "At 5%" column resolves this for you.

**Lags**: leave the box blank and the number of lagged differences is chosen by AIC from a Schwert-rule maximum. Fix it when you are reproducing a published result that names one.

The standard remedy for a non-stationary series is differencing. Running a regression of one drifting series on another without doing so is how spurious relationships are manufactured — which is what [cointegration](howto:cointegration-johansen) exists to distinguish from the real thing.

Syntax:

`run builtin-timeseries.stationarity {"series": "value", "form": "trend", "lags": 2}`

--- id: ts-decompose
Splits a series into trend, seasonal and remainder components.

**Analyze ▸ Time Series ▸ Decomposition (STL)…**, then pick the series and set **frequency** — the number of steps in one seasonal cycle: 12 for monthly data, 4 for quarterly.

Getting `frequency` right is the whole job. Tell it 12 when the data is quarterly and the "seasonal" component it finds is an artefact of the wrong period.

The remainder is often the most informative panel: once trend and season are removed, what is left is the unusual events.

Syntax:

`run builtin-timeseries.decompose {"series": "value", "frequency": 12}`

--- id: ts-arima
Fits an ARIMA model automatically and forecasts forward.

**Analyze ▸ Time Series ▸ ARIMA forecast (auto)…**, then pick the series, the horizon **h**, and the seasonal **frequency** (1 for none).

The forecast comes with a prediction interval, and the interval is the honest part: it widens with the horizon because the uncertainty genuinely does. A point forecast ten steps out quoted without its interval is a guess wearing a decimal point.

ARIMA extrapolates the patterns in the data it was given. It cannot anticipate anything that has not happened before, which is the limitation that matters most in practice.

Syntax:

`run builtin-timeseries.arima {"series": "value", "h": 10, "frequency": 1}`
