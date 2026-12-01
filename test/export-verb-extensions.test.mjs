/**
 * @file export-verb-extensions.test.mjs
 * A workspace export verb has to declare what it WRITES, or the file loses its name.
 *
 * ## The report
 *
 * > *"import qpdx has the filetype filter on the browser window set to qpdx but it
 * > expects a .zip file, so it won't open files it is filtering for."*
 *
 * The importer's filter was right; the exporter had named the file wrong on the way
 * out. `PluginActions.wire` registered export verbs with
 * `extensions: verb.needsFile?.extensions` — a straight copy of the line above it in
 * the import branch. But `needsFile` declares what an import verb CONSUMES, and an
 * export verb never has one, so `extensions` was `undefined` for every workspace
 * exporter that has ever existed.
 *
 * `ExportService` reads `spec.extensions[0]` to decide what Save As appends, so the
 * dialog offered no extension at all, and the browser then named the download from its
 * MIME type: `application/zip` → `.zip`. The QDPX importer filters for `.qdpx` and so
 * could not see the file CrossTab had just written. Two halves of one format, unable
 * to exchange a file, with nothing in either half looking wrong on its own.
 *
 * This is a host bug rather than a caqdas one — it would silently do the same to any
 * third-party workspace exporter — so it is pinned at the host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { PluginActions } = await import('../core/plugin-actions.js');

/** Wire a manifest and collect what each registry was handed. */
function wire(verbs) {
  const registered = { importers: [], exporters: [] };
  const sink = (into) => ({ register: (spec) => { into.push(spec); return () => {}; } });
  const actions = new PluginActions({
    loader: { invoke: async () => ({ ok: true }), setActiveInputs() {}, clearActiveInputs() {} },
    menus: sink([]),
    results: { appendError() {} },
    bus: { emit() {}, on() { return () => {}; } },
    importers: sink(registered.importers),
    exporters: sink(registered.exporters),
    outputExporters: sink([]),
    codecs: sink([]),
  });
  actions.wire({
    id: 'test-plugin',
    workspaces: [{ id: 'ws', label: 'WS', verbs }],
  }, 'test');
  return registered;
}

test('THE BUG: an export verb keeps the extensions it declares', () => {
  const { exporters } = wire([
    { id: 'export-qdpx', label: 'QDPX…', run: 'exportQdpx', category: 'export', extensions: ['.qdpx'] },
  ]);
  assert.equal(exporters.length, 1);
  assert.deepEqual(exporters[0].extensions, ['.qdpx'],
    'Save As gets no extension, so the browser names the file from its MIME type');
});

test('…and does not read them from needsFile, which is the import direction', () => {
  // The shape that produced the bug: an export verb carrying needsFile (a plugin author
  // following the import example) must NOT have that treated as what it writes.
  const { exporters } = wire([
    { id: 'export-thing', label: 'Thing…', run: 'exportThing', category: 'export', needsFile: { extensions: ['.zip'] } },
  ]);
  assert.notDeepEqual(exporters[0].extensions, ['.zip'], 'what it reads is not what it writes');
});

test('an import verb still declares what it reads, via needsFile', () => {
  const { importers } = wire([
    { id: 'import-qdpx', label: 'QDPX…', run: 'parseQdpx', category: 'import', needsFile: { extensions: ['.qdpx'] } },
  ]);
  assert.deepEqual(importers[0].extensions, ['.qdpx']);
});

test('the two halves of QDPX agree on the extension, so each can open the other file', async () => {
  // The end the user cares about: the filter the importer applies must match what the
  // exporter writes. Read from the real manifest rather than restated here, or the two
  // could drift apart again with this test still passing.
  const { manifest } = await import('../plugins/builtin-caqdas/index.js');
  const verbs = manifest.workspaces.flatMap((w) => w.verbs ?? []);
  const imp = verbs.find((v) => v.id === 'import-qdpx');
  const exp = verbs.find((v) => v.id === 'export-qdpx');
  assert.deepEqual(exp.extensions, imp.needsFile.extensions);
});

test('every export verb in every built-in declares its extensions', async () => {
  // The invariant: a new export verb that forgets this inherits a file named .zip.
  const { readdirSync, existsSync } = await import('node:fs');
  const missing = [];
  for (const dir of readdirSync('plugins')) {
    const entry = `plugins/${dir}/index.js`;
    if (!existsSync(entry)) continue;
    let mod;
    try { mod = await import(`../${entry}`); } catch { continue; }
    for (const w of mod.manifest?.workspaces ?? []) {
      for (const v of w.verbs ?? []) {
        if (v.category === 'export' && !(v.extensions?.length)) missing.push(`${dir}:${v.id}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'these exports will be saved without an extension');
});
