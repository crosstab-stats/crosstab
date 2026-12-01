/**
 * @file roundtrip-harness.test.mjs
 * The harness has to actually do the thing it claims to measure.
 *
 * ## What was wrong
 *
 * `.crosstab` round trips reported CLEAN for several runs while never opening the bundle.
 * The driver clicked the "Project bundle" item on the project manager's Open rail, which
 * only SELECTS that provider - the button that opens a file lives in the pane it reveals.
 * Then it waited on:
 *
 *     projectName(ct) !== before || ct.datasets.list().length > 0
 *
 * The right-hand side is true of the project being replaced, so the wait returned at once
 * and the comparison ran against the untouched project. Every dimension matched, because
 * it was comparing a project with itself.
 *
 * It was caught only because `output` was in the diff: once the Output pane was cleared
 * before the open, "2 out, 0 back" was reported even after the bundle demonstrably
 * carried output. That is a negative control doing its job - the one dimension whose
 * before-state had been destroyed was the one that could tell the difference.
 *
 * ## What these tests pin
 *
 * A false pass in a test harness is worse than a failure: it reports confidence it has
 * not earned, and it does so quietly. So the two properties that were missing are checked
 * at the source level - there is no DOM and no app here, and what is being asked is
 * precisely whether a particular line was written.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from '../core/plugin-modules.js';

const SRC = stripComments(readFileSync('scripts/roundtrip-drive.mjs', 'utf8'));

/** One named function's body, comments already gone. */
function fn(name) {
  const i = SRC.indexOf(`function ${name}(`);
  assert.notEqual(i, -1, `${name} is gone or renamed - this guard is measuring nothing`);
  // Start at the brace that opens the BODY, not the first brace after the name: a
  // destructured parameter (`{ keep = false } = {}`) is a brace that opens and closes
  // inside the signature, and scanning from there returns an empty body that matches
  // nothing - which is a guard that silently measures nothing, the very thing this file
  // exists to catch.
  const sig = SRC.indexOf(') {', i);
  assert.notEqual(sig, -1, `${name} has no body`);
  let depth = 0;
  for (let j = sig + 2; j < SRC.length; j++) {
    if (SRC[j] === '{') depth += 1;
    else if (SRC[j] === '}') {
      depth -= 1;
      if (depth === 0) return SRC.slice(i, j + 1);
    }
  }
  throw new Error(`${name} never closes`);
}

const openBundle = fn('openBundleThroughManager');

test('THE BUG: the bundle open clicks the pane button, not just the rail', () => {
  assert.match(openBundle, /proj__add/, 'the rail item only selects the provider');
  assert.match(openBundle, /ctpm__railitem/, 'and the rail still has to be selected first');
});

test('its wait cannot be satisfied by the project it is replacing', () => {
  assert.ok(
    !/datasets\.list\(\)\.length/.test(openBundle),
    'datasets exist before the open, so this can never be the tell',
  );
  assert.match(
    openBundle,
    /Opened project bundle/,
    "wait on the handler's own confirmation, which exists only after openBundle resolved",
  );
});

test('a wait that times out is an error, not a shrug', () => {
  // `until` resolves to a falsy value on timeout. Ignoring that is how a missing button
  // becomes a clean run.
  const waits = (openBundle.match(/await until\(/g) ?? []).length;
  const throws = (openBundle.match(/throw new Error/g) ?? []).length;
  assert.ok(waits >= 2, 'the open waits for the pane and for the open itself');
  assert.ok(throws >= waits, `${waits} waits but only ${throws} throws - a timeout would pass`);
});

test('the confirmation line is not counted as project output', () => {
  // It is present after every open and absent before every one, so left in it would
  // report a block the bundle never carried - a finding that is purely the harness.
  const run = fn('runBundle');
  assert.match(run, /after\.outputs = .*Opened project bundle/s);
});

test('the Output pane is emptied before the open, or the result means nothing', () => {
  // The negative control. Opening a project does not clear Output, so without this the
  // blocks on screen afterwards could equally be restored or merely never removed - and
  // the harness would report "output survives" either way.
  const run = fn('runBundle');
  assert.match(run, /results\.clear\(\)/);
  const clearAt = run.indexOf('results.clear()');
  const openAt = run.indexOf('openBundleThroughManager');
  assert.ok(clearAt !== -1 && openAt !== -1 && clearAt < openAt, 'clearing must come BEFORE the open');
});

test('the QDPX import waits for a coding the seed did not make', () => {
  // Same defect, found by looking for it elsewhere after the bundle one: the seeded
  // segments are still in the store at import time, so `length > 0` waits for nothing.
  assert.match(SRC, /qdpxSeeded/, 'the seeded ids have to be remembered to be excluded');
  assert.ok(
    !/list\(OWNER, 'segments'\)\.length > 0/.test(SRC),
    "a count that is already non-zero is not a signal that an import finished",
  );
});
