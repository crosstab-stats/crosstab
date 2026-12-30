/**
 * @file plugins/builtin-charts/index.js
 * Built-in plugin: **the chart engine**. Every data-driven figure CrossTab draws.
 *
 * Charts used to live in core. They do not any more, and the reason is the project's
 * own rule: "everything is a plugin" carries an asterisk only for things that genuinely
 * cannot work behind the sandbox boundary. Charts do not meet that bar, so out they go —
 * through the same door a third-party SuperCharts would use, with the same rights.
 *
 * ## What the host keeps, and what this plugin owns
 *
 * The host owns the chart RUNTIME: the kind registry, the view state, the controls
 * panel, the colour pickers, persistence, PNG/SVG export, and the results pane itself.
 * This plugin owns the chart TYPES. Same split as menus — the shell is the host's, the
 * items are not.
 *
 * ## Two verbs
 *
 * `manifest.charts` names the kinds and the factory that builds them. Each kind answers
 * exactly two calls:
 *
 *   describe(model) -> {altNoun, colorLabel, reorderCategories, colorItems,
 *                       controls, baseView}      // pure data, once per model
 *   render(model, view) -> svgString                                // per change
 *
 * There is no third verb because control *visibility* is resolved host-side from the
 * descriptors, which makes a kind's controls a pure function of the model. Twenty twiddles
 * of the options panel still cost one `describe`.
 *
 * ## Where the drawing code comes from
 *
 * `chartKinds(lib)` receives core's chart stdlib — palettes, SVG primitives, scales,
 * ticks, legends, `bandFrame`, `xyFrame`. A sandboxed opaque-origin frame cannot import
 * from core, so the host sends that module's SOURCE and the frame imports it here. That
 * indirection is load-bearing: there is ONE copy of the drawing code, in core, and a fix
 * to `niceTicks` reaches every chart plugin without anyone re-bundling anything.
 *
 * Consequently nothing in this file may import from core directly, and every kind takes
 * its helpers from `lib`.
 */

/**
 * The host's general stdlib. This plugin also receives the CHART stdlib (via the
 * manifest's charts.via), which is a different library for a different job: that one
 * draws, this one formats.
 */
const { fitNumber } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
export const manifest = {
  id: 'builtin-charts',
  // "Chart engine", not "Charts". Sitting beside a plugin called "Plots", the two names
  // were synonyms in English and neither said which was which — the owner reasonably
  // disabled Plots to test chart behaviour, then could not tell why the options panel
  // survived. "Engine" says infrastructure, and explains why this one has no menu.
  name: 'Chart engine',
  version: '0.2.0',
  apiVersion: '0.1.0',
  // Filed under Graphs so it sorts directly above Plots in the plugin manager, where the
  // pairing is visible rather than something to infer. Category also picks the top-level
  // MENU, but this plugin contributes no menu items, so none appears.
  category: 'Graphs',
  keywords: ['chart', 'charts', 'plot', 'graph', 'figure', 'bar', 'line', 'scatter',
    'pie', 'violin', 'boxplot', 'box plot', 'dot plot', 'histogram', 'bins', 'word cloud',
    'forest plot', 'kaplan-meier', 'survival curve', 'single-case', 'sced'],
  howto:
    'Draws every figure in CrossTab. It has no menu of its own — other plugins compute the numbers and hand them here to be drawn.\n' +
    'Most analyses that draw a chart depend on it — Plots, Survival (Kaplan–Meier), Meta-analysis (forest) and SCED among them.\n' +
    'Switch it off and: existing charts still SHOW their saved figure, but their ⚙ Chart options panel goes; and a NEW analysis reports which chart type is missing instead of drawing one. '
    + 'Figures drawn in R are unaffected — their kind lives in core, so they keep their options panel either way.\n' +
    '  • Same rule as everywhere else — a result stays readable without the plugin that made it; you just cannot make or re-style another one.',
  // The declarative section. `kinds` is the list the host registers by name; `via` is
  // the exported factory that builds them. No app.charts.registerKind() verb exists:
  // the loader is explicit that a plugin can only do what a manifest section allows.
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'charts-engine',
      title: 'The chart engine',
      category: 'Graphs',
      keywords: ['chart engine', 'charts', 'drawing', 'figures', 'infrastructure', 'dependency', 'chart options', 'svg', 'plots'],
      needs: ['builtin-charts'],
      seeAlso: ['plots-choosing', 'find-an-analysis'],
      questions: [
        'Which plugin draws the charts?',
      ],
    },
  ],
  charts: {
    via: 'chartKinds',
    // `tornado` was missing here from the commit that introduced the kind (24b8efc) until
    // 2026-10-10, and this list — not `chartKinds()` — is what the host registers from. So
    // Decisions' sensitivity analysis offered a Tornado mode whose figure nothing could
    // draw: "Send to Output" produced a block reading "No active plugin can draw a
    // 'tornado' chart", advice nobody could act on, since the only renderer is the one in
    // this same file. Adding a kind means adding it in BOTH places; the harness now
    // asserts that rather than trusting it.
    kinds: ['categorical', 'scatter', 'pie', 'violin', 'dots', 'paired', 'box', 'histogram', 'steps', 'band', 'density', 'dendrogram', 'forest', 'path', 'heatmap', 'sced', 'tornado', 'wordcloud'],
  },
};

/**
 * Build every chart kind, given the host's drawing stdlib.
 *
 * Called once, inside the sandbox, at load. Returns `name -> {describe, render}`; those
 * objects stay in this frame, because they hold functions and could never be posted to
 * the host. The host holds only the names and calls back in.
 *
 * @param {object} lib core/charts/stdlib.js, imported into this realm
 * @returns {Object<string, {describe: Function, render: Function}>}
 */
export function chartKinds(lib) {
  const {
    PALETTES, DEFAULT_PALETTE, colorFor, paletteControl, legendControl,
    valueLabelsControl, gridlinesControl, hasRawValues, pointOverlayControl,
    legendFormatControls, plotRightInset, plotVerticalInset,
    errorBarsControl, titleControls, axisControls, valueLabelFormatControls,
    pointSizeControl, showPointsControl, markControl, summaryControl, valueMeasureControl,
    rowHeightControl, plotSizeControl, tickSizeOf, tickWeightOf, tickRoom,
    // The three layers: plot rect, floating legend, title on top. See the "Insets, not
    // reservations" note in the stdlib for why none of them takes room from the others.
    designBox, scalePlot, titleBlock, layerOpen, LAYER_CLOSE, svgClose,
    W, H, FONT, AXIS, GRID, errorSvg, text, r, esc, clip, fmtNum,
    computeStats, errorBounds, jitterOffsets, minorTicks, niceTicks, niceNum,
    legendBlock, ordered, svgOpen, svgOpenH, chartAltText, lineWidthControl, wrapToWidth,
    bandFrame, xyFrame, plural, fiveNumber, kde, jitterFor,
    drawGuides, drawReferenceLine, guidesControl, referenceLineControl, scaleBlock, GUIDE,
  } = lib;

  /** name -> kind definition, in the shape the kind bodies below assign into. */
  const kinds = {};

  /**
   * The count/percent setting for a chart, read in ONE place so the three kinds
   * that offer it cannot disagree about what a saved view means.
   *
   * It deliberately does NOT fall back to the older `yMeasure` / `pieLabel` keys
   * this control briefly used. It could — but the control's own widget reads
   * `valueMeasure` through the host's generic descriptor engine, which knows
   * nothing about aliases, so a chart drawn from a legacy key would show
   * percentages above a select that said "Count". A control lying about the
   * chart it governs is worse than a reset, and the reset costs one click on
   * charts saved during the single session those keys existed.
   */
  const measureOf = (view, dflt = 'count') => view.valueMeasure ?? dflt;

  // --------------------------------------------------------------------------
  // categorical
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/categorical.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: grouped / stacked / 100%-stacked bars and lines.
   */

  // =============================================================================
  // KIND: categorical (grouped / stacked / 100%-stacked bars + lines)
  // =============================================================================

  kinds['categorical'] = ({
    altNoun: 'Chart',
    colorLabel: 'Series',
    reorderCategories: true,
    colorItems: (model) => (model.series || []).map((s) => ({ key: s.key, label: s.label || s.key })),
    baseView: (model) => ({
      mark: 'bar',
      stack: 'none',
      legend: (model.series || []).length > 1 ? 'right' : 'none',
    }),
    controls: (model) => {
      const multi = (model.series || []).length > 1;
      return [
      // Radar joins the list only for a PROFILE model (#212) — k entities measured on N
      // parallel scales, where the categories are commensurable and have no inherent
      // order. The host cannot infer that: "is a shared ring honest for these numbers"
      // is a fact about the measures, known to whoever built the model and to nobody
      // else, exactly like `counts` below and `rowRefs` elsewhere. Absent rather than
      // disabled when it does not apply, which is this kind's existing habit — a
      // scree plot or a trend over time would be actively wrong wrapped into a ring,
      // because both have an ORDERED x axis and a radar makes the last point adjacent
      // to the first.
      markControl(model.profile
        ? [['bar', 'Bars'], ['line', 'Lines'], ['radar', 'Radar']]
        : [['bar', 'Bars'], ['line', 'Lines']], 'bar'),
      // Faint by default and only for a single series: filled areas on a radar occlude
      // each other and area overstates the quantity (a doubled value covers four times
      // the ink). The outline is the mark; this is emphasis for the one-profile case.
      ...(model.profile ? [{
        id: 'radarFill', label: 'Fill', type: 'check', group: 'Chart',
        default: (model.series || []).length === 1,
        visibleWhen: { control: 'mark', equals: 'radar' },
      }] : []),
      // Counts vs percent is a way of SHOWING the same numbers, so it belongs
      // here and not in a dialog that has already closed. Offered only when the
      // model says its values are case counts — a percentage of a group mean
      // would be nonsense, so the control is absent rather than disabled.
      //
      // It sits under Chart rather than Labels because it changes the QUANTITY
      // plotted — the axis, its title, and every number read off it — where a
      // pie's "Label shows" changes only the text in a label, a slice's size
      // being its share by definition.
      //
      // Worth knowing which case is which, because they look different. With ONE
      // series the switch is invisible in the bars: 120/60/20 and 60/30/10 are
      // the same picture and only the axis says which — that is every chart from
      // Graphs ▸ Bar chart and ▸ Line chart, which plot a single variable and so
      // always have exactly one series. The drawing only changes with SEVERAL
      // series, where the share is within each category, and the one route to
      // that is Graphs ▸ Trends over time with a group variable (switch Type to
      // Bars for a grouped bar chart of counts). test/categorical-measure.test.mjs
      // measures both cases rather than taking either on trust.
      //
      // Which percent is meant follows from the shape of the data, so the option
      // says which one it is rather than leaving the reader to guess.
      ...(model.counts ? [valueMeasureControl([
        ['count', 'Count'],
        ['percent', multi ? 'Percent within each category' : 'Percent of all cases'],
      ])] : []),
      // Stacking is meaningless for lines and for a single series. The line half is a
      // view dependency; the single-series half is a fact about the model, so it is
      // settled here by omitting the control rather than carried as a predicate.
      ...(multi ? [{
        id: 'stack', label: 'Stacking', type: 'select', group: 'Chart', default: 'none',
        options: [['none', 'Grouped'], ['stacked', 'Stacked'], ['percent', '100% stacked']],
        visibleWhen: { control: 'mark', equals: 'bar' },
      }] : []),
      pointOverlayControl(model),
      errorBarsControl(model),
      guidesControl(model),
      plotSizeControl(),
      gridlinesControl(),
      paletteControl(multi),
      legendControl(multi, 'right'),
      ...legendFormatControls(multi),
      valueLabelsControl(),
      ...valueLabelFormatControls(),
      ...titleControls(model),
      // On a bar or line chart this axis holds the categories, and on a radar the very
      // same labels are the spokes — both are "X tick labels", which is the one name the
      // id is allowed (test/chart-options-consistency.test.mjs).
      //
      // The x-axis TITLE is hidden for a radar, which has these labels but no axis to
      // run a title along — it was accepting text that renderRadar never drew.
      ...axisControls('x', model,
        model.profile ? { titleVisibleWhen: { control: 'mark', notEquals: 'radar' } } : {}),
      // The y-axis title is a render-time default the model doesn't carry, and for a
      // counts chart it TRACKS the "Show values as" control: Count vs Percent. Pre-fill
      // the box with that effective default (via defaultFrom) so it's editable/clearable
      // AND stays in step with the measure instead of showing a stale "Count".
      ...axisControls('y', model, model.counts
        ? { defaultTitle: 'Count', defaultFrom: { control: 'valueMeasure', map: { count: 'Count', percent: multi ? 'Percent within each category' : 'Percent of all cases' }, fallback: 'Count' } }
        : {}),
      ];
    },
    render: (model, view) => renderCategorical(model, view),
  });

  /**
   * The series as the view asks to see them.
   *
   * A counts model carries raw case counts and the `valueMeasure` control decides
   * whether they are drawn as counts or as percentages — the same numbers shown
   * two ways, which is why it is a view setting and not a question asked before
   * the chart exists.
   *
   * Which percent is meant follows from the data: with several series the
   * interesting share is WITHIN each category (a composition — what the mix at
   * this year looks like), and with one series it is of all cases. Those are the
   * two things people mean by "percent" here, and the shape says which.
   */
  function asMeasure(model, view) {
    const list = model.series || [];
    if (!model.counts || measureOf(view) !== 'percent') {
      return { series: list, yTitle: model.counts ? 'Count' : null };
    }
    const multi = list.length > 1;
    const grand = list.reduce((a, s) => a + (s.values || []).reduce((b, v) => b + (Number(v) || 0), 0), 0);
    const denomAt = (i) =>
      multi ? list.reduce((a, s) => a + (Number(s.values?.[i]) || 0), 0) : grand;
    const series = list.map((s) => ({
      ...s,
      values: (s.values || []).map((v, i) => {
        const d = denomAt(i);
        return d ? (Number(v) || 0) / d * 100 : 0;
      }),
      // Raw observations are counts' opposite — a counts model has none — but if
      // one ever arrives, dropping them is honest where rescaling them is not.
      rawValues: undefined,
    }));
    return { series, yTitle: multi ? 'Percent within each category' : 'Percent of all cases' };
  }

  function renderCategorical(model, view) {
    const cats = ordered(model.categories, view.categoryOrder);
    const shown = asMeasure(model, view);
    const series = ordered(shown.series, view.seriesOrder);
    // The axis has to follow the measure, and a user's own title has to beat
    // both. The MODEL's title is not consulted for a counts chart: it would say
    // "Count" while the bars showed percentages.
    if (shown.yTitle) view = { ...view, yAxisTitle: view.yAxisTitle ?? shown.yTitle };
    const isLine = view.mark === 'line';
    const stack = isLine ? 'none' : (view.stack || 'none');
    const catIndex = new Map((model.categories || []).map((c, i) => [c.key, i]));
    const valueAt = (s, ci) => {
      const v = s.values ? s.values[catIndex.get(cats[ci].key)] : 0;
      return Number.isFinite(v) ? v : 0;
    };

    const rawAt = (s, ci) => {
      if (!s.rawValues) return null;
      const idx = catIndex.get(cats[ci].key);
      return idx != null ? s.rawValues[idx] : null;
    };

    // The radar is the same MODEL drawn round instead of along (#212) — same categories,
    // same series, same palette, same legend. It branches here rather than living in a
    // kind of its own precisely so that every chart already emitting a profile gains it
    // as a view the reader can switch to, with nothing to change in the plugin that drew
    // it. Offered only when the model says its categories are commensurable; see the
    // `profile` gate on the mark control above.
    if (view.mark === 'radar') return renderRadar(model, view, { cats, series, valueAt, yTitle: shown.yTitle });

    let yMin = 0;
    let yMax = 1;
    if (stack === 'percent') {
      yMax = 100;
    } else if (stack === 'stacked') {
      yMax = Math.max(1, ...cats.map((_, ci) => series.reduce((acc, s) => acc + Math.max(0, valueAt(s, ci)), 0)));
    } else {
      const all = [];
      for (const s of series) {
        for (let ci = 0; ci < cats.length; ci++) all.push(valueAt(s, ci));
        if (s.rawValues) for (const rv of s.rawValues) if (rv) for (const v of rv) if (Number.isFinite(v)) all.push(v);
      }
      yMax = Math.max(1, ...all);
      yMin = Math.min(0, ...all);
    }
    if (Number.isFinite(view.yAxisMin)) yMin = view.yAxisMin;
    if (Number.isFinite(view.yAxisMax)) yMax = view.yAxisMax;
    const ticks = niceTicks(yMin, yMax, 5);
    yMin = ticks[0];
    yMax = ticks[ticks.length - 1];

    const chartTitle = view.titleText ?? model.title;
    const xTitle = view.xAxisTitle ?? model.axes?.x?.title;
    const yTitle = view.yAxisTitle ?? model.axes?.y?.title;

    const xTick = tickSizeOf(view, 'x', 11);
    const yTick = tickSizeOf(view, 'y', 11);
    const mRight = plotRightInset(view, { none: 18 });
    const mTop = (chartTitle ? 34 : 14) + plotVerticalInset(view, 'top', series.length > 1);
    const rotate = cats.length > 6 || Math.max(0, ...cats.map((c) => (c.label || c.key).length)) > 6;
    const longestX = Math.max(0, ...cats.map((c) => (c.label || c.key).length));
    // Rotated labels run DIAGONALLY into the bottom gutter, so their depth is already a
    // function of character count — it has to scale with the type size as well, which is
    // why the per-character 6 becomes a ratio of the size rather than a second literal.
    // The 120 ceiling stays: past that the chart is all axis and no data, and the right
    // answer is fewer categories.
    const mBottom = (rotate
      ? Math.min(120, 28 + longestX * 6 * (xTick / 11))
      : 29 + xTick) + (xTitle ? 16 : 0) + plotVerticalInset(view, 'bottom', series.length > 1);
    const mLeft = 56 + (yTitle ? 16 : 0) + tickRoom(view, 'y', 11, 0.6);

    const canvas = designBox();
    const box = scalePlot({ x0: mLeft, x1: W - mRight, y0: H - mBottom, y1: mTop }, view);
    const plotW = box.x1 - box.x0;
    const plotH = box.y0 - box.y1;
    const yScale = (v) => box.y0 - ((v - yMin) / (yMax - yMin || 1)) * plotH;

    // The title is the TOP layer and goes on at the end, not here. The plot layer opens
    // here; the background rect from svgOpen stays outside it (it is the canvas, not a
    // draggable thing).
    const out = [svgOpen(chartAltText(model, view, `${cats.length} categories, ${series.length} series.`, 'Chart'), view), layerOpen('plot', view)];

    for (const t of ticks) {
      const y = yScale(t);
      if (view.gridlines !== false) {
        out.push(`<line x1="${box.x0}" y1="${r(y)}" x2="${box.x1}" y2="${r(y)}" stroke="${GRID}" stroke-width="1"/>`);
      }
      out.push(`<line x1="${r(box.x0 - 5)}" y1="${r(y)}" x2="${r(box.x0)}" y2="${r(y)}" stroke="${AXIS}" stroke-width="1"/>`);
      out.push(text(box.x0 - 8, y + yTick / 2.8, fmtNum(t), {
        size: yTick, anchor: 'end', fill: AXIS, weight: tickWeightOf(view, 'y'),
      }));
    }
    minorTicks(out, ticks, yScale, 'y', box.x0);
    out.push(`<line x1="${box.x0}" y1="${r(yScale(yMax))}" x2="${box.x0}" y2="${r(yScale(yMin))}" stroke="${AXIS}" stroke-width="1"/>`);
    out.push(`<line x1="${box.x0}" y1="${r(yScale(yMin))}" x2="${box.x1}" y2="${r(yScale(yMin))}" stroke="${AXIS}" stroke-width="1"/>`);

    // A value line across a categorical chart: the Kaiser eigenvalue>1 cutoff on a scree
    // plot, a target, a break-even. The x axis holds categories, so these are horizontal.
    drawGuides({ out, box, yScale, yLo: yMin, yHi: yMax }, model, view);

    const band = plotW / Math.max(1, cats.length);
    const xCenter = (ci) => box.x0 + band * (ci + 0.5);

    if (isLine) {
      drawLines(out, { series, cats, view, valueAt, xCenter, yScale });
    } else if (stack === 'none') {
      drawGroupedBars(out, { series, cats, view, valueAt, rawAt, band, x0: box.x0, yScale, yMin });
    } else {
      drawStackedBars(out, { series, cats, view, valueAt, stack, band, x0: box.x0, yScale });
    }

    for (let ci = 0; ci < cats.length; ci++) {
      const cx = xCenter(ci);
      const lab = esc(cats[ci].label || cats[ci].key);
      const xw = tickWeightOf(view, 'x') ? ' font-weight="600"' : '';
      if (rotate) {
        const ry = box.y0 + 1 + xTick;
        out.push(`<text x="${r(cx)}" y="${r(ry)}" font-size="${xTick}" fill="${AXIS}" text-anchor="end"${xw} transform="rotate(-40 ${r(cx)} ${r(ry)})">${lab}</text>`);
      } else {
        out.push(text(cx, box.y0 + 5 + xTick, lab, {
          size: xTick, anchor: 'middle', fill: AXIS, weight: tickWeightOf(view, 'x'),
        }));
      }
    }

    if (xTitle) {
      const xts = view.xAxisTitleSize || 12;
      const xtw = view.xAxisTitleBold ? ' font-weight="600"' : '';
      const xti = view.xAxisTitleItalic ? ' font-style="italic"' : '';
      out.push(`<text x="${r((box.x0 + box.x1) / 2)}" y="${r(H - 4)}" font-size="${xts}" fill="#333" text-anchor="middle"${xtw}${xti}>${esc(xTitle)}</text>`);
    }
    if (yTitle) {
      const yts = view.yAxisTitleSize || 12;
      const ytw = view.yAxisTitleBold ? ' font-weight="600"' : '';
      const yti = view.yAxisTitleItalic ? ' font-style="italic"' : '';
      const my = (box.y0 + box.y1) / 2;
      out.push(`<text x="14" y="${r(my)}" font-size="${yts}" fill="#333" text-anchor="middle" transform="rotate(-90 14 ${r(my)})"${ytw}${yti}>${esc(yTitle)}</text>`);
    }

    // Layer order, bottom to top: plot, legend, title. The plot group closes first;
    // everything after it sits OVER it. `key` travels with each item so the user's own
    // legend wording (view.legendLabels) can be found.
    out.push(LAYER_CLOSE);
    if (series.length > 1) {
      const items = series.map((s, i) => ({ key: s.key, label: s.label || s.key, color: colorFor(view, s.key, i) }));
      out.push(legendBlock(items, view.legend, box, view, canvas));
    }
    out.push(titleBlock(chartTitle, view, canvas, box));

    out.push(svgClose());
    return out.join('');
  }

  function drawGroupedBars(out, { series, cats, view, valueAt, rawAt, band, x0, yScale, yMin }) {
    const n = Math.max(1, series.length);
    const pad = band * 0.18;
    const inner = band - pad * 2;
    const bw = inner / n;
    const zeroY = yScale(Math.max(0, yMin));
    for (let ci = 0; ci < cats.length; ci++) {
      const bx0 = x0 + band * ci + pad;
      for (let si = 0; si < series.length; si++) {
        const v = valueAt(series[si], ci);
        const yv = yScale(v);
        const top = Math.min(yv, zeroY);
        const h = Math.abs(yv - zeroY);
        const x = bx0 + bw * si;
        out.push(`<rect x="${r(x)}" y="${r(top)}" width="${r(Math.max(1, bw - 1))}" height="${r(h)}" fill="${colorFor(view, series[si].key, si)}"/>`);
        if (view.valueLabels && v) out.push(text(x + bw / 2, top - 3, fmtNum(v), { size: view.valueLabelSize || 9.5, anchor: 'middle', fill: '#444', weight: view.valueLabelBold ? 600 : undefined, italic: !!view.valueLabelItalic }));
      }
    }

    // Error bars (grouped bars only, requires raw observations)
    const ebType = view.errorBars || 'none';
    if (ebType !== 'none' && rawAt) {
      for (let ci = 0; ci < cats.length; ci++) {
        const bx0 = x0 + band * ci + pad;
        for (let si = 0; si < series.length; si++) {
          const raw = rawAt(series[si], ci);
          if (!raw || raw.length < 2) continue;
          const stats = computeStats(raw);
          const eb = errorBounds(stats, ebType);
          if (!eb) continue;
          const cx = bx0 + bw * si + bw / 2;
          const yLo = yScale(eb.lo);
          const yHi = yScale(eb.hi);
          const capW = Math.min(bw * 0.4, 6);
          out.push(`<line x1="${r(cx)}" y1="${r(yLo)}" x2="${r(cx)}" y2="${r(yHi)}" stroke="#333" stroke-width="1.5"/>`);
          out.push(`<line x1="${r(cx - capW)}" y1="${r(yLo)}" x2="${r(cx + capW)}" y2="${r(yLo)}" stroke="#333" stroke-width="1.5"/>`);
          out.push(`<line x1="${r(cx - capW)}" y1="${r(yHi)}" x2="${r(cx + capW)}" y2="${r(yHi)}" stroke="#333" stroke-width="1.5"/>`);
        }
      }
    }

    // Point overlay (grouped bars only, requires raw observations)
    if (view.pointOverlay && rawAt) {
      for (let ci = 0; ci < cats.length; ci++) {
        const bx0 = x0 + band * ci + pad;
        for (let si = 0; si < series.length; si++) {
          const raw = rawAt(series[si], ci);
          if (!raw || !raw.length) continue;
          const cx = bx0 + bw * si + bw / 2;
          const offsets = jitterOffsets(raw.length, bw * 0.7);
          const col = colorFor(view, series[si].key, si);
          for (let pi = 0; pi < raw.length; pi++) {
            if (!Number.isFinite(raw[pi])) continue;
            out.push(`<circle cx="${r(cx + offsets[pi])}" cy="${r(yScale(raw[pi]))}" r="2.5" fill="${col}" stroke="#fff" stroke-width="0.7" fill-opacity="0.75"/>`);
          }
        }
      }
    }
  }

  function drawStackedBars(out, { series, cats, view, valueAt, stack, band, x0, yScale }) {
    const pad = band * 0.18;
    const bw = band - pad * 2;
    for (let ci = 0; ci < cats.length; ci++) {
      const x = x0 + band * ci + pad;
      const total = stack === 'percent' ? (series.reduce((acc, s) => acc + Math.max(0, valueAt(s, ci)), 0) || 1) : 0;
      let cum = 0;
      for (let si = 0; si < series.length; si++) {
        let v = Math.max(0, valueAt(series[si], ci));
        if (stack === 'percent') v = (v / total) * 100;
        if (v <= 0) continue;
        const yTop = yScale(cum + v);
        const yBot = yScale(cum);
        const h = Math.abs(yBot - yTop);
        out.push(`<rect x="${r(x)}" y="${r(yTop)}" width="${r(bw)}" height="${r(h)}" fill="${colorFor(view, series[si].key, si)}"/>`);
        if (view.valueLabels && h > 12) {
          out.push(text(x + bw / 2, (yTop + yBot) / 2 + 3, stack === 'percent' ? `${Math.round(v)}%` : fmtNum(v), { size: view.valueLabelSize || 9.5, anchor: 'middle', fill: '#fff', weight: 600, italic: !!view.valueLabelItalic }));
        }
        cum += v;
      }
    }
  }

  function drawLines(out, { series, cats, view, valueAt, xCenter, yScale }) {
    for (let si = 0; si < series.length; si++) {
      const col = colorFor(view, series[si].key, si);
      const pts = cats.map((_, ci) => `${r(xCenter(ci))},${r(yScale(valueAt(series[si], ci)))}`);
      out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${col}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`);
      for (let ci = 0; ci < cats.length; ci++) {
        const cx = xCenter(ci);
        const cy = yScale(valueAt(series[si], ci));
        out.push(`<circle cx="${r(cx)}" cy="${r(cy)}" r="3.2" fill="${col}"/>`);
        if (view.valueLabels) out.push(text(cx, cy - 7, fmtNum(valueAt(series[si], ci)), { size: view.valueLabelSize || 9.5, anchor: 'middle', fill: '#444', weight: view.valueLabelBold ? 600 : undefined, italic: !!view.valueLabelItalic }));
      }
    }
  }


  /**
   * The radar (spider) rendering of a profile — a MARK on `categorical`, not a kind.
   *
   * ## What it is for, and the one precondition
   *
   * A profile is k entities measured on N parallel scales, and four built-ins already
   * emit exactly that shape as a line: cluster centres, MANOVA group profiles, and LCA
   * class profiles. A radar is the other conventional reading of it — the one football
   * analytics and psychometric profiling both default to — and which reading is clearer
   * depends on the question, so the user picks rather than the plugin deciding.
   *
   * **The precondition is one shared scale across every spoke**, which is why the mark
   * is offered only for a model declaring `profile: true`. Per-axis normalisation is
   * what most radar tools do and it is the single reason the form has its reputation:
   * it makes incomparable quantities share a silhouette, so the shape reads as meaning
   * when it is an artefact of scaling. This draws ONE scale, labelled on the top spoke,
   * and where that is not honest the control is absent instead.
   *
   * ## Two properties worth stating, because a radar hides them
   *
   * - **Area is not the quantity.** A value twice another covers four times the area, so
   *   the eye overstates differences. Mitigated by drawing the outline as the primary
   *   mark and treating the fill as optional and faint — never the other way round.
   * - **Shape depends on spoke ORDER**, which carries no meaning of its own. The kind
   *   already declares `reorderCategories`, so the existing control is the answer; the
   *   order it starts in is the order the model gave, as everywhere else.
   */
  function renderRadar(model, view, { cats, series, valueAt, yTitle }) {
    const n = cats.length;
    const chartTitle = view.titleText ?? model.title;
    const axisTitle = view.yAxisTitle ?? yTitle ?? model.axes?.y?.title;

    // ONE scale for every spoke — see the header. Built from every plotted value, the
    // same way the cartesian branch builds its y axis, so switching mark cannot change
    // the numbers a reader takes off the chart.
    const all = [];
    for (const s of series) for (let ci = 0; ci < n; ci++) all.push(valueAt(s, ci));
    let lo = Math.min(0, ...all);
    let hi = Math.max(...all);
    if (!(hi > lo)) hi = lo + 1;
    if (Number.isFinite(view.yAxisMin)) lo = view.yAxisMin;
    if (Number.isFinite(view.yAxisMax)) hi = view.yAxisMax;
    const ticks = niceTicks(lo, hi, 4);
    lo = ticks[0];
    hi = ticks[ticks.length - 1];

    const canvas = designBox();
    const top = (chartTitle ? 34 : 14) + plotVerticalInset(view, 'top', series.length > 1);
    const bottom = 20 + (axisTitle ? 16 : 0) + plotVerticalInset(view, 'bottom', series.length > 1);
    const box = scalePlot(
      { x0: 60, x1: W - plotRightInset(view, { none: 60 }), y0: H - bottom, y1: top },
      view,
    );
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    const spokeSize = tickSizeOf(view, 'x', 11);
    // 11, not the 10 these rings used to be drawn at. One control cannot honestly carry
    // two defaults: the Y tick size box is built from the categorical kind's model and
    // cannot know the mark is radar (mark is a VIEW setting), so it would have shown 11
    // over rings drawn at 10 — the `legendSizeOf` lie, a control displaying a number the
    // SVG does not use. A 1px restyle of existing radars is the cheaper of the two.
    const ringSize = tickSizeOf(view, 'y', 11);
    // Room for the spoke labels, which sit OUTSIDE the outer ring.
    //
    // The ring is the only place that room can come from, so the radius is SOLVED for
    // rather than guessed at. A first attempt reserved a flat 2.2px per point of type;
    // it held to about 20pt and then clipped, because what a spoke label needs is a
    // function of its LENGTH as much as its size, and of where it sits on the circle:
    // "Receiving on the half-turn" at 3 o'clock runs straight at the canvas edge, while
    // the same words at 12 o'clock are centred and nearly free. Measured in the browser
    // with getBBox, which is how the clipping at 24pt was found at all.
    //
    // So: walk the radius down until every label fits, checking each spoke against the
    // box it actually has. Eight spokes and a few dozen steps — the cost is nothing and
    // the alternative is a closed form that needs a comment longer than this one.
    // Twelve o'clock, clockwise — the convention every radar in the wild uses, so a
    // reader's habit of starting at the top and going round is not defeated. Declared
    // here rather than with the other geometry below because the radius solve needs it.
    const theta = (ci) => (ci / Math.max(1, n)) * Math.PI * 2 - Math.PI / 2;

    const labelGap = 3 + spokeSize;
    const CH = 0.62; // width of one character, as a fraction of the type size

    /**
     * How much horizontal room a spoke has for its label, and how it is anchored.
     *
     * Both the radius solve and the drawing go through this, so what is measured is
     * what is drawn — the usual reason a layout fix works in one and not the other.
     */
    const slotFor = (ci, rad) => {
      const dx = Math.cos(theta(ci));
      const at = cx + dx * (rad + labelGap);
      const anchor = Math.abs(dx) < 0.25 ? 'middle' : (dx > 0 ? 'start' : 'end');
      const room = anchor === 'start' ? box.x1 - at
        : anchor === 'end' ? at - box.x0
          : Math.min(at - box.x0, box.x1 - at) * 2;
      return { at, anchor, room: Math.max(spokeSize * 3, room) };
    };

    // Shrinking the ring alone cannot save a long label: at 24pt "Receiving on the
    // half-turn" is wider than half the canvas, so there is no radius at which it fits
    // on one line. Long labels WRAP, which is what every radar in the wild does, and
    // the radius solve below then only has to find room for the widest wrapped line.
    // Three lines is the cap — past that the labels are the chart.
    const linesFor = (ci, rad) => {
      const { room } = slotFor(ci, rad);
      return wrapToWidth(String(cats[ci].label || cats[ci].key), room / (spokeSize * CH), 3);
    };
    /** Does every label fit on ONE line at this radius? */
    const fitsOnOneLine = (rad) => cats.every((c, ci) => {
      const { room } = slotFor(ci, rad);
      return String(c.label || c.key).length * spokeSize * CH <= room;
    });

    const roomy = Math.min((box.x1 - box.x0) / 2, (box.y0 - box.y1) / 2) - 30;
    let radius = Math.max(12, roomy);
    // Order matters, and it is the order a person would use. Keep the label on ONE line
    // if it can be; buy that with ring radius if it cannot; wrap only when even a much
    // smaller ring will not do. Wrapping first (the version before this) meant the ring
    // never shrank at all and a long name broke into three lines while half the canvas
    // sat empty — technically on-canvas and obviously wrong to look at.
    //
    // The floor is 45% of the available room: past that the ring is too small to read a
    // shape off, which is the entire job of a radar, and a wrapped label is the better
    // trade. 11pt labels have always fitted at the starting radius, so nothing here runs
    // for a chart drawn before this existed.
    const floor = Math.max(12, roomy * 0.45);
    while (radius > floor && !fitsOnOneLine(radius)) radius -= 2;
    const span = hi - lo || 1;
    const radiusAt = (v) => {
      const t = (Number.isFinite(v) ? v : lo) - lo;
      return Math.max(0, Math.min(1, t / span)) * radius;
    };
    const ptx = (ci, rad) => cx + Math.cos(theta(ci)) * rad;
    const pty = (ci, rad) => cy + Math.sin(theta(ci)) * rad;
    const ringPts = (rad) => cats.map((_c, ci) => `${r(ptx(ci, rad))},${r(pty(ci, rad))}`).join(' ');

    const out = [
      svgOpen(chartAltText(model, view, `${n} axes, ${series.length} series, drawn as a radar.`, 'Radar chart'), view),
      layerOpen('plot', view),
    ];

    // Rings at the tick values, straight-sided rather than circular: the corners sit ON
    // the spokes, so a reader can carry a gridline out to the axis it belongs to.
    for (let ti = 0; ti < ticks.length; ti++) {
      const rad = radiusAt(ticks[ti]);
      if (rad <= 0) continue;
      const outer = ti === ticks.length - 1;
      if (view.gridlines === false && !outer) continue;
      out.push(`<polygon points="${ringPts(rad)}" fill="none" stroke="${outer ? AXIS : GRID}" stroke-width="1"/>`);
    }
    // Spokes.
    for (let ci = 0; ci < n; ci++) {
      out.push(`<line x1="${r(cx)}" y1="${r(cy)}" x2="${r(ptx(ci, radius))}" y2="${r(pty(ci, radius))}" stroke="${GRID}" stroke-width="1"/>`);
    }
    // Series: outline first-class, fill optional and faint (area overstates — see above).
    const filled = view.radarFill === undefined ? series.length === 1 : !!view.radarFill;
    for (let si = 0; si < series.length; si++) {
      const col = colorFor(view, series[si].key, si);
      const pts = cats.map((_c, ci) => `${r(ptx(ci, radiusAt(valueAt(series[si], ci))))},${r(pty(ci, radiusAt(valueAt(series[si], ci))))}`).join(' ');
      if (filled) out.push(`<polygon points="${pts}" fill="${col}" fill-opacity="0.15" stroke="none"/>`);
      out.push(`<polygon points="${pts}" fill="none" stroke="${col}" stroke-width="2.5" stroke-linejoin="round"/>`);
      for (let ci = 0; ci < n; ci++) {
        const v = valueAt(series[si], ci);
        const rad = radiusAt(v);
        out.push(`<circle cx="${r(ptx(ci, rad))}" cy="${r(pty(ci, rad))}" r="3.2" fill="${col}"/>`);
        if (view.valueLabels) {
          out.push(text(ptx(ci, rad + 11), pty(ci, rad + 11) + 3, fmtNum(v), {
            size: view.valueLabelSize || 9.5, anchor: 'middle', fill: '#444',
            weight: view.valueLabelBold ? 600 : undefined, italic: !!view.valueLabelItalic,
          }));
        }
      }
    }

    // The scale, once, up the top spoke — a radar with unlabelled rings is a shape rather
    // than a measurement.
    //
    // Drawn AFTER the series, not before, so an axis label is never under a polygon. The
    // first version drew them with the gridlines and they disappeared behind the data.
    //
    // Two details, both from looking at the rendered thing rather than reasoning about it:
    // nudged RIGHT of the spoke so a tick does not sit on the line, and set just INSIDE
    // its ring (`+ 11`, not `+ 4`) because at `+ 4` the outermost tick landed on the apex
    // and collided with that spoke's own category label.
    //
    // The halo needs `paint-order` to put the white stroke UNDER the glyph. That attribute
    // was not in the host sanitiser's allowlist, so in the app the stroke was kept and the
    // ordering was dropped — painting a 2.5px white outline over 10px grey text and
    // erasing it. Perfect in isolation, invisible once rendered for real; `paint-order` is
    // now allowed (core/sanitize-html.js) and this is why.
    for (const t of ticks) {
      const rad = radiusAt(t);
      // The halo scales with the type or it stops covering the glyph's descenders.
      const halo = Math.max(2.5, ringSize / 4);
      out.push(
        `<text x="${r(cx + 4)}" y="${r(cy - rad + 1 + ringSize)}" font-size="${ringSize}" fill="${AXIS}" text-anchor="start"`
        + (tickWeightOf(view, 'y') ? ' font-weight="600"' : '')
        + ` stroke="#fff" stroke-width="${halo}" paint-order="stroke" stroke-linejoin="round">${esc(fmtNum(t))}</text>`,
      );
    }

    // Spoke labels, anchored by which side of the circle they are on so they lean away
    // from the plot rather than across it.
    for (let ci = 0; ci < n; ci++) {
      // The gap from the ring grows with the type too: at 14px a 20pt label sat on the
      // outer ring, which reads as a value rather than a name.
      const { at, anchor } = slotFor(ci, radius);
      const lines = linesFor(ci, radius);
      const ly = pty(ci, radius + labelGap);
      // A wrapped label is centred on the spoke vertically, so two lines straddle it
      // rather than hanging below and drifting into the ring.
      const top = ly + spokeSize / 2.8 - ((lines.length - 1) * spokeSize * 1.15) / 2;
      lines.forEach((line, li) => {
        out.push(text(at, top + li * spokeSize * 1.15, line, {
          size: spokeSize, anchor, fill: AXIS, weight: tickWeightOf(view, 'x'),
        }));
      });
    }

    if (axisTitle) {
      const ts = view.yAxisTitleSize || 12;
      const tw = view.yAxisTitleBold ? ' font-weight="600"' : '';
      const ti = view.yAxisTitleItalic ? ' font-style="italic"' : '';
      out.push(`<text x="${r((box.x0 + box.x1) / 2)}" y="${r(H - 4)}" font-size="${ts}" fill="#333" text-anchor="middle"${tw}${ti}>${esc(axisTitle)}</text>`);
    }

    out.push(LAYER_CLOSE);
    if (series.length > 1) {
      const items = series.map((s, i) => ({ key: s.key, label: s.label || s.key, color: colorFor(view, s.key, i) }));
      out.push(legendBlock(items, view.legend, box, view, canvas));
    }
    out.push(titleBlock(chartTitle, view, canvas, box));
    out.push(svgClose());
    return out.join('');
  }

  // --------------------------------------------------------------------------
  // scatter
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/scatter.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: points, optional grouping, regression line.
   */

  // =============================================================================
  // KIND: scatter (points, optional grouping, regression line)
  // =============================================================================

  kinds['scatter'] = ({
    altNoun: 'Scatter plot',
    colorLabel: 'Groups',
    reorderCategories: false,
    // Grouped → one colour item per group; ungrouped → a single "Points" entry so the
    // colour picker still works (and palette/legend stay hidden for one item).
    colorItems: (model) => (model.groups && model.groups.length
      ? model.groups.map((g) => ({ key: g.key, label: g.label || g.key }))
      : [{ key: '__points__', label: 'Points' }]),
    baseView: (model) => ({
      trendLine: !!model.trend,
      // A REFERENCE line is not a trend line, and the difference is why it is a separate
      // field. A trend is a FINDING: red, and printed with its equation and R². A reference is
      // what the plot MEANS — the normal line of a Q–Q plot, the zero line of a residual plot
      // — so it is grey, dashed, drawn behind the points and carries no equation: reading
      // `Y = 0 + 1(X)` off a Q–Q plot would be reading a tautology. Both are on when the model
      // supplies them, and each has its own switch.
      referenceLine: !!model.reference,
      pointSize: 4,
      // A point that CARRIES a name is a named thing — an option on a cost-effectiveness
      // plane, a city on an MDS map — and hiding the names by default would leave a plot of
      // anonymous dots that says nothing. A scatter of ordinary observations supplies none,
      // and is unaffected.
      valueLabels: scatterHasLabels(model),
      // A CONNECTED scatter, when the model says its points are a curve rather than a cloud.
      // A one-way sensitivity sweep is 61 samples of one continuous function: as dots it reads
      // as a cloud, and the shape — which is the finding — disappears.
      mark: model.line ? 'line' : 'points',
      guides: !!(model.guides || []).length,
      legend: model.groups && model.groups.length > 1 ? 'right' : 'none',
    }),
    controls: (model) => {
      const multi = (model.groups || []).length > 1;
      // Offered when the points could plausibly BE a curve: a declared line, or few enough
      // points that connecting them is a sane thing to ask for. 30,000 observations joined in
      // input order is not a chart anybody wants, and offering it invites it.
      const hasMark = !!model.line || (model.points || []).length <= 200;
      return [
      ...(model.trend
        // `true` to agree with this kind's own baseView six lines up. The declared default
        // is dead while baseView sets the key — but a descriptor that contradicts the
        // behaviour two lines away is a trap for whoever reads it next.
        ? [{ id: 'trendLine', group: 'Chart', label: 'Trend line', type: 'check', default: true }]
        : []),
      ...(hasMark
        ? [markControl([['points', 'Points'], ['line', 'Lines'], ['both', 'Points + lines']],
          model.line ? 'line' : 'points')]
        : []),
      guidesControl(model),
      referenceLineControl(model),
      pointSizeControl({
        default: 4,
        ...(hasMark ? { visibleWhen: { control: 'mark', notEquals: 'line' } } : {}),
      }),
      plotSizeControl(),
      gridlinesControl(),
      // The shared wording, not a scatter-specific "Point labels": one control id means one
      // thing in the panel, and the reader learns it once (chart-options-consistency).
      ...(scatterHasLabels(model) ? [valueLabelsControl(), ...valueLabelFormatControls()] : []),
      paletteControl(multi),
      legendControl(multi, 'right'),
      ...legendFormatControls(multi),
      ...titleControls(model),
      ...axisControls('x', model),
      ...axisControls('y', model),
      ];
    },
    render: (model, view) => renderScatter(model, view),
  });

  /** Does any point name itself? Decides whether the labels vocabulary appears at all. */
  function scatterHasLabels(model) {
    return (model.points || []).some((p) => p && p.label != null && String(p.label) !== '');
  }

  function renderScatter(model, view) {
    const pts = (model.points || []).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    const groups = model.groups && model.groups.length ? ordered(model.groups, view.seriesOrder) : null;
    const colorOf = (p) => {
      if (!groups) return colorFor(view, '__points__', 0);
      const gi = groups.findIndex((g) => g.key === p.g);
      return colorFor(view, p.g, gi < 0 ? 0 : gi);
    };

    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    let xMin = Math.min(...xs, 0);
    let xMax = Math.max(...xs, 1);
    let yMin = Math.min(...ys, 0);
    let yMax = Math.max(...ys, 1);
    if (!pts.length) { xMin = 0; xMax = 1; yMin = 0; yMax = 1; }
    const xMinUser = Number.isFinite(view.xAxisMin);
    const xMaxUser = Number.isFinite(view.xAxisMax);
    const yMinUser = Number.isFinite(view.yAxisMin);
    const yMaxUser = Number.isFinite(view.yAxisMax);
    if (xMinUser) xMin = view.xAxisMin;
    if (xMaxUser) xMax = view.xAxisMax;
    if (yMinUser) yMin = view.yAxisMin;
    if (yMaxUser) yMax = view.yAxisMax;
    const xticks = niceTicks(xMinUser ? xMin : Math.min(...xs, xMin), xMaxUser ? xMax : Math.max(...xs, xMax), 6);
    const yticks = niceTicks(yMinUser ? yMin : Math.min(...ys, yMin), yMaxUser ? yMax : Math.max(...ys, yMax), 5);
    xMin = xticks[0]; xMax = xticks[xticks.length - 1];
    yMin = yticks[0]; yMax = yticks[yticks.length - 1];

    const chartTitle = view.titleText ?? model.title;
    const xTitle = view.xAxisTitle ?? model.axes?.x?.title;
    const yTitle = view.yAxisTitle ?? model.axes?.y?.title;

    const xTick = tickSizeOf(view, 'x', 11);
    const yTick = tickSizeOf(view, 'y', 11);
    const mRight = plotRightInset(view, { none: 18 });
    const mTop = chartTitle ? 34 : 16;
    const mBottom = 42 + (xTitle ? 16 : 0) + tickRoom(view, 'x', 11);
    const mLeft = 56 + (yTitle ? 16 : 0) + tickRoom(view, 'y', 11, 0.6);
    const canvas = designBox();
    const box = scalePlot({ x0: mLeft, x1: W - mRight, y0: H - mBottom, y1: mTop }, view);
    const xScale = (x) => box.x0 + ((x - xMin) / (xMax - xMin || 1)) * (box.x1 - box.x0);
    const yScale = (y) => box.y0 - ((y - yMin) / (yMax - yMin || 1)) * (box.y0 - box.y1);

    // The title is the TOP layer and goes on at the end, not here; the plot layer opens here.
    const out = [svgOpen(chartAltText(model, view, `${pts.length} points.`, 'Scatter plot'), view), layerOpen('plot', view)];

    for (const t of yticks) {
      const y = yScale(t);
      if (view.gridlines !== false) {
        out.push(`<line x1="${box.x0}" y1="${r(y)}" x2="${box.x1}" y2="${r(y)}" stroke="${GRID}" stroke-width="1"/>`);
      }
      out.push(`<line x1="${r(box.x0 - 5)}" y1="${r(y)}" x2="${r(box.x0)}" y2="${r(y)}" stroke="${AXIS}" stroke-width="1"/>`);
      out.push(text(box.x0 - 8, y + yTick / 2.8, fmtNum(t), {
        size: yTick, anchor: 'end', fill: AXIS, weight: tickWeightOf(view, 'y'),
      }));
    }
    for (const t of xticks) {
      const x = xScale(t);
      if (view.gridlines !== false) {
        out.push(`<line x1="${r(x)}" y1="${box.y1}" x2="${r(x)}" y2="${box.y0}" stroke="${GRID}" stroke-width="1"/>`);
      }
      out.push(`<line x1="${r(x)}" y1="${r(box.y0)}" x2="${r(x)}" y2="${r(box.y0 + 5)}" stroke="${AXIS}" stroke-width="1"/>`);
      out.push(text(x, box.y0 + 7 + xTick, fmtNum(t), {
        size: xTick, anchor: 'middle', fill: AXIS, weight: tickWeightOf(view, 'x'),
      }));
    }
    minorTicks(out, yticks, yScale, 'y', box.x0);
    minorTicks(out, xticks, xScale, 'x', box.y0);
    out.push(`<line x1="${box.x0}" y1="${r(yScale(yMax))}" x2="${box.x0}" y2="${r(yScale(yMin))}" stroke="${AXIS}" stroke-width="1"/>`);
    out.push(`<line x1="${box.x0}" y1="${r(yScale(yMin))}" x2="${r(xScale(xMax))}" y2="${r(yScale(yMin))}" stroke="${AXIS}" stroke-width="1"/>`);

    // Behind the points and behind any trend line: a guide, not a finding. Both of these
    // used to be written out here, which is exactly why no other kind could draw one —
    // they are frame geometry, and they now live in the stdlib beside the frames.
    drawReferenceLine({ out, xScale, yScale, xLo: xMin, xHi: xMax }, model, view);
    drawGuides({ out, box, yScale, xScale, yLo: yMin, yHi: yMax, xLo: xMin, xHi: xMax }, model, view);

    // The curve, when the points are a function rather than a cloud. Sorted by x, because a
    // polyline follows the order it is given and an unsorted sweep draws a zigzag.
    if (view.mark === 'line' || view.mark === 'both') {
      const bySeries = new Map();
      for (const p of pts) {
        const key = p.g ?? '__points__';
        if (!bySeries.has(key)) bySeries.set(key, []);
        bySeries.get(key).push(p);
      }
      for (const [, list] of bySeries) {
        const sorted = list.slice().sort((a, b) => a.x - b.x);
        if (sorted.length < 2) continue;
        const d = sorted.map((p) => `${r(xScale(p.x))},${r(yScale(p.y))}`).join(' ');
        out.push(`<polyline points="${d}" fill="none" stroke="${colorOf(sorted[0])}" stroke-width="2" stroke-linejoin="round"/>`);
      }
    }

    const r0 = Math.max(1.5, view.pointSize || 4);
    if (view.mark !== 'line') {
      for (const p of pts) {
        out.push(`<circle cx="${r(xScale(p.x))}" cy="${r(yScale(p.y))}" r="${r0}" fill="${colorOf(p)}" fill-opacity="0.62"/>`);
      }
    }

    // Names, after the points so they are never painted over. Drawn to the right of the
    // marker, except near the right edge where that would run out of the plot — the labels
    // are identities, so one clipped to "Usual ca…" is worse than one on the other side.
    if (view.valueLabels) {
      const size = view.valueLabelSize || 9.5;
      for (const p of pts) {
        const label = p.label == null ? '' : String(p.label);
        if (!label) continue;
        const px = xScale(p.x);
        const py = yScale(p.y);
        const flip = px + r0 + 4 + label.length * size * 0.55 > box.x1;
        out.push(text(flip ? px - r0 - 4 : px + r0 + 4, py + size * 0.35, esc(label), {
          size,
          anchor: flip ? 'end' : 'start',
          fill: '#333',
          weight: view.valueLabelBold ? 600 : undefined,
          italic: !!view.valueLabelItalic,
        }));
      }
    }

    if (view.trendLine && model.trend && Number.isFinite(model.trend.slope)) {
      const { slope, intercept, r2 } = model.trend;
      const x1 = xMin;
      const x2 = xMax;
      out.push(`<line x1="${r(xScale(x1))}" y1="${r(yScale(slope * x1 + intercept))}" x2="${r(xScale(x2))}" y2="${r(yScale(slope * x2 + intercept))}" stroke="#e74c3c" stroke-width="2"/>`);
      // The EQUATION, not just R² (#174m). A lab has students read Y = A + B(X)
      // off the chart and predict from it; the slope and intercept were computed
      // to draw this very line and then thrown away at render, so the one number
      // on screen was the one you cannot predict with.
      // The host's formatter: same rule, and it guards a non-finite coefficient, which
      // this copy did not - R returning NA drew the text "NaN" onto the chart.
      const coef = fitNumber;
      const eq = `Y = ${coef(intercept)} ${slope < 0 ? '−' : '+'} ${coef(Math.abs(slope))}(X)`;
      // Inside the plot, on a backing plate: the equation belongs in the top-right
      // corner, which is also exactly where a steep fit line passes through. No
      // corner is safe for every slope, so make the text legible wherever it lands
      // rather than guessing at a free one. (~6.4px/char at size 12.)
      const eqW = eq.length * 6.4;
      out.push(
        `<rect x="${r(box.x1 - 6 - eqW)}" y="${r(box.y1 + 3)}" width="${r(eqW + 8)}" height="16" rx="3" fill="#fff" fill-opacity="0.82"/>`,
      );
      out.push(text(box.x1 - 2, box.y1 + 14, eq, { size: 12, anchor: 'end', fill: '#e74c3c' }));
      if (Number.isFinite(r2)) out.push(text(box.x1, box.y1 - 4, `R² = ${r2.toFixed(3)}`, { size: 12, anchor: 'end', fill: '#e74c3c' }));
    }

    if (xTitle) {
      const xts = view.xAxisTitleSize || 12;
      const xtw = view.xAxisTitleBold ? ' font-weight="600"' : '';
      const xti = view.xAxisTitleItalic ? ' font-style="italic"' : '';
      out.push(`<text x="${r((box.x0 + box.x1) / 2)}" y="${r(H - 4)}" font-size="${xts}" fill="#333" text-anchor="middle"${xtw}${xti}>${esc(xTitle)}</text>`);
    }
    if (yTitle) {
      const yts = view.yAxisTitleSize || 12;
      const ytw = view.yAxisTitleBold ? ' font-weight="600"' : '';
      const yti = view.yAxisTitleItalic ? ' font-style="italic"' : '';
      const my = (box.y0 + box.y1) / 2;
      out.push(`<text x="14" y="${r(my)}" font-size="${yts}" fill="#333" text-anchor="middle" transform="rotate(-90 14 ${r(my)})"${ytw}${yti}>${esc(yTitle)}</text>`);
    }

    // Layer order, bottom to top: plot, legend, title.
    out.push(LAYER_CLOSE);
    if (groups && groups.length > 1) {
      const items = groups.map((g, i) => ({ key: g.key, label: g.label || g.key, color: colorFor(view, g.key, i) }));
      out.push(legendBlock(items, view.legend, box, view, canvas));
    }
    out.push(titleBlock(chartTitle, view, canvas, box));

    out.push(svgClose());
    return out.join('');
  }


  // --------------------------------------------------------------------------
  // pie
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/pie.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: slices, start-angle rotation, percentage labels.
   */

  // =============================================================================
  // KIND: pie (slices, start-angle rotation, % labels)
  // =============================================================================

  kinds['pie'] = ({
    altNoun: 'Pie chart',
    colorLabel: 'Slices',
    reorderCategories: false,
    colorItems: (model) => (model.slices || []).map((s) => ({ key: s.key, label: s.label || s.key })),
    baseView: () => ({ legend: 'right', valueLabels: true, pieRotation: 0 }),
    controls: (model) => {
      const multi = (model.slices || []).length > 1;
      return [
        // `wrap` rather than clamp: 370° is a legitimate way to type 10°, and clamping it
        // to 360 would silently mean "no rotation" instead.
        { id: 'pieRotation', group: 'Chart', label: 'Rotate (°)', type: 'number', min: 0, max: 360, step: 15, wrap: 360, default: 0 },
        plotSizeControl(),
        paletteControl(multi),
        legendControl(multi, 'right'),
        ...legendFormatControls(multi),
        // The switch stays `valueLabels` and keeps its meaning, so every pie
        // already saved keeps exactly the labels it was saved with; the new
        // control only says WHAT goes in them, defaulting to the percent that
        // was previously the only choice.
        valueLabelsControl(),
        // Same control as the bar chart's and the histogram's, in the same
        // section under the same name. It keeps its dependency on the labels
        // being switched on — a pie has no axis, so this really can only reach
        // the label text — and a control in one section depending on one in
        // another is already the pattern (the boxplot's Point size, in Style,
        // depends on Show data points, in Chart).
        {
          ...valueMeasureControl(
            [['percent', 'Percent'], ['count', 'Count (N)'], ['both', 'Percent and count']],
            'percent',
          ),
          visibleWhen: { control: 'valueLabels', truthy: true },
        },
        // A pie's labels were the only ones in the app with no size, weight or
        // slant, and its title was the only one that could not be edited —
        // neither by decision, just by having been written before the shared
        // builders existed.
        ...valueLabelFormatControls(),
        ...titleControls(model),
      ];
    },
    render: (model, view) => renderPie(model, view),
  });

  function renderPie(model, view) {
    const slices = ordered(model.slices, view.seriesOrder).filter((s) => Number.isFinite(s.value) && s.value > 0);
    const total = slices.reduce((a, s) => a + s.value, 0) || 1;

    const title = view.titleText ?? model.title;
    const mRight = plotRightInset(view, { none: 24 });
    // `title`, not `model.title`: clearing the title box used to leave its band behind,
    // so the pie stayed pushed down with nothing above it.
    const mTop = title ? 38 : 18;
    // The pie already centred itself in whatever the legend left over, so making the
    // rect explicit is the same arithmetic — it is just a layer now, and plotSize can
    // move it.
    const canvas = designBox();
    const box = scalePlot({ x0: 24, x1: W - mRight, y0: H - 24, y1: mTop }, view);
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    const radius = Math.min((box.x1 - box.x0) / 2, (box.y0 - box.y1) / 2) - 6;

    // The title is the TOP layer and goes on at the end, not here; the plot layer opens here.
    const out = [svgOpen(chartAltText(model, view, `${slices.length} slices.`, 'Pie chart'), view), layerOpen('plot', view)];

    let ang = -90 + (view.pieRotation || 0); // start at top, + rotation, clockwise
    const items = [];
    slices.forEach((s, i) => {
      const frac = s.value / total;
      const sweep = frac * 360;
      const a0 = ang;
      const a1 = ang + sweep;
      const color = colorFor(view, s.key, i);
      if (slices.length === 1) {
        out.push(`<circle cx="${r(cx)}" cy="${r(cy)}" r="${r(radius)}" fill="${color}"/>`);
      } else {
        out.push(`<path d="${arcPath(cx, cy, radius, a0, a1)}" fill="${color}" stroke="#fff" stroke-width="1.5"/>`);
      }
      // A wedge only holds so much text, and the wider the label the wider the
      // wedge has to be — so the cutoff moves with what is being written rather
      // than being one number tuned for "34%".
      const mode = measureOf(view, 'percent');
      const minFrac = mode === 'both' ? 0.05 : 0.03;
      if (view.valueLabels && frac > minFrac) {
        const pct = `${Math.round(frac * 100)}%`;
        const n = fmtNum(s.value);
        const label = mode === 'count' ? n : mode === 'both' ? `${pct} (${n})` : pct;
        const mid = (a0 + a1) / 2;
        const lr = radius * 0.62;
        const lx = cx + lr * Math.cos((mid * Math.PI) / 180);
        const ly = cy + lr * Math.sin((mid * Math.PI) / 180);
        out.push(text(lx, ly + 3, label, {
          size: view.valueLabelSize || 11, anchor: 'middle', fill: '#fff',
          weight: view.valueLabelBold === false ? 400 : 600, italic: !!view.valueLabelItalic,
        }));
      }
      items.push({ key: s.key, label: `${s.label || s.key}`, color });
      ang = a1;
    });

    // Layer order, bottom to top: plot, legend, title.
    out.push(LAYER_CLOSE);
    if (slices.length > 1) out.push(legendBlock(items, view.legend, box, view, canvas));
    out.push(titleBlock(title, view, canvas, box));

    out.push(svgClose());
    return out.join('');
  }

  /** SVG arc wedge path from `cx,cy` out to radius `rad`, sweeping start→end degrees
   * (0° = east, clockwise because SVG y grows downward). */
  function arcPath(cx, cy, rad, startDeg, endDeg) {
    const a0 = (startDeg * Math.PI) / 180;
    const a1 = (endDeg * Math.PI) / 180;
    const x0 = cx + rad * Math.cos(a0);
    const y0 = cy + rad * Math.sin(a0);
    const x1 = cx + rad * Math.cos(a1);
    const y1 = cy + rad * Math.sin(a1);
    const large = endDeg - startDeg > 180 ? 1 : 0;
    return `M ${r(cx)} ${r(cy)} L ${r(x0)} ${r(y0)} A ${r(rad)} ${r(rad)} 0 ${large} 1 ${r(x1)} ${r(y1)} Z`;
  }


  // --------------------------------------------------------------------------
  // distribution
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/distribution.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: violin, dots and paired — the three band-frame distribution kinds.
   */

  /** Replicate keys present across a model's groups, in order of first appearance. */
  function replicateKeys(model) {
    const out = [];
    for (const g of model.groups || []) {
      for (const rep of g.reps || []) if (rep != null && !out.includes(String(rep))) out.push(String(rep));
    }
    return out;
  }

  /** Controls shared by the two distribution kinds (violin / dots). */
  function distributionControls(model) {
    const reps = replicateKeys(model);
    // Colour items are the replicates when there are any, else the groups — so that is
    // what decides whether a palette and legend have anything to say.
    const multi = reps.length > 1 || (model.groups || []).length > 1;
    return [
      showPointsControl({ default: true }),
      // Identical to the boxplot's, including the dependency, even though that
      // kind defaults `showPoints` off and this one defaults it on: naming the
      // CONTROL rather than the view key is what lets one builder serve both.
      pointSizeControl({ default: 3, visibleWhen: { control: 'showPoints', truthy: true } }),
      // Mean + 95% CI is the combination these kinds existed for and did not offer: the
      // Prism convention is the data points WITH an interval around the mean, and an
      // SD-only option left the one question a comparison asks ("how well is each mean
      // pinned down?") unanswerable without leaving the chart.
      summaryControl([
        ['median', 'Median + quartiles'],
        ['mean', 'Mean + SD'],
        ['ci95', 'Mean + 95% CI'],
        ['none', 'None'],
      ], 'median'),
      // The SuperPlot convention (Lord et al. 2020): colour points by biological
      // replicate and mark each replicate's MEAN, so the reader sees that the effect
      // reproduces across experiments rather than across pooled cells.
      ...(reps.length > 1
        ? [{ id: 'replicateMeans', label: 'Replicate means', type: 'check', group: 'Chart', default: true }]
        : []),
      guidesControl(model),
      plotSizeControl(),
      gridlinesControl(),
      paletteControl(multi),
      legendControl(multi, 'right'),
      ...legendFormatControls(multi),
      ...titleControls(model),
      ...axisControls('x', model),
      ...axisControls('y', model),
    ];
  }

  /** Points + summary marks, shared by violin and dots. */
  function drawDistributionMarks(out, { model, view, groups, centre, yScale, band, colourOf }) {
    const reps = replicateKeys(model);
    const rad = Math.max(1.5, view.pointSize || 3);
    const half = band * 0.32;

    groups.forEach((g, gi) => {
      const cx = centre(gi);
      const values = (g.values || []).filter(Number.isFinite);
      if (!values.length) return;

      if (view.showPoints !== false) {
        values.forEach((v, i) => {
          const x = cx + jitterFor(i, values.length) * half * 0.8;
          const rep = g.reps?.[i] != null ? String(g.reps[i]) : null;
          const fill = rep && reps.length > 1
            ? colorFor(view, rep, reps.indexOf(rep))
            : colourOf(g, gi);
          out.push(`<circle cx="${r(x)}" cy="${r(yScale(v))}" r="${rad}" fill="${fill}" fill-opacity="0.75" stroke="#ffffff" stroke-width="0.6"/>`);
        });
      }

      // Replicate means: one large marker per replicate (the SuperPlot payload).
      if (reps.length > 1 && view.replicateMeans !== false && g.reps) {
        const byRep = new Map();
        values.forEach((v, i) => {
          const k = String(g.reps[i]);
          if (!byRep.has(k)) byRep.set(k, []);
          byRep.get(k).push(v);
        });
        for (const [k, vs] of byRep) {
          const m = vs.reduce((a, b) => a + b, 0) / vs.length;
          out.push(`<circle cx="${r(cx)}" cy="${r(yScale(m))}" r="${r(rad * 2.1)}" fill="${colorFor(view, k, reps.indexOf(k))}" stroke="#222222" stroke-width="1.2"/>`);
        }
      }

      const s = fiveNumber(values);
      const mode = view.summary || 'median';
      if (mode === 'none') return;
      if (mode === 'median') {
        out.push(`<line x1="${r(cx - half)}" y1="${r(yScale(s.median))}" x2="${r(cx + half)}" y2="${r(yScale(s.median))}" stroke="#222222" stroke-width="2"/>`);
        for (const q of [s.q1, s.q3]) {
          out.push(`<line x1="${r(cx - half * 0.55)}" y1="${r(yScale(q))}" x2="${r(cx + half * 0.55)}" y2="${r(yScale(q))}" stroke="#222222" stroke-width="1"/>`);
        }
      } else {
        // 'mean' (± SD) and 'ci95' (± t·SEM) draw the same three marks and differ only in
        // the ruler, so they ask the stdlib for bounds rather than each doing their own
        // arithmetic — which is also how the SD stopped being hand-rolled here while the
        // bar chart's identical SD came from computeStats two files away.
        const stats = computeStats(values);
        const eb = errorBounds(stats, mode === 'ci95' ? 'ci95' : 'sd');
        if (!eb) return;
        out.push(`<line x1="${r(cx - half)}" y1="${r(yScale(stats.mean))}" x2="${r(cx + half)}" y2="${r(yScale(stats.mean))}" stroke="#222222" stroke-width="2"/>`);
        out.push(`<line x1="${r(cx)}" y1="${r(yScale(eb.lo))}" x2="${r(cx)}" y2="${r(yScale(eb.hi))}" stroke="#222222" stroke-width="1"/>`);
        for (const e of [eb.lo, eb.hi]) {
          out.push(`<line x1="${r(cx - half * 0.4)}" y1="${r(yScale(e))}" x2="${r(cx + half * 0.4)}" y2="${r(yScale(e))}" stroke="#222222" stroke-width="1"/>`);
        }
      }
    });
  }

  /** Legend items: replicates when present (SuperPlot), else the groups themselves. */
  function distributionLegend(model, view) {
    const reps = replicateKeys(model);
    if (reps.length > 1) return reps.map((k, i) => ({ label: k, color: colorFor(view, k, i) }));
    const groups = ordered(model.groups || [], view.seriesOrder);
    return groups.length > 1
      ? groups.map((g, i) => ({ label: g.label || g.key, color: colorFor(view, g.key, i) }))
      : [];
  }

  // =============================================================================
  // KIND: violin (distribution shape + optional points/replicates)
  // =============================================================================

  kinds['violin'] = ({
    altNoun: 'Violin plot',
    colorLabel: (model) => (replicateKeys(model).length > 1 ? 'Replicates' : 'Groups'),
    reorderCategories: false,
    colorItems: (model) => {
      const reps = replicateKeys(model);
      return reps.length > 1
        ? reps.map((k) => ({ key: k, label: k }))
        : (model.groups || []).map((g) => ({ key: g.key, label: g.label || g.key }));
    },
    baseView: (model) => ({
      showPoints: (model.groups || []).every((g) => (g.values || []).length <= 60),
      summary: 'median',
      violinWidth: 0.8,
      legend: replicateKeys(model).length > 1 ? 'right' : 'none',
    }),
    controls: (model) => [
      { id: 'violinWidth', label: 'Violin width', type: 'number', min: 0.2, max: 1, step: 0.1, group: 'Chart', default: 0.8 },
      ...distributionControls(model),
    ],
    render: (model, view) => {
      const groups = ordered(model.groups || [], view.seriesOrder)
        .filter((g) => (g.values || []).some(Number.isFinite));
      if (!groups.length) return errorSvg('Violin plot: no numeric values to plot.');
      const allValues = groups.flatMap((g) => g.values.filter(Number.isFinite));
      const f = bandFrame(model, view, { noun: 'Violin plot',
        allValues, bands: groups.length, legendItems: distributionLegend(model, view),
        alt: `${plural(groups.length, 'group')}, ${plural(allValues.length, 'observation')}.`,
      });
      const colourOf = (g, i) => colorFor(view, g.key, i);
      const half = f.band * 0.32 * ((view.violinWidth ?? 0.8) / 0.8);

      groups.forEach((g, gi) => {
        const values = g.values.filter(Number.isFinite);
        const cx = f.centre(gi);
        if (values.length < 2) return; // a density from one point is meaningless
        const dens = kde(values);
        const left = dens.map((p) => `${r(cx - p.w * half)},${r(f.yScale(p.v))}`);
        const right = dens.slice().reverse().map((p) => `${r(cx + p.w * half)},${r(f.yScale(p.v))}`);
        f.out.push(`<polygon points="${left.concat(right).join(' ')}" fill="${colourOf(g, gi)}" fill-opacity="0.28" stroke="${colourOf(g, gi)}" stroke-width="1.2"/>`);
      });

      drawDistributionMarks(f.out, { model, view, groups, centre: f.centre, yScale: f.yScale, band: f.band, colourOf });
      return f.close(groups.map((g) => g.label || g.key));
    },
  });

  // =============================================================================
  // KIND: dots (column scatter — every observation, jittered)
  // =============================================================================

  kinds['dots'] = ({
    altNoun: 'Dot plot',
    colorLabel: (model) => (replicateKeys(model).length > 1 ? 'Replicates' : 'Groups'),
    reorderCategories: false,
    colorItems: (model) => {
      const reps = replicateKeys(model);
      return reps.length > 1
        ? reps.map((k) => ({ key: k, label: k }))
        : (model.groups || []).map((g) => ({ key: g.key, label: g.label || g.key }));
    },
    baseView: (model) => ({
      showPoints: true,
      summary: 'median',
      legend: replicateKeys(model).length > 1 ? 'right' : 'none',
    }),
    controls: (model) => distributionControls(model),
    render: (model, view) => {
      const groups = ordered(model.groups || [], view.seriesOrder)
        .filter((g) => (g.values || []).some(Number.isFinite));
      if (!groups.length) return errorSvg('Dot plot: no numeric values to plot.');
      const allValues = groups.flatMap((g) => g.values.filter(Number.isFinite));
      const f = bandFrame(model, view, { noun: 'Dot plot',
        allValues, bands: groups.length, legendItems: distributionLegend(model, view),
        alt: `${plural(groups.length, 'group')}, ${plural(allValues.length, 'observation')}.`,
      });
      drawDistributionMarks(f.out, {
        model, view, groups, centre: f.centre, yScale: f.yScale, band: f.band,
        colourOf: (g, i) => colorFor(view, g.key, i),
      });
      return f.close(groups.map((g) => g.label || g.key));
    },
  });

  // =============================================================================
  // KIND: paired (before-after — one line per subject across conditions)
  // =============================================================================

  kinds['paired'] = ({
    altNoun: 'Before-after plot',
    colorLabel: 'Direction',
    reorderCategories: false,
    colorItems: (model, view) => {
      const mode = view?.colourBy || 'direction';
      if (mode === 'subject') return (model.subjects || []).map((s) => ({ key: s.key, label: s.label || s.key }));
      return [{ key: '__up__', label: 'Increase' }, { key: '__down__', label: 'Decrease' }];
    },
    baseView: () => ({ colourBy: 'direction', showPoints: true, summary: 'mean', legend: 'bottom' }),
    controls: (model) => [
      {
        id: 'colourBy', label: 'Colour lines by', type: 'select', structural: true, group: 'Chart',
        default: 'direction',
        options: [['direction', 'Direction of change'], ['subject', 'Subject'], ['none', 'One colour']],
      },
      showPointsControl({ default: true }),
      summaryControl([['mean', 'Mean per condition'], ['none', 'None']], 'mean'),
      guidesControl(model),
      plotSizeControl(),
      gridlinesControl(),
      paletteControl(true),
      legendControl(true, 'none'),
      ...legendFormatControls(true),
      ...titleControls(model),
      ...axisControls('x', model),
      ...axisControls('y', model),
    ],
    render: (model, view) => {
      const conds = model.conditions || [];
      const subjects = (model.subjects || []).filter((s) => (s.values || []).some(Number.isFinite));
      if (conds.length < 2 || !subjects.length) {
        return errorSvg('Before-after plot: needs at least two conditions and one subject.');
      }
      const allValues = subjects.flatMap((s) => s.values.filter(Number.isFinite));
      const mode = view.colourBy || 'direction';
      const legendItems = mode === 'none' ? []
        // Its own colour items — `kinds.paired` is this very definition. It used to ask
        // the registry for itself, which was always a detour and is now impossible: a
        // plugin has no registry. `colorItems` here takes the VIEW as well as the model,
        // because what gets a colour depends on the colourBy mode.
        : kinds.paired.colorItems(model, view).map((it, i) => ({
          label: it.label, color: colorFor(view, it.key, i),
        }));
      const f = bandFrame(model, view, { noun: 'Before-after plot', allValues, bands: conds.length, legendItems,
        alt: `${plural(subjects.length, 'subject')} across ${plural(conds.length, 'condition')}.` });

      subjects.forEach((s, si) => {
        const pts = s.values.map((v, i) => (Number.isFinite(v) ? { x: f.centre(i), y: f.yScale(v) } : null));
        const first = s.values.find(Number.isFinite);
        const last = [...s.values].reverse().find(Number.isFinite);
        let stroke;
        if (mode === 'subject') stroke = colorFor(view, s.key, si);
        else if (mode === 'direction') {
          const up = (last ?? 0) >= (first ?? 0);
          stroke = colorFor(view, up ? '__up__' : '__down__', up ? 0 : 1);
        } else stroke = '#5a6470';
        const d = pts.filter(Boolean).map((p) => `${r(p.x)},${r(p.y)}`).join(' ');
        f.out.push(`<polyline points="${d}" fill="none" stroke="${stroke}" stroke-width="1.3" stroke-opacity="0.75"/>`);
        if (view.showPoints !== false) {
          for (const p of pts.filter(Boolean)) {
            f.out.push(`<circle cx="${r(p.x)}" cy="${r(p.y)}" r="3" fill="${stroke}" stroke="#ffffff" stroke-width="0.6"/>`);
          }
        }
      });

      if ((view.summary || 'mean') === 'mean') {
        conds.forEach((c, ci) => {
          const vals = subjects.map((s) => s.values[ci]).filter(Number.isFinite);
          if (!vals.length) return;
          const m = vals.reduce((a, b) => a + b, 0) / vals.length;
          const cx = f.centre(ci);
          const half = f.band * 0.22;
          f.out.push(`<line x1="${r(cx - half)}" y1="${r(f.yScale(m))}" x2="${r(cx + half)}" y2="${r(f.yScale(m))}" stroke="#222222" stroke-width="2.5"/>`);
        });
      }

      return f.close(conds.map((c) => c.label || c.key));
    },
  });


  // --------------------------------------------------------------------------
  // box
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/box.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: Tukey box-and-whisker.
   */

  // =============================================================================
  // KIND: box (Tukey box-and-whisker)
  // =============================================================================

  /**
   * Whisker ends and outliers under Tukey's rule: whiskers reach the furthest value
   * within 1.5 IQR of the hinges, and anything beyond is drawn individually.
   *
   * Drawn rather than clipped, because an outlier is a fact about the data. A boxplot
   * that silently truncates its own tails is the same category of error as a violin
   * bulging past its range — the mark stops describing the sample it was given.
   */
  function boxWhiskers(values) {
    const s = fiveNumber(values);
    const iqr = s.q3 - s.q1;
    const loFence = s.q1 - 1.5 * iqr;
    const hiFence = s.q3 + 1.5 * iqr;
    const inside = values.filter((v) => v >= loFence && v <= hiFence);
    return {
      ...s,
      lo: inside.length ? Math.min(...inside) : s.min,
      hi: inside.length ? Math.max(...inside) : s.max,
      outliers: values.filter((v) => v < loFence || v > hiFence),
    };
  }

  kinds['box'] = ({
    altNoun: 'Boxplot',
    colorLabel: 'Groups',
    reorderCategories: false,
    colorItems: (model) => (model.groups || []).map((g) => ({ key: g.key, label: g.label || g.key })),
    baseView: (model) => ({
      summary: 'none', // the box IS the summary; the shared marks would double it
      showPoints: false,
      notch: false,
      legend: (model.groups || []).length > 1 ? 'none' : 'none',
    }),
    controls: (model) => {
      const multi = (model.groups || []).length > 1;
      return [
      showPointsControl({ default: false }),
      { id: 'showMean', label: 'Mark the mean', type: 'check', group: 'Chart', default: false },
      { id: 'boxWidth', label: 'Box width', type: 'number', min: 0.2, max: 1, step: 0.1, group: 'Chart', default: 0.7 },
      pointSizeControl({ default: 3, visibleWhen: { control: 'showPoints', truthy: true } }),
      guidesControl(model),
      plotSizeControl(),
      gridlinesControl(),
      paletteControl(multi),
      legendControl(multi, 'none'),
      ...legendFormatControls(multi),
      ...titleControls(model),
      ...axisControls('x', model),
      ...axisControls('y', model),
      ];
    },
    render: (model, view) => {
      const groups = ordered(model.groups || [], view.seriesOrder)
        .filter((g) => (g.values || []).some(Number.isFinite));
      if (!groups.length) return errorSvg('Boxplot: no numeric values to plot.');
      const stats = groups.map((g) => boxWhiskers(g.values.filter(Number.isFinite)));
      // The y domain must cover the OUTLIERS too, or they are drawn off the canvas.
      const allValues = groups.flatMap((g) => g.values.filter(Number.isFinite));
      const f = bandFrame(model, view, { noun: 'Boxplot',
        allValues,
        bands: groups.length,
        legendItems: groups.length > 1 && view.legend !== 'none'
          ? groups.map((g, i) => ({ label: g.label || g.key, color: colorFor(view, g.key, i) })) : [],
        alt: `${plural(groups.length, 'group')}, ${plural(allValues.length, 'observation')}.`,
      });

      const half = f.band * 0.5 * (view.boxWidth ?? 0.7) * 0.9;
      const rad = Math.max(1.5, view.pointSize || 3);

      groups.forEach((g, gi) => {
        const st = stats[gi];
        const cx = f.centre(gi);
        const colour = colorFor(view, g.key, gi);

        // Whiskers, with caps at the furthest non-outlying values.
        f.out.push(`<line x1="${r(cx)}" y1="${r(f.yScale(st.hi))}" x2="${r(cx)}" y2="${r(f.yScale(st.q3))}" stroke="#444" stroke-width="1"/>`);
        f.out.push(`<line x1="${r(cx)}" y1="${r(f.yScale(st.lo))}" x2="${r(cx)}" y2="${r(f.yScale(st.q1))}" stroke="#444" stroke-width="1"/>`);
        for (const e of [st.lo, st.hi]) {
          f.out.push(`<line x1="${r(cx - half * 0.45)}" y1="${r(f.yScale(e))}" x2="${r(cx + half * 0.45)}" y2="${r(f.yScale(e))}" stroke="#444" stroke-width="1"/>`);
        }

        const top = f.yScale(st.q3);
        const bot = f.yScale(st.q1);
        f.out.push(`<rect x="${r(cx - half)}" y="${r(top)}" width="${r(half * 2)}" height="${r(Math.max(1, bot - top))}" fill="${colour}" fill-opacity="0.30" stroke="${colour}" stroke-width="1.4"/>`);
        f.out.push(`<line x1="${r(cx - half)}" y1="${r(f.yScale(st.median))}" x2="${r(cx + half)}" y2="${r(f.yScale(st.median))}" stroke="#222222" stroke-width="2"/>`);

        if (view.showMean) {
          // A cross, so it is distinguishable from the median line in black and white.
          const my = f.yScale(st.mean);
          f.out.push(`<line x1="${r(cx - 5)}" y1="${r(my)}" x2="${r(cx + 5)}" y2="${r(my)}" stroke="#222222" stroke-width="1.2"/>`);
          f.out.push(`<line x1="${r(cx)}" y1="${r(my - 5)}" x2="${r(cx)}" y2="${r(my + 5)}" stroke="#222222" stroke-width="1.2"/>`);
        }

        // Outliers are always drawn; "show data points" adds the rest.
        const shown = view.showPoints ? g.values.filter(Number.isFinite) : st.outliers;
        shown.forEach((v, i) => {
          const isOut = st.outliers.includes(v);
          const x = view.showPoints ? cx + jitterFor(i, shown.length) * half * 0.6 : cx;
          f.out.push(`<circle cx="${r(x)}" cy="${r(f.yScale(v))}" r="${rad}" fill="${isOut ? '#ffffff' : colour}" fill-opacity="${isOut ? 1 : 0.7}" stroke="${colour}" stroke-width="1.1"/>`);
        });
      });

      return f.close(groups.map((g) => g.label || g.key));
    },
  });


  // --------------------------------------------------------------------------
  // steps
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/steps.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: step functions with an optional confidence band.
   */

  // =============================================================================
  // KIND: steps (step functions with an optional confidence band)
  // =============================================================================

  /**
   * A step function per series, drawn as a staircase with an optional shaded CI band
   * and optional tick marks sitting on the line.
   *
   * Written for Kaplan–Meier but deliberately NOT called `km`: a survival curve is one
   * instance of "a quantity that holds its value until an event changes it", and so are
   * cumulative-incidence curves, empirical CDFs and hazard step plots. The kind models
   * the SHAPE; builtin-survival supplies the meaning by labelling the axes.
   *
   * The staircase matters statistically, not just visually. Joining (t1,s1) to (t2,s2)
   * with a straight line claims the estimate declined gradually across the interval, and
   * the Kaplan–Meier estimator claims precisely the opposite — nothing is known to have
   * happened between the two events, so the estimate is FLAT there and drops only at the
   * event. A line chart of the same numbers is a different, and wrong, statement.
   */

  /** A series' points as staircase path data: hold the value, then step to the next. */
  function stepPath(points, { xScale, yScale }) {
    const d = [];
    points.forEach((p, i) => {
      if (i === 0) d.push(`M ${r(xScale(p.x))} ${r(yScale(p.y))}`);
      else d.push(`H ${r(xScale(p.x))}`, `V ${r(yScale(p.y))}`);
    });
    return d.join(' ');
  }

  /** The CI ribbon as a closed polygon that steps in sympathy with the curve. */
  function stepBandPath(points, { xScale, yScale }) {
    const usable = points.filter((p) => Number.isFinite(p.lo) && Number.isFinite(p.hi));
    if (usable.length < 2) return '';
    const up = [];
    const down = [];
    usable.forEach((p, i) => {
      const x = r(xScale(p.x));
      if (i === 0) up.push(`M ${x} ${r(yScale(p.hi))}`);
      else up.push(`H ${x}`, `V ${r(yScale(p.hi))}`);
    });
    for (let i = usable.length - 1; i >= 0; i--) {
      const x = r(xScale(usable[i].x));
      if (i === usable.length - 1) down.push(`L ${x} ${r(yScale(usable[i].lo))}`);
      else down.push(`V ${r(yScale(usable[i].lo))}`, `H ${x}`);
    }
    return `${up.join(' ')} ${down.join(' ')} Z`;
  }

  /** A series' points joined straight, point to point. */
  function linePath(points, { xScale, yScale }) {
    return points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${r(xScale(p.x))} ${r(yScale(p.y))}`)
      .join(' ');
  }

  /** The interval ribbon as a closed polygon: up the highs, back along the lows. */
  function lineBandPath(points, { xScale, yScale }) {
    const usable = points.filter((p) => Number.isFinite(p.lo) && Number.isFinite(p.hi));
    if (usable.length < 2) return '';
    const up = usable.map((p, i) => `${i === 0 ? 'M' : 'L'} ${r(xScale(p.x))} ${r(yScale(p.hi))}`);
    const down = [];
    for (let i = usable.length - 1; i >= 0; i--) {
      down.push(`L ${r(xScale(usable[i].x))} ${r(yScale(usable[i].lo))}`);
    }
    return `${up.join(' ')} ${down.join(' ')} Z`;
  }

  /** Does any point carry a confidence interval? Gates the band control and default. */
  function stepsHaveBand(model) {
    return (model.series || []).some((s) => (s.points || []).some((p) => Number.isFinite(p.lo)));
  }

  /**
   * The shape shared by `steps` and `band`: one or more series of (x, y) with an
   * optional interval ribbon, a legend, and the usual frame.
   *
   * They differ in exactly two functions — how the curve is drawn between points, and
   * how the ribbon follows it — and that difference is the whole statistical content of
   * the distinction, so it is a parameter rather than a copy. A staircase ASSERTS that
   * nothing happened between two observations (what Kaplan–Meier claims); a straight
   * join asserts a gradual change (what a forecast mean claims). Drawing either one with
   * the other's path is a false statement about the data, which is why `steps` could not
   * simply grow a `mark: 'linear'` option and why this is not two copies of one kind.
   */
  function curveKind({ altNoun, noun, pathFor, bandFor, linejoin, unit, marks }) {
    return {
      altNoun,
      colorLabel: 'Curves',
      reorderCategories: false,
      colorItems: (model) => (model.series || []).map((s) => ({ key: s.key, label: s.label || s.key })),
      baseView: (model) => ({
        legend: (model.series || []).length > 1 ? 'right' : 'none',
        confidenceBand: stepsHaveBand(model),
        censorMarks: true,
        lineWidth: 2,
      }),
      controls: (model) => {
        const multi = (model.series || []).length > 1;
        const hasMarks = marks && (model.series || []).some((s) => (s.marks || []).length);
        return [
          ...(stepsHaveBand(model)
            ? [{ id: 'confidenceBand', label: 'Confidence band', type: 'check', group: 'Chart', default: true }]
            : []),
          // The mark means "censored" for survival and something else elsewhere, so the
          // model names it rather than the kind assuming.
          ...(hasMarks
            ? [{ id: 'censorMarks', label: model.markLabel || 'Event marks', type: 'check', group: 'Chart', default: true }]
            : []),
          lineWidthControl(),
          guidesControl(model),
          plotSizeControl(),
          gridlinesControl(),
          paletteControl(multi),
          legendControl(multi, 'right'),
          ...legendFormatControls(multi),
          ...titleControls(model),
          ...axisControls('x', model),
          ...axisControls('y', model),
        ];
      },
      render: (model, view) => {
        const series = ordered(model.series || [], view.seriesOrder)
          .map((s) => ({ ...s, points: (s.points || []).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y)) }))
          .filter((s) => s.points.length);
        if (!series.length) return errorSvg(`${noun}: no points to plot.`);

        const xValues = series.flatMap((s) => s.points.map((p) => p.x));
        const yValues = series.flatMap((s) => s.points.flatMap((p) => [
          p.y,
          ...(view.confidenceBand && Number.isFinite(p.lo) ? [p.lo] : []),
          ...(view.confidenceBand && Number.isFinite(p.hi) ? [p.hi] : []),
        ]));
        const f = xyFrame(model, view, { noun,
          xValues,
          yValues,
          legendItems: view.legend !== 'none' && series.length > 1
            ? series.map((s, i) => ({ label: s.label || s.key, color: colorFor(view, s.key, i) })) : [],
          alt: `${plural(series.length, 'curve')}, ${plural(xValues.length, unit)}.`,
        });

        series.forEach((s, si) => {
          const colour = colorFor(view, s.key, si);
          if (view.confidenceBand) {
            const band = bandFor(s.points, f);
            if (band) f.out.push(`<path d="${band}" fill="${colour}" fill-opacity="0.15" stroke="none"/>`);
          }
          f.out.push(`<path d="${pathFor(s.points, f)}" fill="none" stroke="${colour}" `
            + `stroke-width="${r(view.lineWidth || 2)}" stroke-linejoin="${linejoin}"/>`);

          // Censoring ticks: short verticals ON the curve, the convention readers of
          // survival curves already know (R's own `mark.time = TRUE` draws the same).
          if (marks && view.censorMarks !== false) {
            for (const m of s.marks || []) {
              if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) continue;
              const x = f.xScale(m.x);
              const y = f.yScale(m.y);
              f.out.push(`<line x1="${r(x)}" y1="${r(y - 4)}" x2="${r(x)}" y2="${r(y + 4)}" stroke="${colour}" stroke-width="${r((view.lineWidth || 2) * 0.8)}"/>`);
            }
          }
        });

        return f.close();
      },
    };
  }

  kinds['steps'] = curveKind({
    altNoun: 'Step chart',
    noun: 'Step chart',
    pathFor: stepPath,
    bandFor: stepBandPath,
    linejoin: 'miter',
    unit: 'step',
    marks: true,
  });

  kinds['band'] = curveKind({
    altNoun: 'Line chart with intervals',
    noun: 'Band chart',
    pathFor: linePath,
    bandFor: lineBandPath,
    // Round joins, because a forecast or a fitted curve is continuous — mitred corners
    // on a dense series read as spikes in the data.
    linejoin: 'round',
    unit: 'point',
    marks: false,
  });

  // --------------------------------------------------------------------------
  // forest
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/forest.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: one estimate + CI per study, with a pooled summary diamond.
   */

  // =============================================================================
  // KIND: forest (one estimate + CI per study, with a pooled summary diamond)
  // =============================================================================

  /**
   * The standard meta-analysis figure: a row per study showing its effect estimate as a
   * box (area ∝ its weight in the pool) with a confidence interval whisker, a reference
   * line at the null, and a diamond for the pooled estimate.
   *
   * Three conventions here are load-bearing rather than decorative, and getting any of
   * them wrong makes the figure misreport the analysis:
   *
   *  - **Box AREA tracks weight, so the side scales with √weight.** Sizing the side
   *    linearly makes a study with 4× the weight look 16× as important. Readers judge
   *    these marks by area, and the whole point of the box is to show at a glance which
   *    studies are driving the pooled estimate.
   *  - **The diamond spans the pooled CI**, it is not a scaled-up study box. Its width
   *    IS the interval; that is why a diamond is used instead of another box.
   *  - **Ratio measures need a log axis.** On a linear axis a halving (0.5) and a
   *    doubling (2.0) sit at wildly different distances from 1.0, so a symmetric CI is
   *    drawn lopsided and the null line lands off-centre. `logScale` puts them right.
   */

  /** Rows drawn, in model order, dropping any without a finite estimate. */
  function forestRows(model) {
    return (model.studies || []).filter((s) => Number.isFinite(s.est));
  }

  /** Transform for the x axis — identity, or log for ratio measures. */
  function forestAxis(view) {
    const log = !!view.logScale;
    return {
      fwd: (v) => (log ? Math.log(v) : v),
      ok: (v) => Number.isFinite(v) && (!log || v > 0),
    };
  }

  kinds['forest'] = ({
    altNoun: 'Forest plot',
    colorLabel: 'Studies',
    reorderCategories: false,
    // One colour item, not one per study: a forest plot is a single population of
    // estimates and colouring each study differently implies a grouping that is not
    // there. Users who want to highlight a subgroup can still override one key.
    colorItems: () => [{ key: '__studies__', label: 'Studies' }],
    baseView: (model) => ({
      legend: 'none',
      gridlines: false,
      logScale: !!model.logScale,
      showWeights: true,
      showValues: true,
      rowHeight: 22,
    }),
    controls: (model) => [
      { id: 'logScale', label: 'Log scale (ratio measures)', type: 'check', group: 'Chart', structural: true, default: false },
      { id: 'showValues', label: 'Estimate column', type: 'check', group: 'Labels', default: true },
      ...(forestRows(model).some((s) => Number.isFinite(s.weight))
        ? [{ id: 'showWeights', label: 'Weight column', type: 'check', group: 'Labels', default: true }]
        : []),
      rowHeightControl({ default: 22 }),
      gridlinesControl(),
      ...titleControls(model),
      ...axisControls('x', model),
    ],
    render: (model, view) => {
      const rows = forestRows(model);
      if (!rows.length) return errorSvg('Forest plot: no study estimates to plot.');
      const ax = forestAxis(view);
      const summary = model.summary && Number.isFinite(model.summary.est) ? model.summary : null;
      const hasWeights = view.showWeights !== false && rows.some((s) => Number.isFinite(s.weight));

      const title = view.titleText ?? model.title;
      const xTitle = view.xAxisTitle ?? model.axes?.x?.title;
      const rowH = view.rowHeight || 22;

      // Height is driven by the study count — a 40-study meta-analysis cannot be squeezed
      // into the shared 460px canvas without the rows colliding.
      const mTop = (title ? 34 : 14) + 18; // + column header strip
      // A forest plot's studies ARE its categorical axis, drawn down the left instead of
      // along the bottom, so they answer to the y tick control.
      const yTick = tickSizeOf(view, 'y', 11);
      const xTick = tickSizeOf(view, 'x', 10.5);
      const mBottom = 40 + (xTitle ? 16 : 0) + tickRoom(view, 'x', 10.5);
      const bodyH = rowH * rows.length + (summary ? rowH * 1.6 : 0);
      const height = mTop + bodyH + mBottom;

      // Left column holds study labels, right column the numeric readout. The gutter and
      // the clip that fills it both scale with the type, or a bigger label is simply
      // truncated harder into the same 210px and nothing looks like it worked.
      const labelCh = 6.2 * (yTick / 11);
      const labelW = Math.min(210 * (yTick / 11), Math.max(90, Math.max(...rows.map((s) => String(s.label || s.key).length)) * labelCh + 12));
      const valueW = (view.showValues !== false ? 118 : 0) + (hasWeights ? 52 : 0);
      const box = { x0: 12 + labelW, x1: W - 12 - valueW, y0: mTop, y1: mTop + bodyH };

      const finite = [];
      for (const s of rows) {
        for (const v of [s.est, s.lo, s.hi]) if (ax.ok(v)) finite.push(ax.fwd(v));
      }
      if (summary) for (const v of [summary.est, summary.lo, summary.hi]) if (ax.ok(v)) finite.push(ax.fwd(v));
      const refRaw = Number.isFinite(model.refLine) ? model.refLine : (view.logScale ? 1 : 0);
      if (ax.ok(refRaw)) finite.push(ax.fwd(refRaw));

      const userMin = Number.isFinite(view.xAxisMin) && ax.ok(view.xAxisMin);
      const userMax = Number.isFinite(view.xAxisMax) && ax.ok(view.xAxisMax);
      const lo = userMin ? ax.fwd(view.xAxisMin) : Math.min(...finite);
      const hi = userMax ? ax.fwd(view.xAxisMax) : Math.max(...finite);
      const pad = (hi - lo) * 0.06 || 1;
      const xLo = lo - pad;
      const xHi = hi + pad;
      const xScale = (v) => box.x0 + ((ax.fwd(v) - xLo) / (xHi - xLo || 1)) * (box.x1 - box.x0);

      // The title is the TOP layer; it goes on in close(), below.
      const canvas = designBox(height);
      const out = [svgOpenH(height, chartAltText(model, view,
        `${plural(rows.length, 'study', 'studies')}${summary ? ', with a pooled summary' : ''}.`, 'Forest plot'), view), layerOpen('plot', view)];
      // Column headings.
      const headY = mTop - 6;
      out.push(text(12, headY, esc(model.labelHeading || 'Study'), { size: 10.5, fill: '#555', weight: 600 }));
      if (view.showValues !== false) {
        out.push(text(W - 12, headY, esc(model.valueHeading || 'Estimate [95% CI]'),
          { size: 10.5, anchor: 'end', fill: '#555', weight: 600 }));
      }
      if (hasWeights) {
        out.push(text(box.x1 + 46, headY, 'Weight', { size: 10.5, anchor: 'end', fill: '#555', weight: 600 }));
      }

      // Null-effect reference line, drawn behind the estimates.
      if (ax.ok(refRaw)) {
        const rx = xScale(refRaw);
        out.push(`<line x1="${r(rx)}" y1="${r(box.y0 - 4)}" x2="${r(rx)}" y2="${r(box.y1 + 4)}" stroke="#888" stroke-width="1" stroke-dasharray="4 3"/>`);
      }

      const colour = colorFor(view, '__studies__', 0);
      const maxW = Math.max(...rows.map((s) => (Number.isFinite(s.weight) ? s.weight : 1)), 1);
      const fmtCi = (e, l, h) => `${fmtNum(e)} [${ax.ok(l) ? fmtNum(l) : '–'}, ${ax.ok(h) ? fmtNum(h) : '–'}]`;

      rows.forEach((s, i) => {
        const cy = box.y0 + rowH * (i + 0.5);
        out.push(text(12, cy + yTick / 2.8, esc(clip(s.label || s.key, Math.floor(labelW / labelCh))), {
          size: yTick, fill: '#333', weight: tickWeightOf(view, 'y'),
        }));

        if (ax.ok(s.lo) && ax.ok(s.hi)) {
          out.push(`<line x1="${r(xScale(s.lo))}" y1="${r(cy)}" x2="${r(xScale(s.hi))}" y2="${r(cy)}" stroke="${colour}" stroke-width="1.2"/>`);
          for (const e of [s.lo, s.hi]) {
            out.push(`<line x1="${r(xScale(e))}" y1="${r(cy - 3.5)}" x2="${r(xScale(e))}" y2="${r(cy + 3.5)}" stroke="${colour}" stroke-width="1.2"/>`);
          }
        }
        // √weight, so the reader's area-based judgement matches the actual weighting.
        const side = Math.max(4, Math.min(rowH * 0.72, rowH * 0.72 * Math.sqrt((Number.isFinite(s.weight) ? s.weight : maxW) / maxW)));
        const bx = xScale(s.est);
        out.push(`<rect x="${r(bx - side / 2)}" y="${r(cy - side / 2)}" width="${r(side)}" height="${r(side)}" fill="${colour}"/>`);

        if (view.showValues !== false) {
          out.push(text(W - 12, cy + 4, esc(fmtCi(s.est, s.lo, s.hi)), { size: 10.5, anchor: 'end', fill: '#333' }));
        }
        if (hasWeights && Number.isFinite(s.weight)) {
          out.push(text(box.x1 + 46, cy + 4, `${fmtNum(s.weight)}%`, { size: 10.5, anchor: 'end', fill: '#555' }));
        }
      });

      if (summary) {
        const cy = box.y0 + rowH * rows.length + rowH * 0.8;
        const half = rowH * 0.3;
        const cxE = xScale(summary.est);
        const cxL = ax.ok(summary.lo) ? xScale(summary.lo) : cxE;
        const cxH = ax.ok(summary.hi) ? xScale(summary.hi) : cxE;
        out.push(`<polygon points="${r(cxL)},${r(cy)} ${r(cxE)},${r(cy - half)} ${r(cxH)},${r(cy)} ${r(cxE)},${r(cy + half)}" fill="#222222"/>`);
        out.push(text(12, cy + yTick / 2.8, esc(summary.label || 'Pooled estimate'), { size: yTick, fill: '#222', weight: 600 }));
        if (view.showValues !== false) {
          out.push(text(W - 12, cy + 4, esc(fmtCi(summary.est, summary.lo, summary.hi)),
            { size: 10.5, anchor: 'end', fill: '#222', weight: 600 }));
        }
      }

      // x axis under the estimate column only — it measures effect size, and running it
      // beneath the study names would imply those columns share the scale.
      const axisY = box.y1 + 12;
      out.push(`<line x1="${r(box.x0)}" y1="${r(axisY)}" x2="${r(box.x1)}" y2="${r(axisY)}" stroke="${AXIS}" stroke-width="1"/>`);
      const ticks = niceTicks(xLo, xHi, 6);
      for (const t of ticks) {
        if (t < xLo - 1e-9 || t > xHi + 1e-9) continue;
        const shown = view.logScale ? Math.exp(t) : t;
        const x = box.x0 + ((t - xLo) / (xHi - xLo || 1)) * (box.x1 - box.x0);
        out.push(`<line x1="${r(x)}" y1="${r(axisY)}" x2="${r(x)}" y2="${r(axisY + 4)}" stroke="${AXIS}" stroke-width="1"/>`);
        out.push(text(x, axisY + 5.5 + xTick, fmtNum(shown), {
          size: xTick, anchor: 'middle', fill: AXIS, weight: tickWeightOf(view, 'x'),
        }));
      }
      if (xTitle) {
        out.push(text((box.x0 + box.x1) / 2, height - 6, esc(xTitle),
          { size: view.xAxisTitleSize || 12, anchor: 'middle', fill: '#333' }));
      }
      // The title, last — this kind has no legend, so it is the only layer over the plot.
      out.push(LAYER_CLOSE);
      out.push(titleBlock(title, view, canvas, box));
      out.push(svgClose());
      return out.join('');
    },
  });


  // --------------------------------------------------------------------------
  // tornado
  // --------------------------------------------------------------------------

  // =============================================================================
  // KIND: tornado (one-way sensitivity: each input's swing around a base case)
  // =============================================================================

  /**
   * The standard one-way sensitivity figure: a horizontal bar per input, spanning the outcome
   * it produces at the low and high end of that input's plausible range, against a vertical
   * line at the base case. It answers "which of these numbers actually matters?" — a wide bar
   * is an assumption worth arguing about, a narrow one is not.
   *
   * Three things here are definitional rather than stylistic:
   *
   *  - **Widest bar at the top.** That descending order is what makes the outline a funnel,
   *    which is the whole reason it is called a tornado and the only reason it reads at a
   *    glance. It is enforced here rather than trusted to the caller: a model arriving in
   *    input order would draw a correct chart of the wrong kind.
   *  - **The base line is the origin of the reading.** Every bar means "distance from the base
   *    case", so the line is drawn ON TOP of the bars — losing it under a wide bar removes the
   *    datum the whole figure is relative to.
   *  - **A bar that crosses the base must read as crossing it.** Bars are single spans from
   *    `lo` to `hi`, so one straddling the base case looks like it does: that is the case where
   *    even the direction of the input's effect is uncertain.
   *
   * Model: `{ baseline, rows: [{ key?, label, lo, hi }], axes: { x: { title } } }`. `swing` is
   * NOT read from the model — it is |hi − lo|, computed here, so the ordering can never
   * disagree with the bars it is ordering.
   */

  /** Rows with a usable span, widest swing first. */
  function tornadoRows(model) {
    return (model.rows || [])
      .filter((b) => b && Number.isFinite(b.lo) && Number.isFinite(b.hi))
      .map((b) => ({ ...b, swing: Math.abs(b.hi - b.lo) }))
      .sort((a, b) => b.swing - a.swing);
  }

  kinds['tornado'] = ({
    altNoun: 'Tornado diagram',
    colorLabel: 'Bars',
    reorderCategories: false,
    // One colour item, not one per input: the bars are one population of swings, and colouring
    // each separately would imply a grouping that is not there (the forest plot's studies for
    // the same reason).
    colorItems: () => [{ key: '__bars__', label: 'Bars' }],
    baseView: () => ({
      legend: 'none',
      gridlines: false,
      showSwing: true,
      rowHeight: 26,
    }),
    controls: (model) => [
      // Its own id, not the forest plot's `showSwing`: that control is named "Estimate
      // column" everywhere it appears, and a swing is not an estimate. One id, one meaning.
      { id: 'showSwing', label: 'Swing column', type: 'check', group: 'Labels', default: true },
      rowHeightControl({ default: 26 }),
      gridlinesControl(),
      paletteControl(false),
      ...titleControls(model),
      ...axisControls('x', model),
    ],
    render: (model, view) => {
      const rows = tornadoRows(model);
      if (!rows.length) return errorSvg('Tornado diagram: no input varies the outcome.');

      const title = view.titleText ?? model.title;
      const xTitle = view.xAxisTitle ?? model.axes?.x?.title;
      const rowH = view.rowHeight || 26;
      const base = Number.isFinite(model.baseline) ? model.baseline : null;

      const mTop = (title ? 34 : 14) + 16;
      // Same as the forest: the driver names down the left are this chart's categories.
      const yTick = tickSizeOf(view, 'y', 11);
      const xTick = tickSizeOf(view, 'x', 11);
      const mBottom = 40 + (xTitle ? 16 : 0) + tickRoom(view, 'x', 11);
      const bodyH = rowH * rows.length;
      const height = mTop + bodyH + mBottom;

      const labelCh = 6.2 * (yTick / 11);
      const labelW = Math.min(230 * (yTick / 11), Math.max(90, Math.max(...rows.map((b) => String(b.label || b.key || '').length)) * labelCh + 12));
      const valueW = view.showSwing !== false ? 86 : 0;
      const box = { x0: 12 + labelW, x1: W - 12 - valueW, y0: mTop, y1: mTop + bodyH };

      const values = rows.flatMap((b) => [b.lo, b.hi]);
      if (base != null) values.push(base);
      const userMin = Number.isFinite(view.xAxisMin);
      const userMax = Number.isFinite(view.xAxisMax);
      const rawLo = userMin ? view.xAxisMin : Math.min(...values);
      const rawHi = userMax ? view.xAxisMax : Math.max(...values);
      const pad = (rawHi - rawLo) * 0.06 || 1;
      const xLo = userMin ? rawLo : rawLo - pad;
      const xHi = userMax ? rawHi : rawHi + pad;
      const xScale = (v) => box.x0 + ((v - xLo) / (xHi - xLo || 1)) * (box.x1 - box.x0);

      // The title is the TOP layer; it goes on at the end, not here.
      const canvas = designBox(height);
      const out = [svgOpenH(height, chartAltText(model, view,
        `${plural(rows.length, 'input', 'inputs')}, widest swing first.`, 'Tornado diagram'), view), layerOpen('plot', view)];

      for (const t of niceTicks(xLo, xHi, 5)) {
        if (t < xLo || t > xHi) continue;
        const x = xScale(t);
        if (view.gridlines) {
          out.push(`<line x1="${r(x)}" y1="${r(box.y0)}" x2="${r(x)}" y2="${r(box.y1)}" stroke="${GRID}" stroke-width="1"/>`);
        }
        out.push(`<line x1="${r(x)}" y1="${r(box.y1)}" x2="${r(x)}" y2="${r(box.y1 + 5)}" stroke="${AXIS}" stroke-width="1"/>`);
        out.push(text(x, box.y1 + 7 + xTick, fmtNum(t), {
          size: xTick, anchor: 'middle', fill: AXIS, weight: tickWeightOf(view, 'x'),
        }));
      }
      out.push(`<line x1="${r(box.x0)}" y1="${r(box.y1)}" x2="${r(box.x1)}" y2="${r(box.y1)}" stroke="${AXIS}" stroke-width="1"/>`);

      if (view.showSwing !== false) {
        out.push(text(W - 12, mTop - 6, esc(model.valueHeading || 'Swing'), { size: 10.5, anchor: 'end', fill: '#555', weight: 600 }));
      }

      const colour = colorFor(view, '__bars__', 0);
      rows.forEach((b, i) => {
        const y = box.y0 + rowH * i;
        const cy = y + rowH / 2;
        const x0 = xScale(Math.min(b.lo, b.hi));
        const x1 = xScale(Math.max(b.lo, b.hi));
        out.push(`<rect x="${r(x0)}" y="${r(y + 3)}" width="${r(Math.max(1, x1 - x0))}" height="${r(rowH - 8)}" fill="${colour}" fill-opacity="0.85"/>`);
        out.push(text(12, cy + yTick / 2.8, esc(clip(b.label || b.key || '', Math.floor(labelW / labelCh))), {
          size: yTick, fill: '#333', weight: tickWeightOf(view, 'y'),
        }));
        if (view.showSwing !== false) {
          out.push(text(W - 12, cy + 4, fmtNum(b.swing), { size: 10.5, anchor: 'end', fill: '#555' }));
        }
      });

      if (base != null && base >= xLo && base <= xHi) {
        const bx = xScale(base);
        out.push(`<line x1="${r(bx)}" y1="${r(box.y0 - 4)}" x2="${r(bx)}" y2="${r(box.y1 + 4)}" stroke="#444" stroke-width="1.5" stroke-dasharray="4 3"/>`);
        out.push(text(bx, box.y0 - 8, `base ${fmtNum(base)}`, { size: 10.5, anchor: 'middle', fill: '#555' }));
      }

      if (xTitle) {
        const xts = view.xAxisTitleSize || 12;
        const xtw = view.xAxisTitleBold ? ' font-weight="600"' : '';
        const xti = view.xAxisTitleItalic ? ' font-style="italic"' : '';
        out.push(`<text x="${r((box.x0 + box.x1) / 2)}" y="${r(height - 4)}" font-size="${xts}" fill="#333" text-anchor="middle"${xtw}${xti}>${esc(xTitle)}</text>`);
      }

      // The title, last — this kind has no legend, so it is the only layer over the plot.
      out.push(LAYER_CLOSE);
      out.push(titleBlock(title, view, canvas, box));
      out.push(svgClose());
      return out.join('');
    },
  });


  // --------------------------------------------------------------------------
  // sced
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/sced.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: single-case experimental design — multiple-baseline panels.
   */

  // =============================================================================
  // KIND: sced (single-case experimental design — multiple-baseline panels)
  // =============================================================================

  /**
   * The signature SCED figure: one stacked panel per case over a SHARED session axis,
   * with each case's phase change drawn where it actually happened. In a multiple-
   * baseline design those boundaries are deliberately staggered — the staircase IS the
   * design's evidence (the behaviour changes when, and only when, the intervention
   * arrives), so a chart that lined the panels up would destroy the thing being shown.
   *
   * Two drawing conventions here are requirements, not styling, and the defaults say so:
   *
   *  - **No line is drawn across a phase change.** Connecting them implies a continuous
   *    series through the intervention. `connectAcross` exists as a control because a
   *    user may have a reason, but it is off.
   *  - **Phases come from the data, as runs.** Boundaries are recomputed from the point
   *    sequence rather than declared, so an ABAB reversal draws its three boundaries with
   *    no extra plumbing, and a withdrawal phase re-uses phase A's colour.
   *
   * Height grows with the case count (see {@link svgOpenH}) — unlike the fixed-frame
   * kinds, a multiple-baseline chart has no natural single-panel size.
   */

  /**
   * A rotated caption of one or more lines, centred on `cy`.
   *
   * Under `rotate(-90)` the local +y axis points RIGHT on screen, so successive `dy`
   * offsets stack the lines side by side as a vertical column of text — which is exactly
   * how these captions are set in print — rather than wrapping along the reading
   * direction.
   */
  function rotatedLabel(cx, cy, lines, { size = 10, fill = '#333', weight } = {}) {
    if (!lines.length) return '';
    const step = size * 1.15;
    const first = -((lines.length - 1) * step) / 2;
    const spans = lines.map((ln, i) =>
      `<tspan x="${r(cx)}" dy="${r(i === 0 ? first : step)}">${esc(ln)}</tspan>`).join('');
    return `<text x="${r(cx)}" y="${r(cy)}" font-size="${size}" fill="${fill}" text-anchor="middle"`
      + `${weight ? ` font-weight="${weight}"` : ''} transform="rotate(-90 ${r(cx)} ${r(cy)})">${spans}</text>`;
  }

  /**
   * Marker vocabulary for multi-series panels, ordered so that **fill alternates before
   * shape does**: filled circle, open circle, filled triangle, open triangle, …
   *
   * That order is the point. Journals print black and white, so a second measure in the
   * same panel has to be told apart without colour — and open-vs-closed of the same shape
   * is the distinction published SCED figures actually use. Eight glyphs before anything
   * repeats, which is more measures than a readable panel holds.
   */
  const SCED_MARKERS = ['circle', 'circle-open', 'triangle', 'triangle-open',
    'square', 'square-open', 'diamond', 'diamond-open'];

  /** One data marker. Open variants are white-filled with a coloured rim so they stay
   * legible against a connecting line of the same colour. */
  function markerSvg(shape, cx, cy, rad, color) {
    const open = shape.endsWith('-open');
    const base = open ? shape.slice(0, -5) : shape;
    const fill = open ? '#ffffff' : color;
    const stroke = open ? color : '#ffffff';
    const sw = open ? 1.3 : 0.8;
    const attrs = `fill="${fill}" stroke="${stroke}" stroke-width="${sw}"`;
    if (base === 'square') {
      return `<rect x="${r(cx - rad)}" y="${r(cy - rad)}" width="${r(rad * 2)}" height="${r(rad * 2)}" ${attrs}/>`;
    }
    if (base === 'triangle') {
      const h = rad * 1.15;
      return `<polygon points="${r(cx)},${r(cy - h)} ${r(cx + h)},${r(cy + h * 0.75)} ${r(cx - h)},${r(cy + h * 0.75)}" ${attrs}/>`;
    }
    if (base === 'diamond') {
      const d = rad * 1.25;
      return `<polygon points="${r(cx)},${r(cy - d)} ${r(cx + d)},${r(cy)} ${r(cx)},${r(cy + d)} ${r(cx - d)},${r(cy)}" ${attrs}/>`;
    }
    return `<circle cx="${r(cx)}" cy="${r(cy)}" r="${r(rad)}" ${attrs}/>`;
  }

  /**
   * A panel's series. `panel.points` is sugar for a single unnamed series, so the
   * single-measure figure — which is most of them — needs no `series` key at all and
   * renders exactly as it did before this existed.
   */
  function scedSeriesOf(panel) {
    if (Array.isArray(panel.series) && panel.series.length) return panel.series;
    return [{ key: '__one__', label: '', points: panel.points || [] }];
  }

  /** Ordered union of series keys across panels; empty when no panel declares any.
   * Panels legitimately carry different measures — in a real figure some behaviours are
   * scored on two and some on one — so this is a union, not an intersection. */
  function scedSeriesKeys(model) {
    const out = [];
    for (const p of model.panels || []) {
      for (const s of (Array.isArray(p.series) ? p.series : [])) {
        if (!out.some((x) => x.key === s.key)) out.push({ key: s.key, label: s.label || s.key });
      }
    }
    return out;
  }

  /** Consecutive same-phase runs of a panel's points, in session order. */
  function scedRuns(points) {
    const sorted = [...points].filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
      .sort((a, b) => a.x - b.x);
    const runs = [];
    for (const pt of sorted) {
      const last = runs[runs.length - 1];
      if (last && last.phase === pt.phase) last.points.push(pt);
      else runs.push({ phase: pt.phase, points: [pt] });
    }
    return runs;
  }

  kinds['sced'] = ({
    altNoun: 'Single-case design chart',
    // With more than one measure in a panel the marker has to carry the MEASURE, which
    // frees phase to be carried spatially by the boundary lines and condition labels —
    // the encoding swap the published convention makes. So the colour list follows
    // whichever channel is actually doing the distinguishing.
    colorLabel: (model) => (scedSeriesKeys(model).length ? 'Measures' : 'Phases'),
    reorderCategories: false,
    colorItems: (model) => {
      const series = scedSeriesKeys(model);
      return series.length ? series : (model.phases || []).map((p) => ({ key: p.key, label: p.label || p.key }));
    },
    baseView: (model) => ({
      mark: 'both',
      connectAcross: false,
      phaseLines: true,
      // One connected step-path across the panels, not an independent line per panel.
      // In a multiple-baseline figure the staircase IS the experimental argument, and
      // drawing it as one path is what makes the panels read as a single claim.
      staircase: (model.panels || []).length > 1,
      phaseLineStyle: 'solid', // JABA convention; dashed is the option, not the default
      phaseLabels: 'top',
      sharedY: true,
      mono: false,
      panelOrder: 'stagger',
      caseLabel: (model.panels || []).length > 1 ? 'axis' : 'panel',
      pointSize: 3.5,
      panelHeight: 130,
      yTickCount: 5, // 0/20/…/100 on percentage-of-opportunities data
      legend: (model.phases || []).length > 1 ? 'bottom' : 'none',
      gridlines: false, // SCED figures are conventionally clean; opt in if wanted
    }),
    controls: (model) => {
      const panels = (model.panels || []).length;
      // Mirrors colorItems: measures carry the colour when panels declare any, else phases.
      const series = scedSeriesKeys(model);
      const multi = (series.length ? series : (model.phases || [])).length > 1;
      // In black & white every phase is the same ink, so a palette chooser and a colour
      // legend would both be lying about carrying information. Phase is read off the
      // staircase and the condition labels instead — which is the convention's whole point.
      const notMono = { control: 'mono', truthy: false };
      return [
      markControl([['both', 'Points + lines'], ['points', 'Points only'], ['line', 'Lines only']], 'both'),
      { id: 'connectAcross', label: 'Connect across phase change', type: 'check', group: 'Chart', default: false },
      { id: 'phaseLines', label: 'Phase change lines', type: 'check', group: 'Phases', default: true },
      {
        id: 'caseLabel', label: 'Case label', type: 'select', structural: true, group: 'Panels',
        // The default depends on the model (one panel wants the label inside it), which
        // is known here — so it is resolved now rather than carried as a predicate.
        default: panels > 1 ? 'axis' : 'panel',
        options: [['axis', 'Beside the Y axis'], ['panel', 'Inside the panel'], ['none', 'Hidden']],
      },
      ...(panels > 1 ? [{
        id: 'panelOrder', label: 'Panel order', type: 'select', structural: true, group: 'Panels', default: 'stagger',
        options: [['stagger', 'By phase change (staircase)'], ['model', 'As in the data']],
      }] : []),
      ...(panels > 1 ? [{
        id: 'staircase', label: 'Connect as staircase', type: 'check', group: 'Phases', default: false,
        visibleWhen: { control: 'phaseLines', truthy: true },
      }] : []),
      {
        id: 'phaseLineStyle', label: 'Phase line', type: 'select', group: 'Phases', default: 'solid',
        options: [['solid', 'Solid'], ['dashed', 'Dashed']],
        visibleWhen: { control: 'phaseLines', truthy: true },
      },
      { id: 'mono', label: 'Black & white (print)', type: 'check', structural: true, group: 'Style', default: false },
      {
        id: 'phaseLabels', label: 'Condition labels', type: 'select', group: 'Phases', default: 'top',
        options: [['top', 'Top panel only'], ['all', 'Every panel'], ['none', 'Hidden']],
      },
      ...(panels > 1
        ? [{ id: 'sharedY', label: 'Same Y scale on all panels', type: 'check', group: 'Panels', default: true }]
        : []),
      { id: 'panelHeight', label: 'Panel height', type: 'number', min: 70, max: 320, step: 10, group: 'Panels', default: 130 },
      pointSizeControl({ default: 3.5 }),
      { id: 'yTickCount', label: 'Y tick count', type: 'number', min: 2, max: 11, step: 1, group: 'Style', default: 5 },
      gridlinesControl(),
      multi ? { ...paletteControl(true), visibleWhen: notMono } : null,
      multi ? { ...legendControl(true, 'right'), visibleWhen: notMono } : null,
      ...legendFormatControls(multi),
      ...titleControls(model),
      ...axisControls('x', model),
      ...axisControls('y', model),
      ];
    },
    render: (model, view) => renderSced(model, view),
  });

  function renderSced(model, view) {
    // A panel carries either `points` or `series` — accept both, or a series-only panel
    // is silently dropped and the whole figure renders empty.
    const panelHasData = (p) => p && ((Array.isArray(p.points) && p.points.length)
      || (Array.isArray(p.series) && p.series.some((s) => (s.points || []).length)));
    let panels = (model.panels || []).filter(panelHasData);
    if (!panels.length) return errorSvg('SCED chart: no cases with plottable data.');

    const phaseList = ordered(model.phases || [], view.seriesOrder);
    const phaseOrder = new Map((model.phases || []).map((p, i) => [p.key, i]));
    const phaseLabel = new Map((model.phases || []).map((p) => [p.key, p.label || p.key]));
    const colorOfPhase = (key) => (view.mono ? '#000000' : colorFor(view, key, phaseOrder.get(key) ?? 0));

    // Series live under the panels; `points` is sugar for one unnamed series.
    const seriesKeys = scedSeriesKeys(model);
    const multiSeries = seriesKeys.length > 0;
    const seriesIndex = new Map(seriesKeys.map((s, i) => [s.key, i]));
    const colorOfSeries = (key) => (view.mono
      ? '#000000'
      : colorFor(view, key, seriesIndex.get(key) ?? 0));
    const markerOfSeries = (key) => SCED_MARKERS[(seriesIndex.get(key) ?? 0) % SCED_MARKERS.length];
    /** Every point in a panel, across its series — the phase structure is a property of
     * the panel's sessions, not of any one measure. */
    const allPointsOf = (p) => scedSeriesOf(p).flatMap((s) => s.points || []);

    let runsPer = panels.map((p) => scedRuns(allPointsOf(p)));

    // Tier order. A multiple-baseline figure is conventionally ordered by WHEN the
    // intervention arrived, earliest at the top — that is what makes the boundaries
    // descend left-to-right and read as a rollout. Left in data order (often
    // alphabetical) the same correct data draws a staircase running backwards, which
    // looks like a mistake and buries the design's argument. Sorting is stable, and
    // panels that never change phase keep their place at the end.
    if ((view.panelOrder || 'stagger') === 'stagger') {
      const firstBoundary = (runs) => (runs.length > 1
        ? (runs[0].points[runs[0].points.length - 1].x + runs[1].points[0].x) / 2
        : Infinity);
      const order = panels.map((p, i) => ({ p, runs: runsPer[i], i, at: firstBoundary(runsPer[i]) }))
        .sort((a, b) => (a.at - b.at) || (a.i - b.i));
      panels = order.map((o) => o.p);
      runsPer = order.map((o) => o.runs);
    }

    const allX = [];
    const allY = [];
    for (const runs of runsPer) for (const run of runs) for (const pt of run.points) { allX.push(pt.x); allY.push(pt.y); }
    if (!allX.length) return errorSvg('SCED chart: no cases with plottable data.');

    // The x axis is SHARED — that is what makes the staggered boundaries readable.
    const xMinUser = Number.isFinite(view.xAxisMin);
    const xMaxUser = Number.isFinite(view.xAxisMax);
    const xticks = niceTicks(xMinUser ? view.xAxisMin : Math.min(...allX),
      xMaxUser ? view.xAxisMax : Math.max(...allX), 7);
    const xMin = xMinUser ? view.xAxisMin : xticks[0];
    const xMax = xMaxUser ? view.xAxisMax : xticks[xticks.length - 1];

    const chartTitle = view.titleText ?? model.title;
    const xTitle = view.xAxisTitle ?? model.axes?.x?.title;
    const yTitle = view.yAxisTitle ?? model.axes?.y?.title;

    const panelH = Math.max(70, view.panelHeight || 130);
    const gap = 24;              // between a panel's baseline and the next panel's top
    const mTop = chartTitle ? 34 : 14;
    // A phase legend is colour-only, so mono kills it (phase is spatial then). A MEASURE
    // legend survives mono, because the markers still differ — that is the whole reason
    // measures are encoded by marker rather than colour.
    const showLegend = multiSeries ? seriesKeys.length > 1 : (!view.mono && phaseList.length > 1);
    const legendRow = plotVerticalInset(view, 'bottom', showLegend);
    const mBottom = 34 + (xTitle ? 18 : 0) + legendRow;
    const mRight = plotRightInset(showLegend ? view : {});
    // Row labels. Published SCED figures stack TWO rotated captions to the left of the y
    // axis — outer: the antecedent the behaviour is scored against ("Newcomer's Arrival"),
    // inner: the behaviour itself ("Acknowledging and Complimenting Others"). Both need
    // word wrapping: a panel is ~130px tall and those captions do not fit on one line, so
    // clipping them to the panel height (the first attempt) truncated every real label.
    const caseLabelAt = view.caseLabel || (panels.length > 1 ? 'axis' : 'panel');
    // The case/context labels down the left are this chart's row identity — y.
    const LAB_SIZE = tickSizeOf(view, 'y', 10);
    const scedXTick = tickSizeOf(view, 'x', 11);
    const labWidth = Math.max(1, Math.floor((panelH - 6) / (LAB_SIZE * 0.56))); // chars per line
    // `wrapToWidth` always yields at least one line, blank if there was no text — the
    // legend needs that, because an unlabelled entry still has a swatch sitting on its
    // row. A caption is the opposite: no text means no gutter, since `gutterFor` below
    // sizes the column from the line COUNT and a blank line would reserve a stripe of
    // nothing. Which of the two it is, is this site's question to answer.
    const caption = (t) => (String(t ?? '').trim() ? wrapToWidth(t, labWidth, 3) : []);
    const contextLines = panels.map((p) => caption(p.context));
    const caseLines = panels.map((p) => (caseLabelAt === 'axis' ? caption(p.label || p.key) : []));
    const gutterFor = (lineSets) => {
      const n = Math.max(0, ...lineSets.map((l) => l.length));
      return n ? n * (LAB_SIZE * 1.15) + 6 : 0;
    };
    const yTitleW = yTitle ? 18 : 0;
    const contextGutter = gutterFor(contextLines);
    const caseGutter = gutterFor(caseLines);
    const mLeft = 54 + yTitleW + contextGutter + caseGutter + tickRoom(view, 'y', 10, 0.6);
    const topPad = view.phaseLabels === 'none' ? 0 : 14;
    const totalH = mTop + topPad + panels.length * (panelH + gap) - gap + mBottom;

    const xScale = (x) => mLeft + ((x - xMin) / (xMax - xMin || 1)) * ((W - mRight) - mLeft);

    // The title is the TOP layer; it goes on at the end, not here.
    const canvas = designBox(totalH);
    const out = [svgOpenH(totalH, chartAltText(model, view, `${panels.length} ${panels.length === 1 ? "case" : "cases"}, ${multiSeries ? seriesKeys.length + " measures" : phaseList.length + " phases"}.`, 'Single-case design chart'), view), layerOpen('plot', view)];

    // Shared Y domain (default) — panels are only comparable when the scale is.
    const yMinUser = Number.isFinite(view.yAxisMin);
    const yMaxUser = Number.isFinite(view.yAxisMax);
    const nyTicks = Math.max(2, view.yTickCount || 5);
    const sharedTicks = niceTicks(yMinUser ? view.yAxisMin : Math.min(...allY),
      yMaxUser ? view.yAxisMax : Math.max(...allY), nyTicks);

    // Phase-line ink. Solid by default (the JABA convention); the boundary is structural
    // information, so it is drawn darker and heavier than a gridline.
    const PHASE_INK = '#222222';
    const PHASE_W = 1.2;
    const phaseDash = (view.phaseLineStyle || 'solid') === 'dashed' ? ' stroke-dasharray="4 3"' : '';
    const staircaseOn = view.phaseLines !== false && !!view.staircase && panels.length > 1;
    /** x of the boundary AFTER run `i` — midway between the adjacent sessions. */
    const boundaryAt = (runs, i) =>
      (runs[i].points[runs[i].points.length - 1].x + runs[i + 1].points[0].x) / 2;
    const panelTop = (pi) => mTop + topPad + pi * (panelH + gap);
    const panelBottom = (pi) => panelTop(pi) + panelH;

    panels.forEach((panel, pi) => {
      const runs = runsPer[pi];
      const y1 = panelTop(pi);                           // panel top
      const y0 = y1 + panelH;                            // panel baseline
      const ys = runs.flatMap((run) => run.points.map((p) => p.y));
      const yticks = view.sharedY === false
        ? niceTicks(yMinUser ? view.yAxisMin : Math.min(...ys), yMaxUser ? view.yAxisMax : Math.max(...ys), nyTicks)
        : sharedTicks;
      const yLo = yticks[0];
      const yHi = yticks[yticks.length - 1];
      const yScale = (y) => y0 - ((y - yLo) / (yHi - yLo || 1)) * (y0 - y1);

      for (const t of yticks) {
        const y = yScale(t);
        if (view.gridlines) out.push(`<line x1="${r(mLeft)}" y1="${r(y)}" x2="${r(W - mRight)}" y2="${r(y)}" stroke="${GRID}" stroke-width="1"/>`);
        out.push(`<line x1="${r(mLeft - 5)}" y1="${r(y)}" x2="${r(mLeft)}" y2="${r(y)}" stroke="${AXIS}" stroke-width="1"/>`);
        out.push(text(mLeft - 8, y + LAB_SIZE / 2.6, fmtNum(t), {
          size: Math.max(1, LAB_SIZE + 0.5), anchor: 'end', fill: AXIS, weight: tickWeightOf(view, 'y'),
        }));
      }
      out.push(`<line x1="${r(mLeft)}" y1="${r(y1)}" x2="${r(mLeft)}" y2="${r(y0)}" stroke="${AXIS}" stroke-width="1"/>`);
      out.push(`<line x1="${r(mLeft)}" y1="${r(y0)}" x2="${r(W - mRight)}" y2="${r(y0)}" stroke="${AXIS}" stroke-width="1"/>`);

      const isLast = pi === panels.length - 1;
      for (const t of xticks) {
        const x = xScale(t);
        if (x < mLeft - 0.5 || x > W - mRight + 0.5) continue;
        out.push(`<line x1="${r(x)}" y1="${r(y0)}" x2="${r(x)}" y2="${r(y0 + 4)}" stroke="${AXIS}" stroke-width="1"/>`);
        if (isLast) {
          out.push(text(x, y0 + 6 + scedXTick, fmtNum(t), {
            size: scedXTick, anchor: 'middle', fill: AXIS, weight: tickWeightOf(view, 'x'),
          }));
        }
      }

      // Phase-change lines sit BETWEEN the adjacent sessions, not on a data point.
      // With the staircase on, this panel's FIRST boundary belongs to the connected path
      // drawn after the loop; any further boundaries (an ABAB reversal) stay local.
      if (view.phaseLines !== false) {
        const skipFirst = staircaseOn ? 1 : 0;
        for (let i = skipFirst; i < runs.length - 1; i++) {
          const bx = xScale(boundaryAt(runs, i));
          out.push(`<line x1="${r(bx)}" y1="${r(y1 - 2)}" x2="${r(bx)}" y2="${r(y0)}" stroke="${PHASE_INK}" stroke-width="${PHASE_W}"${phaseDash}/>`);
        }
      }

      // Condition labels, centred over each run's span.
      if (view.phaseLabels === 'all' || (view.phaseLabels !== 'none' && pi === 0)) {
        runs.forEach((run, ri) => {
          const first = run.points[0].x;
          const last = run.points[run.points.length - 1].x;
          const prev = ri > 0 ? runs[ri - 1].points[runs[ri - 1].points.length - 1].x : null;
          const next = ri < runs.length - 1 ? runs[ri + 1].points[0].x : null;
          const lo = prev === null ? xScale(first) : xScale((prev + first) / 2);
          const hi = next === null ? xScale(last) : xScale((last + next) / 2);
          out.push(text((lo + hi) / 2, y1 - 5, esc(clip(phaseLabel.get(run.phase) || run.phase, 22)),
            { size: 11, anchor: 'middle', fill: '#333', weight: 600 }));
        });
      }

      // Data. Lines are drawn per RUN so no segment spans a phase change, and each
      // measure is drawn independently — a panel may carry one measure or several.
      const drawLine = view.mark !== 'points';
      const drawPts = view.mark !== 'line';
      const rad = Math.max(1.5, view.pointSize || 3.5);
      for (const s of scedSeriesOf(panel)) {
        const sRuns = multiSeries ? scedRuns(s.points || []) : runs;
        const ink = multiSeries ? colorOfSeries(s.key) : null;
        if (drawLine) {
          const segments = view.connectAcross
            ? [sRuns.flatMap((run) => run.points)]
            : sRuns.map((run) => run.points);
          segments.forEach((seg, si) => {
            if (seg.length < 2) return;
            const d = seg.map((p) => `${r(xScale(p.x))},${r(yScale(p.y))}`).join(' ');
            const stroke = ink ?? (view.connectAcross ? '#555' : colorOfPhase(sRuns[si].phase));
            out.push(`<polyline points="${d}" fill="none" stroke="${stroke}" stroke-width="1.6"/>`);
          });
        }
        if (drawPts) {
          const shape = multiSeries ? markerOfSeries(s.key) : null;
          for (const run of sRuns) {
            const fill = ink ?? colorOfPhase(run.phase);
            for (const p of run.points) {
              out.push(shape
                ? markerSvg(shape, xScale(p.x), yScale(p.y), rad, fill)
                : `<circle cx="${r(xScale(p.x))}" cy="${r(yScale(p.y))}" r="${rad}" fill="${fill}" stroke="#ffffff" stroke-width="0.8"/>`);
            }
          }
        }
      }

      // Row captions. Either stacked as two rotated gutters left of the axis (the
      // published convention) or the compact in-panel name.
      const midY = (y1 + y0) / 2;
      if (contextLines[pi].length) {
        out.push(rotatedLabel(yTitleW + contextGutter / 2, midY, contextLines[pi]));
      }
      if (caseLabelAt === 'axis' && caseLines[pi].length) {
        out.push(rotatedLabel(yTitleW + contextGutter + caseGutter / 2, midY, caseLines[pi], { weight: 600 }));
      } else if (caseLabelAt !== 'none' && caseLabelAt !== 'axis') {
        // Inside the panel so it stays with its data when panels are tall.
        out.push(text(W - mRight - 6, y1 + 13, esc(clip(panel.label || panel.key, 28)),
          { size: 11.5, anchor: 'end', fill: '#333', weight: 600 }));
      }
    });

    // The staircase: one connected step-path through every panel's first boundary.
    // Down through a panel, right across the inter-panel gap, down through the next —
    // so the rollout reads as a single sequence rather than five unrelated verticals.
    if (staircaseOn) {
      const steps = [];
      panels.forEach((_, pi) => {
        if (runsPer[pi].length > 1) steps.push({ pi, x: xScale(boundaryAt(runsPer[pi], 0)) });
      });
      if (steps.length) {
        const pts = [];
        pts.push([steps[0].x, panelTop(steps[0].pi)]);
        for (let i = 0; i < steps.length; i++) {
          const last = i === steps.length - 1;
          // Down through this panel — to its baseline, or into the gap if more follow.
          const yEnd = last ? panelBottom(steps[i].pi) : panelBottom(steps[i].pi) + gap / 2;
          pts.push([steps[i].x, yEnd]);
          if (!last) pts.push([steps[i + 1].x, yEnd]); // across the gap to the next riser
        }
        out.push(`<polyline points="${pts.map(([x, y]) => `${r(x)},${r(y)}`).join(' ')}" fill="none" stroke="${PHASE_INK}" stroke-width="${PHASE_W}"${phaseDash}/>`);
      }
    }

    const lastBaseline = mTop + topPad + panels.length * (panelH + gap) - gap;
    if (xTitle) {
      const s = view.xAxisTitleSize || 12;
      const w = view.xAxisTitleBold ? ' font-weight="600"' : '';
      const it = view.xAxisTitleItalic ? ' font-style="italic"' : '';
      out.push(`<text x="${r((mLeft + (W - mRight)) / 2)}" y="${r(lastBaseline + 34)}" font-size="${s}" fill="#333" text-anchor="middle"${w}${it}>${esc(xTitle)}</text>`);
    }
    if (yTitle) {
      const s = view.yAxisTitleSize || 12;
      const w = view.yAxisTitleBold ? ' font-weight="600"' : '';
      const it = view.yAxisTitleItalic ? ' font-style="italic"' : '';
      const my = (mTop + topPad + lastBaseline) / 2;
      out.push(`<text x="14" y="${r(my)}" font-size="${s}" fill="#333" text-anchor="middle" transform="rotate(-90 14 ${r(my)})"${w}${it}>${esc(yTitle)}</text>`);
    }

    // Layer order, bottom to top: panels, legend, title.
    out.push(LAYER_CLOSE);
    const plotRect = { x0: mLeft, x1: W - mRight, y0: lastBaseline + (xTitle ? 18 : 0), y1: mTop + topPad };
    if (showLegend) {
      if (multiSeries) {
        // The same legend every other kind gets — only the glyph differs, so it comes
        // in as a swatch hook rather than as a second implementation.
        out.push(legendBlock(seriesKeys.map((s) => ({
          key: s.key, label: s.label || s.key, color: colorOfSeries(s.key), shape: markerOfSeries(s.key),
        })), view.legend, plotRect, view, canvas, {
          swatch: (x, y, sz, it) => markerSvg(it.shape, x + sz / 2, y + sz / 2, Math.max(2, sz * 0.48), it.color),
        }));
      } else {
        const items = phaseList.map((p, i) => ({ key: p.key, label: p.label || p.key, color: colorFor(view, p.key, i) }));
        out.push(legendBlock(items, view.legend, plotRect, view, canvas));
      }
    }
    out.push(titleBlock(chartTitle, view, canvas, plotRect));

    out.push(svgClose());
    return out.join('');
  }


  // --------------------------------------------------------------------------
  // wordcloud
  // --------------------------------------------------------------------------

  /**
   * Chart kind — was charts/kinds/wordcloud.js before the kinds moved into this plugin (#131 L3)
   * Chart kind: one field, or partitioned into labelled themes.
   */

  /** ColorBrewer RdBu, reversed: blue for negative, red for positive, pale at zero.
   *  Chosen for colourblind safety — the two ends differ in lightness as well as hue. */
  const RAMP_DIVERGING = ['#2166ac', '#4393c3', '#92c5de', '#d1e5f0', '#f7f7f7',
    '#fddbc7', '#f4a582', '#d6604d', '#b2182b'];
  /** ColorBrewer Blues: for loadings, probabilities, counts — anything one-directional. */
  const RAMP_SEQUENTIAL = ['#f7fbff', '#deebf7', '#c6dbef', '#9ecae1', '#6baed6',
    '#4292c6', '#2171b5', '#08519c', '#08306b'];

  // =============================================================================
  // KIND: path (a path diagram, for models whose layout is fixed)
  // =============================================================================

  /**
   * Chart kind: path diagram.
   *
   * A mediation model and a one-factor CFA are reported as diagrams in essentially every
   * paper that fits one — the triangle with a, b and c′ on its arms; the factor with its
   * indicators fanned beneath. The coefficients are already in the tables; what the
   * diagram adds is the STRUCTURE, which is the part a column of labels like
   * "a: X → M" asks the reader to rebuild in their head.
   *
   * ## Why this is ours to draw, against the baking rule
   *
   * The rule carves out geometry that is hard and not ours — force-directed layouts
   * among them, and a general SEM diagram is exactly that: an arbitrary graph whose
   * readable arrangement is a solved-by-search problem. These are not that. A mediation
   * model has three nodes in a fixed triangle and a factor model is a fan, both
   * positioned by the role each node plays, not by solving anything. So the two shapes
   * this app actually fits are drawn here, and an arbitrary structural model is declined
   * rather than attempted — a diagram whose layout is wrong is worse than a table.
   *
   * @param {object} model
   * @param {'mediation'|'factor'} model.layout
   * @param {{key: string, label: string, role?: string}[]} model.nodes
   * @param {{from: string, to: string, label?: string, dashed?: boolean}[]} model.paths
   */
  kinds['path'] = ({
    altNoun: 'Path diagram',
    colorLabel: 'Diagram',
    reorderCategories: false,
    colorItems: () => [],
    baseView: () => ({ pathLabels: true, gridlines: false }),
    controls: (model) => [
      { id: 'pathLabels', label: 'Label the paths', type: 'check', group: 'Labels', default: true },
      plotSizeControl(),
      ...titleControls(model),
    ],
    render: (model, view) => {
      const nodes = model.nodes || [];
      const paths = model.paths || [];
      if (!nodes.length || !paths.length) return errorSvg('Path diagram: needs nodes and paths.');
      const layout = model.layout === 'factor' ? 'factor' : 'mediation';

      const box = scalePlot({ x0: 20, x1: W - 20, y0: H - 24, y1: 30 }, view);
      const at = new Map();
      if (layout === 'mediation') {
        // X left, Y right, M above the midpoint: the arrangement every mediation figure
        // uses, so a reader recognises the model before reading a single label.
        const [x, m, y] = ['x', 'm', 'y'].map((role) => nodes.find((n) => n.role === role) || null);
        const mid = (box.x0 + box.x1) / 2;
        const low = box.y0 - 60;
        if (x) at.set(x.key, { x: box.x0 + 70, y: low });
        if (y) at.set(y.key, { x: box.x1 - 70, y: low });
        if (m) at.set(m.key, { x: mid, y: box.y1 + 40 });
      } else {
        // The factor above, its indicators fanned along the bottom.
        const ind = nodes.filter((n) => n.role !== 'factor');
        const fac = nodes.find((n) => n.role === 'factor');
        if (fac) at.set(fac.key, { x: (box.x0 + box.x1) / 2, y: box.y1 + 34 });
        const gap = (box.x1 - box.x0 - 120) / Math.max(1, ind.length - 1 || 1);
        ind.forEach((n, i) => {
          at.set(n.key, {
            x: ind.length === 1 ? (box.x0 + box.x1) / 2 : box.x0 + 60 + gap * i,
            y: box.y0 - 40,
          });
        });
      }

      const out = [
        svgOpen(chartAltText(model, view, `${plural(nodes.length, 'variable')}, ${plural(paths.length, 'path')}.`, 'Path diagram'), view),
        layerOpen('plot', view),
      ];

      const NODE_W = 112;
      const NODE_H = 34;
      // Arrows stop at the node's edge rather than its centre, or the head hides under
      // the box and the diagram reads as undirected.
      const edge = (from, to) => {
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const len = Math.hypot(dx, dy) || 1;
        const hx = (NODE_W / 2 + 4) / len;
        const hy = (NODE_H / 2 + 4) / len;
        const t = Math.min(0.5, Math.max(Math.abs(hx), Math.abs(hy)));
        return {
          x1: from.x + dx * t, y1: from.y + dy * t, x2: to.x - dx * t, y2: to.y - dy * t,
        };
      };

      /**
       * The arrowhead, as an explicit triangle at the line's end.
       *
       * This was an SVG `<marker>` in `<defs>`, referenced with
       * `marker-end="url(#ct-arrow)"`, and it had NEVER drawn an arrowhead in the app.
       * The host sanitiser does not allow `<marker>`, so the element was unwrapped and
       * its inner path left orphaned inside `<defs>` where nothing renders it; and
       * `marker-end` was not an allowed attribute, so the reference went too. The lines
       * came out undirected — on a mediation diagram, where the direction IS the claim.
       *
       * The fix is not to widen the allowlist. A marker needs an `id` to be referenced
       * and the sanitiser refuses `id` deliberately (DOM clobbering, see its comment on
       * `isAccessibilityAttr`), so asking for markers means asking to undo that. A
       * polygon needs no id, no `url()` and no defs, and is the same picture.
       */
      const arrowHead = (x1, y1, x2, y2) => {
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const L = 9;            // length along the line
        const W = 3.4;          // half-width across it
        const bx = x2 - Math.cos(ang) * L;
        const by = y2 - Math.sin(ang) * L;
        const nx = -Math.sin(ang) * W;
        const ny = Math.cos(ang) * W;
        return `<polygon points="${r(x2)},${r(y2)} ${r(bx + nx)},${r(by + ny)} ${r(bx - nx)},${r(by - ny)}" fill="#45596b"/>`;
      };

      for (const p of paths) {
        const a = at.get(p.from);
        const b = at.get(p.to);
        if (!a || !b) continue;
        const e = edge(a, b);
        out.push(`<line x1="${r(e.x1)}" y1="${r(e.y1)}" x2="${r(e.x2)}" y2="${r(e.y2)}" stroke="#45596b" stroke-width="1.6"`
          + `${p.dashed ? ' stroke-dasharray="5 4"' : ''}/>`);
        out.push(arrowHead(e.x1, e.y1, e.x2, e.y2));
        if (view.pathLabels !== false && p.label) {
          // Off the line rather than on it, on the side the line is leaning away from.
          const mx = (e.x1 + e.x2) / 2;
          const my = (e.y1 + e.y2) / 2;
          const off = Math.abs(e.x2 - e.x1) > Math.abs(e.y2 - e.y1) ? { x: 0, y: -8 } : { x: 10, y: 0 };
          out.push(text(mx + off.x, my + off.y, esc(p.label), {
            size: 11, anchor: 'middle', fill: '#1a1a1a',
          }));
        }
      }

      for (const n of nodes) {
        const pos = at.get(n.key);
        if (!pos) continue;
        // Squares for observed variables, a rounded box for a latent one — the
        // convention every SEM figure uses, and the one thing a reader decodes without
        // being told.
        const latent = n.role === 'factor';
        out.push(`<rect x="${r(pos.x - NODE_W / 2)}" y="${r(pos.y - NODE_H / 2)}" width="${NODE_W}" height="${NODE_H}" rx="${latent ? NODE_H / 2 : 3}" fill="#ffffff" stroke="#45596b" stroke-width="1.4"/>`);
        out.push(text(pos.x, pos.y + 4, esc(clip(n.label || n.key, 16)), {
          size: 11.5, anchor: 'middle', fill: '#1a1a1a',
        }));
      }

      out.push(LAYER_CLOSE);
      out.push(titleBlock(view.titleText ?? model.title, view, designBox(), box));
      out.push(svgClose());
      return out.join('');
    },
  });

  // =============================================================================
  // KIND: dendrogram (hierarchical clustering, as the tree it is)
  // =============================================================================

  /**
   * Chart kind: dendrogram.
   *
   * Hierarchical clustering has no other output. k-means hands you k groups and a table
   * of centres; hierarchical clustering hands you a NESTING, and the whole method is
   * read by looking at the tree and deciding where to cut it. A table of merge heights
   * is not a second-best presentation of that, it is an unreadable one.
   *
   * ## Why this is ours to draw, not R's to bake
   *
   * The baking rule in `test/baked-plot-inventory.test.mjs` is "ask R for numbers, not
   * pictures", with the carve-out for geometry that is genuinely hard and not ours —
   * force-directed layouts, map projections, ordination configurations. A dendrogram is
   * none of those: its layout is DETERMINED by the merge structure. Leaves sit in the
   * order hclust returns, every internal node sits midway between its two children, and
   * its height is the distance at which they merged. There is nothing to solve, so the
   * numbers are enough and the figure stays live — which matters here more than usual,
   * because the one interaction a dendrogram wants is "draw the cut line somewhere else".
   *
   * @param {object} model
   * @param {{key: string, label: string}[]} model.leaves  in hclust's own order
   * @param {number[]} model.merge  2 per step, hclust's convention: negative is a leaf
   *   (1-based), positive is an earlier step (1-based)
   * @param {number[]} model.height  the distance at which each step merged
   */
  kinds['dendrogram'] = ({
    altNoun: 'Dendrogram',
    colorLabel: 'Clusters',
    reorderCategories: false,
    colorItems: () => [],
    baseView: () => ({ gridlines: false, cut: null, leafLabels: true }),
    controls: (model) => [
      // The one interaction this figure wants. Blank is honest: a cut nobody chose is a
      // claim about the number of clusters that the data did not make.
      {
        id: 'cut',
        label: 'Cut at height',
        type: 'number',
        group: 'Chart',
        placeholder: '(none)',
        step: 'any',
      },
      { id: 'leafLabels', label: 'Label the leaves', type: 'check', group: 'Labels', default: true },
      guidesControl(model),
      plotSizeControl(),
      gridlinesControl(),
      ...titleControls(model),
      ...axisControls('y', model),
    ],
    render: (model, view) => {
      const leaves = model.leaves || [];
      const merge = model.merge || [];
      const height = model.height || [];
      const steps = height.length;
      if (leaves.length < 2 || steps !== leaves.length - 1 || merge.length !== steps * 2) {
        return errorSvg('Dendrogram: needs a merge structure from hierarchical clustering.');
      }

      // Leaf names are this chart's categories (x); the distance ticks are y.
      const xTick = tickSizeOf(view, 'x', 10.5);
      const yTick = tickSizeOf(view, 'y', 11);
      // Leaf labels are rotated -60deg, so their depth is a function of length AND size.
      const labelH = view.leafLabels === false
        ? 18
        : Math.min(160 * (xTick / 10.5), 14 + Math.max(...leaves.map((l) => (l.label || l.key).length)) * 5.4 * (xTick / 10.5));
      const box = scalePlot({ x0: 54 + tickRoom(view, 'y', 11, 0.6), x1: W - 18, y0: H - labelH, y1: 26 }, view);
      const top = Math.max(...height, 1e-9);
      const yScale = (h) => box.y0 - (h / top) * (box.y0 - box.y1);
      const slot = (box.x1 - box.x0) / leaves.length;
      const leafX = (i) => box.x0 + slot * (i + 0.5);

      // Where each step's node sits: midway between its two children, at its own height.
      // Resolved in order, so a step only ever refers to steps already placed.
      const nodeX = [];
      const childOf = (code) => (code < 0
        ? { x: leafX(-code - 1), y: box.y0 }
        : { x: nodeX[code - 1], y: yScale(height[code - 1]) });
      const out = [
        svgOpen(chartAltText(model, view, `${plural(leaves.length, 'case')} merged in ${plural(steps, 'step')}.`, 'Dendrogram'), view),
        layerOpen('plot', view),
      ];

      // The y axis is a distance axis and the reader uses it to pick a cut, so it gets
      // real ticks rather than just the two ends.
      for (const t of niceTicks(0, top, view.yTickCount || 5)) {
        if (t < 0 || t > top) continue;
        const y = yScale(t);
        if (view.gridlines) out.push(`<line x1="${r(box.x0)}" y1="${r(y)}" x2="${r(box.x1)}" y2="${r(y)}" stroke="${GRID}" stroke-width="1"/>`);
        out.push(`<line x1="${r(box.x0 - 5)}" y1="${r(y)}" x2="${r(box.x0)}" y2="${r(y)}" stroke="${AXIS}" stroke-width="1"/>`);
        out.push(text(box.x0 - 8, y + yTick / 2.8, fmtNum(t), {
          size: yTick, anchor: 'end', fill: AXIS, weight: tickWeightOf(view, 'y'),
        }));
      }
      out.push(`<line x1="${r(box.x0)}" y1="${r(box.y1)}" x2="${r(box.x0)}" y2="${r(box.y0)}" stroke="${AXIS}" stroke-width="1"/>`);

      const cut = Number.isFinite(view.cut) ? view.cut : null;
      for (let s = 0; s < steps; s++) {
        const a = childOf(merge[s * 2]);
        const b = childOf(merge[s * 2 + 1]);
        const y = yScale(height[s]);
        nodeX[s] = (a.x + b.x) / 2;
        // Below the cut the branch belongs to one cluster; above it, it is the join the
        // cut is rejecting. Grey rather than a second hue: the cut is the reader's line,
        // not a finding in the data.
        const stroke = cut != null && height[s] > cut ? '#9aa6b2' : '#2f6f9f';
        out.push(`<path d="M${r(a.x)},${r(a.y)}L${r(a.x)},${r(y)}L${r(b.x)},${r(y)}L${r(b.x)},${r(b.y)}" fill="none" stroke="${stroke}" stroke-width="1.4"/>`);
      }

      if (cut != null && cut > 0 && cut < top) {
        const y = yScale(cut);
        out.push(`<line x1="${r(box.x0)}" y1="${r(y)}" x2="${r(box.x1)}" y2="${r(y)}" stroke="${GUIDE}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
        // How many clusters that cut implies — the number the reader is actually after.
        const k = 1 + height.filter((h) => h > cut).length;
        out.push(text(box.x1 - 3, y - 5, esc(`${k} clusters`), { size: 10.5, anchor: 'end', fill: '#5d6b7a' }));
      }

      if (view.leafLabels !== false) {
        leaves.forEach((l, i) => {
          const x = leafX(i);
          const lw = tickWeightOf(view, 'x') ? ' font-weight="600"' : '';
          const ly2 = box.y0 + 1.5 + xTick;
          out.push(`<text x="${r(x)}" y="${r(ly2)}" font-size="${xTick}" fill="${AXIS}" text-anchor="end"${lw} transform="rotate(-60 ${r(x)} ${r(ly2)})">${esc(clip(l.label || l.key, 24))}</text>`);
        });
      }

      drawGuides({ out, box, yScale, yLo: 0, yHi: top }, model, view);
      out.push(LAYER_CLOSE);
      out.push(titleBlock(view.titleText ?? model.title, view, designBox(), box));
      out.push(svgClose());
      return out.join('');
    },
  });

  // =============================================================================
  // KIND: density (one or more distributions as curves)
  // =============================================================================

  /**
   * Chart kind: density — a distribution as a curve rather than as bars.
   *
   * The figure Bayesian work is reported with. A posterior is a DISTRIBUTION, and the
   * two numbers of a credible interval are a summary of it; the shape is what says
   * whether it is skewed, whether it is bimodal, whether the mass sits where the
   * interval's midpoint suggests. The forest of posterior means answers "how big"; this
   * answers "how sure, and in what shape".
   *
   * It also does the job a histogram does badly: COMPARING two or three distributions.
   * Overlaid bars occlude each other, so the usual fix is translucency, which makes a
   * third colour that means nothing. Curves overlay cleanly.
   *
   * ## Why it is not the violin kind turned on its side
   *
   * The violin draws a density per GROUP along a categorical axis — the x position
   * carries the group, not a value. Here x is the value axis and several densities share
   * it, which is what makes the overlay readable and the interval shading possible.
   * They share `kde` from the stdlib, which is the part worth sharing.
   *
   * ## The interval is shaded, not just lined
   *
   * A credible interval drawn as two vertical lines invites the reader to measure the
   * gap; drawn as shaded mass under the curve it shows what the interval IS — the region
   * holding that share of the probability. Guides still mark the ends, because a number
   * on the axis is what gets quoted.
   */
  kinds['density'] = ({
    altNoun: 'Density plot',
    colorLabel: 'Distributions',
    reorderCategories: false,
    colorItems: (model) => (model.series || []).map((s) => ({ key: s.key, label: s.label || s.key })),
    baseView: (model) => ({
      fill: (model.series || []).length === 1,
      lineWidth: 2,
      legend: (model.series || []).length > 1 ? 'right' : 'none',
      showInterval: (model.series || []).some((s) => Number.isFinite(s.lo)),
    }),
    controls: (model) => {
      const multi = (model.series || []).length > 1;
      const anyInterval = (model.series || []).some((s) => Number.isFinite(s.lo));
      return [
        { id: 'fill', label: 'Fill under the curve', type: 'check', group: 'Chart', default: !multi },
        ...(anyInterval
          ? [{ id: 'showInterval', label: 'Shade the interval', type: 'check', group: 'Chart', default: true }]
          : []),
        lineWidthControl(),
        guidesControl(model),
        plotSizeControl(),
        gridlinesControl(),
        paletteControl(multi),
        legendControl(multi, 'right'),
        ...legendFormatControls(multi),
        ...titleControls(model),
        ...axisControls('x', model),
        ...axisControls('y', model),
      ];
    },
    render: (model, view) => {
      const series = (model.series || []).filter((s) => (s.values || []).length > 1 || (s.points || []).length > 1);
      if (!series.length) return errorSvg('Density plot: needs at least two values.');

      // A plugin may send raw observations and let the host estimate, or send a curve it
      // computed itself — R's posterior draws are the first, a fitted density the second.
      const curves = series.map((s) => (s.points?.length
        ? s.points.map((p) => ({ v: p.x, w: p.y }))
        : kde(s.values.filter(Number.isFinite))));
      const peak = Math.max(...curves.flatMap((c) => c.map((p) => p.w))) || 1;
      const xs = curves.flatMap((c) => c.map((p) => p.v));
      const f = xyFrame(model, view, {
        noun: 'Density plot',
        xValues: xs,
        yValues: [0, peak],
        legendItems: series.length > 1
          ? series.map((s, i) => ({ label: s.label || s.key, color: colorFor(view, s.key, i) }))
          : [],
        alt: plural(series.length, 'distribution') + '.',
      });

      series.forEach((s, i) => {
        const col = colorFor(view, s.key, i);
        const pts = curves[i];
        const path = pts.map((p, j) => `${j ? 'L' : 'M'}${r(f.xScale(p.v))},${r(f.yScale(p.w))}`).join('');

        // The interval first, so the curve draws over its own shading.
        if (view.showInterval !== false && Number.isFinite(s.lo) && Number.isFinite(s.hi)) {
          const inside = pts.filter((p) => p.v >= s.lo && p.v <= s.hi);
          if (inside.length > 1) {
            const area = `M${r(f.xScale(inside[0].v))},${r(f.yScale(0))}`
              + inside.map((p) => `L${r(f.xScale(p.v))},${r(f.yScale(p.w))}`).join('')
              + `L${r(f.xScale(inside[inside.length - 1].v))},${r(f.yScale(0))}Z`;
            f.out.push(`<path d="${area}" fill="${col}" fill-opacity="0.22"/>`);
          }
        } else if (view.fill) {
          const area = `M${r(f.xScale(pts[0].v))},${r(f.yScale(0))}`
            + pts.map((p) => `L${r(f.xScale(p.v))},${r(f.yScale(p.w))}`).join('')
            + `L${r(f.xScale(pts[pts.length - 1].v))},${r(f.yScale(0))}Z`;
          f.out.push(`<path d="${area}" fill="${col}" fill-opacity="0.18"/>`);
        }
        f.out.push(`<path d="${path}" fill="none" stroke="${col}" stroke-width="${view.lineWidth || 2}" stroke-linejoin="round"/>`);
      });

      return f.close();
    },
  });

  // =============================================================================
  // KIND: heatmap (a matrix of values, shaded)
  // =============================================================================

  /**
   * Chart kind: heatmap — the figure a MATRIX is read as.
   *
   * The most-wanted missing kind in the chart-coverage survey, by client count: a
   * correlation matrix, factor loadings, a confusion matrix, a missingness map, topic by
   * term. All of them are already printed as tables here, and a table of forty numbers
   * is a shape nobody can see — which is the whole argument for the kind.
   *
   * ## Classed, not smooth — and the cells and the key are classed TOGETHER
   *
   * `scaleBlock` makes the case for the choropleth: a key must not promise precision the
   * picture does not have. The same rule applies in reverse here. If the cells were
   * shaded continuously and the key drawn in blocks, a reader matching a cell to a block
   * would be reading a bin that does not exist. So both are classed to the same steps,
   * and the exact number goes IN the cell when there is room for it — which is what a
   * reader wanting three decimals actually needs, rather than a finer ramp they cannot
   * resolve by eye.
   *
   * ## Diverging by default when the data straddles zero
   *
   * A correlation of −0.4 and one of +0.4 are the same strength in opposite directions,
   * and only a diverging ramp centred on zero draws them that way. The domain is made
   * symmetric so the midpoint colour means zero rather than "the middle of this data".
   * Loadings, probabilities and counts get the sequential ramp instead.
   *
   * Both ramps are ColorBrewer's, chosen for colourblind safety: RdBu diverging, Blues
   * sequential.
   */
  kinds['heatmap'] = ({
    altNoun: 'Heatmap',
    colorLabel: 'Scale',
    reorderCategories: false,
    // The colours are the scale's, not a palette of categories: there is nothing here to
    // assign a colour TO, so the picker has no items and the palette control stays away.
    colorItems: () => [],
    baseView: (model) => ({
      ramp: model.scale?.diverging ?? straddlesZero(model) ? 'diverging' : 'sequential',
      cellValues: cellCount(model) <= 144,
      legend: 'right',
      gridlines: false,
    }),
    controls: (model) => [
      {
        id: 'ramp',
        label: 'Colour scale',
        type: 'select',
        group: 'Chart',
        default: straddlesZero(model) ? 'diverging' : 'sequential',
        options: [['diverging', 'Diverging (centred on zero)'], ['sequential', 'Sequential']],
      },
      {
        id: 'cellValues',
        label: 'Show values in cells',
        type: 'check',
        group: 'Labels',
        default: cellCount(model) <= 144,
      },
      {
        id: 'decimals',
        label: 'Decimals',
        type: 'number',
        group: 'Labels',
        min: 0,
        max: 4,
        step: 1,
        default: 2,
        visibleWhen: { control: 'cellValues', truthy: true },
      },
      plotSizeControl(),
      legendControl(true, 'right'),
      ...legendFormatControls(true),
      ...titleControls(model),
      ...axisControls('x', model),
      ...axisControls('y', model),
    ],
    render: (model, view) => {
      const rows = model.rows || [];
      const cols = model.columns || [];
      const vals = model.values || [];
      if (!rows.length || !cols.length) return errorSvg('Heatmap: needs rows and columns.');

      const finite = vals.filter((v) => Number.isFinite(v));
      if (!finite.length) return errorSvg('Heatmap: no values to shade.');
      const diverging = (view.ramp || (straddlesZero(model) ? 'diverging' : 'sequential')) === 'diverging';
      const lo0 = model.scale?.min ?? Math.min(...finite);
      const hi0 = model.scale?.max ?? Math.max(...finite);
      // Symmetric for a diverging ramp, so the midpoint colour means zero.
      const bound = Math.max(Math.abs(lo0), Math.abs(hi0));
      const lo = diverging ? -bound : lo0;
      const hi = diverging ? bound : hi0;
      const steps = diverging ? RAMP_DIVERGING : RAMP_SEQUENTIAL;
      const colorAt = (v) => {
        if (!Number.isFinite(v)) return 'none';
        const t = hi === lo ? 0.5 : (v - lo) / (hi - lo);
        const i = Math.max(0, Math.min(steps.length - 1, Math.floor(t * steps.length)));
        return steps[i];
      };

      // Row labels need width; column labels need height. Measured from the text rather
      // than guessed, because a correlation matrix of variable LABELS is the common case
      // and "Household income before tax" is not a short string.
      // Both gutters were already derived from the type size rather than hardcoded, so
      // making them answer to the control is only a matter of splitting the one `size`
      // into the two axes it was always serving: rows are y, columns are x.
      const yTick = tickSizeOf(view, 'y', 11);
      const xTick = tickSizeOf(view, 'x', 11);
      const rowLabelW = Math.min(220 * (yTick / 11), 10 + Math.max(...rows.map((r) => (r.label || r.key).length)) * yTick * 0.56);
      const colLabelH = Math.min(140 * (xTick / 11), 10 + Math.max(...cols.map((c) => (c.label || c.key).length)) * xTick * 0.5);
      const box = scalePlot({
        x0: rowLabelW + 8, x1: W - 150, y0: H - 24, y1: colLabelH + 8,
      }, view);
      const cw = (box.x1 - box.x0) / cols.length;
      const ch = (box.y0 - box.y1) / rows.length;

      const scale = {
        min: lo,
        max: hi,
        breaks: steps.map((_c, i) => lo + ((hi - lo) * i) / steps.length).concat(hi),
        colors: steps,
        label: model.scale?.label || '',
      };
      const out = [
        svgOpen(chartAltText(model, view, `${plural(rows.length, 'row')} by ${plural(cols.length, 'column')}.`, 'Heatmap'), view),
        layerOpen('plot', view),
      ];

      const dec = Number.isFinite(view.decimals) ? view.decimals : 2;
      for (let i = 0; i < rows.length; i++) {
        for (let j = 0; j < cols.length; j++) {
          const v = vals[i * cols.length + j];
          const x = box.x0 + cw * j;
          const y = box.y1 + ch * i;
          const fill = colorAt(v);
          out.push(`<rect x="${r(x)}" y="${r(y)}" width="${r(cw)}" height="${r(ch)}" fill="${fill}" stroke="#ffffff" stroke-width="1"/>`);
          if (view.cellValues !== false && Number.isFinite(v) && cw > 26 && ch > 14) {
            // White text on the dark ends of the ramp, ink on the pale middle: a label
            // the reader cannot make out is worse than none.
            const t = hi === lo ? 0.5 : (v - lo) / (hi - lo);
            const pale = diverging ? Math.abs(t - 0.5) < 0.3 : t < 0.55;
            out.push(text(x + cw / 2, y + ch / 2 + 3.5, v.toFixed(dec), {
              size: Math.min(11, ch * 0.5), anchor: 'middle', fill: pale ? '#1a1a1a' : '#ffffff',
            }));
          }
        }
      }

      // Row labels, right-aligned against the grid.
      rows.forEach((rw, i) => {
        out.push(text(box.x0 - 6, box.y1 + ch * (i + 0.5) + yTick / 2.8, esc(clip(rw.label || rw.key, 34)), {
          size: yTick, anchor: 'end', fill: AXIS, weight: tickWeightOf(view, 'y'),
        }));
      });
      // Column labels, rotated: a matrix is usually square and its columns are the same
      // long names as its rows.
      cols.forEach((cl, j) => {
        const cx = box.x0 + cw * (j + 0.5);
        const cy = box.y1 - 6;
        const cw2 = tickWeightOf(view, 'x') ? ' font-weight="600"' : '';
        out.push(`<text x="${r(cx)}" y="${r(cy)}" font-size="${xTick}" fill="${AXIS}" text-anchor="start"${cw2} transform="rotate(-60 ${r(cx)} ${r(cy)})">${esc(clip(cl.label || cl.key, 28))}</text>`);
      });

      out.push(LAYER_CLOSE);
      out.push(scaleBlock(scale, view.legend || 'right', box, view));
      out.push(titleBlock(view.titleText ?? model.title, view, designBox(), box));
      out.push(svgClose());
      return out.join('');
    },
  });

  /** Does the matrix straddle zero? Then the ramp should be diverging and centred. */
  function straddlesZero(model) {
    const vals = (model?.values || []).filter((v) => Number.isFinite(v));
    return vals.some((v) => v < 0) && vals.some((v) => v > 0);
  }

  function cellCount(model) {
    return (model?.rows || []).length * (model?.columns || []).length;
  }

  // =============================================================================
  // KIND: wordcloud (single field, or partitioned into labelled themes)
  // =============================================================================

  /**
   * One kind for both word clouds this app had.
   *
   * builtin-textanalytics drew one field with themes encoded as COLOUR (from a
   * statistical clustering); builtin-caqdas drew a separate labelled sub-cloud per theme
   * (from coding tags). They looked like two chart types, but the difference is layout:
   * the same `{word, count, theme}` tuples arranged one way or the other. So it is one
   * kind with a `layout` control — and each side gains the mode it never had.
   *
   * **Author colours are DATA here, not style.** A CAQDAS code's colour comes from the
   * codebook and appears on every other CAQDAS surface; if the palette control repainted
   * it the cloud would silently disagree with the rest of the app. So a `color` on a word
   * wins over the palette, and the palette control hides itself when colours are supplied.
   * That distinction did not exist in the chart layer before this kind needed it.
   */

  /** Do any words carry an author-supplied colour? Then the palette must not override. */
  function cloudHasAuthorColours(model) {
    return (model.words || []).some((w) => typeof w.color === 'string' && w.color);
  }

  /** Distinct themes across the words, in order of first appearance. */
  function cloudThemes(model) {
    const out = [];
    for (const w of model.words || []) {
      const k = w.theme == null ? null : String(w.theme);
      if (k != null && !out.some((t) => t.key === k)) {
        out.push({ key: k, label: w.themeName || k });
      }
    }
    return out;
  }

  /**
   * Archimedean-spiral placement with rectangle collision, from a given origin.
   *
   * Shared by both layouts, which is the point: the two implementations this replaces
   * had separately tuned near-identical spirals, and any future fix would have had to be
   * made twice. Placement is deterministic — no Math.random — because these charts are
   * persisted and re-rendered from the model, and a cloud that reshuffles on every
   * reopen reads as instability rather than as data.
   */
  function placeWord(placed, { cx, cy, halfW, halfH, step, bounds, tries = 1400 }) {
    for (let s = 0; s < tries; s++) {
      const ang = 0.5 * s;
      const rad = step * 0.2 * ang;
      const px = cx + rad * Math.cos(ang);
      const py = cy + rad * Math.sin(ang);
      const box = { x0: px - halfW, x1: px + halfW, y0: py - halfH, y1: py + halfH };
      if (box.x0 < bounds.x0 || box.x1 > bounds.x1 || box.y0 < bounds.y0 || box.y1 > bounds.y1) continue;
      if (!placed.some((b) => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1))) {
        placed.push(box);
        return { x: px, y: py };
      }
    }
    return null; // no room — caller drops the word rather than overlapping
  }

  kinds['wordcloud'] = ({
    altNoun: 'Word cloud',
    colorLabel: (model) => (cloudThemes(model).length > 1 ? 'Themes' : 'Words'),
    reorderCategories: false,
    colorItems: (model) => {
      const themes = cloudThemes(model);
      return themes.length > 1 ? themes : [{ key: '__words__', label: 'Words' }];
    },
    baseView: (model) => ({
      layout: cloudThemes(model).length > 1 ? 'clustered' : 'single',
      maxWords: 120,
      minSize: 11,
      maxSize: 44,
      legend: 'none',
      gridlines: false,
    }),
    controls: (model) => {
      const themed = cloudThemes(model).length > 1;
      const authored = cloudHasAuthorColours(model);
      return [
        ...(themed ? [{
          id: 'layout', label: 'Layout', type: 'select', structural: true, group: 'Chart',
          default: 'clustered',
          options: [['single', 'One cloud'], ['clustered', 'Grouped by theme']],
        }] : []),
        { id: 'maxWords', label: 'Max words', type: 'number', min: 10, max: 400, step: 10, group: 'Chart', default: 120 },
        // Text sizes, so no ceiling (see the size-control note in the stdlib). `maxWords`
        // above keeps its cap: that one is a loop count, not a look.
        { id: 'minSize', label: 'Smallest text', type: 'number', min: 1, step: 1, group: 'Style', default: 11 },
        { id: 'maxSize', label: 'Largest text', type: 'number', min: 1, step: 2, group: 'Style', default: 44 },
        // Hidden when the caller supplied colours: offering a palette that cannot take
        // effect is worse than offering nothing (see the gridlines lesson — a control
        // with no visible effect reads as broken).
        paletteControl(themed && !authored),
        legendControl(themed, 'none'),
        ...legendFormatControls(themed),
        // …and say WHY the palette is missing, rather than leaving a hole. This used to
        // be a permanently-checked checkbox, which was the very sin the comment above
        // warns about: a control that cannot do anything. `note` is inert by construction.
        ...(authored
          ? [{ id: 'authorColours', type: 'note', group: 'Style', label: 'Colours come from the data, so the palette does not apply.' }]
          : []),
        ...titleControls(model),
      ];
    },
    render: (model, view) => {
      const all = (model.words || []).filter((w) => w && w.word && Number.isFinite(w.count) && w.count > 0);
      if (!all.length) return errorSvg('Word cloud: no words to show.');
      const words = [...all].sort((a, b) => b.count - a.count).slice(0, Math.max(1, view.maxWords || 120));
      const themes = cloudThemes(model);
      const clustered = (view.layout || 'single') === 'clustered' && themes.length > 1;
      const authored = cloudHasAuthorColours(model);

      const title = view.titleText ?? model.title;
      const mTop = title ? 34 : 8;
      const bounds = { x0: 4, x1: W - 4, y0: mTop, y1: H - 6 };
      const out = [svgOpen(chartAltText(model, view,
        `${plural(words.length, 'word')}${themes.length > 1 ? `, ${plural(themes.length, 'theme')}` : ''}.`, 'Word cloud'), view), layerOpen('plot', view)];
      // The title is the TOP layer; it goes on at the end, not here.
      const canvas = designBox();

      const counts = words.map((w) => w.count);
      const lo = Math.min(...counts);
      const hi = Math.max(...counts);
      const minPx = view.minSize || 11;
      const maxPx = view.maxSize || 44;
      // sqrt scale: font AREA tracks the count, which is how a reader judges these.
      const sizeOf = (c) => (hi === lo ? (minPx + maxPx) / 2
        : minPx + (maxPx - minPx) * Math.sqrt((c - lo) / (hi - lo)));
      const colourOf = (w) => {
        if (authored && w.color) return w.color;
        if (themes.length > 1 && w.theme != null) {
          const i = themes.findIndex((t) => t.key === String(w.theme));
          return colorFor(view, String(w.theme), i < 0 ? 0 : i);
        }
        return colorFor(view, '__words__', 0);
      };

      const placed = [];
      const emit = (w, at) => {
        const fs = sizeOf(w.count);
        out.push(`<text x="${r(at.x)}" y="${r(at.y)}" font-size="${r(fs)}" fill="${colourOf(w)}" `
          + `text-anchor="middle" dominant-baseline="central"`
          + `${fs >= (minPx + maxPx) / 2 ? ' font-weight="600"' : ''}>`
          + `<title>${esc(w.word)}${w.themeName ? ` — ${esc(w.themeName)}` : ''} (${w.count})</title>`
          + `${esc(w.word)}</text>`);
      };

      if (!clustered) {
        const cx = (bounds.x0 + bounds.x1) / 2;
        const cy = (bounds.y0 + bounds.y1) / 2;
        for (const w of words) {
          const fs = sizeOf(w.count);
          const at = placeWord(placed, {
            cx, cy, halfW: w.word.length * fs * 0.30 + 3, halfH: fs * 0.62,
            step: Math.max(2, fs * 0.22), bounds,
          });
          if (at) emit(w, at);
        }
      } else {
        // A grid of sub-clouds, each with its theme's name above it.
        const cols = Math.ceil(Math.sqrt(themes.length));
        const rows = Math.ceil(themes.length / cols);
        const cellW = (bounds.x1 - bounds.x0) / cols;
        const cellH = (bounds.y1 - bounds.y0) / rows;
        themes.forEach((t, ti) => {
          const cxc = bounds.x0 + cellW * (ti % cols) + cellW / 2;
          const cyc = bounds.y0 + cellH * Math.floor(ti / cols) + cellH / 2;
          const cell = {
            x0: cxc - cellW / 2 + 3, x1: cxc + cellW / 2 - 3,
            y0: cyc - cellH / 2 + 16, y1: cyc + cellH / 2 - 3,
          };
          const labelY = cell.y0 - 5;
          out.push(text(cxc, labelY, esc(clip(t.label, Math.max(8, Math.floor(cellW / 7)))),
            { size: 11.5, anchor: 'middle', fill: '#333', weight: 600 }));
          placed.push({ x0: cxc - cellW / 2, x1: cxc + cellW / 2, y0: labelY - 11, y1: labelY + 4 });
          for (const w of words.filter((x) => String(x.theme) === t.key)) {
            const fs = sizeOf(w.count);
            const at = placeWord(placed, {
              cx: cxc, cy: cyc, halfW: w.word.length * fs * 0.30 + 3, halfH: fs * 0.62,
              step: Math.max(2, fs * 0.18), bounds: cell, tries: 1200,
            });
            if (at) emit(w, at);
          }
        });
      }

      // Layer order, bottom to top: the cloud, legend, title. `key` travels with each
      // item so a user-edited legend label can be found.
      out.push(LAYER_CLOSE);
      const plotRect = { x0: bounds.x0, x1: bounds.x1 - 8, y0: bounds.y1, y1: bounds.y0 };
      if (view.legend !== 'none' && themes.length > 1 && !authored) {
        out.push(legendBlock(themes.map((t, i) => ({ key: t.key, label: t.label, color: colorFor(view, t.key, i) })),
          view.legend, plotRect, view, canvas));
      }
      out.push(titleBlock(title, view, canvas, plotRect));
      out.push(svgClose());
      return out.join('');
    },
  });


  // =============================================================================
  // KIND: histogram (raw values, binned AT RENDER TIME)
  // =============================================================================

  /**
   * Chart kind: a histogram over the raw observations (#174o).
   *
   * Unlike every other kind here, this one is handed the **data**, not a summary.
   * That is the whole point. A histogram's bins are not a detail of how it was
   * drawn — they are the argument it makes: the same column looks bimodal at six
   * intervals and smooth at twelve, and where the boundaries fall decides which
   * side of "18" a seventeen-year-old lands on. Pre-binning in the plugin made
   * that argument once, in a dialog, and froze it: changing your mind meant
   * re-running the analysis. Binning here instead makes the interval count, the
   * interval width, the first boundary and (if you want) an explicit list of cut
   * points into live controls, persisted with the chart like every other view
   * setting.
   *
   * The cost is that the model carries every observation. The scatter kind
   * already does exactly this with its `points`, so it is not a new precedent —
   * but it is why there is a cap in the plugin that builds the model.
   */

  /** Bin boundaries from the raw values and the view's binning controls. */
  function histEdges(values, view) {
    const min = Math.min(...values);
    const max = Math.max(...values);
    const mode = view.binMode || 'auto';

    if (mode === 'custom') {
      const cuts = String(view.binCuts ?? '')
        .split(/[\s,;]+/)
        .map(Number)
        .filter(Number.isFinite);
      const uniq = [...new Set(cuts)].sort((a, b) => a - b);
      // Fewer than two cut points is not a binning, so fall through to automatic
      // rather than drawing nothing. The renderer says so in a note.
      if (uniq.length >= 2) return { edges: uniq, custom: true };
    }

    if (mode === 'width') {
      const w = Number(view.binWidth);
      if (Number.isFinite(w) && w > 0) {
        // Anchored at the first boundary and extended in whole widths in BOTH
        // directions until every value is covered — so setting an anchor above the
        // minimum widens the picture rather than quietly dropping the low tail.
        const anchor = Number.isFinite(Number(view.binStart)) && String(view.binStart ?? '') !== ''
          ? Number(view.binStart)
          : min;
        const k0 = Math.floor((min - anchor) / w);
        const k1 = Math.floor((max - anchor) / w) + 1; // +1 so the maximum is inside, not on the last edge
        const n = Math.min(k1 - k0, 2000); // a typo in the width box must not ask for a million bars
        const edges = [];
        for (let k = 0; k <= n; k++) edges.push(anchor + (k0 + k) * w);
        return { edges };
      }
    }

    if (min === max) return { edges: [min, min + 1] };
    const asked = Number(view.binCount);
    const k = mode === 'count' && Number.isFinite(asked) && asked >= 1
      ? Math.min(Math.round(asked), 500)
      : Math.max(1, Math.ceil(Math.log2(values.length)) + 1); // Sturges
    const step = (max - min) / k;
    const edges = Array.from({ length: k + 1 }, (_, i) => min + i * step);
    edges[k] = max; // guard float drift so the maximum is included, not spilled past the edge
    return { edges };
  }

  /** Count values into `edges`. Bins are [lo, hi) with the LAST closed on the right. */
  function histCounts(values, edges) {
    const counts = new Array(edges.length - 1).fill(0);
    let outside = 0;
    for (const v of values) {
      if (v < edges[0] || v > edges[edges.length - 1]) { outside += 1; continue; }
      // Linear from the top: bin counts are small and this stays exact at the
      // boundaries, where a computed index drifts by one on float error.
      let i = counts.length - 1;
      while (i > 0 && v < edges[i]) i -= 1;
      counts[i] += 1;
    }
    return { counts, outside };
  }

  /**
   * The finite observations in the model.
   *
   * Blanks are dropped BEFORE the numeric coercion, not after: `Number(null)` and
   * `Number('')` are both 0, so filtering on `Number.isFinite` alone would bin
   * every empty cell as a real zero and put a spike at the origin that nothing in
   * the data put there.
   */
  const histValues = (model) =>
    (model.values || [])
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map(Number)
      .filter(Number.isFinite);

  /**
   * A model-supplied curve to draw over the bars, or null.
   *
   * `{x: number[], y: number[], label?, color?}` with **y as a DENSITY**, which is the
   * one unit that survives the measure control: the renderer scales it by the same
   * `curveK` it uses for the normal curve, so the curve stays right whether the bars are
   * counts, percents or densities. A curve pre-scaled by its author would be wrong the
   * moment the reader switched measure.
   *
   * Pairs must be finite and there must be at least two of them — one point is not a
   * curve, and a single NaN would open a gap in the polyline rather than fail.
   */
  function histOverlay(model) {
    const o = model.overlay;
    if (!o || !Array.isArray(o.x) || !Array.isArray(o.y)) return null;
    const pts = [];
    for (let i = 0; i < Math.min(o.x.length, o.y.length); i++) {
      const x = Number(o.x[i]);
      const y = Number(o.y[i]);
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
    }
    if (pts.length < 2) return null;
    return { pts, label: typeof o.label === 'string' ? o.label : null, color: o.color };
  }

  /** Are all the bins the same width? (Custom cut points usually are not.) */
  function equalWidth(edges) {
    const w = edges[1] - edges[0];
    return edges.every((e, i) => i === 0 || Math.abs(e - edges[i - 1] - w) < Math.abs(w) * 1e-9);
  }

  kinds['histogram'] = ({
    altNoun: 'Histogram',
    colorLabel: 'Bars',
    reorderCategories: false,
    colorItems: () => [{ key: '__bars__', label: 'Bars' }],
    baseView: () => ({
      binMode: 'auto',
      legend: 'none',
      barGap: 0,
    }),
    controls: (model) => {
      const vals = histValues(model);
      const n = vals.length;
      return [
        {
          id: 'binMode', label: 'Intervals', type: 'select', group: 'Bins', structural: true,
          default: 'auto',
          options: [
            ['auto', `Automatic (${n ? Math.max(1, Math.ceil(Math.log2(n)) + 1) : 1} by Sturges' rule)`],
            ['count', 'By number of intervals'],
            ['width', 'By interval width'],
            ['custom', 'At my own cut points'],
          ],
        },
        {
          id: 'binCount', label: 'Number of intervals', type: 'number', group: 'Bins',
          min: 1, max: 500, step: 1,
          default: n ? Math.max(1, Math.ceil(Math.log2(n)) + 1) : 1,
          visibleWhen: { control: 'binMode', equals: 'count' },
        },
        {
          id: 'binWidth', label: 'Interval width', type: 'number', group: 'Bins', min: 0, step: 1,
          placeholder: 'e.g. 5',
          visibleWhen: { control: 'binMode', equals: 'width' },
        },
        {
          id: 'binStart', label: 'First boundary', type: 'number', group: 'Bins',
          placeholder: n ? `${fmtNum(Math.min(...vals))} (the minimum)` : 'the minimum',
          visibleWhen: { control: 'binMode', equals: 'width' },
        },
        {
          id: 'binCuts', label: 'Cut points', type: 'text', group: 'Bins',
          placeholder: 'e.g. 18, 30, 45, 65, 100',
          visibleWhen: { control: 'binMode', equals: 'custom' },
        },
        { id: 'edgeTicks', label: 'Mark the boundaries', type: 'check', group: 'Bins', default: false },
        valueMeasureControl([['count', 'Count'], ['percent', 'Percent of all cases'], ['density', 'Density']]),
        { id: 'normalCurve', label: 'Normal curve', type: 'check', group: 'Chart', default: false },
        { id: 'showStats', label: 'Show mean, SD and N', type: 'check', group: 'Chart', default: false },
        { id: 'barGap', label: 'Gap between bars', type: 'number', group: 'Chart', min: 0, max: 0.5, step: 0.05, default: 0 },
        guidesControl(model),
        plotSizeControl(),
        gridlinesControl(),
        paletteControl(false),
        valueLabelsControl(),
        ...valueLabelFormatControls(),
        ...titleControls(model),
        ...axisControls('x', model),
        ...axisControls('y', model),
      ];
    },
    render: (model, view) => {
      const vals = histValues(model);
      if (!vals.length) return errorSvg('Histogram: no finite values to plot.');

      const { edges, custom } = histEdges(vals, view);
      const { counts, outside } = histCounts(vals, edges);
      const n = vals.length;
      const measure = measureOf(view);
      // Density is count / (n × width), so the bars enclose an area of 1 whatever
      // the intervals are — the one height that stays comparable across unequal bins.
      const heights = counts.map((c, i) =>
        measure === 'percent' ? (c / n) * 100
        : measure === 'density' ? c / (n * (edges[i + 1] - edges[i]))
        : c,
      );
      const hiY = Math.max(...heights, 0);

      const mean = vals.reduce((a, b) => a + b, 0) / n;
      const sd = n > 1 ? Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
      const equal = equalWidth(edges);
      const curveOk = view.normalCurve && sd > 0 && (measure === 'density' || equal);
      // Scaled to the bars: a density integrates to 1, so counts multiply by n×width
      // and percents by 100×width. Computed BEFORE the frame because the curve's peak
      // has to be in the y domain — a curve that runs off the top of the plot is
      // drawn at a height the axis says is impossible.
      const binW = (edges[edges.length - 1] - edges[0]) / (edges.length - 1);
      const curveK = measure === 'density' ? 1 : measure === 'percent' ? 100 * binW : n * binW;
      const curvePeak = curveOk ? curveK / (sd * Math.sqrt(2 * Math.PI)) : 0;
      // A supplied curve is scaled by the same factor, and its peak joins the y domain
      // for the same reason: a curve drawn above the axis maximum claims a height the
      // axis says is impossible. Unlike the normal curve it does NOT need equal
      // intervals, because its shape was computed elsewhere and does not depend on them
      // — only the density-to-measure conversion does, and that is `curveK`.
      const overlay = histOverlay(model);
      const overlayOk = !!overlay && (measure === 'density' || equal);
      const overlayPeak = overlayOk
        ? curveK * Math.max(...overlay.pts.map(([, y]) => y))
        : 0;

      const yTitle = measure === 'percent' ? 'Percent' : measure === 'density' ? 'Density' : 'Count';
      // The alt text counts what was actually BINNED, not what was handed in, so it
      // can never claim 30 values while drawing 28 — and anything that fell outside
      // the intervals is named rather than quietly missing.
      const binned = counts.reduce((a, b) => a + b, 0);
      // The measure names the axis; only the user's own title beats it. Reading
      // the MODEL's y title first left a density plot labelled "Count".
      const f = xyFrame(model, { ...view, yAxisTitle: view.yAxisTitle ?? yTitle }, {
        xValues: [edges[0], edges[edges.length - 1]],
        yValues: [0, hiY, curvePeak, overlayPeak],
        noun: 'Histogram',
        alt: `${plural(counts.length, 'interval')} over ${plural(binned, 'value')}, ` +
          `from ${fmtNum(edges[0])} to ${fmtNum(edges[edges.length - 1])}.` +
          (outside ? ` ${plural(outside, 'value')} outside the intervals.` : ''),
      });

      const colour = colorFor(view, '__bars__', 0);
      const gap = Math.min(0.5, Math.max(0, Number(view.barGap) || 0));
      const y0 = f.yScale(0);
      counts.forEach((c, i) => {
        const x0 = f.xScale(edges[i]);
        const x1 = f.xScale(edges[i + 1]);
        const inset = ((x1 - x0) * gap) / 2;
        const y = f.yScale(heights[i]);
        const w = Math.max(0.5, x1 - x0 - inset * 2);
        if (heights[i] > 0) {
          f.out.push(
            `<rect x="${r(x0 + inset)}" y="${r(y)}" width="${r(w)}" height="${r(y0 - y)}" ` +
              `fill="${colour}" stroke="#fff" stroke-width="0.5"/>`,
          );
        }
        if (view.valueLabels && c > 0) {
          f.out.push(text((x0 + x1) / 2, y - 4, fmtNum(heights[i]), {
            size: view.valueLabelSize || 11, anchor: 'middle', fill: '#333',
            weight: view.valueLabelBold ? 600 : undefined, italic: !!view.valueLabelItalic,
          }));
        }
      });

      // Boundary ticks. Always drawn when asked; labelled only while they fit, so a
      // 40-bin histogram gets marks rather than a band of overlapping numbers.
      if (view.edgeTicks) {
        // Label only boundaries the axis has not already numbered, on their own row.
        // Repeating them produced two rows of interleaved numbers that read as noise
        // and hid the ones that were actually new.
        const axisTicks = niceTicks(f.xLo, f.xHi, 7);
        const tol = (f.xHi - f.xLo) * 1e-6;
        const onTick = (e) => axisTicks.some((t) => Math.abs(t - e) <= tol);
        const label = edges.length <= 15;
        for (const e of edges) {
          const x = f.xScale(e);
          f.out.push(`<line x1="${r(x)}" y1="${r(f.box.y0)}" x2="${r(x)}" y2="${r(f.box.y0 + 4)}" stroke="#8a6d3b" stroke-width="1"/>`);
          if (label && !onTick(e)) {
            f.out.push(text(x, f.box.y0 + 31, fmtNum(e), { size: 10, anchor: 'middle', fill: '#8a6d3b' }));
          }
        }
      }

      if (curveOk) {
        // Drawn only where the scaling above is defined — with unequal intervals
        // there is no single width to scale by, so the control is replaced by a note
        // saying so rather than drawing a curve that matches nothing on screen.
        const k = curveK;
        const pts = [];
        const steps = 120;
        for (let i = 0; i <= steps; i++) {
          const x = f.xLo + ((f.xHi - f.xLo) * i) / steps;
          const d = Math.exp(-((x - mean) ** 2) / (2 * sd * sd)) / (sd * Math.sqrt(2 * Math.PI));
          pts.push(`${r(f.xScale(x))},${r(f.yScale(k * d))}`);
        }
        f.out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="#c0392b" stroke-width="2"/>`);
      }

      if (overlayOk) {
        // Clipped to the frame rather than to the data's range: a curve may be defined
        // past the last bin (a detection function runs to the truncation width even when
        // no animal was seen that far out), and that tail is information.
        const pts = overlay.pts
          .filter(([x]) => x >= f.xLo && x <= f.xHi)
          .map(([x, y]) => `${r(f.xScale(x))},${r(f.yScale(curveK * y))}`);
        if (pts.length >= 2) {
          f.out.push(
            `<polyline points="${pts.join(' ')}" fill="none" `
            + `stroke="${overlay.color || '#2980b9'}" stroke-width="2"/>`,
          );
          if (overlay.label) {
            f.out.push(text(f.box.x1, f.box.y0 + 12, overlay.label, {
              size: 11, anchor: 'end', fill: overlay.color || '#2980b9',
            }));
          }
        }
      }

      const notes = [];
      if (overlay && !overlayOk) {
        // Same limit as the normal curve's, and said for the same reason: with unequal
        // intervals there is no single width to convert a density by, so the curve would
        // match nothing on screen.
        notes.push(`${overlay.label || 'The fitted curve'} needs equal intervals (or Density)`);
      }
      if (view.normalCurve && !curveOk) {
        notes.push(sd > 0
          ? 'Normal curve needs equal intervals (or Density)'
          : 'Normal curve needs some spread in the data');
      }
      if (outside) notes.push(`${plural(outside, 'value')} outside the cut points`);
      if (view.binMode === 'custom' && !custom) notes.push('Give at least two cut points');
      if (notes.length) {
        f.out.push(text(f.box.x1, f.box.y1 - 4, notes.join(' · '), {
          size: 11, anchor: 'end', fill: '#8a6d3b',
        }));
      }
      if (view.showStats) {
        const lines = [`Mean = ${fmtNum(mean)}`, `SD = ${fmtNum(sd)}`, `N = ${n}`];
        lines.forEach((s, i) => {
          f.out.push(text(f.box.x1 - 4, f.box.y1 + 14 + i * 14, s, { size: 11, anchor: 'end', fill: '#444' }));
        });
      }
      return f.close();
    },
  });

  /**
   * The order the options panel's sections appear in, for every kind.
   *
   * Enforced here rather than left to each kind's `controls()` for the reason the
   * inventory turned up: twelve kinds hand-ordering the same handful of sections
   * produced Chart > Labels > Style on one, Bins > Chart on another, and
   * Chart > Style > Chart > Style on two more, because a control's group is
   * decided where the control is written and nobody was reading the other eleven
   * files. Sorting centrally means a reader learns the layout once, and a kind
   * added tomorrow gets it without being told.
   *
   * The shape is: what is DRAWN, then anything specific to this kind of chart,
   * then how it LOOKS, what it is LABELLED with, and what it is TITLED. An
   * unrecognised group sorts with the kind-specific ones — a kind that invents a
   * section means it by it, so it belongs beside Bins and Phases rather than
   * after the shared furniture.
   */
  const GROUP_ORDER = {
    Chart: 0, Bins: 1, Phases: 2, Panels: 3, Style: 5, Labels: 6, Legend: 7,
    // "Titles & axes" was one 16-row section until 2026-10-13. Splitting it meant
    // listing all THREE here: an unknown group falls to rank 4 by design (a
    // kind-invented section belongs beside Bins and Phases), so leaving them out
    // silently moved the title and axis sections into the middle of every panel.
    'Chart title': 8, 'X axis': 9, 'Y axis': 10,
  };
  const groupRank = (g) => (g in GROUP_ORDER ? GROUP_ORDER[g] : 4);

  /** Controls in canonical section order. Stable, so each section's own order —
   * which IS the kind's business — is untouched. */
  function inGroupOrder(controls) {
    return controls
      .map((c, i) => [c, i])
      .sort((a, b) => groupRank(a[0].group) - groupRank(b[0].group) || a[1] - b[1])
      .map(([c]) => c);
  }

  // Adapt each definition to the two-verb wire contract. `describe` is the same
  // computation core used to do in `chartSpecOf`; it lives here now because the kind,
  // not the host, is what knows its own controls and colour items.
  const out = {};
  for (const [name, kd] of Object.entries(kinds)) {
    out[name] = {
      describe: (model) => ({
        altNoun: kd.altNoun || 'Chart',
        colorLabel: (typeof kd.colorLabel === 'function' ? kd.colorLabel(model) : kd.colorLabel) || 'Series',
        reorderCategories: !!kd.reorderCategories,
        colorItems: kd.colorItems ? kd.colorItems(model) : [],
        // Shared builders return null when a control does not apply to this model, so
        // a kind can list them flat.
        controls: inGroupOrder((kd.controls ? kd.controls(model) : []).filter(Boolean)),
        baseView: kd.baseView ? kd.baseView(model) : {},
      }),
      render: (model, view) => kd.render(model, view),
    };
  }
  return out;
}
