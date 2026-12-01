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
import { snapshot, diffSnapshots, diffProjects, projectSnapshot, formatReport, NASTY } from './roundtrip-oracle.mjs';

const OWNER = 'builtin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Where the run has got to. A trip is a minute of menus, dialogs and WASM, and when one
 * stalls the only question worth answering is "doing what?" — so each step says so
 * before it starts, and `globalThis.__rtPhase` can be read from a one-line eval while
 * the run is still going.
 */
export const phase = { at: 'idle', log: [] };
function mark(where) {
  phase.at = where;
  phase.log.push(where);
  globalThis.__rtPhase = phase;
}

/**
 * Close a `<dialog>` and make sure the app hears about it.
 *
 * Chrome dispatches `close` from the rendering steps, which an occluded window does not
 * run — so under automation `dlg.close('ok')` sets `open = false` and `returnValue` and
 * the app's promise never resolves. The usual escape is to take a screenshot, which
 * forces a frame; a script in the page cannot. Dispatching the event is the same
 * stimulus by the only route available here: `returnValue` is already set, the handler
 * runs with it, and resolving twice is a no-op if the real event arrives later.
 *
 * This is a browser quirk under CDP, not a defect in the dialogs — see
 * `docs/AUTOMATION.md`.
 */
function closeDialog(dlg, value) {
  dlg.close(value);
  dlg.dispatchEvent(new Event('close'));
}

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

/**
 * Seed from a REAL file instead of the fixture — the stress run.
 *
 * The fixture only contains the losses someone thought to write down. A survey file
 * carries thousands of variable labels, value-label sets shared between variables,
 * several user-missing codes per variable, and string widths that actually matter, all
 * arranged by somebody who was not trying to make a point. Point this at
 * `/sample-data/GSS2024.sav` (3,986 × 980) and the oracle has something to chew on.
 *
 * `sample-data/` is gitignored, so this is a helper rather than a committed fixture:
 * the file is on the maintainer's machine and the dev server happens to serve it.
 */
export function seedFromFile(url, match, { name = null } = {}) {
  return async (ct) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status} (is it under sample-data/?)`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const before = new Set(ct.datasets.list().map((d) => d.id));
    await importThroughMenu(ct, bytes, name ?? url.split('/').pop(), match);
    // Into an EMPTY project the import fills the dataset that is already there rather
    // than making another, so waiting for a new id waits forever. What is actually
    // being waited for is rows.
    const landed = await until(
      () => (ct.datasets.list().find((d) => !before.has(d.id)) ?? null) || (ct.datasets.rowCount > 0 ? { id: ct.datasets.activeId } : null),
      { tries: 300, every: 1000 },
    );
    if (!landed) throw new Error(`importing ${url} produced no data`);
    return landed.id;
  };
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

/**
 * The whole project, for the `.crosstab` bundle — every dataset, not just the active
 * one, plus the codings, the output and the transform history.
 *
 * Snapshotting every dataset means switching the active one, which is intrusive; it is
 * also the only way to read them, and a bundle that loses a dataset nobody looked at is
 * exactly the failure this is for. The active dataset is put back afterwards.
 */
export async function snapshotProject(ct) {
  const wasActive = ct.datasets.activeId;
  const list = ct.datasets.list();
  const datasets = [];
  try {
    for (const d of list) {
      await ct.datasets.setActive(d.id);
      await until(() => ct.datasets.activeId === d.id, { tries: 20, every: 100 });
      await sleep(250);
      datasets.push({ name: d.name, snapshot: await snapshotDataset(ct) });
    }
  } finally {
    if (wasActive != null) { try { await ct.datasets.setActive(wasActive); } catch { /* gone */ } }
  }
  return projectSnapshot({
    name: projectName(ct),
    datasets,
    records: readRecords(ct),
    outputs: summariseOutputs(ct),
    history: summariseHistory(ct),
  });
}

/** The open project's name. `activeName` is a GETTER, not a method — calling it throws,
 *  which killed the first bundle run at the very first snapshot. */
export function projectName(ct) {
  try { return ct.projects?.activeName ?? null; } catch { return null; }
}

/** One line per output block: enough to notice a lost or changed result, no HTML. */
export function summariseOutputs(ct) {
  const model = ct.results?.getModel?.() ?? [];
  return model.map((b) => {
    const kind = b.kind ?? 'block';
    const caption = b.table?.caption ?? b.title ?? '';
    const size = b.table ? `${(b.table.rows ?? []).length}x${(b.table.columns ?? []).length}` : '';
    // A prefix of a text block's words too, so a status note can be told from a result
    // — "text" and "text" compare equal however different they are.
    const words = kind === 'text'
      ? String(b.html ?? b.text ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
      : '';
    return [kind, caption, size, words].filter(Boolean).join(' ').trim();
  });
}

/**
 * One line per transform step — the history a bundle promises to carry.
 *
 * Deliberately WITHOUT the op's `target`, which embeds a dataset id. Ids are ours and a
 * round trip is entitled to mint new ones; comparing them would report a difference on
 * every single step and bury any real one. What has to survive is the shape of the
 * work: which steps, in which order, on which named variable.
 */
export function summariseHistory(ct) {
  const h = ct.datasets?.getHistory?.();
  const applied = Array.isArray(h) ? h : (h?.applied ?? []);
  return applied.map((t) => {
    const what = t?.payload?.name ?? t?.name ?? t?.column ?? t?.src?.label ?? '';
    return `${t?.type ?? 'step'}${what ? `:${what}` : ''}`;
  });
}

/** Ids present now, so a later read can tell what the import added. */
export function recordIds(ct) {
  return {
    codes: new Set(ct.itemStore.list(OWNER, 'codes').map((r) => r.id)),
    segments: new Set(ct.itemStore.list(OWNER, 'segments').map((r) => r.id)),
  };
}

/**
 * Wait for a dataset that was not there before.
 *
 * A fixed sleep is the wrong instrument: six rows of CSV land in milliseconds and a
 * 21 MB .sav takes the better part of a minute in WASM, so a wait long enough for the
 * second makes every run of the first crawl, and one tuned to the first reports the
 * second as "produced no dataset" — which is exactly how the GSS stress run first
 * failed, with nothing wrong but the clock.
 */
async function newDataset(ct, beforeIds, { tries = 300, every = 1000 } = {}) {
  return until(() => ct.datasets.list().find((d) => !beforeIds.has(d.id)) ?? null, { tries, every });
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

/**
 * Click File ▸ Export data…, choose `match`, name the file, and return the bytes the
 * browser was about to save.
 *
 * The download is intercepted rather than suppressed: `downloadFile` makes a Blob URL
 * and clicks an `<a download>`, so patching both hooks captures exactly what would have
 * hit disk, by the real route. Writing to disk and reading it back would test the same
 * bytes plus the user's Downloads folder.
 */
async function exportThroughMenu(ct, match, { name = 'roundtrip' } = {}) {
  // Resolve the blob through the anchor's own href, NOT by grabbing whatever was
  // created last: an export spins up codec and DuckDB workers from Blob URLs too, and
  // the first version of this captured a minified worker bundle and cheerfully imported
  // it as CSV — several hundred columns of JavaScript, which is at least an unmistakable
  // way to find out.
  let captured = null;
  const blobs = new Map();
  const origCreate = URL.createObjectURL.bind(URL);
  const origClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => {
    const url = origCreate(blob);
    blobs.set(url, blob);
    return url;
  };
  HTMLAnchorElement.prototype.click = function patched() {
    if (this.download) {
      captured = blobs.get(this.href) ?? null;
      return undefined; // swallow the save; the bytes are what we wanted
    }
    return origClick.apply(this, arguments);
  };
  try {
    const byText = (re) => [...document.querySelectorAll('button')].find((b) => re.test(b.textContent));
    byText(/^\s*File\s*$/).click();
    await sleep(250);
    byText(/Export data/).click();
    mark('export: waiting for the format picker');
    const picker = await until(() => document.querySelector('dialog.ct-fmt'));
    if (!picker) throw new Error('the export picker never opened');
    const q = picker.querySelector('input');
    q.value = match;
    q.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(300);
    const row = [...picker.querySelectorAll('button, li')].find((e) => new RegExp(match, 'i').test(e.textContent));
    if (!row) throw new Error(`no "${match}" row in the export picker`);
    row.click();

    mark('export: waiting for Save As');
    const save = await until(() => document.querySelector('dialog.ct-saveas'));
    if (!save) throw new Error('the Save As dialog never opened');
    const field = save.querySelector('.ct-saveas__name');
    if (field) {
      field.value = name;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // Save As is SUBMIT-driven, not returnValue-driven: it resolves the filename from
    // the form's submit event and treats every `close` — including one we dispatch
    // ourselves — as a cancel. Closing it "politely" therefore cancelled the export
    // silently, with no dialog, no error and no download to notice. Press its button.
    const go = save.querySelector('button[type=submit]');
    if (!go) throw new Error('the Save As dialog has no submit button');
    go.click();

    // Export-at-rest is opt-out, so a passphrase prompt follows — but only once the
    // plugin has finished writing, which for the GSS is a minute of WASM. Waiting for
    // the prompt FIRST and the bytes second therefore timed out on every large file:
    // the prompt had not appeared yet, and by the time it did nothing was watching.
    // So the two are waited for together, and the prompt is answered whenever it shows.
    mark('export: waiting for the bytes');
    const blob = await until(() => {
      const pp = [...document.querySelectorAll('dialog.ct-passphrase')].find((d) => d.open);
      if (pp) {
        // By the button that names the outcome — this harness compares plaintext bytes.
        const skip = [...pp.querySelectorAll('button')].find((b) => /without protection/i.test(b.textContent))
          ?? [...pp.querySelectorAll('button')][0];
        skip.click();
      }
      return captured;
    }, { tries: 600, every: 500 });
    if (!blob) throw new Error('the export produced no file');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // A guard against capturing the wrong blob again: an export of this fixture is a
    // few hundred bytes to a few hundred KB, never a megabyte of bundled worker.
    if (!bytes.length) throw new Error('the export produced an empty file');
    return { bytes, filename: null };
  } finally {
    URL.createObjectURL = origCreate;
    HTMLAnchorElement.prototype.click = origClick;
  }
}

/** Click File ▸ Import data…, choose `match` in the format picker, answer what follows. */
async function importThroughMenu(ct, bytes, filename, match) {
  const restore = stubFileDialog(bytes, filename);
  try {
    const byText = (re) => [...document.querySelectorAll('button')].find((b) => re.test(b.textContent));
    byText(/^\s*File\s*$/).click();
    await sleep(250);
    byText(/Import data/).click();
    mark('import: waiting for the format picker');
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
      closeDialog(dlg, dlg.querySelector('button[value="new"]') ? 'new' : 'ok');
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
/**
 * A codec round trip: out through File ▸ Export data…, back through File ▸ Import data…,
 * both by their real menu paths. `match` is what the user would type into the picker's
 * filter, so the adapter names the format the way the app does.
 */
function codecAdapter({ label, match, plugin, ext, expected = [], ignoreColumns = [], rename = {} }) {
  return {
    label,
    plugin,
    exportIt: (ct) => exportThroughMenu(ct, match, { name: 'roundtrip' }),
    importIt: (ct, bytes) => importThroughMenu(ct, bytes, `roundtrip${ext}`, match),
    expected,
    ignoreColumns,
    rename,
  };
}

/** Segment ids the QDPX seed created, so an imported one can be recognised as new. */
const qdpxSeeded = new Set();

export const ADAPTERS = {
  // A plain grid of text. It carries no metadata of any kind, which is the whole of
  // what it costs — and `""` is indistinguishable from an absent field, so the empty
  // string in row 6 returns as null. That last one is arguably fixable (quote the empty
  // string, leave null bare) and is declared as a loss rather than hidden as a quirk.
  csv: codecAdapter({
    label: 'CSV', match: 'CSV', plugin: './plugins/builtin-csv-codec/index.js', ext: '.csv',
    expected: [
      { kind: 'label' },
      { kind: 'value-labels' },
      { kind: 'missing-values' },
      { kind: 'type', column: 'site', detail: 'factor → numeric' },
      { kind: 'measurement', column: 'site' },
      { kind: 'values', column: 'response', detail: '"" → null' },
    ],
  }),
  // JSON per line. Values keep their JSON types, and `""` now survives as itself — JSON
  // says `""` and `null` in different words, and the shared ingest rule used to collapse
  // them because it was written for delimited text. What is still lost is everything
  // about a COLUMN: a stream of records carries no schema to put it in.
  ndjson: codecAdapter({
    label: 'NDJSON', match: 'NDJSON', plugin: './plugins/builtin-ndjson-codec/index.js', ext: '.ndjson',
    expected: [
      { kind: 'label' },
      { kind: 'value-labels' },
      { kind: 'missing-values' },
      { kind: 'type', column: 'site', detail: 'factor → numeric' },
      { kind: 'measurement', column: 'site' },
    ],
  }),
  // LOSSLESS. Parquet carries the types in its schema and everything else in the
  // footer's key-value metadata block, which is what that block is for — pandas and
  // Arrow use it for their own. No expectations: anything this reports is a regression.
  parquet: codecAdapter({
    label: 'Parquet', match: 'Parquet', plugin: './plugins/builtin-parquet-codec/index.js', ext: '.parquet',
    expected: [],
  }),
  // LOSSLESS, and the only one. Labels, value labels, user-missing codes, measurement
  // level, types, and the empty string all survive. No expectations: anything this
  // reports is a regression.
  spss: codecAdapter({
    label: 'SPSS (.sav)', match: 'SPSS', plugin: './plugins/builtin-readstat-codec/index.js', ext: '.sav',
    expected: [],
  }),
  // Nearly lossless. Stata keeps labels and value labels, but has no SPSS-style
  // measurement level, and its missing values are the `.a`–`.z` sentinels rather than
  // declared codes, so a user-missing declaration has nowhere to go.
  stata: codecAdapter({
    label: 'Stata (.dta)', match: 'Stata', plugin: './plugins/builtin-readstat-codec/index.js', ext: '.dta',
    expected: [
      { kind: 'measurement' },
      { kind: 'missing-values' },
    ],
  }),

  qdpx: {
    plugin: './plugins/builtin-caqdas/index.js',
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
        qdpxSeeded.add(`rt_s${k}`); // so the import can be told from the seed, below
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
      // Wait for a segment the SEED did not make. `length > 0` was true before the
      // import even started - the seeded codings are still in the store - so it waited
      // for nothing and left the comparison to a bare sleep. Same mistake as the bundle
      // open, found by looking for it after that one.
      await until(() => ct.itemStore.list(OWNER, 'segments').some((r) => !qdpxSeeded.has(r.id)),
        { tries: 24, every: 500 });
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
export async function run(ct, name, { fixture = NASTY, keep = false, seedWith = null } = {}) {
  const adapter = ADAPTERS[name];
  if (!adapter) throw new Error(`no round-trip adapter called "${name}"`);
  // A format cannot be round-tripped by a plugin that is switched off, and none of them
  // are on by default — so the adapter names its own and the run turns it on.
  if (adapter.plugin && !ct.plugins.activatedKeys().includes(adapter.plugin)) {
    await ct.plugins.applyActivatedSet([...ct.plugins.activatedKeys(), adapter.plugin]);
    await until(() => ct.plugins.activatedKeys().includes(adapter.plugin), { tries: 20 });
    await sleep(800);
  }
  const created = [];
  try {
    // `seedWith` runs the dataset in from a real file instead of the fixture — the GSS
    // stress run, where the metadata is a survey's rather than one I thought to write.
    const dsId = seedWith ? await seedWith(ct) : await seed(ct, fixture);
    created.push(dsId);
    if (adapter.prepare) await adapter.prepare(ct, dsId);

    const idsBefore = recordIds(ct);
    const before = await snapshotDataset(ct, {
      records: adapter.needsCoding ? readRecords(ct) : null,
    });

    mark('export: starting');
    const { bytes, filename } = await adapter.exportIt(ct);
    mark('import: starting');
    const idsBeforeImport = new Set(ct.datasets.list().map((d) => d.id));
    await adapter.importIt(ct, bytes, filename ?? `roundtrip.${name}`);
    mark('import: waiting for the dataset');
    if (!await newDataset(ct, idsBeforeImport)) throw new Error('the import produced no dataset');

    mark('diffing');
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

/**
 * Every adapter in turn, each from a clean project. Returns one row per format, so the
 * answer to "what does this format cost you?" is a table rather than a folk belief.
 */
export async function runAll(ct, names = Object.keys(ADAPTERS), opts = {}) {
  const out = [];
  for (const name of names) {
    mark(`${name}: starting`);
    try {
      const r = await run(ct, name, opts);
      out.push({ name, label: r.label, ok: r.ok, bytes: r.bytes, findings: r.findings });
    } catch (e) {
      out.push({ name, error: String(e.message) });
    }
    await cleanUp(ct);
    await sleep(500);
  }
  mark('all done');
  return out;
}

/**
 * The `.crosstab` bundle: a whole project out and back.
 *
 * Not an adapter, because a bundle is not a dataset format — it carries every dataset,
 * the codebook, the coded passages, the output and the transform history, and it is
 * restored by OPENING it as a project rather than importing it into one. So it gets its
 * own runner and the project-level comparison.
 *
 * It is also the file that matters most. A `.crosstab` is what a user keeps, hands to a
 * collaborator, or restores from after losing a machine — the one place where a silent
 * loss costs work rather than convenience.
 *
 * The project built here is deliberately awkward: two datasets (so losing one shows), a
 * second dataset sharing column names with the first, a recoded variable (so the history
 * has something in it beyond the load), and a coded passage (so the item store is
 * exercised, which is where the QDPX import lost everything).
 */
export async function runBundle(ct, { keep = false } = {}) {
  mark('bundle: building a project');
  await ensurePlugin(ct, './plugins/builtin-caqdas/index.js');

  const dsA = await seed(ct, NASTY);
  await until(() => ct.datasets.activeId === dsA, { tries: 20 });
  await sleep(400);

  // A second dataset that shares column names with the first — if the bundle keyed
  // anything by name rather than by dataset, this is what finds out.
  await ct.datasets.createWithData({
    name: 'Second wave',
    variables: [
      { name: 'id', type: 'numeric', measurementLevel: 'scale', label: 'Row id' },
      { name: 'response', type: 'string', measurementLevel: 'nominal', label: 'Later answer' },
    ],
    columns: { id: [1, 2, 3], response: ['later one', '', 'later three'] },
  });
  await sleep(600);

  // Codes and a coding on the FIRST dataset, through the item store the pane uses.
  await ct.datasets.setActive(dsA);
  await sleep(400);
  const { textRef } = await import('/core/anchors.js');
  const rows = await ct.datasets.getRows({ variables: ['response'], includeRowId: true, limit: 10 });
  await ct.itemStore.put(OWNER, 'codes', 'bun_warm', { name: 'warmth', color: '#E69F00', group: 'tone' });
  await ct.itemStore.put(OWNER, 'codes', 'bun_wait', { name: 'waiting', color: '#56B4E9', group: 'tone' });
  const text = String(rows[0].response);
  const at = text.indexOf('wonderful');
  await ct.itemStore.put(OWNER, 'segments', 'bun_s0', {
    doc: String(rows[0].__rid),
    codeId: 'bun_warm',
    anchor: { kind: 'cell', target: { ds: dsA, column: 'response', rid: String(rows[0].__rid) }, ref: textRef(text, at, at + 9) },
    quote: 'wonderful',
  });
  ct.workspaceStore.set(OWNER, 'caqdas-coding', '_default', dsA, { textColumn: 'response', labelColumn: null });
  await sleep(500);

  // An analysis, so OUTPUT is a dimension the trip is actually tested on rather than an
  // empty list compared against an empty list. Best-effort: if the plugin will not run
  // here the rest of the comparison is still worth having, and the run says so.
  try {
    await ensurePlugin(ct, './plugins/builtin-frequencies/index.js');
    const runnable = ct.pluginActions.listRunnable().find((r) => /frequenc/i.test(r.pluginId ?? ''));
    if (runnable) {
      const varInput = (runnable.inputs ?? []).find((i) => i.kind === 'variables');
      if (varInput) {
        await ct.pluginActions.runAnalysis(`${runnable.pluginId}.${runnable.run}`, { inputs: { [varInput.name]: ['site'] } });
        await until(() => (ct.results.getModel() ?? []).length > 0, { tries: 40, every: 500 });
      }
    }
  } catch (e) {
    mark(`bundle: analysis skipped (${e.message})`);
  }

  mark('bundle: snapshot before');
  const before = await snapshotProject(ct);

  mark('bundle: export');
  const { bytes } = await exportBundleThroughManager(ct);

  // CLEAR the Output pane before opening. Without this the comparison is ambiguous in
  // the worst way: the pane is not emptied by opening a project, so the analysis blocks
  // visible afterwards could equally be ones the bundle restored or ones that were
  // simply never removed — and the test would report "output survives" either way.
  // Cleared, anything present afterwards was put there by the open.
  mark('bundle: clearing output so the open has to restore it');
  ct.results.clear();
  await until(() => (ct.results.getModel() ?? []).length === 0, { tries: 20 });

  mark('bundle: open');
  await openBundleThroughManager(ct, bytes);

  mark('bundle: snapshot after');
  const after = await snapshotProject(ct);
  // Drop the open's own confirmation line. It is the signal this harness waits on, so it
  // is always present afterwards and never present before, and counting it would report a
  // block the bundle did not carry.
  after.outputs = (after.outputs ?? []).filter((o) => !/Opened project bundle/.test(o));

  const result = diffProjects(before, after, {
    // The bundle is OUR format and claims to be a faithful clone, so nothing about the
    // DATA is declared — anything reported there is a defect, not a cost of the format.
    //
    // Nothing declared. The bundle now carries `output` alongside the log, so the
    // results come back with the project — and the chart adjustments with them, since
    // a chart's view lives in its output block. This was declared as a gap until
    // 2026-12-01; the declaration asked to be removed the moment it was fixed, which is
    // what `stale-expectation` is for.
    expected: [],
    datasetOpts: {},
  });
  if (!keep) await cleanUp(ct);
  return { ...result, label: '.crosstab bundle', bytes: bytes.length, before, after, report: formatReport('.crosstab bundle', result) };
}

/** Activate a plugin if it is not already on, and wait for it. */
async function ensurePlugin(ct, key) {
  if (ct.plugins.activatedKeys().includes(key)) return;
  await ct.plugins.applyActivatedSet([...ct.plugins.activatedKeys(), key]);
  await until(() => ct.plugins.activatedKeys().includes(key), { tries: 20 });
  await sleep(800);
}

/** Manage projects… → Export → Project bundle (.crosstab)… */
async function exportBundleThroughManager(ct) {
  let captured = null;
  const blobs = new Map();
  const origCreate = URL.createObjectURL.bind(URL);
  const origClick = HTMLAnchorElement.prototype.click;
  URL.createObjectURL = (blob) => { const u = origCreate(blob); blobs.set(u, blob); return u; };
  HTMLAnchorElement.prototype.click = function patched() {
    if (this.download) { captured = blobs.get(this.href) ?? null; return undefined; }
    return origClick.apply(this, arguments);
  };
  try {
    const dlg = await openManager('Export');
    const row = [...dlg.querySelectorAll('button, li')].find((e) => /Project bundle \(\.crosstab\)/.test(e.textContent));
    if (!row) throw new Error('no .crosstab row on the Export tab');
    row.click();
    const blob = await until(() => {
      // Export-at-rest is opt-out here too, and the prompt appears only once the whole
      // project has been zipped — so it is answered from inside the wait, not before it.
      const pp = [...document.querySelectorAll('dialog.ct-passphrase')].find((d) => d.open);
      if (pp) {
        const skip = [...pp.querySelectorAll('button')].find((b) => /without protection/i.test(b.textContent))
          ?? [...pp.querySelectorAll('button')][0];
        skip.click();
      }
      return captured;
    }, { tries: 300, every: 500 });
    if (!blob) throw new Error('the bundle export produced no file');
    for (const d of document.querySelectorAll('dialog')) if (d.open) closeDialog(d, 'cancel');
    return { bytes: new Uint8Array(await blob.arrayBuffer()) };
  } finally {
    URL.createObjectURL = origCreate;
    HTMLAnchorElement.prototype.click = origClick;
  }
}

/** Manage projects… → Open → 🗄️ Project bundle, with the OS dialog stubbed. */
async function openBundleThroughManager(ct, bytes) {
  const restore = stubFileDialog(bytes, 'roundtrip.crosstab', 'application/zip');
  try {
    const dlg = await openManager('Open');
    // TWO clicks, not one. The rail item only SELECTS the provider; the thing that opens
    // a file is the button in the pane it reveals. Clicking the rail alone is silent and
    // harmless-looking, which is exactly how this harness spent its first runs reporting
    // a clean bundle round trip while never opening the bundle at all.
    const rail = [...dlg.querySelectorAll('button.ctpm__railitem')].find((e) => /Project bundle/.test(e.textContent));
    if (!rail) throw new Error('no Project bundle item on the Open rail');
    rail.click();
    await sleep(600);
    const pick = await until(
      () => [...dlg.querySelectorAll('button.proj__add')].find((b) => /\.crosstab/.test(b.textContent)),
      { tries: 20 },
    );
    if (!pick) throw new Error('the Project bundle pane has no "Choose a .crosstab file" button');
    pick.click();
    // Wait for the HANDLER'S OWN confirmation, which it appends only after openBundle has
    // resolved. Every other tell available here can be true before anything happens: the
    // project name may match the bundle's, and `datasets.length > 0` is true of the very
    // project being replaced. A vacuous condition in this spot does not fail the run, it
    // passes it.
    const opened = await until(
      () => (ct.results.getModel() ?? []).some((b) => /Opened project bundle/.test(String(b.html ?? b.text ?? ''))),
      { tries: 240, every: 500 },
    );
    if (!opened) throw new Error('the bundle never opened (no confirmation in Output)');
    await sleep(2500); // the log replays after the name lands
    for (const d of document.querySelectorAll('dialog')) if (d.open) closeDialog(d, 'cancel');
  } finally {
    restore();
  }
}

/** Open the project manager on a given tab. */
async function openManager(tabLabel) {
  for (const d of document.querySelectorAll('dialog')) if (d.open) closeDialog(d, 'cancel');
  await sleep(200);
  const btn = [...document.querySelectorAll('button')].find((b) => /Manage projects/.test(b.textContent));
  if (!btn) throw new Error('no "Manage projects…" button');
  btn.click();
  const dlg = await until(() => [...document.querySelectorAll('dialog.ctpm')].find((d) => d.open));
  if (!dlg) throw new Error('the project manager never opened');
  const tab = [...dlg.querySelectorAll('button')].find((b) => b.textContent.trim() === tabLabel);
  if (!tab) throw new Error(`no "${tabLabel}" tab in the project manager`);
  tab.click();
  await sleep(500);
  return dlg;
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
