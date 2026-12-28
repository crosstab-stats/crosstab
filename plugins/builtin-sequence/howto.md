# builtin-sequence - how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: sequence-transitions
**Time Series ▸ Transition matrix (Markov)…** answers *given this, what happens next?*

Point it at a column naming each event — pass, tackle, shot; triage, admit, discharge; question, answer, silence — with one row per event in the order they happened. You get the probability of each state following each other state, a test of whether there is any dependence at all, and the distribution the chain would settle into.

### Set the chain variable

This is the one input that is optional and should not be. Your table almost certainly stacks several sequences — matches, possessions, patients, conversations — and without a chain variable the last event of one is treated as leading into the first of the next.

Those invented transitions are not noise. They are systematically *"whatever ends a sequence"* followed by *"whatever starts one"*, which is a pattern, and a false one that points the same way every time. With twenty matches that is nineteen fabricated transitions all saying the same wrong thing.

Give it the chain variable and the output tells you how many transitions were discarded at boundaries. That number should be one less than the number of chains.

### Read the test before the matrix

A transition matrix always has structure in it, because any finite tally does. The **χ²** asks whether the next state depends on the current one at all. If it is not significant, every row is estimating the same distribution and the differences between them are sampling noise — which is a real and common finding. A sequence can be entirely real and still be memoryless.

Watch the **expected counts**. A matrix of eight states has sixty-four cells, and a few hundred events spread over sixty-four cells leaves most of them thin. The probabilities are still a fair description of what happened; it is the *test* that needs the counts, and the output says when they are too small.

### The stationary distribution is a thought experiment

It is where the chain settles from any starting point **if the transition probabilities stay as they are**. For a match they do not: play changes with the score, the clock, the substitutions and what the opponent is doing. Read it as a summary of the matrix rather than a forecast of the next hour.

Sometimes there is no stationary distribution at all — a state that cannot be left, or cannot be reached. The output says so rather than printing a number that does not mean what it looks like.

### Self-transitions count

Two tackles in a row is a real thing that happened, so the diagonal is populated and included in the row probabilities. If consecutive identical events are an artefact of how your feed logs things, collapse them before running this.

--- id: sequence-entropy
**Time Series ▸ Entropy and predictability…** measures how varied a sequence is, and how much of that variety survives knowing what just happened.

Used in performance analysis as a measure of **tactical unpredictability**: a side whose next action is harder to guess is harder to defend against, and ball-passing entropy has been shown to rise with better outcomes.

### The four numbers

- **H (bits)** — how varied the repertoire is. Literally the average number of yes/no questions needed to identify the next event knowing nothing else. Three equally likely actions is about 1.58 bits; eight is 3.
- **H / Hmax** — the same thing rescaled against doing everything equally often. **This is the one to compare across teams**, because raw H rises with the number of options available, so a side with more things in its repertoire scores higher without being less predictable.
- **H(next | current)** — the uncertainty *left* once you know the previous event. This is predictability.
- **Reduction** — what knowing the last event buys you. Near zero means memoryless: the last action tells you nothing about the next. Large means the side is running patterns — an advantage against an opponent who has not noticed, and a liability against one who has.

### Compare like with like

Entropy depends on the coding scheme and on sequence length, and this reports what was observed without correcting for either.

- **Same scheme.** Two seasons coded with different event vocabularies are not comparable on H. Splitting "pass" into "short pass" and "long pass" raises entropy without anything changing on the pitch.
- **Similar lengths.** A short sequence understates entropy, because states that exist but were not observed contribute nothing.

Use **Compare across** to break the numbers down by team, half or season — the comparison those caveats allow, since the coding is held constant by construction.

### What it is not

A measure of quality. High entropy is unpredictable, not good: a side doing random things is maximally unpredictable and usually losing. It is informative *against a baseline* — this side versus that one, this half versus the other — and meaningless as an absolute.

--- id: sequence-pattern
**Time Series ▸ Find a timed pattern…** answers *did this specific sequence of events
happen, how often, and how long did it take?*

It is for data where behaviour is coded **in order against a clock** — one row per
event. That shape turns up in more places than it first appears:

- **ethology** — an approach, then a display, then a retreat within 30 seconds
- **clinical pathways** — triage, then imaging, then admission within four hours
- **conversation and interaction analysis** — a question, two turns, then a repair
- **classroom observation** — off-task, a redirect, back on task inside a minute
- **sport** — two to five opposition passes, a duel, then a shot within eight seconds
- **support logs and clickstreams** — search, search again, abandon

## Writing a pattern

`pass[team=opp]{2,5} > duel@[actor in A,B,C] >> (shot|corner) within 8s`

- `pass` — an event whose value is "pass". Spaces are fine, so `shot on goal` is one term.
- `(shot|corner)` — either one.
- `*` — any event.
- `{2,5}` — repeated 2 to 5 times. Also `{3}` for exactly three, and `{2,}` for two or more.
- `[team=opp]` — only when another column says so. Also `[col!=v]` and `[col in a,b,c]`.
- `>` — the **very next** event.
- `>>` — **anywhere later** in the same chain.
- `within 8s` — limits the gap across the link just before it. Also `after 15s`, and minutes.
- `@` — marks the **opportunity**, which is explained below.

`>` and `>>` are borrowed from CSS: child versus descendant.

## The `@`, which is what makes the answer readable

A count on its own is hard to interpret. "Thirty-one occurrences" of a duel leading to
a shot tells you nothing until you know how many duels there were.

Put `@` on the term that represents the *opportunity* — the duel, the triage, the
prompt. Every event matching that term on its own counts as a chance; the full pattern
matching counts as a success. The result then reads **"31 of 94 opportunities (33%)"**
with a confidence interval, which is an answer to a question.

## Set the chain variable

Without it, every row is treated as following the one above — so a pattern can run from
the end of one match, case or session into the start of the next, and those occurrences
are invented. They are also not random: they are systematically "what ends a sequence"
followed by "what starts one".

## What comes out

Three things, plus a dataset:

- **the share**, if you used `@`, with a Wilson confidence interval
- **how long the pattern took**, and the range containing the middle 90% of occurrences
- **a table by chain** — occurrences and opportunities per match, case or session
- **a new dataset**, one row per chain

That last one matters. *"Does the pattern hold up across matches?"* is then an ordinary
analysis: run a **count mixed model** on it with chain as the random effect to ask
whether the rate is stable, or a **meta-analysis** to report the heterogeneity.

## Two honest limits

**The 90% range is empirical, not a tolerance interval.** It says 90% of the
occurrences *you observed* fell inside it. It carries no confidence about occurrences
you have not seen, and with few matches it moves a great deal.

**Narrowing a time limit until the pattern stops matching finds the same quantile the
slow way.** If you then test a hypothesis at the limit you found by looking, the
threshold was chosen from the data and any p-value at it is optimistic. Read the range
off once instead.

## When no occurrences come back

That is a real result, not an error. But check the event spellings against your coding
scheme first — terms are matched by name, and `shot` will not find `Shot on goal`.
Values are compared case-insensitively and trimmed, so `Pass ` and `pass` are the same,
but nothing guesses beyond that.
