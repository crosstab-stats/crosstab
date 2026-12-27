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
