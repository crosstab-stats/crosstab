/**
 * @file project-settings.js
 * The settings that belong to a PROJECT rather than to this browser (#207).
 *
 * ## Why these are not in the settings registry
 *
 * `core/settings.js` holds device preferences: one value per browser, stored in
 * `localStorage`, applying to every project. A project setting is a different kind of
 * thing, and the frequency weight is the clearest example — `core/data-store.js` calls it
 * *"a property of the DATASET, not of a variable and not of the reader, so it is folded
 * from the log like everything else and travels with the project."*
 *
 * That difference is load-bearing rather than taxonomic. Because setting a weight is an
 * **op**, four things are true that a `localStorage` key could not give it:
 *
 *  - it is undoable,
 *  - it shows up in History as a step,
 *  - it exports in the analysis script,
 *  - it merges to collaborators.
 *
 * And the scope is per-DATASET, not per-project: two datasets in one project routinely
 * want different weights, so a single stored value would be wrong even within one project.
 *
 * ## So why surface them on the Settings screen at all
 *
 * Because the owner went looking for the weight there and found silence, and because the
 * answer "it lives somewhere else" is only satisfying if the screen can also take you
 * there — or, better, let you do it. The owner's call (2026-11-03): *"Could we design the
 * project-level settings (such as weights) as viewable/settable in the settings screen,
 * but have a change there emit an op in the project log just like it would if set
 * elsewhere?"*
 *
 * Which is exactly right, and needs no new machinery: a descriptor's `set` calls the same
 * `DataStore#setWeight` the Data menu calls, so the op, the History row, the undo entry
 * and the merge all happen because they always did. The screen becomes a second doorway to
 * one path rather than a second path.
 *
 * ## Why a descriptor list and not a registry
 *
 * There is one of these today. A registry with a declaration schema, keys and a decode
 * step would be a framework for a single item — and the device registry already exists to
 * copy from if a second arrives. What this does provide is the ONE thing that was actually
 * needed: a shape the screen can render without knowing what a weight is, so adding the
 * second costs a descriptor rather than a dialog change.
 */

import { isQuantitative } from './var-role.js';

/** No weight — the stored absence, which is a real answer and not a missing one. */
const NONE = '';

/**
 * The project-scoped settings for what is open right now.
 *
 * Returns `[]` when there is no dataset: the caller renders its own "nothing open" line,
 * because an empty list and a list of controls that cannot act are different states and
 * only one of them should exist (see the guard-vs-missing-state rule).
 *
 * @param {{active: object|null}} datasets the dataset manager
 * @param {{ui?: {selectVariables: Function}}} [deps] the host's dialogs, for a descriptor
 *   whose control is a real picker. Passed in rather than imported: this module must not
 *   depend on the UI layer, and the caller already holds it.
 * @returns {Array<ProjectSetting>}
 */
export function projectSettings(datasets, { ui = null } = {}) {
  const ds = datasets?.active ?? null;
  if (!ds) return [];
  return [weightSetting(ds, ui)].filter(Boolean);
}

/**
 * @typedef {Object} ProjectSetting
 * @property {string} id
 * @property {string} label
 * @property {string} hint
 * @property {'picker'} control     the only kind there is; see settings-screen.js on why
 *   an unrendered second kind is worse than none
 * @property {string} value          currently stored value (`''` for none)
 * @property {string} valueLabel     the value as the row should read it
 * @property {string} pickLabel      the button's text
 * @property {() => Promise<boolean>} pick  open the real control; resolves to whether
 *   anything changed. It performs the write itself, by calling the same method a menu
 *   would — which is what makes the change an op rather than a preference.
 * @property {string} scope          what the change applies to, for the row's subtitle
 * @property {boolean} stale         in force but no longer offered
 * @property {string} staleNote      why, in this setting's own words
 */

/**
 * The active dataset's frequency weight.
 *
 * Eligibility is `isQuantitative`, which is the same test the Data ▸ Weight cases picker
 * applies — it asks for `types: ['numeric']`, and that role admits a variable the file
 * calls Scale even when the importer typed it `factor` (#188, the GSS weight that was
 * unselectable as a weight). Using the same predicate rather than re-deriving one is the
 * point: two definitions of "can this be a weight" is how a screen comes to offer a
 * variable the picker refuses.
 */
function weightSetting(ds, ui) {
  const meta = typeof ds.getVariableMeta === 'function' ? ds.getVariableMeta() : [];
  const eligible = (Array.isArray(meta) ? meta : []).filter((m) => m && isQuantitative(m));
  const current = ds.weightVar ?? NONE;
  const hit = eligible.find((m) => m.name === current);
  return {
    id: 'project.weight',
    label: 'Frequency weight',
    hint: 'Pre-filled into every analysis that takes a weight; you can still untick it for '
      + 'one run. Changing it here is recorded in History like any other step.',
    scope: `the dataset “${ds.name || 'this dataset'}”`,
    // The real variable picker, not a <select>: see pickWeight. The screen renders the
    // value and a button; the picker owns searching, labels and the None row.
    control: 'picker',
    value: current,
    // What the row reads when nothing is open. "No weight" rather than an empty cell,
    // because off is an answer and a blank looks like a question nobody got to.
    valueLabel: current ? labelFor(hit || { name: current }) : 'No weight',
    pickLabel: current ? 'Change…' : 'Choose…',
    pick: () => pickWeight({ ds, ui }),
    // A weight that is set but no longer eligible (its measure changed, say) would
    // otherwise be shown as an ordinary value, with nothing to say why the picker no
    // longer offers it.
    stale: !!current && !hit,
    // What to say about it, because the screen renders project settings without knowing
    // what any of them are.
    staleNote: 'no longer a usable weight',
  };
}

/**
 * Open the frequency-weight picker and apply what comes back.
 *
 * The ONE definition of that picker. Transform ▸ Weight cases… called it inline and the
 * Settings screen grew a `<select>` beside it; on the GSS that select is a 900-row
 * dropdown with no search, which is the thing the picker exists to avoid. Owner: *"for
 * data sets with many variables (gss) this is a big list. Can that be a standard variable
 * picker dialog instead?"* Two surfaces, one picker, so the eligibility rule and the
 * wording cannot drift apart.
 *
 * `types: ['numeric']` is the eligibility rule, and it is the picker's rather than a
 * second one written here — that role admits a variable the file calls Scale even when
 * the importer typed it `factor` (#188, the GSS weight that was unselectable as a
 * weight).
 *
 * Three outcomes, which is why `optional` matters: a variable, *None* (the picker's own
 * first row, because a radio cannot be un-chosen), or Cancel. The last two are different
 * answers — "weight by nothing" and "leave it alone" — and collapsing them would make
 * Cancel the only way out of a weight you had just set.
 *
 * @param {{ds: object, ui: {selectVariables: Function}}} deps
 * @returns {Promise<boolean>} whether the weight was changed
 */
export async function pickWeight({ ds, ui }) {
  if (!ds || !ui?.selectVariables) return false;
  const current = ds.weightVar ?? null;
  const picked = await ui.selectVariables({
    title: 'Weight cases',
    hint: current
      ? `Currently weighting by ${current}. Choose a different variable, or cancel to leave it as it is.`
      : 'Choose the frequency weight. Every analysis that takes a weight will open with it already selected; you can still untick it for one run.',
    multiple: false,
    types: ['numeric'],
    optional: true,
    preselect: current ? [current] : undefined,
    okLabel: 'Weight by this',
  });
  if (picked === null) return false; // cancel — leave it alone
  const next = picked[0] ?? null;
  if ((next ?? null) === current) return false;
  await ds.setWeight(next);
  return true;
}

/** `name` plus its label when it has one, which is how every other variable list reads. */
function labelFor(m) {
  return m.label && m.label !== m.name ? `${m.name} — ${m.label}` : m.name;
}
