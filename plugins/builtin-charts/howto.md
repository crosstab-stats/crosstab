# builtin-charts - how-to topics (#192).
#
# Sections are delimited by `--- id: <topic-id>`; every id must appear in this
# plugin's `howtoIndex`. Anything before the first delimiter is ignored.

--- id: charts-engine
Draws the **data-driven** figures in CrossTab — the ones built from numbers a plugin hands over, rather than from a picture. It has no menu of its own.

Most analyses that draw a chart from your data depend on it — [Plots](howto:plots-choosing), Regression, Survival, Meta-analysis, SCED and Time series among them.

**What happens if you switch it off**, which is the reason this page exists:

- charts already in your Output still **show their saved figure** — nothing you have produced disappears;
- those figures lose their **⚙ Chart options** panel, so they stop being re-editable;
- a **new** analysis reports which chart type is missing instead of drawing one.

**Figures drawn in R are not affected.** A network diagram, a choropleth or a biplot is composed by CrossTab itself rather than by this plugin, so it keeps its options panel — title, caption, legend wording, layout — whether the chart engine is on or off.

So a missing chart with an otherwise working analysis is this plugin being disabled, not the analysis failing.

### Making the axis labels bigger

Every chart's **⚙ Chart options** has an **X axis** and a **Y axis** section, and each carries a **tick label size** and a **bold** switch. These are the category names along the bottom, the numbers up the side, the row names on a forest or tornado plot, and the spoke labels on a radar — as distinct from *Value labels*, under **Labels**, which are the numbers printed on the marks themselves.

Two things it does for you rather than making you fight them:

- **The margins grow with the type.** Turning the size up takes room from the plot, not from the labels, so nothing is clipped. That is why a big setting makes the drawing area smaller; the alternative is text running off the edge.
- **A radar spends ring before it spends line breaks.** Long criterion names stay on one line for as long as possible, paid for by shrinking the ring. Only when the ring would get too small to read a shape off — which is the whole job of a radar — does a label wrap onto a second line.

Charts you saved before this existed are unchanged: each kind keeps the size it was always drawn at as its default.
