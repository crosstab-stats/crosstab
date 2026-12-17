/**
 * @file results-pane.js
 * Renders analysis output into the results area.
 *
 * Output philosophy (see project README): results should read like SPSS output
 * — labelled tables, clean layout, significance stars — not like an R console
 * dump. Plugins therefore hand this renderer *structured, already-formatted*
 * fragments (an HTML table, an SVG plot, a Markdown note) rather than raw text,
 * and the pane is responsible only for placing and styling them.
 *
 * ## Open question (resolved here, with rationale): shadow DOM
 * The pane mounts its content inside an **open shadow root**. Reasons:
 *   - Plugin- and analysis-authored table HTML cannot leak styles into the app
 *     chrome, and the app's CSS reset cannot clobber carefully formatted tables.
 *   - We can ship one canonical "SPSS-ish" stylesheet that every analysis table
 *     inherits for free, giving visual consistency across third-party plugins.
 * The root is *open* (not closed) so tests and power users can still inspect it.
 *
 * ## Trust note
 * Every plugin — built-in or third-party — runs sandboxed and is untrusted, so
 * the HTML/SVG fragments that arrive here over postMessage are sanitised through
 * {@link sanitizeHtml} before insertion. The sanitiser is a conservative
 * allowlist, not a full audited defence; see sanitize-html.js. (Markdown passed
 * to {@link ResultsPane#appendText} is HTML-escaped during rendering, so it is
 * safe without a second pass.)
 */

import { sanitizeHtml } from './sanitize-html.js';
import { downloadFile } from './export-service.js';
import { describeChart, renderChartAsync, viewFromSpec, getChartKind } from './chart-renderer.js';
// Registers the core `baked` kind on import — the one every R-drawn figure uses.
import { bakedModel } from './charts/baked.js';
import { CoreEvents } from './event-bus.js';
import { buildChartControls } from './chart-controls.js';
import { escapeHtml } from './text.js';
import { chartTarget, chartOrdinal, viewPatch } from './chart-view-log.js';

/** Canonical stylesheet applied inside the shadow root. Kept inline so the pane
 * is self-contained and has no external CSS dependency. */
const RESULTS_STYLES = `
  :host { display: block; }
  .results-root {
    font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    color: #1a1a1a;
    padding: 16px;
    -webkit-text-size-adjust: 100%; /* keep table text stable on iPad Safari */
  }
  .results-section { margin: 0 0 28px; }
  .results-section__title {
    font-size: 15px; font-weight: 700; letter-spacing: .02em;
    text-transform: uppercase; color: #333;
    border-bottom: 2px solid #333; padding-bottom: 4px; margin: 0 0 12px;
  }
  /* Always-on attribution: which plugin produced this, and its host-tracked
     origin. The plugin can't forge the origin, so output is always traceable. */
  .results-section__attr {
    font-size: 11px; color: #727272; margin: -8px 0 12px; letter-spacing: .01em;
  }
  .results-block { margin: 0 0 16px; overflow-x: auto; }
  /* SPSS-like pivot tables */
  table { border-collapse: collapse; font-size: 13px; min-width: 240px; }
  caption {
    caption-side: top; text-align: left; font-weight: 600;
    padding: 0 0 6px; color: #222;
  }
  th, td { padding: 6px 12px; text-align: right; white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; }
  thead th { border-bottom: 1px solid #333; }
  tbody tr:last-child td { border-bottom: 1px solid #333; }
  tbody th { font-weight: 600; }
  .results-note { color: #555; }
  .results-note h1, .results-note h2, .results-note h3 { margin: .4em 0; }
  .results-note code {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    background: #f4f4f4; padding: 1px 4px; border-radius: 3px;
  }
  .results-error {
    border-left: 3px solid #c0392b; background: #fdf3f2;
    padding: 8px 12px; color: #7a201a; white-space: pre-wrap;
    font-family: ui-monospace, Menlo, monospace; font-size: 12px;
  }
  /* An unmet condition the user can actually DO something about — amber, not red,
     because nothing is broken; something is merely missing. */
  .results-blocked {
    border-left: 3px solid #d68910; background: #fdf8ef;
    padding: 10px 12px; color: #6b4b09; font-size: 13px;
  }
  .results-blocked__msg { margin: 0 0 8px; white-space: pre-wrap; }
  .results-blocked__btn {
    font: inherit; font-size: 12px; padding: 4px 10px;
    background: #fff; border: 1px solid #b9770e; color: #8a5a0b;
    border-radius: 6px; cursor: pointer;
  }
  .results-blocked__btn:hover { background: #fdf1dd; }
  .results-blocked__btn[disabled] { opacity: .6; cursor: default; }
  svg { width: 100%; max-width: 720px; height: auto; display: block; }
  /* A plot lives in a user-resizable box (drag the lower-right grip). Default ~
     svglite's 7×4.5in (672×432px) so the first render is pixel-true; min() keeps
     it responsive on narrow screens, and there's NO max-width so a drag can grow
     it poster-size (the pane scrolls if it exceeds the viewport). The SVG fills
     the box but keeps its aspect (preserveAspectRatio), so dragging just scales/
     letterboxes — crisp (vector) but the *ratio* doesn't change until you click
     "Redraw at this size", which re-runs the recipe at the box's dimensions. */
  .results-plot {
    position: relative;
    resize: both; overflow: hidden; box-sizing: border-box;
    width: min(100%, 672px); height: 432px;
    border: 1px solid #e3e7eb; border-radius: 6px; padding: 4px;
  }
  .results-plot__svg { width: 100%; height: 100%; }
  .results-plot__svg svg { width: 100%; height: 100%; max-width: none; }
  .results-plot__redraw {
    position: absolute; right: 18px; bottom: 4px;
    font: inherit; font-size: 12px; padding: 3px 9px;
    background: #fff; border: 1px solid var(--accent, #2572a5);
    color: var(--accent, #2572a5); border-radius: 6px; cursor: pointer;
    opacity: 0; transition: opacity .12s;
  }
  .results-plot:hover .results-plot__redraw, .results-plot__redraw:focus { opacity: .95; }
  /* "save this plot" controls, mirror of the redraw button on the lower-left */
  .results-plot__save {
    position: absolute; left: 8px; bottom: 4px; display: flex; gap: 4px;
    opacity: 0; transition: opacity .12s;
  }
  .results-plot:hover .results-plot__save, .results-plot__save:focus-within { opacity: .95; }
  .results-plot__savebtn {
    font: inherit; font-size: 12px; padding: 3px 9px;
    background: #fff; border: 1px solid var(--accent, #2572a5);
    color: var(--accent, #2572a5); border-radius: 6px; cursor: pointer;
  }
  /* Per-block export row for TEXTUAL output (tables): the counterpart to a chart's
     SVG/PNG buttons. Always visible (not hover-only) so it works on touch/iPad, but
     quiet — small buttons under the table. */
  .results-export { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
  /* Layer-1 universal frame: a host-owned editable title above, caption below, any
     chart body (svglite plot OR model chart). Title/caption are host text, never
     baked into the SVG, so they're renameable + persisted. */
  .results-plot-wrap { max-width: 672px; }
  .results-empty { color: #727272; font-style: italic; }
  /* Data-driven charts (appendChart): a responsive SVG with an options panel and
     save buttons below it (auto height, so the controls aren't clipped like the
     fixed-box .results-plot). */
  /* The chart's bordered box IS the resizable element (drag the lower-right grip),
     so resizing grows the box itself instead of overflowing a fixed outer frame.
     The wrapper is borderless and just stacks the box + controls + save beneath it.
     A fixed default height (not aspect-ratio, which older iPad Safari lacks) keeps
     the chart visible everywhere; the viewBox keeps it undistorted as it scales;
     max-width:100% stops a drag from spilling past the pane (no scrollbar). */
  .results-chart { position: relative; box-sizing: border-box; }
  /* The frame's SHAPE comes from the chart's viewBox (the canvas, in chart units) and
     its drawn WIDTH from view.frameW, both set by the grip in the options overlay
     (chart-drag.js). One direction of travel: canvas to frame.
     No max-width, deliberately. A canvas drawn wider than the pane overflows and the
     block scrolls — which is the point, because capping it meant a bigger canvas could
     only be paid for by shrinking everything on it, and on a phone there is no more
     screen to find. It carried a native CSS resizer until an iPhone proved that corner
     is not touch-draggable. */
  .results-chart .results-plot__svg {
    width: min(100%, 672px); height: auto; aspect-ratio: 720 / 460;
    overflow: hidden; box-sizing: border-box;
    border: 1px solid #e3e7eb; border-radius: 6px; background: #fff;
  }
  .results-chart .results-plot__svg svg { width: 100%; height: 100%; display: block; max-width: none; }
  .results-chart .results-plot__save { position: static; opacity: 1; margin-top: 6px; }
  /* The drag overlay (chart-drag.js). A SIBLING of the figure, not a child: the pane
     re-renders by assigning holder.innerHTML, which would destroy anything parented
     inside. Inert except for the handles, so the figure's own resize grip stays
     reachable underneath. */
  /* overflow:hidden because a layer may now be dragged clean off the canvas and its
     outline goes with it — an absolutely-positioned handle thousands of pixels out
     would otherwise give the pane a scrollable region reaching out to meet it. Clipped
     here, a layer that is half off is still half grabbable, and one that is fully off is
     recovered with its Reset button. */
  .ct-drag { position: absolute; pointer-events: none; z-index: 5; overflow: hidden; }
  /* The outline IS the target — grab anywhere inside it. Transparent rather than
     tinted so the figure underneath is still the thing being judged while it moves. */
  .ct-drag__handle {
    position: absolute; pointer-events: auto; box-sizing: border-box;
    background: transparent; border: 1.5px dashed var(--accent, #2572a5);
    border-radius: 3px; padding: 0; cursor: grab;
    /* Without this a touch-drag scrolls the pane instead of moving the layer. */
    touch-action: none;
  }
  /* The HIT area is bigger than the outline. Measured live: a default-size title's layer
     is 13px tall and a legend's 30px, so the outline alone would be a 13px drag target —
     under WCAG 2.5.8's 24px and far under the 44px this app settled on for touch when it
     grew a small-screen mode. The pseudo-element adds 16px all round without moving the
     dotted line, so what you see is still the layer's true extent and what you can grab
     is a thumb-sized area. Overlaps resolve by the handles' z-index, which is the layer
     order: title over legend over chart. */
  .ct-drag__handle::after { content: ''; position: absolute; inset: -16px; }
  .ct-drag__handle:hover { background: rgba(37, 114, 165, 0.06); }
  .ct-drag__handle:focus-visible { outline: 2px solid var(--accent, #2572a5); outline-offset: 2px; }
  .ct-drag__handle.is-dragging { cursor: grabbing; background: rgba(37, 114, 165, 0.1); }
  /* Names the layer you have hold of — but only on hover or focus. Shown always, it
     covered the thing being positioned: a default title's outline is 13px tall and the
     legend's 30px, so the tag was wider and taller than its own layer and hid the text
     whose placement you were trying to judge. The button already carries the accessible
     name, so nothing is lost by keeping it out of the way until asked for. */
  .ct-drag__tag {
    position: absolute; top: -1px; left: -1px; padding: 1px 5px;
    font: 11px/1.4 inherit; letter-spacing: .02em;
    background: var(--accent, #2572a5); color: #fff; border-radius: 2px 0 3px 0;
    pointer-events: none; white-space: nowrap;
    opacity: 0; transition: opacity .1s;
  }
  /* The canvas's resize grip. The frame's own CSS resizer corner is still there for
     a mouse, but the native CSS resizer is NOT touch-draggable on iOS — confirmed on a
     real iPhone — so on a phone the canvas could not be sized at all. This one is a
     real button using the same pointer-events path as the layer handles, which is why
     it works under a finger. sync() puts its bottom-right ON the figure's, so the whole
     44px target is inside the figure: centred on the corner, the outer half fell outside
     the result block's scroll clipping and the glyph simply vanished. Keep this 44 and
     GRIP_PX in chart-drag.js agreeing. */
  .ct-drag__grip {
    position: absolute;
    width: 44px; height: 44px; padding: 0; pointer-events: auto;
    border: 0; background: transparent; cursor: nwse-resize;
    touch-action: none; z-index: 20;
  }
  /* 44px of target, a small visible corner. The L of the corner is drawn rather than
     filled so it does not sit on top of the figure it belongs to. */
  .ct-drag__grip::before {
    content: ''; position: absolute; right: 9px; bottom: 9px; width: 13px; height: 13px;
    border-right: 2.5px solid var(--accent, #2572a5);
    border-bottom: 2.5px solid var(--accent, #2572a5);
    border-bottom-right-radius: 3px;
  }
  .ct-drag__grip:hover::before, .ct-drag__grip.is-dragging::before { right: 7px; bottom: 7px; width: 17px; height: 17px; }
  .ct-drag__grip:focus-visible { outline: 2px solid var(--accent, #2572a5); outline-offset: -6px; border-radius: 6px; }
  .ct-drag__handle:hover .ct-drag__tag,
  .ct-drag__handle:focus-visible .ct-drag__tag,
  .ct-drag__handle.is-dragging .ct-drag__tag { opacity: 1; }
  /* A static chart is a real result, not an error — so this reads as a quiet note, not
     a warning. #646e77 on #fff measures 5.20:1, past WCAG 1.4.3's 4.5:1 at this size.
     The left rule is decorative (1.56:1, same as the chart gridlines): it groups the
     note with the figure, and carries no meaning that the text does not already say. */
  .results-chart__static-note {
    margin: 6px 0 0; padding: 4px 0 4px 9px; border-left: 3px solid #c8d0d9;
    font-size: 12px; line-height: 1.45; color: #646e77; max-width: 672px;
  }
  .results-chart__opts-toggle {
    font: inherit; font-size: 12px; padding: 3px 9px; margin-top: 6px;
    background: #f5f7f9; border: 1px solid #d8dee4; color: #333; border-radius: 6px; cursor: pointer;
  }
  .results-chart__opts-toggle.is-open { background: #eef5fb; border-color: var(--accent,#2572a5); color: var(--accent,#2572a5); }
  .results-chart__opts {
    margin-top: 8px; padding: 10px; border: 1px solid #e3e7eb; border-radius: 6px;
    background: #fafbfc; display: flex; flex-direction: column; gap: 8px; max-width: 380px;
  }
  /* An author display rule beats the UA [hidden]{display:none}; restore it so the
     toggle actually shows/hides the panel (it defaults hidden). */
  .results-chart__opts[hidden] { display: none; }
  .results-chart__row { display: flex; align-items: center; gap: 8px; font-size: 13px; }
  /* A "note" descriptor: a statement in the panel where a control would be, explaining
     why the control is absent. Indented to the control column so it reads as part of
     the group rather than as a heading. #646e77 on #fff is 5.20:1.
     (No backticks in this comment — the whole stylesheet is a JS template literal.) */
  .results-chart__note { margin: 2px 0 2px 2px; font-size: 12px; line-height: 1.4; color: #646e77; }
  /* A chart nothing can draw. Amber like .results-blocked, not red: the analysis ran,
     something is merely missing and the user can switch it on. */
  .results-chart--pending {
    border-left: 3px solid #d68910; background: #fdf8ef;
    padding: 10px 12px; max-width: 672px; box-sizing: border-box;
  }
  .results-chart--pending .results-blocked__msg { margin: 0; color: #6b4b09; font-size: 13px; }
  .results-chart__row--check { gap: 6px; cursor: pointer; }
  .results-chart__rowlabel { color: #555; min-width: 72px; }
  .results-chart__select { font: inherit; font-size: 13px; padding: 4px 6px; border: 1px solid #d8dee4; border-radius: 5px; background: #fff; flex: 1; }
  .results-chart__num { font: inherit; font-size: 13px; padding: 4px 6px; border: 1px solid #d8dee4; border-radius: 5px; background: #fff; width: 90px; }
  .results-chart__text { font: inherit; font-size: 13px; padding: 4px 6px; border: 1px solid #d8dee4; border-radius: 5px; background: #fff; flex: 1; min-width: 0; }
  .results-chart__seriesheader { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #646e77; margin-top: 4px; }
  /* Collapsible control sections. Only the first is open — see chart-controls.js on
     why a flat list stopped being viable. */
  .results-chart__group { border: 1px solid #e6eaee; border-radius: 6px; background: #fff; }
  .results-chart__group[open] { padding-bottom: 8px; }
  .results-chart__group > *:not(summary) { margin: 6px 10px 0; }
  .results-chart__grouphead {
    font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #58616a;
    padding: 7px 10px; cursor: pointer; user-select: none; list-style: none; font-weight: 600;
  }
  .results-chart__grouphead::-webkit-details-marker { display: none; }
  .results-chart__grouphead::before { content: '▸ '; color: #98a2ac; }
  .results-chart__group[open] > .results-chart__grouphead::before { content: '▾ '; }
  .results-chart__grouphead:hover { color: #1b7fc4; }
  .results-chart__series { display: flex; flex-direction: column; gap: 4px; }
  .results-chart__srow { display: flex; align-items: center; gap: 6px; }
  .results-chart__swatch { width: 28px; height: 22px; padding: 0; border: 1px solid #d8dee4; border-radius: 4px; background: none; cursor: pointer; flex: 0 0 auto; }
  .results-chart__sname { flex: 1; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  /* The legend entry's own wording. An INPUT rather than a label, because a 60-character
     value label is what the data handed the user, not something they chose — so this is
     the escape hatch no sizing control can be. The placeholder carries the original, so
     emptying the box reverts to it. 16px on purpose: iOS Safari zooms the whole page when
     a focused control is smaller, which is how the plugin filter box earned its own fix. */
  .results-chart__srename {
    flex: 1; min-width: 0; font: inherit; font-size: 16px; padding: 3px 6px;
    border: 1px solid var(--line, #d8dee4); border-radius: 4px; background: #fff;
  }
  .results-chart__srename::placeholder { color: #8a949e; font-style: italic; }
  .results-chart__ord {
    font: inherit; font-size: 12px; width: 24px; height: 22px; line-height: 1; flex: 0 0 auto;
    background: #fff; border: 1px solid #d8dee4; border-radius: 4px; cursor: pointer; color: #555;
  }
  .results-chart__ord:disabled { opacity: .35; cursor: default; }
  .results-chart__reset {
    align-self: flex-start; font: inherit; font-size: 12px; padding: 3px 8px;
    background: #fff; border: 1px solid #d8dee4; border-radius: 5px; cursor: pointer; color: #555;
  }
`;

/**
 * Owns the results DOM and exposes the append-style API plugins call through
 * `app.results`.
 */
export class ResultsPane {
  /** @type {ShadowRoot} */
  #root;

  /** Container element inside the shadow root that holds all blocks. */
  #content;

  /** The section blocks append into, or null to append at top level. */
  #currentSection = null;

  /** A host-set section to create **lazily** on the first append of an analysis
   * run (so a cancelled run leaves no empty heading). `{title, attribution}`. */
  #pendingSection = null;

  /** The element to scroll into view when Output is (re)focused after new output —
   * the section heading of the latest analysis, or the latest top-level block. So a
   * newly run analysis snaps the user to the *start* of its output. Cleared on
   * {@link ResultsPane#clear}; not set by a restore (no auto-scroll on rehydrate). */
  #lastAnchor = null;

  /** Plot handle → its SVG holder element, for {@link ResultsPane#updatePlot}. */
  #plots = new Map();


  /** Host hook called once a run's id is known: `(sectionEl, runId) => void` (#152).
   * The pane stays ignorant of memos — it just says "this DOM section is that run". */
  #decorateRun = null;

  /** Next plot handle id. */
  #nextPlotId = 1;

  /** Optional event bus, so appendError can ask the workspace to surface Output. */
  #bus = null;

  /** @type {((plugin: string, fn: string, args: any[]) => Promise<string>)|null} */
  #redrawBaked = null;
  #recordChartView = null;

  /**
   * The **result model**: an ordered, structured record of everything appended to
   * the pane, parallel to the DOM. This is the single source the export plugins
   * read (via {@link ResultsPane#getModel}) so output export honours the
   * "everything is a plugin" model rather than scraping the host's shadow DOM.
   * Item kinds: `{kind:'section', title, attribution?, ts?}` (ts = epoch ms run time),
   * `{kind:'text', html}` (rendered),
   * `{kind:'table', html}` (sanitised), `{kind:'plot', svg, id}`,
   * `{kind:'error', message}`.
   * @type {Array<object>}
   */
  #model = [];

  /**
   * Output blocks taken down by the History cursor, by runId — NOT deleted.
   *
   * `removeRun` is a deletion and must stay one. This is the reversible counterpart: the
   * blocks come back exactly as they were when the cursor moves back down past the
   * analysis that made them. They are still valid, because the data state they describe
   * is the one being returned to.
   *
   * Lost on reload, deliberately: a withdrawn analysis is an undone op, and a project
   * that comes back with the cursor at the bottom has nothing withdrawn to restore. The
   * caller falls back to re-running, which is why {@link ResultsPane#restoreRun} reports
   * whether it had anything.
   */
  #withdrawn = new Map();

  /** Host-tracked attribution of the plugin whose `results.*` call is currently
   * being dispatched (set by the broker around each call; see {@link ResultsPane#setActiveAttribution}).
   * While set, an append made with no open section is placed in a fallback
   * attributed section rather than landing unattributed — so a plugin can never
   * produce an unattributed block, even if it skips `beginAnalysis` or escapes its
   * host-opened bracket with `endAnalysis` (#106). Null for host-originated output
   * (imports, transforms, R notices), which legitimately stays top-level. */
  #activeAttribution = null;

  /**
   * @param {HTMLElement} host - The element to attach the shadow root to.
   * @param {{bus?: import('./event-bus.js').EventBus}} [opts]
   */
  constructor(host, { bus, redrawBaked = null, recordChartView = null } = {}) {
    this.#bus = bus ?? null;
    /**
     * Record one chart's hand-made adjustments as an op (see chart-view-log.js).
     *
     * Injected, like `redrawBaked`: this pane knows nothing about the project log and
     * should not start to. Absent — a test, or a host that has not wired it — the pane
     * behaves exactly as before, so the edit still lives in the view and still saves
     * with the project.
     */
    this.#recordChartView = recordChartView;
    // How to ask a plugin for a NEW figure when one of its declared parameters changes
    // (#203). Injected rather than reached for: this pane knows nothing about the plugin
    // loader and should not start to — it is handed a function that takes
    // (plugin, fn, args) and resolves to an SVG string.
    this.#redrawBaked = redrawBaked;
    this.#root = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = RESULTS_STYLES;
    this.#root.append(style);

    this.#content = document.createElement('div');
    this.#content.className = 'results-root';
    this.#root.append(this.#content);

    this.#renderEmptyState();

    // A chart's kind can arrive or depart while its figure is on screen — the plugin
    // supplying it was activated, or switched off. Rebuild the affected blocks in place
    // rather than making the user reload: a chart that has just become editable should
    // simply become editable.
    this.#bus?.on?.(CoreEvents.CHART_KINDS_CHANGED, () => this.#refreshCharts());
  }

  /**
   * Re-evaluate every chart block against the CURRENT registry.
   *
   * Rebuilds only the ones whose liveness actually changed — a static chart whose kind
   * has appeared, or a live one whose kind has gone. Everything else is left alone, so
   * a plugin activating does not throw away view state or scroll position across a pane
   * full of unrelated figures.
   *
   * This is the other half of the restore story. `restoreModel` runs before any plugin
   * is applied (core/project-sync.js:1014 vs :1020) and therefore paints saved SVG;
   * this is what promotes those blocks once their provider shows up.
   */
  #refreshCharts() {
    for (const item of this.#model) {
      if (item.kind !== 'chart') continue;
      // By DOM stamp, not via #plots: a pending block has no holder registered there,
      // and those are exactly the blocks that most need upgrading.
      const block = item.id
        ? this.#content.querySelector(`.results-chart[data-chart-id="${item.id}"]`)
        : null;
      if (!block) continue;
      const was = block.dataset.chartMode || 'live';
      const now = chartBlockMode(item, getChartKind);
      if (was === now) continue;
      // Drop the cached spec either way. Going live, it must be fetched from whoever
      // now owns the kind; going static, it describes a kind that no longer exists and
      // would be wrong if that plugin came back a different version.
      item.spec = undefined;
      this.#plots.delete(item.id);
      block.replaceWith(this.#buildChartBlock(item));
    }
  }

  /**
   * Start a new titled section. Subsequent appends are nested under it until the
   * next `beginSection` or {@link ResultsPane#clear}. This mirrors SPSS's
   * grouping of an analysis's tables under one heading.
   *
   * @param {string} title - Section heading, e.g. "Frequencies".
   */
  beginSection(title) {
    this.#clearEmptyState();
    this.#pendingSection = null;
    this.#currentSection = this.#createSection({ title: String(title ?? ''), attribution: null });
  }

  /**
   * Host-facing: open an analysis's output section **lazily**. The host calls this
   * before invoking a plugin's `run` (the plugin no longer titles its own output —
   * see the declarative plugin API). The section's heading is the menu label the
   * user clicked, and `attribution` (plugin name + host-tracked origin) is stamped
   * under it so output is always traceable and a plugin can't mislabel it. Nothing
   * is created until the first append, so a cancelled/empty run shows no heading.
   *
   * @param {string} title - The clicked menu item's label (host-owned).
   * @param {string} [attribution] - e.g. "Descriptive Statistics · built-in".
   */
  beginAnalysis(title, attribution) {
    this.#clearEmptyState();
    this.#currentSection = null;
    this.#pendingSection = { title: String(title ?? ''), attribution: attribution || null };
  }

  /** Host-facing: close the current analysis section so later output starts fresh. */
  endAnalysis() {
    this.#currentSection = null;
    this.#pendingSection = null;
  }

  /**
   * Broker-facing (NOT plugin-reachable — it is deliberately absent from the
   * broker's RPC allowlist): set the host-tracked attribution of the plugin whose
   * `results.*` call is being dispatched, then clear it (null) afterwards. This is
   * what lets {@link ResultsPane#place} stamp a fallback attributed section for any
   * append a plugin makes outside an explicit analysis bracket — closing the
   * unattributed/forgeable output path (#106). Host output (no broker in the call
   * path) never sets this, so it stays top-level.
   *
   * @param {string|null} attribution - e.g. "Word Cloud · from example.com".
   */
  setActiveAttribution(attribution) {
    this.#activeAttribution = attribution || null;
  }

  /** Build a section element (heading + optional attribution + run timestamp), record
   * it in the model, and append it to the content. `ts` (epoch ms) is when this
   * section was produced; defaults to now for a live run, or carries the saved value
   * on restore so reopened output shows when each result was *originally* run (#124,
   * fresh-vs-stale). The attribution and timestamp share one meta line under the
   * heading; the model keeps them as separate fields. */
  #createSection({ title, attribution, ts }) {
    const stamp = Number.isFinite(ts) ? ts : Date.now();
    const section = document.createElement('section');
    section.className = 'results-section';

    const heading = document.createElement('h2');
    heading.className = 'results-section__title';
    heading.textContent = title;
    section.append(heading);

    const meta = [attribution, formatRunTime(stamp)].filter(Boolean).join('  ·  ');
    if (meta) {
      const el = document.createElement('div');
      el.className = 'results-section__attr';
      el.textContent = meta;
      el.title = new Date(stamp).toString(); // full date/time on hover
      section.append(el);
    }

    this.#content.append(section);
    this.#model.push({ kind: 'section', title, attribution: attribution || undefined, ts: stamp });
    this.#lastAnchor = section; // scroll target: the start of this analysis's output
    return section;
  }

  /**
   * Append a table from **structured data**, rendered host-side — so a plugin
   * ships no markup (the big injection surface is gone; only plots remain SVG).
   *
   * `data` is either a WebR data.frame result (`{names, values}` — hand the result
   * of `app.webr.run` straight in) or an explicit spec
   * `{caption?, columns, rows, rowHeaders?}` where a cell is a `string|number` or
   * a `string[]` (rendered stacked, e.g. correlation's r/p/N). Cells are inserted
   * as text nodes, never parsed as HTML — so a plugin ships no markup here.
   *
   * `opts.model` is OPTIONAL PROVENANCE for a coefficient table: the estimates behind
   * the formatted cells, so several of them can later be put in columns beside each
   * other (see `core/model-table.js`). Declared rather than parsed, because recovering
   * numbers from rendered strings is guesswork — "0.52***" and "< .001" are display
   * decisions, and a comparison built by un-formatting them would be a comparison of
   * this release's formatting. Nothing reads it unless the user asks for a comparison,
   * and a table without it renders exactly as before.
   *
   * @param {object} data
   * @param {{caption?: string, rowHeaders?: boolean,
   *   model?: {label: string, dv?: string, terms: string[], est: number[], se?: number[],
   *            p?: number[], n?: number, stats?: Array<{label: string, value: string|number}>}
   * }} [opts]
   */
  appendTable(data, opts = {}) {
    const block = this.#makeBlock();
    const spec = normalizeTableData(data, opts);
    const tableEl = renderTableEl(spec);
    block.append(tableEl);
    // Per-table export (CSV + copy-for-spreadsheet) — the textual counterpart to a
    // chart's SVG/PNG buttons. Appended as a sibling of the table, so `tableEl.outerHTML`
    // (what the report exporters read) stays just the table.
    block.append(tableExportRow(spec));
    this.#place(block);
    // Store the spec (for structured exporters) plus the host-rendered HTML (the
    // output exporters read `.html` to reproduce the table).
    const entry = { kind: 'table', table: spec, html: tableEl.outerHTML };
    if (opts.model && Array.isArray(opts.model.terms) && opts.model.terms.length) {
      entry.model = opts.model;
    }
    this.#model.push(entry);
    this.#bus?.emit?.('output:written');
  }

  /**
   * Append a figure R drew, supplied as an SVG string. SVG (rather than a raster image)
   * is preferred so figures stay crisp on high-DPI displays and scale to width.
   *
   * It builds a CHART of the core `baked` kind, not a block of its own — see the body
   * and `core/charts/baked.js`.
   *
   * @param {string} svgString - An `<svg>…</svg>` fragment; sanitised before
   *   insertion (the sanitiser allows a conservative SVG drawing subset).
   * @param {object} [opts]
   * @param {string} [opts.title]   drawn as the figure's title layer, editable in the panel.
   * @param {string} [opts.caption] likewise, under the figure.
   * @param {Array<{key: string, label: string, color: string}>} [opts.legend] entries for
   *   a host-drawn legend layer. The colours must be the ones R actually drew with: the
   *   reader can reword an entry but not repaint it, so a wrong colour here is a key that
   *   lies about the picture beside it.
   * @returns {Promise<number>} a chart handle. **Async**, where this used to return a
   *   number directly — `appendChart` asks the kind to describe itself.
   */
  appendPlot(svgString, opts = {}) {
    // A figure R drew is now a CHART whose plot layer holds a foreign SVG, rather than
    // a second kind of block with its own title mechanism (owner, 2026-10-16: *"the goal
    // is to standardize as much as possible how a user interacts with charts/plots/
    // graphs"*). So it gets the ⚙ panel, draggable layers, `plotSize`, persistence and
    // export from the same code a scatter plot uses — and its title and caption now
    // travel INSIDE the figure, so they survive an SVG/PNG export, which the old
    // host-rendered title never did.
    //
    // Async where it used to be synchronous: `appendChart` asks the kind to describe
    // itself. For `baked` — a core kind — that settles on the first microtask, and
    // every caller already awaits.
    return this.appendChart(bakedModel({
      svg: sanitizeHtml(svgString),
      title: typeof opts.title === 'string' ? opts.title : '',
      caption: typeof opts.caption === 'string' ? opts.caption : '',
      // Legend entries the plugin supplies as DATA, drawn by the host as a live layer
      // the reader can reword. Plain objects, so they cross the sandbox boundary.
      legend: Array.isArray(opts.legend) ? opts.legend : [],
      // A continuous colour SCALE instead of a category legend (#204) — the choropleth's
      // bar. Forwarded explicitly, like every other field: this function builds its own
      // options object for `bakedModel`, so a field added to the model and not added here
      // arrives as undefined. That happened twice in one day, with `redraw.args` and then
      // with this, and both times the symptom was a feature that tested green and did
      // nothing in the app.
      scale: opts.scale || null,
      // Parameters of the FIGURE, with the function that recomputes it (#203). Both are
      // plain data for the same reason the legend is: they cross a sandbox boundary, and
      // `redraw` names a function rather than being one.
      params: Array.isArray(opts.params) ? opts.params : [],
      redraw: opts.redraw && opts.redraw.fn
        ? { plugin: opts.redraw.plugin || '', fn: opts.redraw.fn, args: opts.redraw.args || {} }
        : null,
    }));
  }

  /**
   * Ask the plugin for a new figure with the current parameter values (#203).
   *
   * **Honest latency, because there is no hiding it.** An MDS ordination or a network
   * layout is seconds of compute in R. A select that silently takes four seconds reads as
   * a broken select, so the figure is dimmed and a busy note shown while it runs — the
   * same courtesy any other long operation here gets.
   *
   * **A failure leaves the old figure alone.** The previous SVG is still correct for the
   * previous parameters, and replacing a valid figure with an error message would destroy
   * the thing the reader was looking at in order to report that they cannot have a
   * different one. The control is put back to the value that actually produced what is on
   * screen, so the panel never claims a setting the figure does not reflect.
   */
  async #redrawFigure(item, rerender, holder = null) {
    const { plugin, fn } = item.model.redraw || {};
    if (!plugin || !fn || !this.#redrawBaked) return;
    // The plugin's own run context FIRST, then the live parameter values — so a
    // parameter can override a stale default but the plugin always receives the columns
    // and options it needs to rebuild the figure from nothing.
    const params = { ...(item.model.redraw?.args || {}) };
    for (const p of item.model.params || []) {
      params[p.id] = item.view?.[`param:${p.id}`] ?? p.default;
    }
    const before = { ...(item.view || {}) };
    if (holder) holder.setAttribute('data-busy', 'true');
    try {
      const svg = await this.#redrawBaked(plugin, fn, [params]);
      if (typeof svg === 'string' && /<svg[\s>]/i.test(svg)) {
        item.model.svg = sanitizeHtml(svg);
        rerender();
        this.#bus?.emit?.('output:edited');
      } else {
        throw new Error('the plugin returned no figure');
      }
    } catch (err) {
      console.warn('[results] figure redraw failed', err);
      // Put the control back, so the panel and the picture agree.
      if (item.view) for (const k of Object.keys(item.view)) {
        if (k.startsWith('param:')) item.view[k] = before[k];
      }
      rerender();
    } finally {
      if (holder) holder.removeAttribute('data-busy');
    }
  }

  /**
   * Replace the figure of a previously appended baked chart, in place. No-op if the
   * handle is unknown.
   *
   * **Nothing in the repo calls this.** It is part of the `app.results` surface a plugin
   * could use, and it is kept working, but the caller this doc used to name — builtin-plots
   * re-rendering after "Redraw at this size" — has not existed since that plugin moved to
   * model kinds, and the redraw button it mentioned went with `#buildPlotBlock`.
   *
   * @param {number} handle - The id returned by {@link ResultsPane#appendPlot}.
   * @param {string} svgString - The new figure SVG; sanitised before insertion.
   */
  updatePlot(handle, svgString) {
    const holder = this.#plots.get(handle);
    if (!holder) return;
    const safe = sanitizeHtml(svgString);
    // The figure now lives in the MODEL rather than only in the DOM, so a replacement
    // has to go there too — writing the new picture straight into the holder would
    // leave a reload, an export or a title edit re-rendering the old one.
    const item = this.#model.find((m) => m.kind === 'chart' && m.id === handle
      && m.model && m.model.kind === 'baked');
    if (!item) { holder.innerHTML = safe; return; }
    item.model.svg = safe;
    void renderChartAsync(item.model, item.view).then((svg) => {
      item.svg = sanitizeHtml(svg);
      holder.innerHTML = item.svg;
      this.#bus?.emit?.('output:written');
    });
  }

  /**
   * Append a raster image supplied as a `data:image/…` URL — e.g. an R plot captured
   * as a bitmap by "Run R script" (#137), where plots come back rasterised, not as
   * SVG. Persisted in the model as the data URL, so it survives save/reload and flows
   * into exports. Only inline `data:image/` URLs are accepted (no remote/script srcs).
   *
   * @param {string} src - A `data:image/...;base64,…` URL.
   * @param {{alt?: string}} [opts]
   */
  appendImage(src, opts = {}) {
    const safe = String(src || '');
    if (!/^data:image\//.test(safe)) return;
    const block = this.#makeBlock();
    block.classList.add('results-plot');
    const img = document.createElement('img');
    img.src = safe;
    img.alt = opts.alt || 'R plot';
    img.style.cssText = 'max-width:100%; height:auto; display:block;';
    block.append(img);
    this.#model.push({ kind: 'image', src: safe, alt: img.alt });
    this.#place(block);
    this.#bus?.emit?.('output:written');
  }

  /**
   * Give the frame the same shape as the drawing inside it.
   *
   * Read from the SVG's own viewBox rather than assumed, because the kinds whose height
   * grows with the data (a forest plot gains a row per study, a SCED chart a panel per
   * case) are a different shape on every dataset. Without this the frame keeps whatever
   * height the CSS gave it and `preserveAspectRatio` centres the drawing inside, leaving
   * dead white bands that look like part of the figure but lie outside the coordinate
   * space — so nothing renders there and no layer can be dragged there.
   */
  #fitHolderToViewBox(holder, view) {
    const svg = holder.querySelector('svg');
    const vb = (svg && svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) holder.style.aspectRatio = `${vb[2]} / ${vb[3]}`;
    // How wide the canvas is DRAWN. Unset until the grip is used, in which case the
    // CSS default fits the pane. Once set it is honoured even past the pane's width —
    // the block scrolls — because on a phone the alternative is that enlarging the
    // canvas can only ever shrink its contents, there being no more screen to use.
    const w = view && Number(view.frameW);
    holder.style.width = Number.isFinite(w) && w > 0 ? `${w}px` : '';
  }

  /**
   * Append a **data-driven chart** (`app.results.appendChart`). The plugin hands a
   * structured {@link ChartModel} (categories + series + values) and the host renders it
   * to SVG in JS via {@link renderChart}, which is what lets the data-driven controls —
   * order, colour, stacking — re-render instantly with no WebR round trip.
   *
   * {@link ResultsPane#appendPlot} comes through here too, as the `baked` kind: the
   * difference is what the host was given. With a model it owns the geometry; with a
   * baked SVG it owns only the composition — title, caption, legend, layer placement —
   * and the data-driven controls are the ones it cannot offer. Both persist their model
   * and view, so BOTH reopen editable. (This doc used to contrast the two as editable
   * versus not, which stopped being true when baked figures became charts.)
   *
   * @param {import('./chart-renderer.js').ChartModel} model
   * @returns {Promise<number>} a chart handle (usable with {@link ResultsPane#getPlotPng}).
   */
  async appendChart(model) {
    const safeModel = JSON.parse(JSON.stringify(model)); // detach from the plugin's object
    // Ask whoever owns the kind to describe itself for this model. One round-trip when
    // the kind lives in a plugin; immediate when it is local.
    const spec = await describeChart(safeModel);
    const item = {
      kind: 'chart',
      model: safeModel,
      view: viewFromSpec(spec, safeModel),
      spec,
      id: 0,
      svg: '',
      // Who supplies this kind, recorded NOW because the registry is the only place
      // that knows and it will not be able to answer on restore — a chart is reopened
      // precisely when its kind may be missing. Undefined for kinds that ship in core.
      kindProvider: getChartKind(safeModel.kind)?.provider,
    };
    const block = this.#buildChartBlock(item);
    this.#place(block); // before the push — see appendPlot on why the order matters
    this.#model.push(item);
    this.#bus?.emit?.('output:written');
    return item.id;
  }

  /** Build the DOM block for a chart item: the SVG holder (re-rendered live from the
   * model+view), the interactive controls, and the SVG/PNG save buttons. Registers
   * the holder for PNG export and stamps `item.id`/`item.svg`. Shared by
   * {@link ResultsPane#appendChart} and {@link ResultsPane#restoreModel}. */
  #buildChartBlock(item) {
    // A saved chart whose kind is no longer registered still has its last-rendered SVG
    // in the project file. Show that rather than re-rendering, which would only produce
    // "Unsupported chart kind" and throw away a figure we are holding in our hand.
    // Only on RESTORE (`item.svg` already populated) — a live append of an unknown kind
    // is a plugin bug and keeps the diagnostic.
    const mode = chartBlockMode(item, getChartKind);
    if (mode === 'frozen') return this.#buildStaticChartBlock(item);
    if (mode === 'pending') return this.#buildPendingChartBlock(item);
    const block = this.#makeBlock();
    block.classList.add('results-chart');
    block.dataset.chartMode = 'live';
    const holder = document.createElement('div');
    holder.className = 'results-plot__svg';
    block.append(holder);

    const handle = this.#chartHandle(item);
    block.dataset.chartId = String(handle);
    this.#plots.set(handle, holder);

    // A restored chart arrives with only what the project saved, so its spec has to be
    // fetched before anything can be drawn or any control built. `appendChart` already
    // has one, in which case this settles on the first microtask.
    const ready = (async () => {
      if (!item.spec) {
        item.spec = await describeChart(item.model);
        // Saved view fields win over freshly computed defaults — they are the user's
        // choices. Everything a stale save is missing is filled in from the spec.
        item.view = { ...viewFromSpec(item.spec, item.model), ...(item.view || {}) };
      }
    })();

    // Renders may cross a postMessage boundary, so they are async and can land out of
    // order — a user dragging a number input fires several before the first returns.
    // `seq` keeps only the newest: an older reply arriving late must not repaint over a
    // newer one, which would leave the figure disagreeing with the controls.
    let seq = 0;
    const rerender = async () => {
      const mine = ++seq;
      await ready;
      const svg = await renderChartAsync(item.model, item.view);
      if (mine !== seq) return;
      if (svg == null) return; // kind went away mid-session; keep the last good figure
      // Render output is host-generated for a core kind and plugin-generated for a
      // plugin one, and model text can come from an untrusted project on restore —
      // sanitise either way, like every other fragment.
      item.svg = sanitizeHtml(svg);
      holder.innerHTML = item.svg;
      this.#fitHolderToViewBox(holder, item.view);
    };
    // Paint whatever the project saved straight away, so a reopened chart is visible
    // before its provider has answered — then the live render replaces it.
    if (item.svg) {
      holder.innerHTML = sanitizeHtml(item.svg);
      this.#fitHolderToViewBox(holder, item.view);
    }
    rerender();

    const save = document.createElement('div');
    save.className = 'results-plot__save';
    save.append(...exportButtons(holder, handle));
    block.append(save);
    // Controls need the spec, so they arrive with it — inserted above the save bar
    // rather than appended, to keep the panel between the figure and the buttons.
    // A control change redraws the chart AND has to tell the project it is dirty.
    // `rerender` alone only repainted: the new view lived in memory and was written
    // only if some unrelated action happened to trigger a save, so a chart restyled
    // and then closed came back with its defaults. This is the third tier to hit
    // that — assets (#149 A5) and item records (#152) got there first — and it is
    // the same shape each time: mutating state in place emits nothing by itself.
    //
    // A separate event from `output:written`, not the same one: that means "a new
    // result arrived", and the workspace answers it by switching to Output and
    // scrolling to the bottom. Firing it on every nudge of a size spinner would
    // scroll the chart being edited off the screen.
    const onEdit = (changed) => {
      // A PARAMETER change cannot be satisfied by re-rendering: the plot layer holds a
      // finished SVG, so the figure itself has to come back from the plugin (#203).
      // Everything else — title, caption, legend, size, layer placement — is a view
      // change and stays instant and R-free, which is the majority of real editing.
      if (typeof changed === 'string' && changed.startsWith('param:') && item.model?.redraw) {
        void this.#redrawFigure(item, rerender, holder);
        return;
      }
      rerender();
      // The edit becomes a fact on the log, not just a field in a blob. Done here
      // rather than in the drag code because this is the ONE place every chart edit
      // funnels through — a control change and a layer drag arrive identically.
      this.#logChartView(item);
      this.#bus?.emit?.('output:edited');
    };
    ready.then(() => {
      if (item.spec) block.insertBefore(buildChartControls(item, onEdit, { holder }), save);
    });
    return block;
  }

  /**
   * Build a **pending** chart block: no figure, and a note saying why.
   *
   * Reached when an analysis emits a chart whose kind nothing can draw — most often
   * because the plugin supplying that chart type is switched off. Before this the block
   * was rendered empty, with SVG and PNG buttons that had nothing to save: a silent
   * failure that looked like the analysis had broken.
   *
   * No save buttons and no `#plots` registration, deliberately — there is no figure to
   * export, and registering an empty holder would hand the DOCX exporter a blank.
   * {@link ResultsPane#refreshCharts} promotes this to a real chart the moment a plugin
   * supplying the kind activates.
   */
  /**
   * A chart item's stable handle.
   *
   * Assigned once and reused across rebuilds. It used to be re-minted on every build,
   * which churned the id in every save (the only field that differed between two
   * consecutive saves of an untouched project) and, worse, meant a block could not be
   * found again after its mode changed.
   */
  #chartHandle(item) {
    if (!item.id) item.id = this.#nextPlotId++;
    return item.id;
  }

  #buildPendingChartBlock(item) {
    const block = this.#makeBlock();
    block.classList.add('results-chart', 'results-chart--pending');
    block.dataset.chartMode = 'pending';
    block.dataset.chartId = String(this.#chartHandle(item));
    // Explicitly NOT registered in #plots: there is no figure, and handing the DOCX
    // exporter an empty holder would put a blank image in the report.
    this.#plots.delete(item.id);
    // Styled as an unmet condition you can act on, not an error: nothing is broken and
    // the analysis ran fine — see appendNotice (#156) for the same distinction.
    const note = document.createElement('p');
    note.className = 'results-blocked__msg';
    note.textContent = pendingChartNotice(item);
    block.append(note);
    return block;
  }

  /**
   * Build a **static** chart block: the figure as saved, with no controls.
   *
   * The case this exists for is a project reopened where the chart's kind is not
   * registered — a kind supplied by a plugin that is switched off, or a project written
   * by a newer CrossTab. Before this, `restoreModel` re-rendered unconditionally and an
   * unknown kind produced "Unsupported chart kind", **discarding a perfectly good SVG
   * that was sitting in the same save file**. Output has to outlive whatever drew it:
   * that is already true of `appendPlot` figures, and there was no reason for charts to
   * be the exception.
   *
   * Deliberately keeps the SVG/PNG buttons and the `#plots` registration, so the figure
   * still exports (the DOCX exporter rasterises via `getPlotPng`) and still prints. The
   * only thing lost is editing, which is exactly what the notice says.
   *
   * **This is the finished state, not a fallback to be engineered away.** Editability
   * is a plugin capability, not a property of the output: a chart is editable when the
   * plugin owning its kind is installed, exactly as a Frequencies table is re-derivable
   * only when builtin-frequencies is activated. The output stays visible, quotable and
   * exportable either way; making a *new* one with different settings is what needs the
   * plugin. A design was floated to persist kind definitions inside the project so
   * charts would stay editable regardless — rejected, because it would make charts
   * uniquely more durable than every other plugin output in the app. See
   * {@link ResultsPane#appendNotice} (#156), which is the same move for the same reason.
   */
  #buildStaticChartBlock(item) {
    const block = this.#makeBlock();
    block.classList.add('results-chart', 'results-chart--static');
    block.dataset.chartMode = 'frozen';

    const holder = document.createElement('div');
    holder.className = 'results-plot__svg';
    // Saved SVG comes from an untrusted project file — same sanitising as appendPlot.
    holder.innerHTML = sanitizeHtml(item.svg || '');
    this.#fitHolderToViewBox(holder, item.view);
    block.append(holder);

    const handle = this.#chartHandle(item);
    block.dataset.chartId = String(handle);
    this.#plots.set(handle, holder);

    const note = document.createElement('p');
    note.className = 'results-chart__static-note';
    note.textContent = staticChartNotice(item);
    block.append(note);

    const save = document.createElement('div');
    save.className = 'results-plot__save';
    save.append(...exportButtons(holder, handle));
    block.append(save);
    return block;
  }

  /**
   * Append explanatory text written in a small subset of Markdown (headings,
   * **bold**, *italic*, `code`, and paragraphs). For anything richer, render to
   * HTML upstream and use {@link ResultsPane#appendTable}.
   *
   * @param {string} markdown - Markdown source.
   */
  appendText(markdown, opts = {}) {
    const block = this.#makeBlock();
    block.className += ' results-note';
    const html = renderMiniMarkdown(markdown);
    block.innerHTML = html;
    // A `tag` ties this note to the data op that produced it (a compute/recode/filter
    // confirmation), so undoing that op can drop the note — see removeByTag.
    const tag = opts.tag != null ? String(opts.tag) : undefined;
    if (tag) block.dataset.tag = tag;
    this.#place(block);
    this.#model.push({ kind: 'text', html, tag });
    this.#bus?.emit?.('output:written');
  }

  /**
   * Rewrite the text of blocks carrying `tag`, in place.
   *
   * For host-generated DERIVED text — a note that states something about the project rather
   * than a finding of the analysis. The cross-dataset note (#179) names the datasets a run read,
   * and a dataset can be renamed, so that sentence has to be able to catch up. Remove-and-append
   * would not do: it would move the note out of the section it belongs to and to the end of the
   * output.
   *
   * This is deliberately NOT a general "edit my output" verb for plugins. A plugin's output is
   * the artefact of a run and stays what it was ([[output-outlives-its-maker]]); what may be
   * refreshed is text the HOST wrote about the run, from facts the host still holds.
   *
   * @param {string} tag @param {string} markdown @returns {boolean} whether anything changed
   */
  updateTextByTag(tag, markdown) {
    if (tag == null) return false;
    const t = String(tag);
    const html = renderMiniMarkdown(markdown);
    let changed = false;
    for (const b of this.#model) {
      if (b.kind !== 'text' || b.tag !== t || b.html === html) continue;
      b.html = html;
      changed = true;
    }
    if (!changed) return false;
    // Rebuild from the model, exactly as {@link ResultsPane#removeByTag} does. A targeted DOM
    // patch would need the tag escaped into a selector and would still have to keep the chart
    // blocks' live handles in step; a rename is rare enough to pay for the honest path.
    this.restoreModel(this.#model.slice(), { divider: false });
    return true;
  }

  /** Remove text blocks carrying `tag` (a data-op id). Used when that transform is
   * undone, so its confirmation line doesn't linger after the change is reverted.
   * Mirrors {@link ResultsPane#removeRun}: filter the model, rebuild. */
  removeByTag(tag) {
    if (tag == null) return;
    const t = String(tag);
    const kept = this.#model.filter((b) => !(b.kind === 'text' && b.tag === t));
    if (kept.length !== this.#model.length) this.restoreModel(kept, { divider: false });
  }

  /**
   * Append an error message in a distinct, monospaced error block. Used by the
   * engine (and plugins) to surface a failed analysis without breaking layout.
   *
   * @param {string} message - Plain-text error detail.
   */
  appendError(message) {
    const block = this.#makeBlock();
    block.className = 'results-block results-error';
    block.textContent = message;
    this.#place(block);
    this.#model.push({ kind: 'error', message: String(message ?? '') });
    // Surface the error: ask the workspace to switch to Output (errors fired
    // outside an analysis — imports, transforms, plugin loads — otherwise land on
    // a tab the user isn't looking at).
    this.#bus?.emit?.('output:error');
  }

  /**
   * Append a block for something the user can FIX, with a button that fixes it.
   *
   * Distinct from {@link ResultsPane#appendError} because the two say different things.
   * An error is a report: this run failed, here is why. This is an offer: this run has
   * not happened yet, here is the one thing standing in the way, press here. The case
   * that motivated it (#156) is a co-author's analysis arriving for a plugin this peer
   * has not activated — a dead-end red message would have been a poor answer to "why is
   * there a step in my History with nothing under it".
   *
   * The button is live DOM only. On restore the model rebuilds as plain text: the
   * callback belonged to a session that has ended, and a button that silently does
   * nothing is worse than no button. (This used to cite a restored plot losing its
   * `onRedraw` as the parallel case. There is no such callback any more, and a restored
   * FIGURE now comes back fully editable — so the comparison was not only dead, it
   * pointed the reader at the opposite of what happens.)
   *
   * @param {string} message      plain text (not HTML — this is never a formatting hook)
   * @param {object} [action]
   * @param {string} [action.label]     button text; omitted ⇒ no button
   * @param {() => any} [action.onClick] runs on click; the button disables while it runs
   * @param {string} [action.runId]     the analysis this notice stands in for, so
   *   {@link ResultsPane#removeRun} takes it down when the run finally happens. Passed
   *   directly rather than via `assignRun`, which also stamps the last SECTION — and a
   *   notice opens no section of its own, so that would have re-labelled someone else's.
   */
  appendNotice(message, { label, onClick, runId } = {}) {
    const block = this.#makeBlock();
    block.className = 'results-block results-blocked';
    const p = document.createElement('p');
    p.className = 'results-blocked__msg';
    p.textContent = String(message ?? '');
    block.append(p);
    if (label && typeof onClick === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'results-blocked__btn';
      btn.textContent = label;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await onClick(); } finally { btn.disabled = false; }
      });
      block.append(btn);
    }
    this.#place(block);
    // Persisted as text: the words survive a save, the button does not. Escaped via the
    // DOM node we just built rather than a hand-rolled escaper.
    this.#model.push({ kind: 'text', html: p.outerHTML, notice: true, ...(runId ? { runId } : {}) });
    this.#bus?.emit?.('output:written');
  }

  /** Remove all output and reset to the empty state. */
  clear() {
    this.#withdrawn.clear();
    this.#content.replaceChildren();
    this.#currentSection = null;
    this.#pendingSection = null;
    this.#lastAnchor = null;
    this.#plots.clear();
    this.#model = [];
    this.#renderEmptyState();
  }

  /**
   * The result model — a deep copy of the structured output record, for export
   * plugins (`app.results.getModel`). Plot items carry their SVG and an `id` that
   * {@link ResultsPane#getPlotPng} can rasterise.
   * @returns {Array<object>}
   */
  getModel() {
    return this.#model.map((m) => {
      // `spec` is a runtime cache — the kind's controls and colour items for this model.
      // It is entirely derivable from the model, so persisting it would put a few KB of
      // regenerable descriptors into every save and onto the collab wire, which is the
      // same waste core/project-sync.js already strips `output` to avoid. Worse, a
      // stale saved spec would out-rank a newer plugin's on reload.
      const { spec, ...rest } = m;
      return rest;
    });
  }

  /**
   * Rebuild the pane from a saved model (the inverse of {@link ResultsPane#getModel})
   * — so reopening a project shows its output without re-running. Also CLEARS first,
   * so switching to a project with no/old output never leaves stale results on
   * screen. Does not emit 'output:written' (a restore isn't a new result).
   *
   * @param {Array<object>} model - A model array from a prior getModel().
   */
  /**
   * Write this chart's adjustments to the log, as a patch against its own defaults.
   *
   * Silent when nothing is wired, when the chart has no run to be named by, or when the
   * patch is empty — the last of which is the common case while a user drags a slider
   * back to where it started, and writing "nothing changed" ops would be the one kind of
   * log spam that carries no information at all.
   */
  #logChartView(item) {
    if (!this.#recordChartView || !item?.runId || !item?.spec) return;
    let base;
    try {
      base = viewFromSpec(item.spec, item.model);
    } catch {
      return; // a kind that cannot describe itself cannot be diffed against
    }
    const patch = viewPatch(item.view || {}, base);
    const ord = chartOrdinal(this.#model, item);
    if (ord < 0) return;
    try {
      this.#recordChartView(chartTarget(item.runId, ord), patch);
    } catch (err) {
      // An edit that cannot be logged must still be an edit. The view is already
      // updated and the project is already dirty; losing the op is worse than nothing
      // but much better than losing the user's adjustment.
      console.warn('[results] chart view not logged', err);
    }
  }

  /**
   * Rebuild every chart's view from its DEFAULTS plus what the log now says, and redraw.
   *
   * For undo and redo specifically, where merging is the wrong operation. Folding an op
   * away removes the key from the patch, but the live view still holds the value the op
   * put there — so a merge would hide the op and leave the title exactly where it was.
   * Rebuilding from `viewFromSpec` is what makes an undone nudge actually move.
   *
   * NOT used on restore. A project saved before chart edits were ops has adjustments in
   * its saved view and no ops at all; rebuilding there would throw them away, where
   * merging keeps them — and the first edit afterwards records the lot, since a patch is
   * everything that differs from defaults.
   *
   * @param {Map<string, object>} folded - from `foldChartViews`
   */
  refreshChartViews(folded) {
    const ordinals = new Map();
    let changed = false;
    for (const item of this.#model) {
      if (item?.kind !== 'chart' && item?.kind !== 'plot') continue;
      if (!item.runId || !item.spec) continue;
      const ord = ordinals.get(item.runId) ?? 0;
      ordinals.set(item.runId, ord + 1);
      const patch = folded?.get(chartTarget(item.runId, ord)) ?? {};
      let base;
      try {
        base = viewFromSpec(item.spec, item.model);
      } catch {
        continue;
      }
      item.view = { ...base, ...JSON.parse(JSON.stringify(patch)) };
      changed = true;
    }
    if (changed) this.restoreModel(this.#model.slice(), { divider: false });
    return changed;
  }

  restoreModel(model, { divider = true } = {}) {
    this.clear(); // wipes DOM + model; shows empty state if nothing to restore
    if (!Array.isArray(model) || model.length === 0) return;
    this.#clearEmptyState();
    this.#currentSection = null;
    this.#pendingSection = null;
    for (const item of model) {
      if (!item || !item.kind) continue;
      const runMark = this.#model.length; // preserve runId ownership across the rebuild (unit 5b)
      if (item.kind === 'section') {
        this.#currentSection = this.#createSection({ title: item.title || '', attribution: item.attribution || null, ts: item.ts });
      } else if (item.kind === 'table') {
        const block = this.#makeBlock();
        let html = item.html || '';
        if (item.table) {
          const tableEl = renderTableEl(item.table); // re-render from spec (host DOM, no injection)
          block.append(tableEl);
          html = tableEl.outerHTML;
          block.append(tableExportRow(item.table));
        } else {
          // No spec to re-render from — the saved html comes from a project file that
          // may be untrusted (shared .crosstab), so sanitise before it hits the host
          // DOM. The live append path produces escaped DOM; this guards restore (#89).
          html = sanitizeHtml(html);
          block.innerHTML = html;
          const text = block.textContent || ''; // captured before the export row is added
          block.append(tableExportRow(null, () => text));
        }
        this.#place(block);
        this.#model.push({ kind: 'table', table: item.table, html });
      } else if (item.kind === 'text') {
        const block = this.#makeBlock();
        block.className += ' results-note';
        // Saved html can come from an untrusted project file — sanitise on restore (#89).
        const safe = sanitizeHtml(item.html || '');
        block.innerHTML = safe;
        const tag = item.tag != null ? String(item.tag) : undefined; // keep the data-op link across reload
        if (tag) block.dataset.tag = tag;
        this.#place(block);
        this.#model.push({ kind: 'text', html: safe, tag });
      } else if (item.kind === 'plot') {
        // A project saved BEFORE baked figures became charts. Converted on the way in
        // rather than kept alive as a second shape: the title and caption the user typed
        // are carried into the model, so they survive the upgrade and become editable in
        // the ⚙ panel like every other chart's.
        //
        // `svg` is left empty so the first render composes the figure WITH those layers.
        // Carrying the old picture through would have painted a figure with no title
        // until something happened to re-render it — and the old picture never had the
        // title in it, because that was the whole point of the old mechanism.
        const restored = {
          kind: 'chart',
          model: bakedModel({
            svg: sanitizeHtml(item.svg || ''),
            title: typeof item.title === 'string' ? item.title : '',
            caption: typeof item.caption === 'string' ? item.caption : '',
          }),
          view: {},
          id: 0,
          svg: '',
        };
        const block = this.#buildChartBlock(restored);
        this.#place(block);
        this.#model.push(restored);
      } else if (item.kind === 'image') {
        const safe = String(item.src || '');
        if (!/^data:image\//.test(safe)) continue; // reject non-inline srcs from an untrusted save
        const block = this.#makeBlock();
        block.classList.add('results-plot');
        const img = document.createElement('img');
        img.src = safe;
        img.alt = item.alt || 'R plot';
        img.style.cssText = 'max-width:100%; height:auto; display:block;';
        block.append(img);
        this.#place(block);
        this.#model.push({ kind: 'image', src: safe, alt: img.alt });
      } else if (item.kind === 'chart' && ((item.model && item.model.kind) || item.svg)) {
        // Re-render from the saved model+view so the chart stays fully editable
        // (not a frozen image). Fill any view fields a stale save might lack.
        //
        // The saved `svg` is carried through rather than blanked. For a live chart the
        // first render overwrites it immediately, so nothing changes; for a chart whose
        // kind is missing it is the whole figure, and blanking it here was how a
        // reopened project used to lose the picture it had faithfully saved.
        // Restore stays SYNCHRONOUS and does not ask any plugin anything. It cannot:
        // core/project-sync.js applies the saved output at :1014 and the project's
        // plugin set at :1020, so at this moment no chart plugin is activated. The saved
        // SVG is painted immediately, and #upgradeCharts promotes the block to a live,
        // editable chart when its provider arrives. That also makes opening a project
        // with forty figures cheap — nothing is re-rendered up front.
        const restored = {
          kind: 'chart',
          model: item.model || null,
          view: item.view || {},
          id: 0,
          svg: sanitizeHtml(item.svg || ''),
          kindProvider: typeof item.kindProvider === 'string' ? item.kindProvider : undefined,
        };
        const block = this.#buildChartBlock(restored);
        this.#place(block);
        this.#model.push(restored);
      } else if (item.kind === 'error') {
        const block = this.#makeBlock();
        block.className = 'results-block results-error';
        block.textContent = item.message || '';
        this.#place(block);
        this.#model.push({ kind: 'error', message: item.message || '' });
      }
      // Re-stamp the block(s) this item produced with its analysis runId, so by-id
      // removal keeps working after any rebuild (save/reload, a sibling's removeRun).
      if (item.runId) for (let j = runMark; j < this.#model.length; j++) this.#model[j].runId = item.runId;
    }
    // A divider at the BOTTOM of the restored output: everything above it is from
    // the last save; results you run this session append below it, so live work is
    // always distinguishable from the restored snapshot. It persists until the next
    // save+reload — which restores everything above a fresh divider (the line moves
    // down past it).
    if (divider) {
      const div = document.createElement('div');
      div.dataset.restoreDivider = 'true';
      div.textContent = '↑ above: restored from your last save · new results appear below';
      div.style.cssText =
        'text-align:center;font-size:12px;color:#646e77;font-style:italic;margin:16px 12px 4px;padding-top:10px;border-top:1px dashed #c8d0d8;';
      this.#content.append(div);
    }
    // Re-attach run identity to the rebuilt DOM (#152). Sections are recreated from the
    // model, so dataset.runId and any host-injected control are lost on every restore —
    // which would silently strip the memo button from all reopened output. Section
    // elements appear in the same order as their model entries, so they pair up.
    const sections = [...this.#content.querySelectorAll('.results-section')];
    let si = 0;
    for (const b of this.#model) {
      if (b.kind !== 'section') continue;
      const elx = sections[si++];
      if (!elx || !b.runId) continue;
      elx.dataset.runId = b.runId;
      try { this.#decorateRun?.(elx, b.runId); } catch { /* keep restoring */ }
    }
  }

  /** Drop output blocks from index `n` onward and re-render — used by undo to remove
   * a just-run analysis's output (no "restored" divider). Legacy fallback for entries
   * with no `runId`; prefer {@link ResultsPane#removeRun}. */
  truncateTo(n) {
    if (!Number.isFinite(n) || n < 0) return;
    if (n >= this.#model.length) return;
    this.restoreModel(this.#model.slice(0, n), { divider: false });
  }

  /** Tag every output block from `fromIndex` to the end with the analysis `runId` that
   * produced it — so its output can later be removed by IDENTITY (undo / history-delete)
   * instead of by fragile position (see docs/ARCHITECTURE-unified-log.md, unit 5b). Only
   * stamps blocks that aren't already owned, so it never steals an earlier run's output. */
  assignRun(fromIndex, runId) {
    if (!runId || !Number.isFinite(fromIndex)) return;
    for (let i = Math.max(0, fromIndex); i < this.#model.length; i++) {
      if (this.#model[i].runId == null) this.#model[i].runId = runId;
    }
    // The run's identity only exists NOW — the section was built before the analysis
    // finished. This is the first moment anything can be anchored to it (#152).
    const section = this.#lastAnchor;
    if (section && section.classList?.contains('results-section')) {
      section.dataset.runId = runId;
      try { this.#decorateRun?.(section, runId); } catch (e) { console.warn('[results] decorate failed', e); }
    }
  }

  /** Register the run-section decorator (see {@link ResultsPane##decorateRun}). */
  onRunSection(fn) {
    this.#decorateRun = typeof fn === 'function' ? fn : null;
    return this;
  }

  /** Re-run the decorator over every section already on screen — needed after a
   * restore, which rebuilds the DOM from the model and loses the injected controls. */
  redecorateRuns() {
    if (!this.#decorateRun) return;
    for (const section of this.#content.querySelectorAll('.results-section')) {
      const runId = section.dataset.runId;
      if (runId) {
        try { this.#decorateRun(section, runId); } catch { /* keep going */ }
      }
    }
  }

  /** Remove exactly the output blocks produced by analysis `runId` and re-render (no
   * "restored" divider). Precise by-id removal: a MIDDLE analysis's output goes without
   * disturbing later analyses' output — the thing positional `truncateTo` can't do. */
  removeRun(runId) {
    if (!runId) return;
    // A deletion ends the run, including any copy the cursor was holding — otherwise
    // deleting a withdrawn analysis and then fast-forwarding would bring its output back.
    this.#withdrawn.delete(runId);
    const kept = this.#model.filter((b) => b.runId !== runId);
    if (kept.length !== this.#model.length) this.restoreModel(kept, { divider: false });
  }

  /**
   * Take this run's output down, keeping it to put back — the History cursor moving above
   * the analysis.
   *
   * @param {string} runId
   * @returns {boolean} whether anything was withdrawn
   */
  withdrawRun(runId) {
    if (!runId || this.#withdrawn.has(runId)) return false;
    const blocks = [];
    const kept = [];
    this.#model.forEach((b, i) => {
      if (b.runId === runId) blocks.push({ at: i, block: b });
      else kept.push(b);
    });
    if (!blocks.length) return false;
    this.#withdrawn.set(runId, blocks);
    this.restoreModel(kept, { divider: false });
    return true;
  }

  /**
   * Put a withdrawn run's output back where it was.
   *
   * Returns false when there is nothing stashed — after a reload, or for a run that was
   * deleted rather than withdrawn — so the caller can re-run instead of silently showing
   * a gap. The index each block was taken from is used as a hint and clamped, since other
   * analyses may have come and gone meanwhile.
   *
   * @param {string} runId
   * @returns {boolean} whether anything was restored
   */
  restoreRun(runId) {
    const blocks = runId ? this.#withdrawn.get(runId) : null;
    if (!blocks?.length) return false;
    this.#withdrawn.delete(runId);
    const next = this.#model.slice();
    for (const { at, block } of blocks) next.splice(Math.min(at, next.length), 0, block);
    this.restoreModel(next, { divider: false });
    return true;
  }

  /** Whether this run's output is stashed rather than gone. */
  isWithdrawn(runId) {
    return this.#withdrawn.has(runId);
  }

  /**
   * Put the output blocks in `order` (an array of runIds), so Output reads in the same order
   * History does after an analysis is moved (#190). Re-renders from the existing model —
   * nothing is recomputed.
   */
  reorderRuns(order) {
    const next = reorderRunBlocks(this.#model, order);
    if (next.length === this.#model.length && next.every((b, i) => b === this.#model[i])) return;
    this.restoreModel(next, { divider: false });
  }

  /** The canonical results stylesheet, so an HTML export can reproduce the look
   * (`app.results.getStyles`). */
  getStyles() {
    return RESULTS_STYLES;
  }

  /**
   * Rasterise a plot to PNG bytes (`app.results.getPlotPng`). Done host-side from
   * the live SVG element (the proven path) so export plugins don't need canvas in
   * their sandbox. Resolves null if the id is unknown.
   * @param {number} id - A plot item's `id` from {@link ResultsPane#getModel}.
   * @returns {Promise<Uint8Array|null>}
   */
  async getPlotPng(id) {
    const holder = this.#plots.get(id);
    const svg = holder?.querySelector('svg');
    if (!svg) return null;
    return svgElToPngBytes(svg);
  }

  /**
   * The frozen object exposed to plugins as `app.results`.
   * @returns {Readonly<{
   *   beginSection: (title: string) => void,
   *   appendTable: (html: string) => void,
   *   appendPlot: (svg: string, opts?: object) => Promise<number>,
   *   appendChart: (model: object) => Promise<number>,
   *   appendText: (md: string) => void,
   *   appendError: (msg: string) => void,
   *   clear: () => void,
   * }>}
   */
  get api() {
    return Object.freeze({
      beginSection: (t) => this.beginSection(t),
      // A workspace brackets its own output with these; the broker stamps the
      // (unspoofable) attribution, so plugin-driven output is traceable too.
      beginAnalysis: (t, a) => this.beginAnalysis(t, a),
      endAnalysis: () => this.endAnalysis(),
      appendTable: (data, opts) => this.appendTable(data, opts),
      appendPlot: (s, opts) => this.appendPlot(s, opts),
      appendImage: (s, opts) => this.appendImage(s, opts),
      appendChart: (model) => this.appendChart(model),
      updatePlot: (handle, s) => this.updatePlot(handle, s),
      appendText: (m, opts) => this.appendText(m, opts),
      appendError: (m) => this.appendError(m),
      clear: () => this.clear(),
      // Read surface for output-export plugins (honours "everything is a plugin").
      getModel: () => this.getModel(),
      getStyles: () => this.getStyles(),
      getPlotPng: (id) => this.getPlotPng(id),
      // Host/broker-only: NOT in the broker's RPC allowlist, so a sandboxed plugin
      // cannot call it — only host code with a direct reference can (the broker, to
      // stamp the calling plugin's attribution for fallback sections; see #106).
      setActiveAttribution: (a) => this.setActiveAttribution(a),
    });
  }

  // --- internals -------------------------------------------------------------

  #makeBlock() {
    const block = document.createElement('div');
    block.className = 'results-block';
    return block;
  }

  /** Place a block into the current section, materialising a host-set pending
   * section on first use, or appending at top level if there is none. */
  #place(block) {
    this.#clearEmptyState();
    if (!this.#currentSection && !this.#pendingSection && this.#activeAttribution) {
      // A plugin appended with no open analysis section — it skipped beginAnalysis,
      // or escaped its host-opened bracket via endAnalysis. Don't let the block
      // land unattributed at top level: open a fallback section stamped with the
      // host-tracked attribution of the calling plugin (which it cannot forge).
      this.#pendingSection = { title: 'Plugin output', attribution: this.#activeAttribution };
    }
    if (!this.#currentSection && this.#pendingSection) {
      this.#currentSection = this.#createSection(this.#pendingSection);
      this.#pendingSection = null;
    }
    const target = this.#currentSection ?? this.#content;
    target.append(block);
    // A bare top-level block (host output with no section) is its own scroll anchor;
    // for sectioned output the anchor is the section heading (set in #createSection).
    if (target === this.#content) this.#lastAnchor = block;
  }

  /**
   * Scroll the start of the most recent output into view. Called by the host when
   * it (re)focuses the Output tab after new output, so a freshly run analysis snaps
   * the user to the top of its results rather than leaving them wherever they were.
   * Deferred a frame so it runs after the just-revealed panel has laid out. No-op if
   * nothing new has been appended since the last {@link ResultsPane#clear}.
   */
  scrollToLatest() {
    const anchor = this.#lastAnchor;
    if (!anchor) return;
    requestAnimationFrame(() => {
      if (anchor.isConnected) anchor.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  }

  #renderEmptyState() {
    if (this.#content.childElementCount > 0) return;
    const empty = document.createElement('div');
    empty.className = 'results-empty';
    empty.dataset.emptyState = 'true';
    empty.textContent = 'No results yet. Run an analysis to see output here.';
    this.#content.append(empty);
  }

  #clearEmptyState() {
    const empty = this.#content.querySelector('[data-empty-state]');
    if (empty) empty.remove();
  }
}

/**
 * Normalise table input into `{caption, columns, rows, rowHeaders}`. Accepts a
 * WebR data.frame result (`{names, values}`, column-oriented) or an explicit spec.
 * @param {object} data
 * @param {{caption?: string, rowHeaders?: boolean}} opts
 */
function normalizeTableData(data, opts) {
  if (data && Array.isArray(data.names) && Array.isArray(data.values)) {
    const columns = data.names.map(String);
    const cols = data.values.map((c) => (Array.isArray(c?.values) ? c.values : [].concat(c)));
    const n = cols.length ? cols[0].length : 0;
    const rows = [];
    for (let i = 0; i < n; i++) rows.push(cols.map((c) => c[i]));
    return { caption: opts.caption ?? '', columns, rows, rowHeaders: !!opts.rowHeaders };
  }
  return {
    caption: data.caption ?? opts.caption ?? '',
    columns: (data.columns ?? []).map(String),
    rows: data.rows ?? [],
    rowHeaders: !!(data.rowHeaders ?? opts.rowHeaders),
  };
}

/**
 * Reorder the output blocks so they follow a new analysis order (#190).
 *
 * The wrinkle that makes this necessary: re-running a moved analysis appends its output at the
 * BOTTOM, so History would say "position 2" while Output said "last" — the same
 * history-and-output-disagree class the position-faithful replay exists to prevent. Nothing is
 * re-executed here; the blocks are already-rendered artifacts being put in the right order.
 *
 * Only run-owned groups move, and they move **among the positions they already occupy**.
 * Everything else — a transform's confirmation line, anything with no `runId` — stays exactly
 * where it is, because those are anchored to the data steps around them, not to an analysis.
 *
 * Pure, so the slicing is tested without a DOM.
 *
 * @param {Array<{runId?: string}>} model  the results model (`getModel()`)
 * @param {string[]} order  every runId, in the order they should now appear
 * @returns {Array<object>} a new model array
 */
export function reorderRunBlocks(model, order) {
  const blocks = Array.isArray(model) ? model : [];
  const want = Array.isArray(order) ? order.filter(Boolean) : [];
  if (!blocks.length || !want.length) return [...blocks];

  // Group each run's contiguous blocks, and remember the slots those groups occupy.
  const groups = new Map(); // runId → blocks
  const slots = []; // index in `blocks` where each group started, in document order
  const seen = [];
  for (let i = 0; i < blocks.length; i++) {
    const id = blocks[i]?.runId;
    if (!id) continue;
    if (!groups.has(id)) {
      groups.set(id, []);
      slots.push(i);
      seen.push(id);
    }
    groups.get(id).push(blocks[i]);
  }
  if (groups.size < 2) return [...blocks];

  // The new sequence: every run we know the order for, then any run the caller did not
  // mention, in its existing order — a block whose analysis has no entry must not vanish.
  const ordered = want.filter((id) => groups.has(id));
  for (const id of seen) if (!ordered.includes(id)) ordered.push(id);

  const out = [];
  let slot = 0;
  const emitted = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const id = blocks[i]?.runId;
    if (!id) {
      out.push(blocks[i]);
      continue;
    }
    // At the start of a group's slot, emit whichever group now belongs in that slot.
    if (slots[slot] === i) {
      const takeId = ordered[slot];
      if (takeId && !emitted.has(takeId)) {
        out.push(...groups.get(takeId));
        emitted.add(takeId);
      }
      slot += 1;
    }
  }
  // Anything not placed (defensive: a slot/order mismatch) keeps its blocks rather than losing
  // them — dropping output would be far worse than an odd order.
  for (const id of ordered) if (!emitted.has(id)) out.push(...groups.get(id));
  return out;
}

/** Build a `<table>` from a normalised spec, entirely via DOM APIs so cell text
 * is inserted as text nodes — never parsed as HTML (no injection possible). */
function renderTableEl(spec) {
  const table = document.createElement('table');
  if (spec.caption) {
    const cap = document.createElement('caption');
    cap.textContent = spec.caption;
    table.append(cap);
  }
  if (spec.columns.length) {
    const thead = document.createElement('thead');
    const tr = document.createElement('tr');
    for (const c of spec.columns) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = c;
      tr.append(th);
    }
    thead.append(tr);
    table.append(thead);
  }
  const tbody = document.createElement('tbody');
  for (const row of spec.rows) {
    const tr = document.createElement('tr');
    row.forEach((cell, i) => {
      const isHeader = spec.rowHeaders && i === 0;
      const el = document.createElement(isHeader ? 'th' : 'td');
      if (isHeader) el.scope = 'row';
      appendCellLines(el, cell);
      tr.append(el);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  return table;
}

/** Format a section's run time (epoch ms) for the meta line: compact month/day +
 * time (full date/time is on the element's hover title). Falls back to '' if invalid. */
function formatRunTime(ts) {
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
  } catch {
    return '';
  }
}

/** Append a cell's content; an array renders as stacked lines (e.g. r / p / N). */
function appendCellLines(el, cell) {
  const lines = Array.isArray(cell) ? cell : [cell];
  lines.forEach((line, i) => {
    if (i) el.append(document.createElement('br'));
    el.append(document.createTextNode(fmtCellValue(line)));
  });
}

/** Format a scalar cell value for display (numbers as-is, NA/NaN/null blank). */
function fmtCellValue(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  return String(v);
}

/** A small hover-revealed plot-save button. */
/**
 * Which of the three states a chart block is in.
 *
 *   live    — the kind is registered; draw it and give it controls.
 *   frozen  — the kind is gone but the project saved a figure; show that, no controls.
 *   pending — the kind is gone and there is no figure; nothing can be drawn at all.
 *
 * `pending` is the state this originally missed. The rule was a boolean — "fall back to
 * the saved SVG?" — which quietly assumed a chart with no saved figure must be a plugin
 * bug worth surfacing as an error. It is not: running Plots ▸ Pie with the chart plugin
 * switched off is an ordinary thing a user can do, and it produced an EMPTY BOX with two
 * save buttons that saved nothing. Worse, `#refreshCharts` compared only live-vs-frozen,
 * so re-enabling the plugin did not repair it either.
 *
 * Pure, and takes the registry lookup as an argument, so the rule can be tested without
 * a DOM (this repo has no DOM test shim and takes no dependencies).
 *
 * @param {{svg?:string, model?:{kind?:string}|null}} item
 * @param {(kind:string)=>object|undefined} lookupKind
 * @returns {'live'|'frozen'|'pending'}
 */
export function chartBlockMode(item, lookupKind) {
  if (item && item.model && item.model.kind && lookupKind(item.model.kind)) return 'live';
  return item && item.svg ? 'frozen' : 'pending';
}

/**
 * The one line a frozen chart shows in place of its controls.
 *
 * Names the plugin when the chart recorded one, because "activate something" is not an
 * instruction. When it did not — a core kind this build no longer has, or a project
 * from a newer CrossTab — naming the missing kind is the most actionable thing left.
 */
export function staticChartNotice(item) {
  if (item.kindProvider) {
    return `Showing the saved figure. Activate ${item.kindProvider} to edit this chart.`;
  }
  if (item.model && item.model.kind) {
    return `Showing the saved figure — “${item.model.kind}” charts aren’t available in this version, so the options are switched off.`;
  }
  return 'Showing the saved figure — this chart’s data wasn’t saved with it, so it can’t be edited.';
}

/**
 * What a PENDING chart says: there is no figure, and why.
 *
 * Deliberately does not name a specific plugin. The provider is normally stamped at
 * append time by reading the registry — but in this state the kind is precisely what is
 * missing from the registry, so there is nobody to ask. Naming the chart TYPE and
 * pointing at the plugin manager is the most that is actually true, and core has no
 * business hardcoding the name of a plugin that may not be ours.
 */
export function pendingChartNotice(item) {
  const kind = item && item.model && item.model.kind;
  if (item && item.kindProvider) {
    return `This figure needs ${item.kindProvider}. Activate it in Edit ▸ Plugins to draw the chart.`;
  }
  return kind
    ? `No active plugin can draw a “${kind}” chart. Enable one in Edit ▸ Plugins and this figure will appear.`
    : 'This figure has no chart type recorded, so nothing can draw it.';
}

/**
 * The ⬇ SVG / ⬇ PNG pair, with the size they will produce in their tooltips.
 *
 * The size is read when the pointer arrives rather than when the bar is built,
 * because the chart is resizable and the answer changes as it is dragged. Saying
 * it up front is the point: an export whose dimensions you only discover in the
 * file's properties is one you have to export twice.
 */
function exportButtons(holder, handle) {
  const svg = () => holder.querySelector('svg');
  const tell = (btn, what) => {
    btn.addEventListener('pointerenter', () => {
      const el = svg();
      if (!el) return;
      const { w, h } = shownSize(el);
      btn.title = `${what} at ${w} × ${h} — drag the chart's corner to change it`;
    });
    return btn;
  };
  return [
    tell(makeSaveBtn('⬇ SVG', () => savePlotSvg(holder, handle)), 'Vector file'),
    tell(makeSaveBtn('⬇ PNG', () => savePlotPng(holder, handle)), 'Image'),
  ];
}

function makeSaveBtn(label, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'results-plot__savebtn';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

/** A copy button with brief "✓ Copied" feedback. `doCopy` is an async fn returning
 * whether the copy succeeded. */
function makeCopyBtn(label, doCopy) {
  const b = makeSaveBtn(label, async () => {
    const ok = await doCopy();
    const orig = b.textContent;
    b.textContent = ok ? '✓ Copied' : 'Copy failed';
    setTimeout(() => { b.textContent = orig; }, 1400);
  });
  return b;
}

/** Copy text to the clipboard: Clipboard API, with a legacy execCommand fallback for
 * non-secure contexts / older engines. Returns whether it succeeded. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* fall through to the execCommand path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed; left:-9999px; top:0;';
    document.body.append(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** A cell's value flattened to one string for CSV/TSV — a stacked cell (array, e.g.
 * r / p / N) joins with " / ", blanks (NA/NaN/null) drop out. */
function flattenCell(v) {
  return (Array.isArray(v) ? v : [v]).map(fmtCellValue).filter((s) => s !== '').join(' / ');
}

/** Serialise a table spec to CSV (RFC 4180 quoting). */
function tableToCsv(spec) {
  const cell = (v) => {
    const s = flattenCell(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  if (spec.columns?.length) lines.push(spec.columns.map(cell).join(','));
  for (const row of spec.rows || []) lines.push(row.map(cell).join(','));
  return lines.join('\r\n');
}

/** Serialise a table spec to TSV — for pasting straight into a spreadsheet (tabs +
 * newlines flattened inside cells so columns stay aligned). */
function tableToTsv(spec) {
  const cell = (v) => flattenCell(v).replace(/[\t\r\n]+/g, ' ');
  const lines = [];
  if (spec.columns?.length) lines.push(spec.columns.map(cell).join('\t'));
  for (const row of spec.rows || []) lines.push(row.map(cell).join('\t'));
  return lines.join('\n');
}

/** A real HTML `<table>` (with the caption/title and light borders) for the clipboard,
 * so rich editors — email, Word, Google Docs — paste it back as aligned columns with
 * its title, instead of the tab-collapsed mush a plain-text paste becomes. */
function tableToHtml(spec) {
  const cellHtml = (v) => (Array.isArray(v) ? v : [v]).map(fmtCellValue).filter((s) => s !== '').map(escapeHtml).join('<br>');
  const cellStyle = 'border:1px solid #ccc;padding:3px 8px;text-align:left';
  const ncols = spec.columns?.length || (spec.rows?.[0]?.length ?? 1);
  const out = ['<table style="border-collapse:collapse;font-family:sans-serif;font-size:13px">'];
  const head = [];
  // The title is a colspan banner ROW rather than a <caption>: many rich editors
  // (Gmail, Word, some clients) strip or hide a table's <caption> on paste, so the
  // title vanished. A header cell spanning every column travels with the table and
  // always renders — an SPSS-style titled table.
  if (spec.caption) {
    head.push(`<tr><th colspan="${ncols}" style="${cellStyle};font-weight:bold;font-size:14px;background:#f2f2f2">${escapeHtml(spec.caption)}</th></tr>`);
  }
  if (spec.columns?.length) {
    head.push('<tr>' + spec.columns.map((c) => `<th style="${cellStyle};font-weight:bold">${escapeHtml(c)}</th>`).join('') + '</tr>');
  }
  if (head.length) out.push('<thead>' + head.join('') + '</thead>');
  out.push('<tbody>');
  for (const row of spec.rows || []) {
    out.push('<tr>' + row.map((v, i) => {
      const tag = spec.rowHeaders && i === 0 ? 'th' : 'td';
      return `<${tag} style="${cellStyle}">${cellHtml(v)}</${tag}>`;
    }).join('') + '</tr>');
  }
  out.push('</tbody></table>');
  return out.join('');
}

/** Plain-text form for the clipboard's text/plain: the title (if any) then TSV. */
function tableToPlain(spec) {
  const tsv = tableToTsv(spec);
  return spec.caption ? `${spec.caption}\n${tsv}` : tsv;
}

/** Copy a table to the clipboard in BOTH forms at once — an HTML table (rich editors
 * paste aligned columns + title) and a plain-text fallback (title + TSV for
 * spreadsheets/plain editors). Falls back to plain-text-only where ClipboardItem
 * isn't available. Returns whether it succeeded. */
async function copyTable(spec) {
  const plain = tableToPlain(spec);
  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({
        'text/html': new Blob([tableToHtml(spec)], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      })]);
      return true;
    }
  } catch { /* fall through to plain-text copy */ }
  return copyText(plain);
}

/** The export row shown under a table block — the textual counterpart to a chart's
 * SVG/PNG buttons: a CSV download and a copy-for-spreadsheet. When only rendered html
 * survives (a legacy/untrusted save with no spec), fall back to copying its text. */
function tableExportRow(spec, fallbackText) {
  const row = document.createElement('div');
  row.className = 'results-export';
  if (spec) {
    row.append(
      makeSaveBtn('⬇ CSV', () => downloadFile('table.csv', 'text/csv;charset=utf-8', tableToCsv(spec))),
      makeCopyBtn('⧉ Copy', () => copyTable(spec)),
    );
  } else {
    row.append(makeCopyBtn('⧉ Copy', () => copyText(fallbackText())));
  }
  return row;
}

/**
 * Serialise an `<svg>` element to a standalone SVG string (xmlns guaranteed).
 * @param {SVGElement} svgEl
 * @returns {string}
 */
function shownSize(svgEl) {
  const rect = svgEl.getBoundingClientRect();
  return { w: Math.max(1, Math.round(rect.width)), h: Math.max(1, Math.round(rect.height)) };
}

function serializeSvgEl(svgEl) {
  const clone = svgEl.cloneNode(true);
  if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  // The chart carries only a viewBox, which is right on the page (it stretches to
  // its box) and wrong in a file: a viewBox-only SVG has no intrinsic size, so
  // every consumer picks its own. Stamp the size it is on screen, so the vector
  // export opens at the size it was exported at — and the two buttons agree about
  // what "this chart" means.
  const { w, h } = shownSize(svgEl);
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  return new XMLSerializer().serializeToString(clone);
}

/**
 * Rasterise an `<svg>` element to PNG bytes via a canvas. The SVG is
 * self-contained (no external refs) so the canvas isn't tainted and `toBlob`
 * works. Drawn on a white background at `scale`× the size the chart is on
 * screen.
 *
 * `devicePixelRatio` is deliberately NOT part of that. It used to be, which made
 * the SAME chart export at different pixel dimensions depending on the monitor
 * it happened to be displayed on — a file's size should not depend on the screen
 * that made it. It is a screen-rendering concept and has no business in a
 * document asset.
 *
 * @param {SVGElement} svgEl
 * @param {number} [scale=2] - Size multiplier. 1 means exactly what is on screen;
 *   the report exporters ask for 2 because an embedded raster is resampled.
 * @returns {Promise<Uint8Array>}
 */
function svgElToPngBytes(svgEl, scale = 2) {
  return new Promise((resolve, reject) => {
    const svgStr = serializeSvgEl(svgEl);
    const { w, h } = shownSize(svgEl);
    const s = Math.max(0.1, scale);
    const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(w * s);
      canvas.height = Math.round(h * s);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob(async (b) => {
        if (!b) return reject(new Error('canvas toBlob failed'));
        resolve(new Uint8Array(await b.arrayBuffer()));
      }, 'image/png');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('SVG failed to load for rasterisation'));
    };
    img.src = url;
  });
}

/** Download the plot as a vector `.svg` file, at the size it is on screen. */
function savePlotSvg(holder, handle) {
  const svg = holder.querySelector('svg');
  if (svg) downloadFile(`plot-${handle}.svg`, 'image/svg+xml;charset=utf-8', serializeSvgEl(svg));
}

/** Rasterise the plot's SVG to a `.png` and download it. */
function savePlotPng(holder, handle) {
  const svg = holder.querySelector('svg');
  if (!svg) return;
  // 1: the file is the size the chart is on screen. Charts here are resizable by
  // the corner grip, and that grip is the resolution control — the point of being
  // able to drag a chart bigger is to see the size it will export at. Silently
  // doubling it meant the number in the file's properties never matched the one
  // the user had set.
  svgElToPngBytes(svg, 1)
    .then((bytes) => downloadFile(`plot-${handle}.png`, 'image/png', bytes))
    .catch((err) => console.error('[results] PNG export failed', err));
}

/**
 * Convert a tiny subset of Markdown to HTML. Intentionally minimal — enough for
 * analysis notes and captions, with no external dependency. Input is HTML-escaped
 * first, so it is safe for untrusted text.
 *
 * Supported: `# / ## / ###` headings, `**bold**`, `*italic*`, `` `code` ``,
 * blank-line-separated paragraphs.
 *
 * @param {string} md
 * @returns {string} HTML
 */
function renderMiniMarkdown(md) {

  // `_underscore_` emphasis as well as `*asterisk*`: three callers already wrote
  // it that way (Frequencies' mode-tie note, the ACF bound, "the script ran with
  // no printed output") and it rendered as literal underscores on screen.
  // Emphasis requires a boundary on both sides, so `WTSSNR_2` and `my_var_name`
  // stay the identifiers they are rather than turning into italics.
  const inline = (s) =>
    escapeHtml(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/(^|[^\w`])__([^_\n]+)__(?![\w])/g, '$1<strong>$2</strong>')
      .replace(/(^|[^\w`])_([^_\n]+)_(?![\w])/g, '$1<em>$2</em>');

  return md
    .split(/\n{2,}/)
    .map((para) => {
      const heading = para.match(/^(#{1,3})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        return `<h${level}>${inline(heading[2])}</h${level}>`;
      }
      return `<p>${inline(para).replace(/\n/g, '<br>')}</p>`;
    })
    .join('\n');
}
