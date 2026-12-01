/**
 * @file parquet-crosstab-metadata.test.mjs
 * Parquet has a place to put variable metadata. We were not using it.
 *
 * The round-trip harness measured what each format costs, and Parquet's entry read:
 * variable labels, value labels, measurement level and user-missing codes, all gone.
 * Unlike CSV — which genuinely has nowhere to put them — Parquet carries a
 * `key_value_metadata` block in its footer for exactly this purpose. pandas uses it for
 * its `pandas` key, Arrow for `ARROW:schema`. We wrote nothing, so the loss was ours,
 * not the format's:
 *
 *   > *"We can hardly claim to support a format if the format allows features we are
 *   > dropping."*
 *
 * One key, one versioned JSON document. The two rules that matter are both about NOT
 * breaking files we did not write:
 *
 *  - A foreign file has no such key, and must import exactly as it did before.
 *  - A malformed or future-versioned block must be ignored, never fatal — an import
 *    that would otherwise succeed must not fail over an annotation.
 *
 * And one about not lying: the footer stays the authority on STORAGE. A recorded type
 * may refine what the bytes are (`factor` over a text column is the categorical the
 * writer had) but may never contradict them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { readCrosstabMetadata, applyCrosstabMetadata } =
  await import('../plugins/builtin-parquet-codec/index.js');

/** A footer as hyparquet hands it over. */
const footer = (value) => ({ key_value_metadata: [{ key: 'crosstab', value }] });

const DOC = JSON.stringify({
  version: 1,
  variables: [
    { name: 'site', type: 'factor', label: 'Site visited', measurementLevel: 'nominal', valueLabels: { 1: 'Clinic', 2: 'Call centre' } },
    { name: 'score', type: 'numeric', label: 'Satisfaction', measurementLevel: 'scale' },
    { name: 'coded', type: 'numeric', missingValues: [-99], missingRanges: [[-100, -90]] },
  ],
});

test('THE GAP: labels, value labels, measure and missing codes all come back', () => {
  const rec = readCrosstabMetadata(footer(DOC));
  const out = applyCrosstabMetadata([
    { name: 'site', type: 'string' },
    { name: 'score', type: 'numeric' },
    { name: 'coded', type: 'numeric' },
  ], rec);
  assert.equal(out[0].label, 'Site visited');
  assert.deepEqual(out[0].valueLabels, { 1: 'Clinic', 2: 'Call centre' });
  assert.equal(out[0].measurementLevel, 'nominal');
  assert.equal(out[1].label, 'Satisfaction');
  assert.deepEqual(out[2].missingValues, [-99]);
  assert.deepEqual(out[2].missingRanges, [[-100, -90]]);
});

test('a factor is restored, because a factor IS a text column', () => {
  const out = applyCrosstabMetadata([{ name: 'site', type: 'string' }], readCrosstabMetadata(footer(DOC)));
  assert.equal(out[0].type, 'factor');
});

test('a recorded type never contradicts the bytes', () => {
  // The footer said this column is text. A note claiming it is numeric would make the
  // ingest store Number("Clinic") — the annotation must lose to the file.
  const doc = JSON.stringify({ version: 1, variables: [{ name: 'a', type: 'numeric' }] });
  const out = applyCrosstabMetadata([{ name: 'a', type: 'string' }], readCrosstabMetadata(footer(doc)));
  assert.equal(out[0].type, 'string');
});

test("a file we did not write is untouched — pandas, Arrow, DuckDB, anything", () => {
  for (const meta of [
    {},
    { key_value_metadata: [] },
    { key_value_metadata: [{ key: 'pandas', value: '{"index_columns": []}' }] },
    { key_value_metadata: [{ key: 'ARROW:schema', value: 'base64==' }] },
    null,
    undefined,
  ]) {
    assert.equal(readCrosstabMetadata(meta), null);
  }
  const vars = [{ name: 'a', type: 'numeric' }];
  assert.deepEqual(applyCrosstabMetadata(vars, null), vars, 'with nothing recorded, nothing changes');
});

test('a malformed or future block is ignored, never fatal', () => {
  // An import that would otherwise succeed must not fail over an annotation.
  for (const bad of ['', 'not json', '{', '[]', 'null', '{"version":1}', '{"variables":[]}']) {
    assert.doesNotThrow(() => readCrosstabMetadata(footer(bad)));
    assert.equal(readCrosstabMetadata(footer(bad)), null, `"${bad.slice(0, 12)}" must not be read as ours`);
  }
  assert.equal(readCrosstabMetadata(footer(JSON.stringify({ version: 99, variables: [{ name: 'a' }] }))), null,
    'a version we do not know is a version we do not read');
});

test('a column the block does not mention keeps what the footer said', () => {
  const out = applyCrosstabMetadata([
    { name: 'site', type: 'string' },
    { name: 'extra', type: 'numeric' },
  ], readCrosstabMetadata(footer(DOC)));
  assert.deepEqual(out[1], { name: 'extra', type: 'numeric' }, 'untouched, not blanked');
});

test('a block mentioning a column the file no longer has is harmless', () => {
  const out = applyCrosstabMetadata([{ name: 'score', type: 'numeric' }], readCrosstabMetadata(footer(DOC)));
  assert.equal(out.length, 1, 'the recorded variables do not conjure columns');
  assert.equal(out[0].label, 'Satisfaction');
});

// --- wiring -------------------------------------------------------------------------
// The encode/decode halves above are pure; that the WRITER actually emits the block
// needs the real hyparquet, so it is pinned at the call site and proven end to end by
// the round-trip harness (docs/AUTOMATION.md).

test('the writer passes the block to hyparquet-writer', async () => {
  const { readFileSync } = await import('node:fs');
  const { stripComments } = await import('../core/plugin-modules.js');
  const src = stripComments(readFileSync('plugins/builtin-parquet-codec/index.js', 'utf8'));
  assert.match(src, /kvMetadata:\s*\[\{\s*key:\s*CT_META_KEY/,
    'ParquetWriter takes kvMetadata; without it the footer block is never written');
  assert.match(src, /applyCrosstabMetadata\(/, 'and the reader has to apply it');
});
