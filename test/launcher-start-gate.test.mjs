/**
 * @file launcher-start-gate.test.mjs
 * The launcher's footer during cataloguing — a button that looked live and was not.
 *
 * Reported by the owner with a screenshot of "Cataloguing plugins… 15/67": *"can the
 * 'start crosstab' button be grayed out? it doesn't respond to clicks during that time
 * and it can take long enough to catalog 67 plugins now that the delay can be
 * confusing."*
 *
 * The cause is structural rather than cosmetic, which is why it is worth a guard: the
 * footer's click listeners are attached at the BOTTOM of `#render`, after the `await` on
 * `primeCatalog`. Everything before that point is markup with nothing behind it. So the
 * fix is not "style it as busy" — it is to disable the controls for exactly the window
 * in which they cannot work, and that window is defined by where the await sits.
 *
 * What a node test can hold onto is the ordering and the `finally`, both of which are
 * invisible when they break: a Start button that silently swallows clicks looks like a
 * slow app, and a catalogue that throws without re-enabling looks like a frozen one.
 * The behaviour was measured in a browser (see `docs/TESTING.md`); these are the
 * properties that must not be refactored away.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync('core/launcher.js', 'utf8');
/** Comments are not code — this file explains at length what it deliberately does not do. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('the footer is disabled BEFORE the catalogue is awaited, not after', () => {
  // Order is the whole assertion. Disabling after the await would disable nothing: by
  // then the listeners are attached and the buttons already work.
  const disableAt = CODE.indexOf('b.disabled = true;');
  // The PROGRESS-reporting call. There is a second, argument-less `primeCatalog()`
  // earlier in the file (the preset path), and anchoring on the bare name found that
  // one — a guard that passed while measuring the wrong await.
  const awaitAt = CODE.indexOf('await this.#plugins.primeCatalog((done, total)');
  assert.ok(disableAt > 0, 'the footer buttons should be disabled somewhere');
  assert.ok(awaitAt > 0, 'the catalogue is still awaited here');
  assert.ok(disableAt < awaitAt, 'disabled before the await, or the gate covers nothing');
});

test('it covers every footer control, not just the one that was reported', () => {
  // Cancel ("← Back to project") is attached in the same place and was equally dead.
  // Selecting the footer rather than naming Start is what keeps a third button honest.
  assert.match(CODE, /querySelectorAll\('\.ctl__footer button'\)/);
});

test('a catalogue that throws still hands the buttons back', () => {
  // Otherwise a failed probe leaves the launcher with a dead Start button and no way
  // out — a worse outcome than the bug being fixed. A partial catalogue is startable:
  // the picker renders what was found.
  const at = CODE.indexOf('await this.#plugins.primeCatalog((done, total)');
  const after = CODE.slice(at, at + 500);
  assert.match(after, /\} finally \{[\s\S]*b\.disabled = false;/);
});

test('the disabled button says WHY, and the reason is a live region', () => {
  // A disabled control with no stated reason is a dead end, and the progress line sits
  // in a different column. `aria-describedby` puts it one tab-stop away; `aria-live`
  // means the count is announced as it climbs rather than being a silent wait.
  assert.match(CODE, /setAttribute\('aria-describedby', 'ctl-progress'\)/);
  assert.match(CODE, /removeAttribute\('aria-describedby'\)/, 'and withdrawn when it no longer applies');
  assert.match(SRC, /class="ctl__indicator" id="ctl-progress" role="status" aria-live="polite"/);
});

test('the disabled state is dimmed with colour, never opacity', () => {
  // The project rule, and the measurement behind applying it here: at `opacity: .6` the
  // white label over the accent fill composited to 1.78:1 against its own button —
  // unreadable, in the one window where the reader is staring at it. #3a444e on #c7d0d8
  // is 6.35:1.
  const rule = CODE.match(/\.ctl__start:disabled \{[^}]*\}/);
  assert.ok(rule, '.ctl__start:disabled should still be declared');
  assert.ok(!/opacity/.test(rule[0]), 'dim with size and colour, never opacity');
  assert.match(rule[0], /background: #c7d0d8/);
  assert.match(rule[0], /color: #3a444e/);
  // A disabled button still MATCHES :hover — it just cannot be clicked — so the hover
  // rule must not match rather than relying on source order to lose.
  assert.match(CODE, /\.ctl__start:not\(:disabled\):hover/);
});
