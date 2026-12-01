/**
 * @file log-counting.test.mjs
 * Nothing user-facing may be counted by filtering `add*` ops off the raw log.
 *
 * ## The trap
 *
 * The op log is never compacted, deliberately: deletion is a `retract` op, reorder is a
 * `reorder` op, and physical removal is merge-unsafe. One consequence is easy to forget -
 * **an `addDataset` op is not evidence that the dataset exists.** A project that made
 * fifteen datasets and deleted thirteen still carries fifteen `addDataset` ops forever,
 * because that history is the point.
 *
 * So anything that reports a COUNT has to ask the fold, never the raw ops. Found when
 * opening a `.crosstab` holding two datasets announced "15 dataset(s)" - the handler
 * counted `log.filter(o => o.type === 'addDataset').length`, which had quietly been
 * counting a whole session's deleted scratch datasets.
 *
 * It is a cosmetic bug in that one spot and a correctness bug in the general case: the
 * same shape would overstate a row count, a code count or a variable count just as
 * happily, and would do it only for users who delete things - which is to say, after a
 * while, everyone.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { stripComments } from '../core/plugin-modules.js';

/** Every core module, comments stripped - a doc comment explaining this trap must not
 *  itself trip the guard (that has happened repeatedly in this repo). */
const MODULES = readdirSync('core')
  .filter((f) => f.endsWith('.js'))
  .map((f) => [f, stripComments(readFileSync(`core/${f}`, 'utf8'))]);

/**
 * A count taken from a filtered `add*`/`set*` op list. Matches the shape
 * `.filter(... o.type === 'addX' ...).length`, allowing for a bound name or an arrow.
 */
const COUNT_OF_ADD_OPS = /\.filter\([^;]{0,160}?\.type === '(add|set)[A-Za-z]*'[^;]{0,160}?\)\s*\.length/;

test('THE BUG: no core module counts datasets by counting addDataset ops', () => {
  const offenders = MODULES
    .filter(([, src]) => COUNT_OF_ADD_OPS.test(src))
    .map(([name, src]) => `${name}: ${src.match(COUNT_OF_ADD_OPS)[0].slice(0, 90)}`);
  assert.deepEqual(offenders, [], 'ask the fold for a count; the log keeps deleted things on purpose');
});

test('the open-bundle notice counts what arrived', () => {
  const app = stripComments(readFileSync('core/app.js', 'utf8'));
  const i = app.indexOf('Opened project bundle');
  assert.notEqual(i, -1, 'the notice is gone or reworded - this guard is measuring nothing');
  const near = app.slice(Math.max(0, i - 400), i + 200);
  assert.match(near, /dsCount = datasets\.list\(\)\.length/, 'count the live collection');
  assert.ok(!/addDataset/.test(near), 'and not the add-ops, however many of them there are');
});

test('the guard would actually fire on the original line', () => {
  // The negative control. A guard against a shape has to be shown to match that shape,
  // or it is a regex that passes because it matches nothing at all.
  const original = "const dsCount = (bundle.log || []).filter((o) => o.type === 'addDataset').length;";
  assert.match(original, COUNT_OF_ADD_OPS, 'the pattern must match the bug it was written for');
  // ...and not on the legitimate uses nearby: filtering WITHOUT counting is fine, and
  // is what most of these modules do.
  const justFiltering = "const adds = log.filter((o) => o.type === 'addDataset');";
  assert.ok(!COUNT_OF_ADD_OPS.test(justFiltering), 'filtering is not counting');
});
