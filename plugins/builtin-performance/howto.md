# builtin-performance - how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: performance-rating
Open the **Performance** tab and build a **role profile**: the behaviours a position asks for, and the scale you judge them on.

A role profile is yours. Nothing is shipped with the plugin, because what a #6 should do is a coaching judgement and not something a statistics tool gets to have an opinion about. Name it after the role rather than the player — "#6/8 hybrid midfielder", "ball-playing centre back" — because the point of a profile is that it outlives any one squad.

Add the **criteria** one at a time. Keep each one to a behaviour you could actually see happen: *screening*, *receiving on the half-turn*, *transition speed*. The arrows reorder them, which is worth doing — on a radar the order of the spokes changes the shape, so put related criteria next to each other.

Set the **scale** once per profile. The default is 0 to 4, which is the range most coaching rubrics settle on: wide enough to separate players, narrow enough that two coaches mean roughly the same thing by a 3.

Then add your **squad** and fill in the grid. Two things about it:

- **Blank is not zero.** An empty cell means "not rated yet", and the report leaves it out of the averages rather than counting it against the player. A player you have only seen twice should have gaps.
- **Rate as a source.** The *Rating as* control switches between *Coach's observation* and *Match data*. Each is stored separately for the same player and criterion, so you can record both and the report averages them. Where they disagree, that disagreement is usually the interesting part — and if you average them before writing them down, it is gone.

Ratings are saved as you type, into the project. Every one is a logged operation, so an accidental edit is undoable and History shows what changed.

--- id: performance-profiles
**Performance ▸ Player profiles…** reports a role profile: one chart per rated player against the squad average, then the ratings table.

Leave the profile name blank if you only have one. In a saved script the run reads `run builtin-performance.profiles {"rubric": "#6/8 hybrid midfielder"}` — the name rather than an internal id, so a script stays something a person can read and edit.

**The charts open as radars**, because that is what the field draws — a player profile in football analysis is a radar, and a tool that made you switch to it every time would be asking you to translate out of your own convention and back again. It is honest here because every criterion in a profile shares one scale, which is the only condition under which a radar is. (Where measures do *not* share a scale the option is absent rather than disabled, because a radar putting centimetres and seconds on one ring would invite a comparison that means nothing.)

It is a default, not a lock. The *Type* control on each chart still offers **Bars** and **Lines**, and lines are genuinely better for reading *how far apart* two criteria are — a radar is better at shape and worse at magnitude. With fewer than three criteria you get lines automatically: two spokes point opposite ways and the shape between them is a line through the middle.

Two things the chart does on purpose:

- **The scale is pinned to the profile's**, not to the data. Every player's chart is therefore the same size, and two of them can be laid side by side and compared. If each chart found its own maximum, a weak player's profile would look exactly like a strong one's.
- **The squad average is drawn with the player**, because a rating is only meaningful against something. It averages the players who have been rated on that criterion, not the whole squad, so one unrated player does not drag the line down.

**Ratings to use** restricts the report to one source. Running it twice — once for your observations, once for the match data — and reading the two side by side is the quickest way to find where your eye and the numbers disagree.

### Getting to the statistics

**Performance ▸ Export ratings to a dataset…** turns the ratings into rows. It asks what **shape** you want, and the answer is "whichever the analysis you are heading for needs" — each one wants the table a different way round, and getting it wrong is the usual reason an analysis refuses the data.

- **Long** — one row per player × criterion × source, with the rater attached. Loses nothing, reads straight down, and is the right default when you just want the numbers out.
- **By criterion** — one row per player, one column per criterion. The shape for *Scale ▸ Reliability analysis* (is this one role?) and *Multivariate ▸ k-means* (which players group together?).
- **By rater** — one row per player × criterion cell, one column per rater. The shape for *Scale ▸ Inter-rater agreement* and *Scale ▸ Intraclass correlation*. Note the unit is the **cell**, not the player: two coaches can agree about who is best overall while disagreeing about every individual criterion, and a player-level table would hide that.

Your criterion names become column *labels*; the column names themselves are stripped-down versions, because a column name cannot contain a space.

For the by-rater shape you need ratings from more than one person. Author stamps are per device, so a second coach rating on their own machine — or a shared project synced between you — is what produces a second column.

To compare rounds across a season, use **assessments** rather than separate exports — see *Has anyone improved?*

### What this is not

It records judgements and reports them back. It does not tell you whether your criteria are the right criteria — that is the coaching, and it is the part no tool does for you. What it can do is make a rubric cheap to revise: change a criterion, re-run the report, and see whether the squad still sorts the way your eye does.

--- id: performance-rubric-health
**Performance ▸ Rubric health…** asks two questions about a role profile: *is it measuring one thing?* and *is every criterion earning its place?*

It computes nothing itself. It builds the one-row-per-player table and hands it to **Scale ▸ Reliability analysis**, which already reports exactly what rubric development needs — so you get the same numbers, recorded as their own analysis, rather than a second private copy that could drift. (That plugin has to be switched on in Edit ▸ Plugins; if it is not, the data is still prepared for you.)

### Cronbach's α — one role, or several?

α is how consistently your criteria rank the same players. High α means they agree with each other, which is what you want if the profile is meant to describe a single role.

**A low α is not automatically a bad rubric.** A role that genuinely has two sides — a defensive half and a creative half — *should* split, and the honest response is two profiles rather than one patched-up profile. The number tells you the criteria disagree; only you can say whether they are right to.

### The per-item table is the part to act on

For each criterion you get a **corrected item-total correlation** and **α if this item were deleted**.

- A criterion with a **near-zero item-total correlation** is not measuring what the rest measure. Either it is the wrong criterion, or it is the only one capturing something real that the others miss — and those two cases look identical in the number. Watching the players is what tells them apart.
- A criterion whose **α-if-deleted is higher than α overall** is making the profile *less* consistent. It is the first candidate to cut or rewrite.

### Two honest limits

**Squad-sized N.** α is unstable with few cases. At eighteen players these are indications for revising a rubric, not findings to report in anything.

**It says nothing about whether you picked the right behaviours.** A perfectly consistent profile of eight criteria that all miss what the role actually demands will score beautifully. The statistics check internal agreement; the coaching judgement is still yours, and no coefficient substitutes for watching players.

--- id: performance-change
An **assessment** is a round of rating — "Pre-season", "After the Fresno trip", "Round 2". Create one in the Performance tab and the grid writes against it; create a second one later in the season and rate the squad again.

It is a named round rather than a date on each rating because a coach rates a whole squad in one sitting. Sixty timestamps of the same afternoon is sixty copies of one fact, and nothing you can compare *by*. Two named rounds is the thing you actually want to difference.

**Performance ▸ Change between assessments…** takes the two rounds and reports the difference per criterion and per player. Change is *later minus earlier*, so an improvement is positive. Only players rated in **both** rounds appear: someone who joined in between has no change to report, and showing them as zero would read as "stood still".

### There is no p-value, and there will not be one

One rating per cell per round is not a sample. A paired test across players would be asking whether the *squad* moved, which is rarely the question; a test for one player has n = 1. So this reports sizes and leaves significance alone.

**The honest yardstick is MDC₉₅.** Export **by rater**, run **Scale ▸ Intraclass correlation**, and it tells you the smallest change that can be told apart from your own measurement error. A player who moved 0.5 when your MDC₉₅ is 0.8 has not yet moved in any way you can demonstrate — which is a reason to watch them again, not a reason to dismiss it.

### Ratings made before you started using assessments

They belong to no round. They still count toward "every rating on record", and they are left out of any report narrowed to one round. Nothing is lost or silently reassigned.
