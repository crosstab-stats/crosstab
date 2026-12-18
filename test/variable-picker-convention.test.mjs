/**
 * @file test/variable-picker-convention.test.mjs
 * A dialog that asks for a variable uses the shared picker, not a dropdown of everything.
 *
 * This has now been learned twice in the same file. Recode's source used to be a plain
 * `<select>` and was converted, with the reason written into the code it replaced: a
 * dropdown does not scale to a GSS extract's ~900 variables, and its longest option blows
 * out the row. Then the Lag / lead, Difference and Time trend dialogs shipped with three
 * fresh `<select>`s built the same way, and the owner caught it.
 *
 * A dropdown is also worse in a way that outlives the scaling argument: it must have a
 * value, so it defaults to whichever variable happens to come first. On the panel used to
 * test this, "Order by" defaulted to a column of country NAMES — a lag ordered by country,
 * computed without complaint. The picker starts empty, says "Choose a variable…", and the
 * dialog reports what is still unchosen.
 *
 * The check is on source text because these dialogs build their markup as strings and the
 * suite has no DOM. What a DOM cannot be asked here, the browser was: the flow is driven
 * end to end in docs/TESTING.md.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync('core/compute-recode.js', 'utf8');

/**
 * Does this source build `<option>` elements by mapping over a VARIABLE list?
 *
 * Deliberately narrow. A `<select>` over a fixed set — join types, a direction, a
 * measure — is the right control and must not be flagged; the smell is specifically
 * "one option per variable in the dataset".
 */
function variableOptionMaps(src) {
  const hits = [];
  for (const m of src.matchAll(/(\w+)\s*\.map\(\s*\(?\s*(\w+)\s*\)?\s*=>[\s\S]{0,160}?<option/g)) {
    const [, list] = m;
    if (/^(vars|variables|metas|cols|columns)$/i.test(list)) {
      hits.push(src.slice(0, m.index).split('\n').length);
    }
  }
  return hits;
}

test('no dialog here offers a variable through a dropdown of every variable', () => {
  assert.deepEqual(
    variableOptionMaps(SRC),
    [],
    'a variable-list <select> is back — use #varPicker / ui.selectVariables instead',
  );
});

test('NEGATIVE CONTROL: the detector catches the code it was written for', () => {
  // Verbatim the line that shipped in the series dialogs, so the guard is pinned to the
  // real mistake rather than to a tidied-up imitation of it.
  const asShipped = `
    const opts = (sel) => vars.map((m) => \`<option value="\${escapeHtml(m.name)}"\${m.name === sel ? ' selected' : ''}>\${escapeHtml(m.name)}</option>\`).join('');
    dialog.innerHTML = \`<select name="source">\${opts()}</select>\`;`;
  assert.equal(variableOptionMaps(asShipped).length, 1);

  // And must NOT fire on a select over a fixed set of choices, which is a fine control.
  const fixedChoices = `
    <select name="jtype">\${JOIN_TYPES.map((t) => \`<option value="\${t.value}">\${escapeHtml(t.label)}</option>\`).join('')}</select>`;
  assert.deepEqual(variableOptionMaps(fixedChoices), []);
});

test('the series dialogs wire three pickers, and restrict only the one that must be', () => {
  const at = SRC.indexOf('\n  #openSeries(');
  assert.ok(at > 0, '#openSeries is gone');
  const body = SRC.slice(at, SRC.indexOf('\n  #guardData(', at) > at
    ? SRC.indexOf('\n  #guardData(', at) : at + 9000);

  for (const name of ['sourcebtn', 'orderbybtn', 'groupbtn']) {
    assert.match(body, new RegExp(`name: '${name}'`), `${name} is not wired to a picker`);
  }

  // The source is numeric because the op writes a numeric variable — a lagged string
  // would be TRY_CAST to DOUBLE and come back as a column of nulls.
  assert.match(body, /name: 'sourcebtn'[\s\S]{0,400}?types: \['numeric'\]/);
  // Order and unit must NOT be restricted: a time index may be a date or a label, and a
  // unit id is as often a name as a number. Restricting them would hide real choices.
  const orderBlock = /name: 'orderbybtn'([\s\S]{0,400}?)\}\);/.exec(body)[1];
  assert.ok(!/types:/.test(orderBlock), 'order-by must not be type-restricted');
  const groupBlock = /name: 'groupbtn'([\s\S]{0,400}?)\}\);/.exec(body)[1];
  assert.ok(!/types:/.test(groupBlock), 'the unit variable must not be type-restricted');
});

test('nothing is pre-filled from file order — only from the grid selection', () => {
  const at = SRC.indexOf('\n  #openSeries(');
  const body = SRC.slice(at, at + 9000);
  // The source may seed from what the user already selected in the grid. It must not
  // fall back to "the first variable in the dataset", which is how Order by came to
  // default to a country name.
  assert.match(body, /getSelectedVariables/);
  assert.ok(
    !/initial:\s*[^,\n]*vars\[0\]/.test(body),
    'a picker is defaulting to the first variable in the file again',
  );
  // Order-by and the unit start empty, so an unmade choice looks unmade.
  assert.match(body, /name: 'orderbybtn'[\s\S]{0,400}?initial: ''/);
  assert.match(body, /name: 'groupbtn'[\s\S]{0,400}?initial: ''/);
});

test('an unchosen picker is reported, not turned into broken SQL', () => {
  const at = SRC.indexOf('\n  #openSeries(');
  const body = SRC.slice(at, at + 9000);
  // Ticking "within each unit" and choosing nothing must not reach seriesExpr: an empty
  // partition would be PARTITION BY "" (an error), and dropping the clause would give
  // the cross-unit answer the checkbox exists to prevent.
  assert.match(body, /missing\.length\s*\?\s*''/, 'an incomplete recipe still builds an expression');
  assert.match(body, /Still to choose/, 'the preview does not say what is missing');
  assert.match(body, /still to choose/i, 'submitting an incomplete recipe is not refused');
});
