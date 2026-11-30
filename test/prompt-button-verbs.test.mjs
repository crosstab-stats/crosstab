/**
 * @file prompt-button-verbs.test.mjs
 * A prompt's buttons must name the outcome they cause.
 *
 * ## The report
 *
 * Exporting to a QDPX project raises the passphrase prompt, whose buttons were **Cancel**
 * and **Protect**. The owner, mid-export:
 *
 * > *"'cancel' implies 'cancel the export', that button should probably be 'don't protect'"*
 *
 * It did not cancel the export. `export-service` asks for a passphrase, and on `null`
 * exports the file in the clear — so the button labelled Cancel caused the export to
 * happen, unprotected, which is close to the worst possible misreading for a button whose
 * whole subject is protecting a file you are about to send someone.
 *
 * ## The rule these tests hold
 *
 * The dialog had supported the honest shape since `folder-new` (`skipLabel` → three
 * outcomes), and `selectVariables` had already reasoned its way to the same place for
 * optional inputs — its `noneRow` comment reads *"Cancel does not read as 'no thanks', it
 * reads as 'abandon the analysis'"*. So the principle was established twice and simply
 * not applied everywhere. The rule:
 *
 * **If dismissing a prompt leaves the surrounding operation running, the dismiss button
 * must say what dismissing does — never "Cancel".** Where abandoning the operation is
 * also a sensible thing to want, offer it as its own third button rather than overloading
 * one word with two meanings.
 *
 * Source-level, because this is a correspondence between a label and what the CALLER does
 * with the value, which no unit of either half can see on its own; `copyFor` is also
 * module-private and the dialog needs a DOM, which `node --test` has not got.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from '../core/plugin-modules.js';

const UI = readFileSync('core/passphrase-ui.js', 'utf8');
const EXPORT = readFileSync('core/export-service.js', 'utf8');
const SYNC = readFileSync('core/project-sync.js', 'utf8');

/** One `case 'x':` arm of `copyFor`, comments stripped — an absence assertion here would
 * otherwise match the comment that explains why the thing is absent. */
function arm(purpose) {
  const code = stripComments(UI);
  const i = code.indexOf(`case '${purpose}':`);
  assert.notEqual(i, -1, `copyFor lost its '${purpose}' arm`);
  const rest = code.slice(i + 1);
  const end = rest.search(/\n {4}case '|\n {4}default:/);
  return rest.slice(0, end === -1 ? undefined : end);
}

test('the export prompt offers all three outcomes it actually has', () => {
  const a = arm('export');
  assert.match(a, /okLabel: 'Protect with passphrase'/);
  assert.match(a, /skipLabel: 'Export without protection'/, 'the outcome the owner wanted a button for');
  assert.match(a, /cancelLabel: 'Cancel export'/, 'and Cancel now means what it says');
});

test('export-service tests for the abort BEFORE the truthiness check', () => {
  // Ordering is load-bearing, not style: PASSPHRASE_ABORT is a Symbol, so it is truthy.
  // Under `if (pass)` alone it would be handed to encryptSelfContained AS the passphrase
  // — an export encrypted under a key nobody can retype.
  const code = stripComments(EXPORT);
  const abortAt = code.indexOf('pass === PASSPHRASE_ABORT');
  const truthyAt = code.indexOf('if (pass) {');
  assert.notEqual(abortAt, -1, 'the three-outcome prompt can return PASSPHRASE_ABORT and it is unhandled');
  assert.notEqual(truthyAt, -1);
  assert.ok(abortAt < truthyAt, 'the symbol would be used as a passphrase');
  assert.match(code, /import \{[^}]*PASSPHRASE_ABORT[^}]*\} from '\.\/at-rest\.js'/);
});

test('an offer raised mid-write says "continue", because the write continues', () => {
  // `local-new` fires while a new project is being saved or a copy written. Dismissing
  // leaves that one thing unprotected; it does not stop it.
  const a = arm('local-new');
  assert.match(a, /cancelLabel: 'Continue unprotected'/);
  assert.doesNotMatch(a, /cancelLabel: 'Cancel'/);
  // Deliberately two-button: one caller is a save in flight, and a button that abandoned
  // it would break "everything you do is saved".
  assert.doesNotMatch(a, /skipLabel/, 'a third button here would offer to drop a save');
});

test('the File-menu action keeps plain "Cancel", because there it is true', () => {
  const a = arm('enable-local');
  assert.doesNotMatch(a, /cancelLabel/, 'no relabel needed: dismissing cancels the only thing happening');
  assert.match(stripComments(UI), /'enable-local'/, 'and it is registered as a set-mode purpose');
});

test('the two meanings have two purposes, so one label cannot serve both', () => {
  // The bug this prevents: `local-new` once served both the mid-write offer and the menu
  // action, so no single cancel label could be true in both places.
  const code = stripComments(SYNC);
  assert.match(code, /passphraseFor\(folder \? 'enable' : 'enable-local'\)/, 'the menu action must not reuse local-new');
  const offers = code.match(/passphraseFor\('local-new'\)/g) ?? [];
  assert.equal(offers.length, 3, 'local-new is for the three mid-write offers only');
});

test('every set-mode purpose whose caller proceeds on null declares a cancel label', () => {
  // The invariant, stated once: these are the purposes raised inside an operation that
  // goes ahead regardless. If a new one appears without a cancelLabel, it has inherited
  // the word "Cancel" for an action that does not cancel.
  for (const purpose of ['export', 'local-new', 'folder-new']) {
    assert.match(arm(purpose), /cancelLabel: '/, `'${purpose}' dismisses into a running operation`);
  }
});
