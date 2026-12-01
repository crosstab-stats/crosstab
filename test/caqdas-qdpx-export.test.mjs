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
  // CodeRef only: `VariableRef` carries the same attribute name, and counting those
  // as codings is how this test first broke when variables were added.
  const refs = [...qde.matchAll(/<CodeRef targetGUID="([^"]+)"/g)].map((m) => guidToName.get(m[1]) ?? null);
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

// --- carrying the rest of the dataset (REFI-QDA Variables) -----------------------
//
// Reported after the fixes above: *"demo qual has 'response' and 'site' columns, after
// qpdx round trip it's 'name' and 'source'. 'response' became 'source', 'site' is lost
// entirely."* — *"an exported project isn't of much use if there's actual data loss."*
//
// The archive carried the documents and the coding and nothing else. REFI-QDA keeps
// per-source attributes in `<Variables>` plus a `VariableValue` on each source; the XSD
// (schema.qdasoftware.org, Project v1.0) ends every *SourceType with
// `VariableValue minOccurs=0 maxOccurs=unbounded`, and fixes the Project child order as
// Users?, CodeBook?, Variables?, Cases?, Sources?, …, Description?.
//
// These assert against that order and those elements, because an archive that is merely
// readable BY US is not the point of an interchange format.

const FULL = {
  state: { textColumn: 'response', labelColumn: null },
  meta: [
    { name: 'response', type: 'string' },
    { name: 'site', type: 'factor', valueLabels: { 1: 'Clinic', 2: 'Call centre' }, label: 'Site visited' },
    { name: 'wait_mins', type: 'numeric' },
    { name: 'score', type: 'numeric' },
  ],
};

async function exportFull() {
  const rows = RESPONSES.map((response, i) => ({
    __rid: Number(ridOf(i)), response, site: (i % 2) + 1, wait_mins: 10 + i, score: i === 0 ? 4.5 : null,
  }));
  let written = null;
  const app = {
    state: { read: async () => FULL.state },
    items: {
      list: async (coll) => (coll === 'codes'
        ? CODES.map(({ id, ...fields }) => ({ id, fields }))
        : SEGMENTS.map(({ id, ...fields }) => ({ id, fields }))),
    },
    data: { getVariableMeta: async () => FULL.meta, getRows: async () => rows },
    anchors: { resolve: async (refs, subject) => refs.map((r) => resolveAnchor(r, subject)) },
    assets: { load: async () => null },
    zip: { make: async (files) => { written = files; return new Uint8Array([0]); } },
  };
  await exportQdpx(app);
  return written.find((f) => f.name === 'project.qde').data;
}

test('THE BUG: the other columns travel, as REFI-QDA Variables', async () => {
  const qde = await exportFull();
  const declared = [...qde.matchAll(/<Variable guid="[^"]+" name="([^"]+)" typeOfVariable="([^"]+)"/g)]
    .map((m) => [m[1], m[2]]);
  assert.deepEqual(declared, [['site', 'Text'], ['wait_mins', 'Integer'], ['score', 'Float']],
    'every column beside the documents column must be declared');
  assert.doesNotMatch(qde, /name="response" typeOfVariable/, 'the documents column is the sources, not a variable');
});

test('a factor exports its LABEL, so another tool shows "Clinic" and not "1"', async () => {
  const qde = await exportFull();
  assert.match(qde, /<TextValue>Clinic<\/TextValue>/);
  assert.match(qde, /<TextValue>Call centre<\/TextValue>/);
});

test('numbers keep their type, and Integer is not claimed for a decimal', async () => {
  const qde = await exportFull();
  assert.match(qde, /<IntegerValue>10<\/IntegerValue>/);
  assert.match(qde, /<FloatValue>4.5<\/FloatValue>/);
});

test('an empty cell writes no value at all, rather than an empty one', async () => {
  // `score` is null for every row but the first. A `<FloatValue></FloatValue>` would be
  // a claim that the cell holds something; absence is what the dataset actually says.
  const qde = await exportFull();
  assert.equal((qde.match(/<FloatValue>/g) ?? []).length, 1);
  assert.doesNotMatch(qde, /<FloatValue><\/FloatValue>/);
});

test('the archive says which column the documents came from', async () => {
  const qde = await exportFull();
  assert.match(qde, /<Description>[^<]*response<\/Description>/,
    'without this a round trip cannot restore the column name and has to invent one');
});

test('the Project child order is the one the XSD fixes', async () => {
  const qde = await exportFull();
  // Direct children only. A <Variable> may carry its own <Description> (VariableType
  // allows one), so the nested blocks are emptied before reading the order — the first
  // version of this test failed on a perfectly valid variable label.
  const top = qde
    .replace(/<CodeBook>[\s\S]*?<\/CodeBook>/, '<CodeBook/>')
    .replace(/<Variables>[\s\S]*?<\/Variables>/, '<Variables/>')
    .replace(/<Sources>[\s\S]*?<\/Sources>/, '<Sources/>');
  const order = [...top.matchAll(/<(CodeBook|Variables|Cases|Sources|Description)\b/g)].map((m) => m[1]);
  assert.deepEqual(order, ['CodeBook', 'Variables', 'Sources', 'Description'],
    'ProjectType sequence is Users?, CodeBook?, Variables?, Cases?, Sources?, …, Description?');
});

test('VariableValue sits after the selections, where the XSD puts it', async () => {
  // *SourceType: Description?, PlainTextContent?, PlainTextSelection*, Coding*,
  // NoteRef*, VariableValue* — so a value written before a selection is invalid.
  const qde = await exportFull();
  const doc2 = /<TextSource[^>]*name="Document 2".*?<\/TextSource>/s.exec(qde)[0];
  assert.ok(doc2.indexOf('<PlainTextSelection') < doc2.indexOf('<VariableValue'),
    'VariableValue must come last inside a source');
});

// --- the documents column's own name and label -----------------------------------
//
// REFI-QDA has no field for either: a source's text is just its text. Both ride in the
// project <Description> as a sentence, so another tool shows a human something useful
// and we can still read it back. The wording is therefore fixed rather than free, and
// these pin it — including the case that matters most for interop, an archive from
// another tool whose Description is prose of its own and must NOT be mis-parsed into a
// column name.

const { qdpxDescription, readQdpxDescription } = await import('../plugins/builtin-caqdas/index.js');

test('the description round-trips a column name and its label', () => {
  const meta = [{ name: 'response', label: 'What they said' }];
  const s = qdpxDescription('response', meta);
  assert.match(s, /^Documents exported from the column: response/);
  assert.match(s, /What they said/);
  assert.deepEqual(readQdpxDescription(s), { column: 'response', label: 'What they said' });
});

test('an unlabelled column says only its name', () => {
  const s = qdpxDescription('response', [{ name: 'response' }]);
  assert.deepEqual(readQdpxDescription(s), { column: 'response', label: null });
  // A label identical to the name is noise, not information.
  assert.deepEqual(readQdpxDescription(qdpxDescription('response', [{ name: 'response', label: 'response' }])),
    { column: 'response', label: null });
});

test("another tool's description is not mis-read as one of ours", () => {
  for (const foreign of ['', 'Interviews collected in 2024 by the research team.', 'column: x']) {
    assert.deepEqual(readQdpxDescription(foreign), { column: null, label: null },
      `"${foreign}" must leave the importer to name the column itself`);
  }
});

test('a label containing quotes survives the trip', () => {
  const s = qdpxDescription('q1', [{ name: 'q1', label: 'They said “no”, firmly' }]);
  assert.equal(readQdpxDescription(s).label, 'They said “no”, firmly');
});
