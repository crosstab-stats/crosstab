/**
 * @file plugin-data-api-parity.test.mjs
 * The plugin-facing `app.data.*` surface must not be LESS capable than the manager method
 * of the same name.
 *
 * ## The bug this exists for
 *
 * `DatasetManager.getColumns(o)` has honoured `o.dataset` since #179 — it is how a run
 * reaches across datasets. The plugin-facing `api` built in the same class delegated to
 * `this.active.getColumns(o)` instead, and the active store has no idea what `o.dataset`
 * means, so it silently dropped the selector and answered from the wrong dataset.
 *
 * Both failures were silent, and the second is the worse one:
 *
 *  - `getColumns({dataset:'Weather', variables:['temp']})` → `{}`. The broker's
 *    `#columnsAcross` had been building correct per-dataset requests and handing them to a
 *    surface that ignored them, so a plugin reading columns across datasets got nothing.
 *  - `getVariableMeta({dataset:'Weather'})` → the ACTIVE dataset's variables. The broker's
 *    `#withQualifiedMeta` then relabelled them under Weather's name, inventing variables
 *    that do not exist there and carrying the wrong labels and the wrong designated
 *    missing codes into the run.
 *
 * ## Why a green suite sat on top of it
 *
 * The unit test covering `#columnsAcross` stubs `getColumns` with a dataset-aware fake. The
 * grouping was therefore proved against a double MORE CAPABLE than the real surface, which
 * is the one thing a double must never be. Only running the app found it.
 *
 * ## Why this guard is derived rather than listed
 *
 * It does not hard-code which methods are dataset-aware; it reads that off the source —
 * a method is dataset-aware iff its body resolves through `#storeNamed(o?.dataset)`. So a
 * method that BECOMES dataset-aware later is covered the day it changes, without anyone
 * remembering this file. That matters because opening more of `app.data.*` to a dataset
 * selector is the next piece of work, and this is the trap it will walk into.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { stripComments } from '../core/plugin-modules.js';

// Comment-stripped, because the fix's own comment says the words "this.active.getColumns"
// in order to explain why it is NOT that — and a guard written against raw text matches the
// doc comment explaining its own absence. That has bitten this project repeatedly.
const SRC = stripComments(readFileSync('core/dataset-manager.js', 'utf8'));

/** The `get api()` block — the object literal the broker dispatches into. */
function apiBlock() {
  const start = SRC.indexOf('get api() {');
  assert.ok(start > 0, 'the plugin-facing api block moved; this guard needs re-pointing');
  const end = SRC.indexOf('get transformApi()', start);
  assert.ok(end > start, 'the api block is no longer followed by transformApi');
  return SRC.slice(start, end);
}

/** Method names whose bodies resolve a dataset selector — the dataset-aware set. */
function datasetAwareMethods() {
  const names = new Set();
  // `name(args) {` … `#storeNamed(o?.dataset)` on the following line(s), which is how every
  // one of them is written. Matched as a definition plus its resolver, not as a mention.
  const re = /\n {2}([A-Za-z][A-Za-z0-9_]*)\(([^)]*)\)\s*\{\s*return this\.#storeNamed\(/g;
  for (const m of SRC.matchAll(re)) names.add(m[1]);
  return names;
}

test('the dataset-aware set is non-empty, so this guard cannot pass vacuously', () => {
  const aware = datasetAwareMethods();
  assert.ok(aware.size >= 2, `expected dataset-aware methods, found ${[...aware].join(', ')}`);
  // The two the broker already depends on. Named explicitly so that silently losing the
  // capability registers as a failure here rather than as an empty set that passes.
  assert.ok(aware.has('getColumns'), 'getColumns must honour o.dataset (#179)');
  assert.ok(aware.has('getVariableMeta'), 'getVariableMeta must honour o.dataset (#179)');
});

test('no api entry routes a dataset-aware method through the ACTIVE store', () => {
  const api = apiBlock();
  const offenders = [];
  for (const name of datasetAwareMethods()) {
    // Does the api expose this name at all? If not, plugins cannot reach it and there is
    // nothing to weaken.
    const entry = new RegExp(`\\b${name}:\\s*\\([^)]*\\)\\s*=>\\s*([^,\\n]+)`).exec(api);
    if (!entry) continue;
    if (/this\.active[.?]/.test(entry[1])) offenders.push(`${name} → ${entry[1].trim()}`);
  }
  assert.deepEqual(offenders, [],
    'these drop the dataset selector a plugin passed, and answer from the active dataset instead');
});

test('getColumns and getVariableMeta delegate to the manager, by name', () => {
  // The positive half of the rule above: not merely "not this.active", but actually the
  // dataset-aware method. A delegation to some third thing would pass the negative test.
  const api = apiBlock();
  assert.match(api, /getColumns:\s*\(o\)\s*=>\s*this\.getColumns\(o\)/);
  assert.match(api, /getVariableMeta:\s*\(o\)\s*=>\s*this\.getVariableMeta\(o\)/);
});

test('NEGATIVE CONTROL: the guard fires on the code it was written against', () => {
  // The exact shape of the bug, fed to the same matcher. Without this the test above could
  // be passing because the regex never matches anything, which is how a guard quietly stops
  // guarding — and this file's whole subject is a check that passed while broken.
  const broken = `
  get api() {
    return Object.freeze({
      getColumns: (o) => this.active.getColumns(o),
      getVariableMeta: (o) => this.active?.getVariableMeta(o) ?? [],
    });
  }
  get transformApi() {`;
  const found = [];
  for (const name of ['getColumns', 'getVariableMeta']) {
    const entry = new RegExp(`\\b${name}:\\s*\\([^)]*\\)\\s*=>\\s*([^,\\n]+)`).exec(broken);
    assert.ok(entry, `the matcher failed to find ${name} at all`);
    if (/this\.active[.?]/.test(entry[1])) found.push(name);
  }
  assert.deepEqual(found, ['getColumns', 'getVariableMeta'],
    'the guard must reject the bypass it was written to catch');
});
