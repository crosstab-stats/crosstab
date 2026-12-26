/**
 * @file broker-read-ledger.test.mjs
 * #211 — the broker RECORDS which datasets a run read, instead of the log DERIVING it
 * from what the run declared.
 *
 * What is being defended is a saved analysis whose provenance is complete. `datasetIds`
 * has existed since #179, but it was computed from the run's declared inputs — so it was
 * right exactly for runs that read what they declared, and silently short for any run that
 * reached for a dataset imperatively. Short is the bad kind of wrong here: a destructive
 * re-import of the omitted dataset leaves the analysis standing, still showing numbers it
 * can no longer support, and nothing in the project says so.
 *
 * The negative control is the point of this file and is marked below: a run that declares
 * ONE dataset and reads TWO. Derivation and ledger disagree on it, and agree on everything
 * else here — so without it the suite would pass just as happily against the code this
 * replaces.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { datasetsTouched, ReadLedger, PluginBroker } from '../core/plugin-broker.js';
import { datasetIdForName } from '../core/dataset-manager.js';

// =============================================================================
// name → id: one rule, shared by the read and the record of the read
// =============================================================================

const LIST = [{ id: 7, name: 'Matches' }, { id: 12, name: 'Weather' }, { id: 20, name: 'wave 2' }];

test('datasetIdForName matches exactly, then case-insensitively', () => {
  assert.equal(datasetIdForName(LIST, 'Matches'), 7);
  assert.equal(datasetIdForName(LIST, 'WEATHER'), 12);
  assert.equal(datasetIdForName(LIST, '  Matches  '), 7, 'the picker may hand back padding');
});

test('an exact match wins over a case-insensitive one', () => {
  // Two datasets differing only in case is legal, and a qualifier names one of them.
  const both = [{ id: 1, name: 'wave 2' }, { id: 2, name: 'Wave 2' }];
  assert.equal(datasetIdForName(both, 'Wave 2'), 2);
  assert.equal(datasetIdForName(both, 'wave 2'), 1);
});

test('an unknown or empty name resolves to nothing, never to the first dataset', () => {
  assert.equal(datasetIdForName(LIST, 'Nope'), null);
  assert.equal(datasetIdForName(LIST, ''), null);
  assert.equal(datasetIdForName(LIST, null), null);
  assert.equal(datasetIdForName([], 'Matches'), null);
});

// =============================================================================
// Which datasets one call touches
// =============================================================================

const touched = (...args) => [...datasetsTouched(args)].sort();

test('a call with no selector reads the active dataset, spelled as the empty string', () => {
  assert.deepEqual(touched({ variables: ['age', 'income'] }), ['']);
  assert.deepEqual(touched(), ['']);
  assert.deepEqual(touched(undefined), ['']);
});

test('a qualified reference names its own dataset', () => {
  assert.deepEqual(touched({ variables: ['Weather:temp'] }), ['Weather']);
});

test('mixed references name both, and the active one is not lost', () => {
  assert.deepEqual(touched({ variables: ['age', 'Weather:temp'] }), ['', 'Weather']);
});

test('an explicit `dataset` is the base for unqualified names — not the active one', () => {
  // The manager resolves these arguments that way, so the ledger must too. Recording the
  // active dataset here would attribute the read to one that was never touched.
  assert.deepEqual(touched({ dataset: 'Matches', variables: ['shots'] }), ['Matches']);
  assert.deepEqual(touched({ dataset: 'Matches' }), ['Matches']);
});

test('a qualified reference still wins over an explicit `dataset`', () => {
  assert.deepEqual(
    touched({ dataset: 'Matches', variables: ['shots', 'Weather:temp'] }),
    ['Matches', 'Weather'],
  );
});

test('a non-options first argument has no selector (maxOctetLengths takes an array)', () => {
  assert.deepEqual(touched(['name', 'club']), ['']);
  assert.deepEqual(touched('Matches'), ['']);
});

test('the selector is found wherever it sits, not only in the first argument', () => {
  // `maxOctetLengths(names, {dataset})` carries it second, because its first argument is a
  // plain array. A scanner that looked only at `args[0]` would record the ACTIVE dataset
  // for a read of another one — a confident wrong entry in the provenance, which is worse
  // than a missing one: it names a dependency the run does not have and hides the one it
  // does. Matched by SHAPE so a verb that grows a selector later needs no change here.
  assert.deepEqual(touched(['temp'], { dataset: 'Weather' }), ['Weather']);
  assert.deepEqual(touched(['temp'], {}), ['']);
  assert.deepEqual(touched(['temp']), ['']);
});

// =============================================================================
// The ledger itself
// =============================================================================

test('a closed ledger records nothing', () => {
  const led = new ReadLedger();
  assert.equal(led.open, false);
  led.note(7);
  assert.deepEqual(led.take(), []);
});

test('an open ledger records, dedupes, and normalises to strings', () => {
  const led = new ReadLedger();
  led.begin();
  led.note(7);
  led.note('7');
  led.note(12);
  // Strings because that is how the analysis log compares ids: a project whose ids came
  // back from JSON as strings must still match.
  assert.deepEqual(led.take().sort(), ['12', '7']);
});

test('take() closes the ledger, so one run cannot leak its reads into the next', () => {
  const led = new ReadLedger();
  led.begin();
  led.note(7);
  assert.deepEqual(led.take(), ['7']);
  assert.equal(led.open, false);
  led.note(99); // a plugin call after the run finished
  assert.deepEqual(led.take(), [], 'a drained ledger must not reopen itself');
});

test('an unresolvable id is dropped, not recorded as null', () => {
  const led = new ReadLedger();
  led.begin();
  led.note(null);
  led.note(undefined);
  assert.deepEqual(led.take(), []);
});

// =============================================================================
// End to end, through the broker's real dispatch
// =============================================================================

/**
 * Drive a real PluginBroker the way the sandbox does — by posting `{t:'call'}` at the
 * message listener it installs in its constructor.
 *
 * The entry point rather than the method, deliberately: a ledger that worked when called
 * directly would prove nothing about the wrapping in the constructor, and the wrapping is
 * the part that can silently fail to be applied (it has to land AFTER the two
 * cross-dataset overrides, or it wraps a function nobody calls).
 */
function harness({ active = 7 } = {}) {
  const posted = [];
  const contentWindow = { postMessage: (m) => posted.push(m) };
  let listener = null;
  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener: (_type, fn) => { listener = fn; },
    removeEventListener: () => {},
  };
  let activeId = active;
  const data = {
    getColumns: () => Promise.resolve({}),
    getVariableMeta: () => [],
    getRowCount: () => 0,
    setActive: (id) => { activeId = id; },
  };
  let broker;
  try {
    broker = new PluginBroker({
      iframe: { contentWindow },
      services: {
        data,
        datasetRef: { activeId: () => activeId, idForName: (n) => datasetIdForName(LIST, n) },
      },
      onError: () => {},
    });
  } finally {
    globalThis.window = prevWindow;
  }
  const call = async (method, ...args) => {
    listener({
      source: contentWindow,
      data: { __crosstab: 1, t: 'call', id: posted.length + 1, method, args },
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  };
  return { broker, call, posted };
}

test('a read outside a run is not recorded against anything', async () => {
  const h = harness();
  await h.call('data.getColumns', { variables: ['age'] });
  assert.deepEqual(h.broker.takeReads(), [],
    "a workspace's background traffic belongs to no analysis");
});

test('a read inside a run records the active dataset', async () => {
  const h = harness({ active: 7 });
  h.broker.beginReads();
  await h.call('data.getColumns', { variables: ['age'] });
  assert.deepEqual(h.broker.takeReads(), ['7']);
});

test('NEGATIVE CONTROL: a run declaring one dataset and reading two records both', async () => {
  // The case the derived answer gets wrong and the ledger gets right, and the only reason
  // this mechanism exists. Nothing in this run is qualified, so `datasetsNamed(inputs,
  // specs)` — what #179 derived `datasetIds` from — sees a single-dataset run and returns
  // no `datasetIds` at all. The plugin then reaches for Weather imperatively. Unwire the
  // ledger and this asserts ['7']: a saved analysis that a re-import of Weather would
  // never invalidate.
  const h = harness({ active: 7 });
  h.broker.beginReads();
  await h.call('data.getColumns', { variables: ['shots'] }); // the active dataset, Matches
  await h.call('data.getColumns', { dataset: 'Weather', variables: ['temp'] }); // undeclared
  assert.deepEqual(h.broker.takeReads().sort(), ['12', '7']);
});

test('a dataset switched to mid-run is recorded as itself, not as the last one', async () => {
  // Resolution happens AT the read. Resolving "the active one" when the run ended would
  // name Weather for both calls — losing Matches and inventing half a dependency.
  const h = harness({ active: 7 });
  h.broker.beginReads();
  await h.call('data.getColumns', { variables: ['shots'] });
  await h.call('data.setActive', 12);
  await h.call('data.getColumns', { variables: ['temp'] });
  assert.deepEqual(h.broker.takeReads().sort(), ['12', '7']);
});

test('an unknown dataset name contributes nothing', async () => {
  const h = harness({ active: 7 });
  h.broker.beginReads();
  await h.call('data.getColumns', { dataset: 'Ghost', variables: ['x'] });
  assert.deepEqual(h.broker.takeReads(), [],
    'the read itself throws; there is nothing to attribute');
});

test('metadata reads count — a table labelled from a dataset depends on it', async () => {
  const h = harness({ active: 7 });
  h.broker.beginReads();
  await h.call('data.getRowCount');
  assert.deepEqual(h.broker.takeReads(), ['7']);
});
