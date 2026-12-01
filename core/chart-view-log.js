/**
 * @file chart-view-log.js
 * A chart's hand-made adjustments, as ops on the one true log.
 *
 * ## Why this exists
 *
 * Dragging a chart's title, legend or plot writes `view.layerOffsets`, and every other
 * chart edit — colours, series order, rotation, plot size — writes somewhere else in the
 * same `view` object. All of it lived ONLY inside the results model, which is saved as
 * the project's `output` blob. That is enough to survive reopening a project and not
 * enough for anything else:
 *
 *  - A `.crosstab` bundle carries no `output` at all, so a shared project arrived with
 *    every chart back at its default layout. Verified by searching an exported bundle:
 *    `layerOffsets` does not appear in it, though `runAnalysis` does. The recipe
 *    travelled and the aesthetic judgement did not — and the judgement is the part
 *    nobody can regenerate for you.
 *  - It could not be undone. Nudge a title and Ctrl+Z reached past it to your last
 *    transform, because the only things undo can see are ops.
 *  - Two co-authors editing the same figure had no merge rule, for the same reason the
 *    plugin set had none before #157: state beside the log is merged by whatever scalar
 *    policy someone invents, and one peer's change silently reverts the other's.
 *
 * This is the same defect and the same fix as the project NAME (#149 A3) and the active
 * plugin set (#157): make it ops.
 *
 * ## The shape
 *
 * One target per chart, `chart:<runId>:<n>`, carrying `setChartView` whose payload is a
 * PATCH — only the view keys that differ from the chart's freshly computed defaults.
 * The fold is last-writer-wins per KEY, in HLC order.
 *
 * A patch, not the whole view, because a view is mostly defaults: `viewFromSpec` fills
 * in shared defaults, the kind's base view, series order and category order. Logging all
 * of it would write a hundred lines to say "the title moved 50 left", and worse, would
 * pin defaults that should keep following the kind if it is improved.
 *
 * Identity is `runId` plus the chart's ordinal WITHIN that run, because a single
 * analysis may emit several figures and the run is the only durable name either of them
 * has. A chart appended outside a run has no such name and is not logged; it is also
 * not a thing any plugin currently produces.
 *
 * ## Deliberately not in History
 *
 * The History panel builds its rows from the data steps and the analysis entries; the
 * undo coordinator enumerates tiers explicitly. This tier is in the second list and not
 * the first — on the owner's call (2026-12-01):
 *
 *   *"if we should expose them in History view is not something I'm comfortable with at
 *   this moment — spammy History view is less useful. Perhaps each chart might some day
 *   grow its own mini-history that filters the OneTrueLog for its edits."*
 *
 * So: undoable, mergeable, portable, and invisible. On-the-log and in-your-face are
 * separate questions, and a per-chart history later is a READER over these same ops —
 * which is exactly why they are ops rather than a blob.
 */

import { liveOps } from './op-log.js';

/** The target one chart's adjustments are filed under. */
export const chartTarget = (runId, ordinal = 0) => `chart:${runId}:${ordinal}`;

/** Is this op part of the chart-view tier? */
export const isChartViewOp = (op) => op?.owner === 'core'
  && op?.type === 'setChartView'
  && typeof op?.target === 'string'
  && op.target.startsWith('chart:');

/** The chart-view tier of a flat log (a bundle import, a merge result). */
export const chartViewOpsOf = (log) => (log ?? []).filter(isChartViewOp);

/**
 * View keys worth recording. Everything else in a view is either derived from the model
 * or a default that should keep tracking the kind.
 *
 * `seriesOrder` and `categoryOrder` are here because a user CAN reorder them and that is
 * a judgement; they are reconciled against the live keys on the way back in, so a patch
 * naming a series the data no longer has cannot break the chart.
 */
export const TRACKED_KEYS = [
  'layerOffsets', 'colors', 'palette', 'seriesOrder', 'categoryOrder',
  'title', 'caption', 'legend', 'width', 'height', 'controls',
];

/** Deep-ish equality good enough for view values (plain data, no cycles). */
function same(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What a view says that its defaults do not — the payload of a `setChartView`.
 *
 * @param {object} view - the live view, after the user's edit
 * @param {object} baseView - the view `viewFromSpec` would build for this chart now
 * @param {string[]} [keys]
 * @returns {object} patch; `{}` when the chart is back at its defaults
 */
export function viewPatch(view, baseView, keys = TRACKED_KEYS) {
  const patch = {};
  for (const k of keys) {
    const v = view?.[k];
    if (v === undefined) continue;
    // An empty offsets map means "reset" — the same as the default, so it is not a patch.
    if (k === 'layerOffsets' && v && Object.keys(v).length === 0) continue;
    if (!same(v, baseView?.[k])) patch[k] = JSON.parse(JSON.stringify(v));
  }
  return patch;
}

/**
 * Fold the tier into `target → patch`, last writer wins PER KEY.
 *
 * Per key rather than per op so two edits to different aspects of one chart compose:
 * recolouring a series and then moving its legend must not undo the recolour, and
 * between two peers each must keep the half the other did not touch.
 *
 * Undone ops are already hidden by {@link liveOps}, so an undone nudge folds away
 * without this needing to know what undo is.
 */
export function foldChartViews(ops) {
  const out = new Map();
  for (const op of liveOps(ops ?? [])) {
    if (!isChartViewOp(op)) continue;
    const patch = op.payload && typeof op.payload === 'object' ? op.payload : null;
    if (!patch) continue;
    const prev = out.get(op.target) ?? {};
    // A key set to null is an explicit RESET — it must erase an earlier value rather
    // than merge under it, or "reset title position" could never be recorded.
    const next = { ...prev };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete next[k];
      else next[k] = v;
    }
    out.set(op.target, next);
  }
  return out;
}

/**
 * Apply folded patches onto a results model in place, by chart identity.
 *
 * The model's own saved view still wins where the log says nothing — a project reopened
 * from storage has both, and they agree. Where the log DOES speak it wins, because it is
 * the thing that merged with a co-author and the thing a bundle carried.
 *
 * @param {Array<object>} model - results blocks
 * @param {Map<string, object>} folded - from {@link foldChartViews}
 * @returns {number} how many charts were adjusted
 */
export function applyChartViews(model, folded) {
  if (!folded || !folded.size) return 0;
  let n = 0;
  const ordinals = new Map(); // runId → how many charts of that run seen so far
  for (const block of model ?? []) {
    if (!block || (block.kind !== 'chart' && block.kind !== 'plot')) continue;
    const runId = block.runId;
    if (!runId) continue;
    const ord = ordinals.get(runId) ?? 0;
    ordinals.set(runId, ord + 1);
    const patch = folded.get(chartTarget(runId, ord));
    if (!patch || !Object.keys(patch).length) continue;
    block.view = { ...(block.view || {}), ...JSON.parse(JSON.stringify(patch)) };
    n += 1;
  }
  return n;
}

/** What a layer is called in a sentence. */
const LAYER_WORDS = { plot: 'chart', legend: 'legend', title: 'title' };

/**
 * A human name for one of these ops, for the Undo/Redo menu.
 *
 * This tier has no History row to borrow a name from — being absent from History is the
 * point of it — so it has to name itself, or the menu shows the op type: "Redo:
 * setChartView" is what it said before this existed.
 *
 * The patch says what changed, so the name is read off its keys rather than stored.
 */
export function describeChartViewOp(op) {
  const patch = op?.payload;
  if (!patch || typeof patch !== 'object') return 'chart edit';
  const keys = Object.keys(patch);
  if (!keys.length) return 'chart edit';
  if (keys.length === 1 && keys[0] === 'layerOffsets') {
    const moved = Object.keys(patch.layerOffsets ?? {});
    if (moved.length === 1) return `move the ${LAYER_WORDS[moved[0]] ?? moved[0]}`;
    if (moved.length === 0) return 'reset chart layout';
    return 'move chart layers';
  }
  if (keys.length === 1) {
    const one = { colors: 'chart colours', palette: 'chart palette', title: 'chart title',
      caption: 'chart caption', legend: 'chart legend', seriesOrder: 'series order',
      categoryOrder: 'category order', width: 'chart size', height: 'chart size' };
    return one[keys[0]] ?? 'chart edit';
  }
  return 'chart edit';
}

/**
 * The ordinal of a chart within its run, for a model being read live.
 *
 * Counted over the model rather than stored on the block, so it cannot drift out of step
 * with the order the blocks are actually in.
 */
export function chartOrdinal(model, block) {
  let ord = 0;
  for (const b of model ?? []) {
    if (b === block) return ord;
    if ((b?.kind === 'chart' || b?.kind === 'plot') && b?.runId === block?.runId) ord += 1;
  }
  return -1;
}
