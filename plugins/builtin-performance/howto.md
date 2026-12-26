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

**Switch any chart to a radar** from its own *Type* control once it is on screen. A radar is the shape football analysis uses for a player profile, and it is offered here because every criterion in a profile shares one scale — which is the only condition under which a radar is honest. (Where measures do *not* share a scale, the option is absent rather than disabled, because a radar that put centimetres and seconds on the same ring would invite a comparison that means nothing.)

Two things the chart does on purpose:

- **The scale is pinned to the profile's**, not to the data. Every player's chart is therefore the same size, and two of them can be laid side by side and compared. If each chart found its own maximum, a weak player's profile would look exactly like a strong one's.
- **The squad average is drawn with the player**, because a rating is only meaningful against something. It averages the players who have been rated on that criterion, not the whole squad, so one unrated player does not drag the line down.

**Ratings to use** restricts the report to one source. Running it twice — once for your observations, once for the match data — and reading the two side by side is the quickest way to find where your eye and the numbers disagree.

### Getting to the statistics

**Performance ▸ Export ratings to a dataset…** turns the ratings into rows: one per player, per criterion, per source, with the rater's identity attached. That is the shape the rest of CrossTab wants —

- *Do two coaches agree?* Scale ▸ Inter-rater agreement, with the raters as columns.
- *Which players group together?* Multivariate ▸ k-means on the criteria.
- *Has anyone improved?* Export after each assessment and compare, or keep the date in the profile name.

It is a long table rather than a wide one because every one of those needs it that way, and going long → wide is a transform the app already has while the reverse would lose the source and rater columns.

### What this is not

It records judgements and reports them back. It does not tell you whether your criteria are the right criteria — that is the coaching, and it is the part no tool does for you. What it can do is make a rubric cheap to revise: change a criterion, re-run the report, and see whether the squad still sorts the way your eye does.
