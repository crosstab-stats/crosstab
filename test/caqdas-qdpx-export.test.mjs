/**
 * @file caqdas-qdpx-export.test.mjs
 * A QDPX export must contain the project, under the names the user was looking at.
 *
 * ## What was reported
 *
 * The owner coded a 12-row demo qual dataset — five passages, two codes — exported to
 * QDPX, and opened it in NVivo:
 *
 * > *"the data did not appear in nvivo … demo qual has 12 rows with data, nvivo only
 * > sees 5, and only sees 'document 1000000001' rather than the actual data."*
 *
 * Both halves reproduce here, and neither is NVivo's doing — a round-trip back into
 * CrossTab showed the same five documents, because the loss is in what we WRITE.
 *
 *  1. **Only coded rows were exported.** `exportQdpx` skipped any row with no codings
 *     ("only export coded documents"). A QDPX is the whole project, not a report of its
 *     findings: the uncoded material is most of what a project *is* until it has been
 *     worked through, and a collaborator opening the file got a corpus with the
 *     un-analysed part silently removed. Worse, it is invisible — 12 rows in, 5 out, no
 *     warning anywhere.
 *  2. **Documents were named by internal row id.** `Label by: Row number` is the pane's
 *     default and means `labelColumn === null`; the fallback then used `__rid` — a
 *     storage key — so NVivo listed "Document 1000000001". The row NUMBER is what the
 *     pane shows beside each document and what the option promises.
 *
 * The export is run here with the real anchor functions behind `app.anchors` (the
 * bridge shape `caqdas-anchoring.test.mjs` uses), so the selections are resolved the
 * way the app resolves them rather than by a stub that cannot fail.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { exportQdpx, persistableSegment, quoteOf, docTarget } = await import('../plugins/builtin-caqdas/index.js');
const { textRef, resolveAnchor } = await import('../core/anchors.js');

const RESPONSES = [
  'The staff were wonderful, kind and genuinely helpful throughout my visit.',
  'Terrible experience — the waiting was awful and the room felt cold and unwelcoming.',
  'A warm, friendly team made a hard day easier.',
  'Service was slow and disorganised from the start.',
  'Clean, well organised, and the nurse explained everything clearly.',
  'Rude reception and a long wait before anyone spoke to me.',
];
/** Internal row ids are large and opaque — that is the point of the naming test. */
const RID_BASE = 1000000000;
const ridOf = (i) => String(RID_BASE + i + 1);

const CODES = [
  { id: 'c_foo', name: 'foo', color: '#E69F00', group: '', memo: '' },
  { id: 'c_baz', name: 'baz', color: '#56B4E9', group: '', memo: '' },
];

/** A coding over a real passage, anchored the way the Coding pane anchors one. */
function coding(id, row, codeId, needle) {
  const text = RESPONSES[row];
  const lo = text.indexOf(needle);
  assert.notEqual(lo, -1, `fixture: "${needle}" is not in row ${row}`);
  const anchor = {
    kind: 'cell',
    target: docTarget(1, 'response', ridOf(row)),
    ref: textRef(text, lo, lo + needle.length),
  };
  return persistableSegment({ id, doc: ridOf(row), codeId, anchor, quote: quoteOf(anchor) });
}

const SEGMENTS = [
  coding('s1', 1, 'c_baz', 'Terrible'),
  coding('s2', 3, 'c_baz', 'slow and disorganised'),
  coding('s3', 5, 'c_baz', 'Rude reception'),
  coding('s4', 0, 'c_foo', 'wonderful'),
  coding('s5', 4, 'c_foo', 'explained everything clearly'),
];

/** Run the real exporter; return the archive's entries and a parsed view of the XML. */
async function runExport({ labelColumn = null, segments = SEGMENTS } = {}) {
  const rows = RESPONSES.map((response, i) => ({
    __rid: Number(ridOf(i)), response, participant: `P${i + 1}`,
  }));
  let written = null;
  const app = {
    state: { read: async () => ({ textColumn: 'response', labelColumn }) },
    items: {
      list: async (coll) => (coll === 'codes'
        ? CODES.map(({ id, ...fields }) => ({ id, fields }))
        : segments.map(({ id, ...fields }) => ({ id, fields }))),
    },
    data: {
      getVariableMeta: async () => [{ name: 'response' }, { name: 'participant' }],
      getRows: async () => rows,
    },
    // The REAL resolver. A stub that always returned a span would hide the one failure
    // mode this export has: an unresolvable coding is dropped on purpose.
    anchors: { resolve: async (refs, subject) => refs.map((r) => resolveAnchor(r, subject)) },
    assets: { load: async () => null },
    zip: { make: async (files) => { written = files; return new Uint8Array([0]); } },
  };
  const out = await exportQdpx(app);
  const qde = written.find((f) => f.name === 'project.qde').data;
  const guidToName = new Map(
    [...qde.matchAll(/<Code guid="([^"]+)" name="([^"]+)"/g)].map((m) => [m[1], m[2]]),
  );
  const refs = [...qde.matchAll(/targetGUID="([^"]+)"/g)].map((m) => guidToName.get(m[1]) ?? null);
  const byCode = {};
  for (const name of refs) byCode[name] = (byCode[name] ?? 0) + 1;
  return {
    out,
    qde,
    files: written,
    names: [...qde.matchAll(/<TextSource guid="[^"]+" name="([^"]+)"/g)].map((m) => m[1]),
    selections: (qde.match(/<PlainTextSelection /g) ?? []).length,
    byCode,
  };
}

test('THE BUG: every document is exported, not only the coded ones', async () => {
  const { names, files } = await runExport();
  assert.equal(names.length, RESPONSES.length, 'uncoded documents were dropped from the project');
  // And their text really is in the archive — a <TextSource> pointing at a file that
  // was never written would read as fixed while being just as empty.
  const sources = files.filter((f) => f.name.startsWith('Sources/'));
  assert.equal(sources.length, RESPONSES.length);
  assert.ok(sources.some((f) => f.data === RESPONSES[2]), 'an uncoded row exported without its text');
});

test('THE OTHER BUG: documents are named by row number, never by internal row id', async () => {
  const { names } = await runExport();
  assert.deepEqual(names.slice(0, 3), ['Document 1', 'Document 2', 'Document 3']);
  for (const n of names) {
    assert.doesNotMatch(n, /\d{7}/, `"${n}" is a storage key, not a name the user has ever seen`);
  }
});

test('a chosen label column still wins', async () => {
  const { names } = await runExport({ labelColumn: 'participant' });
  assert.deepEqual(names.slice(0, 3), ['P1', 'P2', 'P3']);
});

test('codings survive with their codes, which is what the format is for', async () => {
  const { selections, byCode } = await runExport();
  assert.equal(selections, SEGMENTS.length, 'a coding was dropped');
  assert.deepEqual(byCode, { foo: 2, baz: 3 });
  assert.ok(!('null' in byCode), 'a CodeRef pointed at a guid no <Code> declares');
});

test('an unresolvable coding is dropped, and takes nothing else with it', async () => {
  // Dropping is deliberate (a wrong span in another tool is worse than an absent one),
  // but it must cost exactly one coding — not its document, and not its siblings.
  const orphan = { ...SEGMENTS[0], id: 's_orphan', anchor: { kind: 'cell', target: docTarget(1, 'response', ridOf(2)), ref: textRef('text that is not in any document', 0, 4) }, doc: ridOf(2) };
  const { names, selections, byCode } = await runExport({ segments: [...SEGMENTS, orphan] });
  assert.equal(names.length, RESPONSES.length, 'the document went missing with its coding');
  assert.equal(selections, SEGMENTS.length);
  assert.deepEqual(byCode, { foo: 2, baz: 3 });
});

test('the archive is a QDPX: project.qde first, sources beside it', async () => {
  const { files, out } = await runExport();
  assert.equal(files[0].name, 'project.qde');
  assert.equal(out.mimeType, 'application/zip');
  assert.match(out.filename, /\.qdpx$/);
});
