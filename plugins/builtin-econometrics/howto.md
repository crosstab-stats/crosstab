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

--- id: econ-joint
For a question about **several coefficients at once**, which no single t-test can answer.

**Analyze ▸ Econometrics ▸ Joint hypothesis test (F)…**, then give it the full model and tick the predictors you want to test together.

The common case is *joint significance*: are these coefficients all zero? That is not the same question as whether each one is individually significant, and the answers routinely disagree. Two collinear predictors can share a real effect that neither can claim alone — each t-test says "not significant", the joint F says "together, clearly". Dropping both on the strength of the t-tests would be a mistake; the F test is what catches it.

CrossTab answers it the way the derivation does: by fitting the model again without those predictors and comparing the two residual sums of squares. Both RSS values are in the output, so you can see the F being formed. That route also handles a categorical predictor correctly, dropping all of its dummies as one block.

The **other restrictions** box is for hypotheses that are not about zero. Write them over coefficient names, one per line:

- `educ = exper` — the two effects are the same size.
- `educ + exper = 1` — they sum to one, which for a log-log production function is constant returns to scale.

If a name does not match, the error comes back with the list of coefficient names that *would* have matched — model terms are not always spelled the way the variable is.

Syntax:

`run builtin-econometrics.joint {"dv": "wage", "ivs": ["educ", "exper", "age"], "testVars": ["exper", "age"]}`

--- id: econ-chow
Asks whether **one regression fits both halves** of your data.

**Analyze ▸ Econometrics ▸ Chow test (structural break)…**, then pick the outcome, the predictors, and the variable the sample might break across — before/after a policy, region, sex, regime.

The test compares a single regression for everyone against one that lets the intercept and every slope differ by group. A significant F rejects the single regression: something really does differ.

The second table is the part worth reading. "The samples differ" is only half an answer; the useful half is *which* coefficient differs. Each row named for a group is that group's **difference** from the reference group — so a significant interaction row is the slope that broke, and a significant plain group row is a shift in the intercept with the slopes intact.

It generalises past two groups without any extra work.

One caution: Chow's test assumes the error variance is the same in every group. If it is not, the test can report a break that is really a variance difference — check [Specification tests](howto:econ-spec) first when you suspect one.

Syntax:

`run builtin-econometrics.chow {"dv": "wage", "ivs": ["educ"], "group": "region"}`

--- id: econ-wls
The other answer to heteroskedasticity. [Robust standard errors](howto:econ-robust) accept that OLS is inefficient and repair the inference; **weighted least squares** repairs the inefficiency itself, by giving the noisy observations less say in the fit.

**Analyze ▸ Econometrics ▸ Weighted least squares (WLS)…**, then pick the outcome and predictors.

If you have a variable proportional to 1/variance — group size is the classic one, when each row is a group average — put it in **Weight variable**. Leave it blank and the weights are estimated from the data: fit OLS, regress log(e²) on the same predictors, exponentiate to get an estimated variance for each observation, and weight by its inverse. That is feasible GLS, and it is log(e²) rather than e² because exponentiating guarantees a positive variance — regressing e² directly can fit a negative one, and a negative weight is not a weight.

**The before/after Breusch–Pagan is the part to read.** WLS is only worth running if it worked, and "it worked" means the heteroskedasticity is gone from the weighted model. A significant test before and a non-significant one after is the result you want. If it is still significant afterwards, the variance depends on something other than these predictors, or on them in a different shape — and robust standard errors are the fallback, because they do not need the variance to be modelled correctly at all.

Both the WLS and the OLS coefficients are printed side by side. With heteroskedasticity correctly modelled the **estimates should barely move** while the **standard errors tighten** — that is the efficiency gain, and it is the only thing WLS is buying you. Coefficients that jump are a sign the weights are wrong.

One caution the output cannot fix: when the weights are estimated rather than supplied, they are themselves estimates, and the standard errors do not know that. In small samples that makes them slightly optimistic.

Syntax:

`run builtin-econometrics.wls {"dv": "price", "ivs": ["size"], "weightVar": "households"}`
