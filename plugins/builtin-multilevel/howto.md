# builtin-multilevel — how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: multilevel-linear
When cases are **nested** — pupils in schools, measurements in patients, days in people — observations within a group are not independent, and a model that ignores that reports standard errors that are too small.

**Analyze ▸ Regression ▸ Linear mixed model…**, then pick:

- **y** — the outcome;
- **fixed** — the predictors whose average effect you want;
- **group** — the cluster variable, fitted as a random intercept;
- **slope** — optionally, a predictor allowed to vary in effect across groups.

You get fixed effects with Satterthwaite degrees of freedom, the random-effect variances, and the **ICC** — the share of variance that lives between groups rather than within them. A near-zero ICC says the grouping barely matters; a large one says it is most of the story.

If you only want corrected standard errors and not a model of the group structure, [cluster-robust regression](howto:clusterse-robust) is the lighter tool.

Syntax:

`run builtin-multilevel.linear {"y": "achievement", "fixed": ["ses"], "group": "school"}`

--- id: multilevel-logistic
The same nested structure as [the linear mixed model](howto:multilevel-linear), for a **binary** outcome.

**Analyze ▸ Regression ▸ Logistic mixed model…**, then pick the outcome, the fixed predictors and the grouping variable.

Results come as odds ratios. One thing to keep in mind when comparing with [ordinary logistic](howto:logistic-binary): these coefficients are *conditional on the group* — the effect for a typical cluster — rather than averaged over the population, and the two are not the same number even when both are right.

Syntax:

`run builtin-multilevel.logistic {"y": "passed", "fixed": ["ses"], "group": "school"}`

--- id: multilevel-count
**Regression ▸ Count mixed model (Poisson / NB)…** models a count that was measured repeatedly — tackles per match for the same players, injuries per season across clubs, visits per patient.

Use it when the outcome is **a whole number of things that happened** and the cases are grouped. A linear mixed model on counts will happily predict minus three tackles; a logistic one needs the outcome to be yes/no. This is the one in between, and it is the second commonest model in sports science after binary — and, until now, the gap in CrossTab's mixed models.

### The exposure box is the part people skip

A count means nothing without the opportunity that produced it. **Twelve tackles in ninety minutes and twelve in twenty are the same count and a completely different performance.** Put minutes — or possessions, person-years, games played — in the **Exposure** box and the model divides by it properly, turning every effect from a ratio of counts into a ratio of *rates*.

It is optional because some counts genuinely have a fixed denominator: matches in a season, items on a checklist. But if an exposure exists and you leave it out, every effect is tangled up with how much chance each case had, and the output says so.

### Reading it

Coefficients come back as **IRRs** — incidence rate ratios, the exponentiated coefficients. An IRR of 1.20 means 20% more events per unit of the predictor; 0.80 means 20% fewer. The interval is the thing to read, not the point.

The **ICC** is on the log scale, computed the way Poisson requires rather than with the logistic constant — a common and silent error, since the two look equally plausible in a table.

### Dispersion, which is reported whether or not you look

Poisson assumes the variance equals the mean. Real counts very often vary more than that — a few busy cases and many quiet ones — and the consequence is one-directional: **standard errors too small, p-values too generous**. The output reports Pearson χ²/df every time and warns above about 1.5.

The remedy is one control away: switch **Distribution** to negative binomial, which adds a parameter for exactly this. If the dispersion is still far from 1 *after* that, the excess is structural rather than statistical — an omitted predictor that separates busy cases from quiet ones, clustering the random effect does not capture, or an excess of zeros, which needs a zero-inflated model rather than this one.

This check is here because the literature mostly omits it. In a 2025 scoping review of GLMM reporting across sports sciences, 50 of 55 studies never evaluated overdispersion.
