# builtin-econometrics — how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: econ-robust
OLS with heteroskedasticity-consistent standard errors, plus the Breusch–Pagan test.

**Analyze ▸ Econometrics ▸ Robust (HC) regression…**, then pick the outcome and predictors.

Heteroskedasticity — error variance that changes with the predictors — leaves the coefficients unbiased but makes the classical standard errors wrong. HC1 fixes the standard errors and leaves the estimates alone.

For correlation **within groups** rather than changing variance, the right tool is [cluster-robust](howto:clusterse-robust) instead.

Syntax:

`run builtin-econometrics.robust {"dv": "wage", "ivs": ["educ", "exper"]}`

--- id: econ-iv
For a predictor that is **endogenous** — correlated with the error, so its coefficient is not the effect you want.

**Analyze ▸ Econometrics ▸ Instrumental variables (2SLS)…**, then set:

- **endog** — the endogenous regressor(s);
- **instruments** — the instrument(s);
- **controls** — optional exogenous controls.

An instrument must predict the endogenous variable and affect the outcome **only through it**. The first half is testable and the diagnostics report it; the second half is not testable at all and rests entirely on your argument about the setting.

Weak instruments are the standard failure: when the instrument barely predicts the regressor, 2SLS can be more biased than the OLS it was meant to fix, and its confidence intervals mislead. Check the first-stage strength before believing the second stage.

Syntax:

`run builtin-econometrics.iv {"dv": "wage", "endog": ["educ"], "instruments": ["nearc"], "controls": ["exper"]}`

--- id: econ-panel
For data with the same units observed repeatedly — firms over years, people over waves.

**Analyze ▸ Econometrics ▸ Panel regression (FE / RE)…**, then pick the outcome, predictors and the entity and time identifiers.

**Fixed effects** uses only variation within each unit, so anything constant about a unit — measured or not — is differenced away. That is its strength and its limit: it controls for unobserved stable confounders, and it cannot estimate the effect of anything that does not change within a unit.

**Random effects** uses both within and between variation and is more efficient, at the price of assuming the unit effects are uncorrelated with the predictors.

You do not have to guess which one belongs here. Every run reports the three tests that decide it, in a table called **Which panel estimator?**:

- the **F test for effects** — pooled OLS against fixed effects. Significant means the units really do differ and pooling throws that away.
- the **Breusch–Pagan LM test** — pooled OLS against random effects, asking the same question from the variance side.
- the **Hausman test** — fixed against random. Significant means the unit effects are correlated with your predictors, so random effects is biased and fixed effects is the honest choice. Non-significant lets you keep random effects, and with it any predictor that never changes within a unit.

A test that cannot be computed for your panel — too few periods, no within variation, a singular random-effects variance — says so in its own row instead of disappearing.

**Effects** can run along units, along periods, or both ways at once. **Standard errors** can be clustered by unit (Arellano), which allows each unit's errors to be correlated over time; they usually are, and classical SEs will read too small when they are.

[A multilevel model](howto:multilevel-linear) expresses much the same structure from a different tradition, with more interest in the variance components themselves.

Syntax:

`run builtin-econometrics.panel {"dv": "y", "ivs": ["x"], "id": "firm", "time": "year"}`

--- id: econ-spec
The questions a regression has to survive before its standard errors mean anything.

**Analyze ▸ Econometrics ▸ Specification tests…**, then pick the same outcome and predictors you gave the regression.

Every row of the table states what **passing** looks like, so a non-significant result is the clean one:

- **RESET** asks whether the functional form is adequate — whether powers of the fitted values add anything. Significant means curvature is missing: try logs, a squared term, or the variable you left out. No amount of robust standard errors fixes a wrong form, because the coefficients themselves are wrong.
- **Breusch–Pagan** and **Goldfeld–Quandt** both ask whether the error variance is constant. Significant means it moves, which is what [Robust (HC) regression](howto:econ-robust) is for. Goldfeld–Quandt splits the sample in half and compares the two residual variances, so it wants to be sorted by whatever you suspect drives the variance — that is the optional **sort by** input.
- **Durbin–Watson** and **Breusch–Godfrey** ask whether this period's error knows about last period's. Both need the rows in time order, so they only run when you supply a **time order** variable; on cross-sectional data their blank rows are the right answer, not a gap.
- **Jarque–Bera** asks whether the residuals are normal, from their skewness and kurtosis. It matters most in small samples; in large ones the estimates stay fine and only exact small-sample inference suffers.
- **VIF** asks how much of each predictor the *other* predictors already explain. Above about 5–10 the coefficient is imprecise — but the model is not wrong, and dropping a variable to chase a VIF usually costs more than it saves. The table is omitted with a single predictor, which has nothing to be collinear with.

A test that cannot be computed says so in its own row rather than printing a zero.

Syntax:

`run builtin-econometrics.spec {"dv": "price", "ivs": ["size", "age"], "timeOrder": "year", "gqOrder": "size"}`
