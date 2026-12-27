# builtin-changepoint - how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: changepoint-choosing
Two analyses here answer "when did it change?", and they are not alternatives you pick by taste. The question is whether your series **can jump**.

**Can it jump?** A measurement instrument is replaced, a policy starts, a rule changes — the level steps to somewhere new from one observation to the next. Use **Structural breaks (Bai–Perron)**.

**Can it only bend?** A cumulative total, a running count, a rate that picks up. There is no instant at which the quantity teleports; the line changes direction. Use **Change in slope (segmented)**.

### Why this is not a detail

Both reports look the same — a location, an interval, a p-value — and a wrong choice gives you a confident number in the wrong place. On the validation fixture (`spike/validate-changepoint-R.R`), a series bends at x = 40 and nowhere else:

- **Segmented** puts it at **38.5**, interval 35.4 to 41.5 — which contains the truth.
- **Bai–Perron** puts it at **35**, interval 34 to 36 — which does not.

Bai–Perron is not being careless. Allowed a step, it finds that a small jump plus a shallower slope fits a kink slightly better than the kink does — and it reports that solution with a tight interval, because within its own model it really is that well determined. The interval is honest about the model and the model is wrong.

### The third option: neither

If you want to know **whether the series trends at all**, not where it changed, that is [Mann-Kendall](howto:trend-mann-kendall). If you want to know **what it does next**, that is an [ARIMA forecast](howto:ts-arima). Change detection answers a narrower question than either, and answers it badly if that was not the question.

--- id: changepoint-segmented
**Time Series ▸ Change in slope (segmented)…** fits two or more straight lines that **join**, and estimates where they join.

Pick the series, optionally a time or position column (leave it blank and the rows are used in order), and how many changes to allow. One, unless you have a reason — each extra change costs a joint to estimate and they get less stable fast.

### Read it in this order

**Davies' test, first.** It asks whether the difference in slopes is non-zero, and it is reported before any location because a breakpoint with a tight interval is extremely convincing whether or not there is anything there. A break is found by trying candidate locations and keeping the best; the ordinary test at the winner is the maximum of many tests dressed as one, and it is significant in pure noise most of the time. Davies' corrects for the search. If it is not significant, the location below is where a change *would* be.

**Then the slopes.** This is the finding. "The rate went from 0.016 to 0.359 per minute" is a sentence a reader can act on; "there was a breakpoint at 38.5" on its own is not. The last column gives the change in slope, which is the effect size.

**The interval on the location last**, and treat it as approximate. It is the estimate ± 1.96 standard errors, which is symmetric; the true uncertainty about a breakpoint usually is not.

### The warning about autocorrelation

If a ⚠️ appears about the Durbin-Watson statistic, read it. It almost always means **you are analysing a cumulative total**, and the fix is to stop.

A running total's errors accumulate by construction: if the count is high at minute 40 it is high at minute 41, because minute 41 contains minute 40. The residuals are a random walk, every interval computed from them is far too narrow, and the p-value is not interpretable. The breakpoint estimate itself survives this reasonably well — it is the *inference* that breaks.

The fix is to difference it: analyse **the count or the rate per interval** instead of the running total. It asks the same question — when did the rate change? — of data that can answer it. It is also easier to read: a change in a rate is a step you can see, where a change in a cumulative curve is a subtle bend.

--- id: changepoint-breaks
**Time Series ▸ Structural breaks (Bai–Perron)…** fits a separate regression to each segment, so the level is allowed to **step** at a break. Use it when the series genuinely can jump; see [which one do I want](howto:changepoint-choosing) first, because this method will happily fit a step to data that has none.

### supF before anything else

The first table is the only one that tests whether a break exists. **supF** is the distribution of the largest F statistic over every candidate split, which is what you have actually computed by searching for the best one. The ordinary F test at the winning split ignores that search and rejects far too often.

If supF is not significant, everything below it is still printed — but it is the best-fitting break in a series with no evidence of one.

### BIC chooses how many, and shows its work

The BIC table is there because "BIC picked 2" is not something a reader can check. Look at the shape of it, not just the winner: if 1, 2 and 3 breaks are within a point or two of each other, the number of breaks is a judgement you are making, not a result the data handed you. Report it that way.

**BIC compares models; it does not test whether any of them is needed.** It will always name a best number of breaks, including on a straight line, which is why supF goes first.

### The shortest-segment setting

A break needs data either side to be estimated at all, so each segment is required to be at least some fraction of the series — 15% by default. Lowering it lets the method find breaks near the ends, at the cost of estimating a slope from a handful of points. Raising it is the honest move when you know changes cannot occur close together.

### What it cannot tell you

**That the break is the cause of anything.** A scheduled discontinuity — half-time, a financial year end, the day the questionnaire changed — will be found, and finding it means the clock works. The interesting breaks are the ones the calendar does not predict, and only you know which those are.
