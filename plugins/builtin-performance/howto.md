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

--- id: performance-matches
The **Matches** tab records the context a performance happened in: when, against whom, where, what the weather was and what the air was like.

Add a fixture with its date, opponent, kick-off time and venue. Then give it a location — type a town and pick from the list, because "Fresno" is a city in California, a town in Colombia and a town in Texas, and guessing would attach the wrong hemisphere's weather to your away trip. Finally press **Fetch**.

### What gets fetched, and from where

Weather and air quality come from **Open-Meteo**, which is free and needs no account. The first fetch asks your permission, naming the site; CrossTab remembers that answer for that one site and you can revoke it in the plugin manager. It is the only network request this plugin ever makes, and it sends nothing but a latitude, a longitude and a date — **your ratings never leave the device**.

You get temperature, wind, humidity, US AQI and PM2.5 **at the kick-off hour if you gave one**, otherwise averaged over the day — and the row says which, because a 10 a.m. fixture and a 4 p.m. one on the same hot day are different games and a daily figure flattens exactly that difference.

The fallback is the day's **average and never its maximum**, which matters more than it sounds. A maximum is not a reading, it is the hottest moment of the day; if matches with no kick-off time used it, they would read systematically hotter than matches with one — a difference caused by whether you typed a time, sitting in the data looking exactly like weather. The day's high and low get their own columns, which is where an extreme belongs.

**Rain is the exception.** It is a total rather than a reading, and millimetres in an hour and millimetres over a day are not the same quantity, so there is no hourly version that would sit in the same column. Rain is always the day's total, on every row. That is the more useful number anyway — an hourly figure reads zero through most of a wet day.

**Conditions are fetched once and stored in the project.** Re-fetching at analysis time would make your work depend on a weather service still being up and still answering the same way; stored, an analysis you ran this season still replays in five years.

### Home ground and travel

Set your **home ground** once and every away match gains a distance. It is **straight-line distance, not drive time** — a proxy for travel burden, and a rough one. Ninety kilometres across a city at kick-off time can cost more than two hundred on an empty motorway. Useful as a variable; not a number to quote.

### Getting to the analysis

**Performance ▸ Export matches to a dataset…** gives one row per match with every condition as its own column — including **kick-off hour as a number**, because nothing can group by an hour buried inside "14:30", and distance in kilometres.

From there the rest of CrossTab does the work, and does it better than a bespoke copy would:

- *Do morning kick-offs differ from afternoon ones?* Compare Means, grouped on kick-off hour.
- *Does heat or air quality track performance?* Correlation, or Regression with several conditions at once.
- *Are away trips worse?* Compare Means on venue, or regress on distance.

To join ratings to conditions, set the **match** on an assessment in the Performance tab. Export both, then Transform ▸ Join with another dataset…. Without that link the two tables sit side by side with nothing connecting them.

### The honest limit

**A season is about twenty rows.** That is enough to describe and to notice, and not enough to conclude. With twenty matches, an apparent effect of heat or travel is as likely to be the two or three unusual fixtures as a real pattern, and adding more conditions to the model makes that worse rather than better.

Treat anything you find here as a question to carry into next season. The useful version of this is three seasons deep, and the way to get there is to record matches as they happen — which is what this tab is for.

--- id: performance-eventrate
**Performance ▸ Event rate over match time…** takes a match's event feed and finds where the rate of something changed.

This is the analysis behind *"the defensive challenges accelerated twelve minutes in"*. Point it at the column holding the **match minute**, optionally at the column naming the **event type** and which event you want, and it counts them into intervals and looks for the moment the rate changed.

### It does not use the cumulative curve, on purpose

The natural way to ask this is to plot the running total and look for the bend. That picture is a fine thing to look at and the one thing you cannot do statistics on.

A running total's errors accumulate by construction — minute 41 contains minute 40 — so its residuals are a random walk, every confidence interval computed from them is far too narrow, and the p-value means nothing. Differencing it gives the **rate per interval**, which asks the identical question of data that can answer it. It is also the easier picture: a change in a rate is a step, where the same change in a cumulative curve is a difference in curvature that the eye is poor at judging.

### The interval width is the one real choice

Narrower intervals locate a change more sharply and put fewer events in each one. Three minutes over a 90-minute match gives thirty intervals, which is about the fewest worth fitting a change to; below roughly one event per interval the rate is barely estimable and the output says so.

Counts are counts, so this fits a **Poisson** model rather than a straight line. The trend comes back as a multiplier per minute — *the rate went up by a factor of 1.4 per minute from the twelfth* — which is both the correct model for small counts and the more useful sentence.

### Half-time is the clock

A 90-minute match has a scheduled discontinuity in the middle. A change detected near half-time is the fixture's structure — the clock stops, players rest, the second half starts differently — and not something about how the match was being played. Set the half-time minute and it is marked, so you can tell the two apart. **The changes worth acting on are the ones the schedule does not predict.**

### One match is one match

A change found here describes *this* fixture. Whether it is how the side plays is a question about twenty of them, and the way to ask it is to run this per match and see where the changes land. Reading a pattern off a single match is the commonest way to be confidently wrong about a squad.

### What you need from your provider

One row per event, with a minute on it. Most feeds export that directly; what you do **not** want is their pre-summarised "per 15 minutes" table, which has already thrown away the resolution this needs. If the export has a clock time rather than a match minute, make a minute column first with Transform.
