/**
 * @file scripts/roundtrip-drive.mjs
 * Drives a format out of CrossTab and back in, through the real app, in a real browser.
 *
 * Loaded IN THE PAGE (`await import('/scripts/roundtrip-drive.mjs')`) against a running
 * dev server, with `window.crosstab` as the engine. It cannot live in `npm test`: the
 * thing being tested is the store, and the store is DuckDB-WASM, the codecs are
 * sandboxed plugin frames, and the exporters run in the compute frame. A node harness
 * would have to fake all three, and a round trip through fakes is a round trip through
 * fakes. See `docs/AUTOMATION.md`.
 *
 * The comparison itself is `scripts/roundtrip-oracle.mjs`, which is pure and unit-tested
 * — this file only has to be honest about where it reads from:
 *
 *   BEFORE  the dataset store + the item store, as the app would show them
 *   →       the real exporter, producing real bytes
 *   →       the real File ▸ Import data… path, with only the OS file dialog stubbed
 *   AFTER   the dataset store + the item store again
 *
 * Nothing is read from a parser's return value. The QDPX coding bug — segments returned
 * by the importer and then dropped by `save()` for want of an id — is invisible to any
 * check that stops before the store, and that is the bug this file exists to have
 * caught.
 *
 * Usage in a driven browser:
 *
 *   const rt = await import('/scripts/roundtrip-drive.mjs');
 *   await rt.run(window.crosstab, 'qdpx');     // → { label, findings, ok, report }
 *
 * `cleanUp` removes what the run created; a run leaves the project otherwise untouched.
 */
import { snapshot, diffSnapshots, formatReport, NASTY } from './roundtrip-oracle.mjs';

const OWNER = 'builtin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait for a condition, polling in SHORT bursts — a long await blows the CDP cap. */
async function until(fn, { tries = 40, every = 250 } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  return null;
}

/** Create the fixture dataset and return its id. */
export async function seed(ct, fixture = NASTY) {
  return ct.datasets.createWithData({
    name: fixture.name,
    variables: JSON.parse(JSON.stringify(fixture.variables)),
    columns: JSON.parse(JSON.stringify(fixture.columns)),
  });
}

/** The dataset half of a snapshot, read from the store the way the app reads it. */
export async function snapshotDataset(ct, { records = null } = {}) {
  const variables = ct.datasets.getVariableMeta();
  const rows = await ct.datasets.getRows({
    variables: variables.map((v) => v.name), includeRowId: true, limit: 100000,
  });
  return snapshot({ variables, rows, records });
}

/** Plugin records as CONTENT — ids are ours, not the format's, so they are left out. */
export function readRecords(ct, { sinceIds = null } = {}) {
  const fresh = (coll) => ct.itemStore.list(OWNER, coll)
    .filter((r) => !sinceIds || !sinceIds[coll]?.has(r.id));
  const codeName = new Map(ct.itemStore.list(OWNER, 'codes').map((r) => [r.id, r.fields?.name]));
  return {
    codes: fresh('codes').map((r) => ({ name: r.fields?.name ?? null, color: r.fields?.color ?? null, group: r.fields?.group || '' })),
    codings: fresh('segments').map((r) => ({ code: codeName.get(r.fields?.codeId) ?? null, quote: r.fields?.quote ?? null })),
  };
}

/** Ids present now, so a later read can tell what the import added. */
export function recordIds(ct) {
  return {
    codes: new Set(ct.itemStore.list(OWNER, 'codes').map((r) => r.id)),
    segments: new Set(ct.itemStore.list(OWNER, 'segments').map((r) => r.id)),
  };
}

/** Put a file into the next `<input type=file>` click, and only that. */
function stubFileDialog(bytes, filename, type = 'application/octet-stream') {
  const file = new File([bytes], filename, { type });
  const orig = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function patched() {
    if (this.type === 'file') {
      const dt = new DataTransfer();
      dt.items.add(file);
      Object.defineProperty(this, 'files', { value: dt.files, configurable: true });
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return undefined;
    }
    return orig.apply(this, arguments);
  };
  return () => { HTMLInputElement.prototype.click = orig; };
}

/** Click File ▸ Import data…, choose `match` in the format picker, answer what follows. */
async function importThroughMenu(ct, bytes, filename, match) {
  const restore = stubFileDialog(bytes, filename);
  try {
    const byText = (re) => [...document.querySelectorAll('button')].find((b) => re.test(b.textContent));
    byText(/^\s*File\s*$/).click();
    await sleep(250);
    byText(/Import data/).click();
    const picker = await until(() => document.querySelector('dialog.ct-fmt'));
    if (!picker) throw new Error('the format picker never opened');
    // The list is search-filtered; typing is how a person reaches a format.
    const q = picker.querySelector('input');
    q.value = match;
    q.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(300);
    const row = [...picker.querySelectorAll('button, li')].find((e) => new RegExp(match, 'i').test(e.textContent));
    if (!row) throw new Error(`no "${match}" row in the picker`);
    row.click();
    // Whatever the importer asks next (sheet, missing codes, stack/swap) — answer with
    // the default and keep going; a fixed wait would race the postMessage between them.
    for (let i = 0; i < 6; i++) {
      const dlg = await until(() => [...document.querySelectorAll('dialog.ct-dialog')].find((d) => d.open), { tries: 8 });
      if (!dlg) break;
      dlg.close(dlg.querySelector('button[value="new"]') ? 'new' : 'ok');
      await sleep(400);
    }
    await sleep(1500);
  } finally {
    restore();
  }
}

/**
 * One format's trip. `expected` names the losses that are real and intended; anything
 * else is a finding. A declared loss that stops happening is reported too (see the
 * oracle), so the list cannot rot into a blind spot.
 */
export const ADAPTERS = {
  qdpx: {
    label: 'REFI-QDA / QDPX',
    /** Coding is the point of this format, so the fixture is coded before it travels. */
    async prepare(ct, dsId) {
      const { textRef } = await import('/core/anchors.js');
      const rows = await ct.datasets.getRows({ variables: ['response'], includeRowId: true, limit: 100 });
      await ct.itemStore.put(OWNER, 'codes', 'rt_warm', { name: 'warmth', color: '#E69F00', group: '' });
      await ct.itemStore.put(OWNER, 'codes', 'rt_wait', { name: 'waiting', color: '#56B4E9', group: '' });
      const plan = [[0, 'rt_warm', 'wonderful'], [2, 'rt_warm', 'friendly'], [1, 'rt_wait', 'waiting'], [3, 'rt_wait', 'slow']];
      for (let k = 0; k < plan.length; k++) {
        const [ri, codeId, needle] = plan[k];
        const text = String(rows[ri].response);
        const at = text.indexOf(needle);
        if (at < 0) throw new Error(`fixture drift: "${needle}" is not in row ${ri}`);
        await ct.itemStore.put(OWNER, 'segments', `rt_s${k}`, {
          doc: String(rows[ri].__rid),
          codeId,
          anchor: { kind: 'cell', target: { ds: dsId, column: 'response', rid: String(rows[ri].__rid) }, ref: textRef(text, at, at + needle.length) },
          quote: needle,
        });
      }
      ct.workspaceStore.set(OWNER, 'caqdas-coding', '_default', dsId, { textColumn: 'response', labelColumn: null });
    },
    /** The real exporter in the real compute frame; only Save As is skipped. */
    async exportIt(ct) {
      const res = await ct.loader.invoke('builtin-caqdas', 'exportQdpx', []);
      if (!res || res.data == null) throw new Error('the exporter returned nothing');
      return { bytes: res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data), filename: res.filename };
    },
    async importIt(ct, bytes, filename) {
      await importThroughMenu(ct, bytes, filename, 'QDPX');
      // Opening the Coding tab is part of the import, not an extra step: the archive's
      // codings land in `pendingImport` and only become records when the pane mounts
      // and can bind them to real row ids. A check that stopped before this would
      // report every coding as lost — and a check that did it invisibly would hide a
      // genuine failure to resolve. So it is done explicitly, the way a user does it.
      const tab = [...document.querySelectorAll('button.tab')].find((b) => /Coding/i.test(b.textContent));
      if (!tab) throw new Error('no Coding tab — is builtin-caqdas activated?');
      tab.click();
      await until(() => ct.itemStore.list(OWNER, 'segments').length > 0, { tries: 24, every: 500 });
      await sleep(1000); // let the debounced save flush before reading the store
    },
    /** The import restores the documents column's own name from the archive. */
    rename: {},
    /** The import adds a column of document names. It is the format's bookkeeping, not
     * the dataset's — and it yields to `document_name` when the data already has a
     * column called `name`, which the fixture deliberately does. */
    ignoreColumns: ['name', 'document_name'],
    expected: [
      // The format's own column comes first, so the carried columns shift down one.
      // Position is not content; the names and values are what have to survive.
      { kind: 'column-order' },
      // The standard has nowhere to put a value-label map, so a factor travels as the
      // word the analyst reads and returns as a string column. Stated in the exporter.
      { kind: 'type', column: 'site', detail: 'factor → string' },
      { kind: 'value-labels', column: 'site' },
      // Values follow from the same choice: the label travelled, not the code.
      { kind: 'values', column: 'site' },
      // REFI-QDA has no notion of a user-missing code.
      { kind: 'missing-values', column: 'coded_missing' },
    ],
    needsCoding: true,
  },
};

/** Run one adapter end to end and return its findings. */
export async function run(ct, name, { fixture = NASTY, keep = false } = {}) {
  const adapter = ADAPTERS[name];
  if (!adapter) throw new Error(`no round-trip adapter called "${name}"`);
  const created = [];
  try {
    const dsId = await seed(ct, fixture);
    created.push(dsId);
    if (adapter.prepare) await adapter.prepare(ct, dsId);

    const idsBefore = recordIds(ct);
    const before = await snapshotDataset(ct, {
      records: adapter.needsCoding ? readRecords(ct) : null,
    });

    const { bytes, filename } = await adapter.exportIt(ct);
    await adapter.importIt(ct, bytes, filename ?? `roundtrip.${name}`);

    const after = await snapshotDataset(ct, {
      // Only what the IMPORT added — codes and codings are project-scoped, so the
      // fixture's own records are still sitting there and would double every count.
      records: adapter.needsCoding ? readRecords(ct, { sinceIds: idsBefore }) : null,
    });
    for (const d of ct.datasets.list()) if (!created.includes(d.id)) created.push(d.id);

    const result = diffSnapshots(before, after, {
      expected: adapter.expected ?? [],
      rename: adapter.rename ?? {},
      ignoreColumns: adapter.ignoreColumns ?? [],
    });
    return { ...result, label: adapter.label, bytes: bytes.length, report: formatReport(adapter.label, result) };
  } finally {
    if (!keep) await cleanUp(ct);
  }
}

/** Remove every dataset and record a run created. Safe to call twice. */
export async function cleanUp(ct) {
  for (const d of ct.datasets.list()) {
    try { await ct.datasets.remove(d.id); } catch { /* already gone */ }
  }
  for (const coll of ['segments', 'codes', 'codebooks']) {
    for (const r of ct.itemStore.list(OWNER, coll)) {
      try { await ct.itemStore.remove(OWNER, coll, r.id); } catch { /* ditto */ }
    }
  }
}
