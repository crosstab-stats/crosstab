# builtin-agreement — how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: agreement-raters
How much two or more raters agree, beyond what chance alone would produce.

**Analyze ▸ Scale ▸ Inter-rater agreement…**, then pick **one column per rater** (two or more).

Raw percentage agreement always flatters, because two raters who both use one category most of the time will agree often by accident. The chance-corrected coefficients are the ones to report.

Who agrees with whom is a different question from whether a scale hangs together — that is [reliability analysis](howto:reliability-alpha).

--- id: agreement-codings
The same question as [inter-rater agreement](howto:agreement-raters), computed directly from qualitative **codings** rather than from a tidy grid of rater columns.

**Analyze ▸ Scale ▸ Inter-coder agreement from codings…**

This is the one to use when two people have coded the same material in the coding workspace: it reads the codings as they were recorded, so nobody has to flatten them into a spreadsheet first — and flattening is exactly where coding data usually gets quietly mangled.

--- id: agreement-icc
**Scale ▸ Intraclass correlation (ICC)…** is the reliability coefficient for ratings on a *scale* — a 0–4 rubric, a clinical score, a graded assessment. Pick one column per rater, one row per subject they all scored.

**Use it instead of κ when the distance between scores means something.** κ and Krippendorff's α treat every disagreement as equally wrong, because "cat" and "dog" are not two units apart. On a 0–4 rating they are: 3-vs-4 is a near miss and 0-vs-4 is not, and a coefficient that cannot tell them apart is answering a question you did not ask. ICC is what sport science, physiotherapy and clinical assessment report by default.

### The three choices, and why they are yours

**Model.** *Two-way* when the same raters scored everybody — the usual case. *One-way* when each subject was scored by whoever happened to be available, so no rater is common to all of them.

**Agreement or consistency.** A rater who is systematically a point generous *disagrees* under absolute agreement and is forgiven under consistency, which asks only whether the raters rank people the same way. Use agreement unless you genuinely only care about ranking.

**Single rater or the average.** The average of several raters is always more reliable than any one of them, so ICC for an average is always the higher number. Report the one matching what you will actually do: if one coach does the ratings in practice, the single-rater figure is the honest one, and quoting the average instead is the most common way these get overstated.

### SEM and MDC₉₅ — the part you can act on

An ICC on its own is a number between 0 and 1. The two quantities under it are the ones that answer real questions:

- **SEM** is the typical error of a single measurement, in rating points. It is computed as SD × √(1 − ICC), with SD the pooled standard deviation of all the ratings. (The other common convention uses √within-subject mean square and gives a different number — so when comparing with a published figure, check which one they used.)
- **MDC₉₅** is 1.96 × √2 × SEM: the smallest change in one subject that cannot be explained by measurement error alone.

MDC is usually the reason to run this. A player moving from 2.5 to 3.0 has improved by 0.5; if MDC₉₅ is 0.8, you cannot yet distinguish that from the noise in your own ratings. That is not a reason to ignore it — it is a reason to watch them again before acting.

### Reading the number

The bands shown are Koo & Li (2016): below 0.5 poor, 0.5–0.75 moderate, 0.75–0.9 good, above 0.9 excellent. Read them against the **confidence interval**, not the point estimate — with a handful of subjects that interval is usually wide enough to span two bands, which is itself the finding.
