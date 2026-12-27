# builtin-ordinal — how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: ordinal-ordinal
For an outcome with **ordered** categories — a Likert scale, a satisfaction rating, a severity grade.

**Analyze ▸ Regression ▸ Ordinal logistic regression…**, then pick the outcome and predictors.

You get odds ratios under the **proportional odds** assumption, plus the thresholds between categories. Proportional odds means one set of coefficients is assumed to describe every cut-point: the effect of a predictor on "at least agree" is taken to be the same as on "at least strongly agree".

You do not have to take that assumption on faith. Every run reports **Brant's test** of it: the Omnibus row asks whether one set of coefficients can describe every cut-point, and each predictor row asks the same of that predictor alone. A significant Omnibus means the assumption fails, and the significant predictor rows name the offenders.

Read a non-significant Brant as a failure to reject, not a clearance — with a small sample the test has little power to spot a violation that is really there.

Brant fits a separate binary logit at every cut-point, so on sparse data one of those can be unidentified and the test cannot be computed at all. The item says so rather than printing zeros; collapsing adjacent categories usually makes it computable.

If the categories are not genuinely ordered, [multinomial](howto:ordinal-multinomial) is the right model — ordinal buys its precision by assuming an order that must actually be there. It is also the usual fallback when Brant rejects: it spends more parameters and assumes nothing about the ordering.

Syntax:

`run builtin-ordinal.ordinal {"dv": "satisfaction", "ivs": ["age", "income"]}`

--- id: ordinal-multinomial
For an outcome with **unordered** categories — which party, which brand, which diagnosis.

**Analyze ▸ Regression ▸ Multinomial logistic regression…**, then pick the outcome and predictors.

You get relative-risk ratios per category, each compared with a baseline. Every predictor therefore has one coefficient *per outcome category*, which is why the table is long and why a predictor can push toward one category and away from another.

If the outcome IS ordered, [ordinal](howto:ordinal-ordinal) uses that and gives you far fewer numbers to interpret.

Syntax:

`run builtin-ordinal.multinomial {"dv": "party", "ivs": ["age", "income"]}`

--- id: ordinal-mixed
The two models above assume every row is an independent case. **Regression ▸ Ordinal mixed model…** and **▸ Multinomial mixed model…** are for when they are not: the same players rated across matches, the same patients across visits, the same pupils across terms.

Ignoring that costs you in one direction only. Ten ratings of one player are not ten independent observations, so a single-level model treats repeated measurements as more information than they are, and reports standard errors that are too small and p-values that are too generous. Adding the unit as a **grouping variable** is what fixes it.

### Which to pick

Exactly as for the single-level versions: **ordinal** when the categories have a running order (poor / fair / good / excellent), **multinomial** when they do not (which formation, which outcome type). With only two categories neither applies — that is Regression ▸ Logistic mixed model, and both of these will say so rather than fitting something misleading.

### Reading the ordinal one

Coefficients are odds ratios under **proportional odds**: one ratio per predictor, taken to apply equally at every cut point. That assumption is what makes the model readable and it is the one most often untrue. If a predictor separates "poor from fair" far more strongly than "good from excellent", a single odds ratio averages the two and describes neither.

There is no Brant test for the mixed version. The honest check is to fit the single-level **Ordinal logistic regression**, which does report one, and carry that verdict across — the assumption is about the same relationship either way.

The **thresholds** are reported in their own table. They are where the categories divide on the latent scale, not effects, and reading them as effects is a common mistake.

### Reading the multinomial one

Every row compares one category against the **reference**, so a relative-risk ratio of 1.5 means that category becomes half again as likely *relative to the reference* — not in absolute terms, and not against all other categories pooled. Change the reference and every number changes. That is a property of the model rather than a result, so name the reference whenever you report the numbers.

### What is not here

Random **slopes**. Both fit a random intercept: units start at different places, and a predictor's effect is taken to be the same for all of them. Letting an effect vary by unit needs more data per unit than most repeated-measures designs carry, and fitting it where the data cannot support it produces convergence warnings rather than insight.
