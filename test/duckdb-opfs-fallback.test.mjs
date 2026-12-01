/**
 * @file duckdb-opfs-fallback.test.mjs
 * When the OPFS database cannot be opened, the ingest path has to hear about it.
 *
 * ## What was wrong
 *
 * Open CrossTab in a second browser window on the same profile - which is how you have
 * two projects open at once - and **every import in that window failed**:
 *
 *     streaming ingest: part "ct_src_…__part0.parquet" failed to write to OPFS
 *
 * Chrome explains it at boot, in the first window's favour:
 *
 *     Access Handles cannot be created if there is another open Access Handle
 *     or Writable stream associated with the same file.
 *
 * The first window holds the sync access handle on `crosstab-duckdb.db`, so every later
 * window's `db.open({path: "opfs://…"})` throws. That was caught and treated as
 * "stay in-memory", which is right - but only the DATABASE heard about it. The ingest
 * path asks `#canUseOpfsHandles()`, which probes a different file and only REGISTERS a
 * handle; registration works fine, so it still answered yes and `beginStreamIngest` kept
 * spilling Parquet parts into a filesystem that database had never opened.
 *
 * Those writes do not throw. `COPY … TO` a registered handle returns happily and leaves
 * **0 bytes on disk**, and the read-back check then rejects the part - three times, and
 * out. A capability answered by the wrong question, which is why the symptom landed four
 * layers away from the cause.
 *
 * ## Why in-memory is the honest answer
 *
 * It is the same path WebKit/iOS has always taken, and per `#warnIfNotDiskBacked` no
 * window is really disk-backed today anyway (duckdb-wasm canonicalises `opfs://name` to
 * `opfs:/name` on write and buffers the database in the wasm heap). The second window is
 * therefore capped by the heap rather than broken.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from '../core/plugin-modules.js';

const SRC = stripComments(readFileSync('core/duckdb-manager.js', 'utf8'));

/** The catch that handles a failed OPFS database open. */
const opfsCatch = (() => {
  const open = SRC.indexOf('await db.open(');
  assert.notEqual(open, -1, 'the OPFS open is gone - this guard is measuring nothing');
  const cat = SRC.indexOf('} catch', open);
  assert.notEqual(cat, -1);
  const end = SRC.indexOf('}', SRC.indexOf('{', cat));
  return SRC.slice(cat, end + 1);
})();

test('THE BUG: a failed OPFS open disables the out-of-core ingest path', () => {
  assert.match(
    opfsCatch,
    /#opfsHandleOk = false/,
    'without this the ingest writes parts into a filesystem the database never opened, '
    + 'they land as 0 bytes, and every import in the window fails',
  );
});

test('the capability getter reports that same flag', () => {
  // `canStreamOutOfCore` is what routing reads; if it were computed separately the fix
  // above would not reach the decision it is meant to change.
  const i = SRC.indexOf('get canStreamOutOfCore()');
  assert.notEqual(i, -1);
  assert.match(SRC.slice(i, i + 120), /return this\.#opfsHandleOk/);
});

test('the probe cannot overwrite a known-false answer', () => {
  // The flag is set during boot and the probe runs after it. If the probe re-measured
  // unconditionally it would answer yes again - registration is not the thing that is
  // broken - and put the window straight back into the failing path.
  const i = SRC.indexOf('async #canUseOpfsHandles()');
  assert.notEqual(i, -1);
  assert.match(
    SRC.slice(i, i + 200),
    /if \(this\.#opfsHandleOk != null\) return this\.#opfsHandleOk/,
    'a cached false must short-circuit the probe',
  );
});

test('a part that will not write says WHY it would not write', () => {
  // The original threw a bare "failed to write to OPFS" after swallowing all three
  // attempts, which is unfalsifiable in the field: truncated flush, lost handle,
  // read-back mismatch and quota refusal all read identically. Diagnosing this one
  // needed the real error, so the error is now kept.
  const i = SRC.indexOf('failed to write to OPFS');
  assert.notEqual(i, -1);
  const near = SRC.slice(Math.max(0, i - 1400), i + 200);
  assert.match(near, /attempts\.push/, 'each attempt records its error');
  assert.match(near, /bytes on disk/, 'and how far the file got, which is the discriminating detail');
  assert.ok(!/\} catch \{\s*try \{ await this\.#db\.dropFile/.test(near), 'no bare catch may swallow it');
});
