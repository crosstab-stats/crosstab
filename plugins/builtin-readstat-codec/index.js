/**
 * @file plugins/builtin-readstat-codec/index.js
 * ReadStat (SPSS / Stata / SAS) as a streaming format codec — sandboxed, no worker.
 *
 * History: this was a sandboxed codec plugin (#112) whose WASM ran in a **nested
 * Worker** inside the opaque-origin codec sandbox — which iOS/Safari WebKit refuses to
 * start (#123), so it was moved host-side (readstat-host.js). #130 brings it back into
 * the sandbox the principled way: the ReadStat WASM is rebuilt with **ASYNCIFY**, so
 * its synchronous read/write callbacks can SUSPEND while async JS does the IO — letting
 * it run on the sandbox **main thread** (where CSV already runs), with NO Worker and NO
 * FileReaderSync. Large files stay first-class: reads pull bounded ~1 MB Blob slices,
 * batches stream out via app.codec.begin/batch, and export bytes stream via
 * app.codec.writeChunk — memory is bounded at any size.
 *
 * This makes ReadStat a true sandboxed, third-party-equal codec again, and (the real
 * point) proves the codec interface supports streaming sync-IO formats on iOS.
 */

export const manifest = {
  id: 'builtin-readstat-codec',
  name: 'SPSS / Stata / SAS codec',
  version: '6', // #130: ASYNCIFY main-thread build (no worker); periodic read-loop yield for iOS.
  apiVersion: '0.1.0',
  category: 'Data',
  howto:
    'GUI: File ▸ Import data… (or Export data…), choose SPSS / Stata / SAS (.sav, .zsav, .dta, .por, .xpt, .sas7bdat). ' +
    'Streams large files; import can optionally choose which variables to read; export writes .sav or .dta.\n' +
    'Used through the File menu, not a run command.',
  // The plugin ships its own engine (a third-party codec would do the same): the glue
  // + WASM resolve from same-origin siblings via app.codec.loadAsset → loader.resolveAsset.
  // No worker asset any more — the engine runs on the sandbox main thread.
  assets: [
    { name: 'readstat-glue', path: '../../vendor/readstat/readstat.mjs', kind: 'text' },
    { name: 'readstat-wasm', path: '../../vendor/readstat/readstat.wasm', kind: 'bytes' },
  ],
  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'codec-readstat',
      title: 'SPSS, Stata and SAS files',
      category: 'Data',
      keywords: ['spss', 'sav', 'zsav', 'stata', 'dta', 'sas', 'sas7bdat', 'por', 'xpt', 'import', 'export', 'labels', 'value labels'],
      needs: ['builtin-readstat-codec'],
      seeAlso: ['import-data', 'export-data'],
      questions: [
        'How do I open a .sav, .dta or .sas7bdat?',
        'Will my value labels and missing codes survive?',
      ],
    },
  ],
  codecs: [
    // ONE entry. There used to be a second, "SPSS / Stata / SAS — choose variables…",
    // which was this codec's own door onto a capability that belongs to importing in
    // general: a CSV user could not subset at all. The host now offers it for every
    // format through the `catalog` verb below, so the door is gone and the room is open.
    { id: 'readstat', label: 'SPSS / Stata / SAS…', extensions: ['.sav', '.zsav', '.dta', '.por', '.xpt', '.sas7bdat'], read: 'readImport', catalog: 'catalogImport', order: 20, multiple: true },
    { id: 'readstat-sav', label: 'SPSS (.sav)', extensions: ['.sav'], write: 'writeSav', order: 30 },
    { id: 'readstat-dta', label: 'Stata (.dta)', extensions: ['.dta'], write: 'writeDta', order: 31 },
  ],
};

const FORMATS = { sav: 0, dta: 1, sas7bdat: 2, por: 3, xpt: 4 };
const FORMATS_W = { sav: 0, dta: 1, por: 3, xpt: 4 };
const FORMAT_BY_EXT = { '.sav': 'sav', '.zsav': 'sav', '.por': 'por', '.dta': 'dta', '.sas7bdat': 'sas7bdat', '.xpt': 'xpt' };
const MIME = { sav: 'application/x-spss-sav', dta: 'application/x-stata-dta', por: 'application/x-spss-por', xpt: 'application/x-sas-xport' };
const MEASURE_CODE = { nominal: 1, ordinal: 2, scale: 3 };
const MEASURE = { 1: 'nominal', 2: 'ordinal', 3: 'scale' };
const TYPE_STRING = 0;
const TYPE_STRING_REF = 6;
const BATCH_BYTES = 16 * 1024 * 1024; // target bytes/batch; rows-per-batch derived (wide stays bounded)
const CHUNK = 1 << 20; // read-ahead window (ReadStat issues thousands of tiny reads)

function formatForName(name) {
  const i = String(name).lastIndexOf('.');
  return FORMAT_BY_EXT[i >= 0 ? String(name).slice(i).toLowerCase() : ''] ?? null;
}

// NO ROUTING RULE HERE, and this file is where one lived longest: `isWide`, a local copy
// of "is this too big for a DuckDB table", which moved to the stdlib when the CSV codec
// turned out to need it too and was deleted outright on 2026-11-23 once it was measured
// against the host's byte budget (`spike/ingest-route-measure.mjs`). It was blind to
// column TYPE, which is the thing that costs — and this is a format where that matters,
// since an SPSS file's string variables are declared in the dictionary this codec already
// reads. What the host needs is the schema and the row count; it decides the rest.

// --- engine (main-thread, ASYNCIFY) -----------------------------------------
// One Module for the plugin's lifetime, instantiated on first use from the host-
// provided glue + wasm. Runs on the sandbox MAIN thread; ct_parse / ct_write_* SUSPEND
// (ASYNCIFY) at each IO callback, so they're driven via ccall(..., { async: true }).

let modulePromise = null;

async function getModule(app) {
  if (!modulePromise) modulePromise = build(app);
  return modulePromise;
}

async function build(app) {
  const [glueSource, wasmBytes] = await Promise.all([
    app.codec.loadAsset('readstat-glue'),
    app.codec.loadAsset('readstat-wasm'),
  ]);
  const wasmBinary = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  // The glue does `new URL('readstat.wasm', import.meta.url)`; as a blob-imported
  // module import.meta.url is a blob: URL (invalid base). Repoint at a dummy absolute
  // base — we pass wasmBinary, so the resolved URL is never fetched.
  const patched = String(glueSource).split('import.meta.url').join('"https://readstat.invalid/readstat.mjs"');
  const url = URL.createObjectURL(new Blob([patched], { type: 'text/javascript' }));
  const log = [];
  const factory = (await import(url)).default;
  const Module = await factory({
    wasmBinary,
    locateFile: (p) => p,
    print: (s) => log.push(String(s)),
    printErr: (s) => log.push(String(s)),
    onAbort: (r) => log.push(`abort: ${r}`),
  });
  Module.__log = log;
  return Module;
}

function logTail(Module) {
  const l = Module && Module.__log;
  return l && l.length ? ` — wasm: ${l.slice(-6).join(' | ')}` : '';
}

/** Build a parse-error with the ReadStat message plus, if the failure was our read
 * callback (see installRead), the real underlying reason — so a read failure surfaces
 * its cause instead of an opaque "unable to read from file". */
function readError(Module, err) {
  const base = Module.ccall('ct_error_message', 'string', ['number'], [err]);
  const why = Module.__readErr ? ` (${Module.__readErr})` : '';
  return new Error(`ReadStat: ${base}${why}${logTail(Module)}`);
}

/** Install an ASYNC read callback over `file` on Module (bounded ~1 MB read-ahead).
 * On a rejected/short Blob.arrayBuffer (the iOS-sandbox suspect) it records the reason
 * on Module.__readErr and returns -1, so the caller can surface the real cause instead
 * of an opaque "unable to read from file". Yields the event loop periodically: ReadStat
 * issues millions of tiny reads and each one is an ASYNCIFY suspend; without ever
 * handing control back, iOS WebKit can stall a large import. A rare macrotask yield
 * (every YIELD_EVERY reads, ~hundreds total for the GSS) keeps the main loop breathing
 * at negligible cost. */
const YIELD_EVERY = 50000;
function installRead(Module, file) {
  const size = file.size;
  let bufStart = 0;
  let buf = new Uint8Array(0);
  let nReads = 0;
  Module.__readErr = null;
  Module.ctReadAt = async (pos, bufPtr, nbyte) => {
    if (pos < 0 || pos >= size) return 0;
    const need = Math.min(nbyte, size - pos);
    if (need <= 0) return 0;
    if (++nReads % YIELD_EVERY === 0) await new Promise((r) => setTimeout(r, 0));
    if (pos < bufStart || pos + need > bufStart + buf.length) {
      const end = Math.min(pos + Math.max(need, CHUNK), size);
      try {
        buf = new Uint8Array(await file.slice(pos, end).arrayBuffer());
        bufStart = pos;
      } catch (e) {
        Module.__readErr = `file read failed @${pos}: ${(e && e.message) || e}`;
        return -1;
      }
      if (buf.length < end - pos) { Module.__readErr = `short read @${pos}: asked ${end - pos}, got ${buf.length}`; return -1; }
    }
    Module.HEAPU8.set(buf.subarray(pos - bufStart, pos - bufStart + need), bufPtr);
    return need;
  };
}

/** Wire the dictionary-collecting callbacks; returns the collector context. `keep`,
 * if a Set of names, restricts the import to those columns. (Mirrors codec-worker.) */
function makeContext(Module, keep = null) {
  const meta = { rowCount: -1, varCount: 0, encoding: '' };
  const rawVars = [];
  const labelSets = {};
  const missing = {};
  const keptIndexMap = {};
  Module.ctKeepVar = keep ? (_i, name) => (keep.has(name) ? 1 : 0) : null;
  Module.ctMetadata = (rowCount, varCount, encoding) => { meta.rowCount = rowCount; meta.varCount = varCount; meta.encoding = encoding; };
  Module.ctVariable = (index, name, label, type, format, measure, labelSet) => {
    keptIndexMap[index] = rawVars.length;
    rawVars.push({ index, name, label, type, format, measure, labelSet });
  };
  Module.ctMissingRange = (vi, lo, hi) => { (missing[vi] ??= []).push([lo, hi]); };
  Module.ctValueLabel = (set, dval, sval, label) => { (labelSets[set] ??= {})[sval ?? dval] = label; };
  return { meta, rawVars, labelSets, missing, keptIndexMap };
}

const MAX_MISSING_EXPAND = 1000;
/**
 * Split ReadStat's `[lo, hi]` missing declarations into discrete VALUES and true RANGES.
 *
 * A range is not a list, and the old version pretended otherwise: anything it could not
 * enumerate contributed only its two endpoints to `missingValues`. So SPSS's ordinary
 * `MISSING VALUES income (-999999 THRU 0)` marked exactly -999999 and 0 as missing and
 * let every value between them through as real data — wrong means, wrong correlations,
 * nothing on screen to suggest it.
 *
 * Small integer spans still enumerate (a compact list is cheaper to compare and shows
 * legibly in the Variables view); everything else is now carried as a range and honoured
 * as one at injection.
 *
 * @returns {{values: number[], ranges: Array<[number, number]>}}
 */
export function splitMissing(pairs) {
  const values = [];
  const ranges = [];
  for (const [lo, hi] of pairs) {
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    if (lo === hi) { values.push(lo); continue; }
    if (Number.isInteger(lo) && Number.isInteger(hi) && hi - lo <= MAX_MISSING_EXPAND) {
      for (let v = lo; v <= hi; v++) values.push(v);
    } else {
      ranges.push([lo, hi]);
    }
  }
  return { values, ranges };
}

/**
 * The bare SAS format name a variable's labels are filed under.
 *
 * SAS keeps value labels in a companion `.sas7bcat`, filed by FORMAT name, while the
 * data file records the format the variable uses. ReadStat appends the width and decimal
 * count to that format (`AGEGRP` → `AGEGRP8.2`, per sas7bdat_read.c), and the catalog
 * files its sets under the bare name — so the two only meet once the numeric tail is
 * removed. Leading `$` (character formats) is kept: it is part of the name, not a width.
 */
export function sasFormatKey(format) {
  // One anchored pass: `<digits>?` then `.<digits>?`, both optional, both only at the
  // END. Two passes got `$REGION12.` wrong — the dot sits BETWEEN the width and the
  // decimals, so stripping digits first leaves the dot stranded and the width behind it.
  return String(format ?? '').replace(/(\d+)?(\.\d*)?$/, '');
}

function finalizeVariables({ rawVars, labelSets, missing }) {
  const variables = [];
  const storageTypes = {};
  for (const v of rawVars) {
    const isString = v.type === TYPE_STRING || v.type === TYPE_STRING_REF;
    storageTypes[v.name] = isString ? 'string' : 'numeric';
    // SPSS/Stata name their label set directly; SAS joins through the format name,
    // whose labels arrive from a separate `.sas7bcat` (see readCatalogInto).
    const labels = labelSets[v.labelSet] ?? labelSets[sasFormatKey(v.format)];
    const out = { name: v.name };
    if (v.label) out.label = v.label;
    const ml = MEASURE[v.measure];
    const hasLabels = labels && Object.keys(labels).length;
    // Value labels are a fact about CODES, not a declaration that the variable is
    // categorical (#188). This used to read "has labels → factor", which overruled the
    // measurement level imported on the very next line: a GSS weight carries a label or
    // two for special codes, so it arrived as a factor and could not then be picked as
    // a weight — while its data sat in DuckDB as a plain number the whole time.
    //
    // When the FILE says Scale, believe the file. Nominal/ordinal keep `factor` so that
    // nothing downstream shifts; the labels ride along either way, and the exporter
    // already writes value labels for a numeric variable, so the round-trip holds.
    if (hasLabels) {
      out.valueLabels = labels;
      out.type = isString ? 'string' : (ml === 'scale' ? 'numeric' : 'factor');
    } else {
      out.type = isString ? 'string' : 'numeric';
    }
    const miss = missing[v.index];
    if (miss && miss.length) {
      const { values, ranges } = splitMissing(miss);
      if (values.length) out.missingValues = values;
      if (ranges.length) out.missingRanges = ranges;
    }
    if (ml) out.measurementLevel = ml;
    variables.push(out);
  }
  return { variables, storageTypes };
}

/**
 * Parse a `.sas7bcat` and merge its label sets into `into`.
 *
 * A SAS import used to bring back half the story: the data file carries codes and a
 * format name, and every value label lives in this companion catalog. Without it a
 * survey imports as bare 1/2/3 where SAS itself shows "Strongly agree" — complete-looking
 * and much less useful, with nothing to indicate anything was missing.
 *
 * Best-effort by design: a catalog that fails to parse must not sink the data import
 * that already succeeded. The caller reports what happened and keeps the data.
 */
async function readCatalogInto(app, file, into) {
  const Module = await getModule(app);
  installRead(Module, file);
  // ONLY the value-label callback: a catalog has no variables and no rows, and leaving
  // the others wired would let it emit metadata that overwrote the dataset's own.
  Module.ctMetadata = () => {};
  Module.ctVariable = () => {};
  Module.ctMissingRange = () => {};
  Module.ctValueDouble = () => {};
  Module.ctValueString = () => {};
  let sets = 0;
  Module.ctValueLabel = (set, dval, sval, label) => {
    const key = String(set ?? '');
    if (!into[key]) { into[key] = {}; sets++; }
    into[key][sval ?? dval] = label;
  };
  const err = await Module.ccall('ct_parse_catalog', 'number', ['number'], [file.size], { async: true });
  if (err !== 0) throw readError(Module, err);
  return sets;
}

/**
 * If this SAS file's variables reference formats but carry no labels, offer to attach
 * the `.sas7bcat` that holds them, and merge what it yields into `labelSets`.
 *
 * Only asks when it would help: formats present, labels absent. A SAS file whose
 * variables have no formats has nothing a catalog could add, and a file that somehow
 * already has labels is not missing anything — prompting in either case would be
 * noise attached to every SAS import forever.
 *
 * @returns {Promise<{attached: boolean, sets: number, error?: string}>}
 */
async function offerCatalog(app, cat, labelSets) {
  const wantsLabels = cat.variables.some((v) => !v.valueLabels && sasFormatKey(v.__format));
  if (!wantsLabels) return { attached: false, sets: 0 };
  if (typeof app.ui?.pickFile !== 'function') return { attached: false, sets: 0 };

  const pick = await app.ui.selectFromList({
    title: 'Value labels are in a separate file',
    hint: 'SAS stores value labels in a companion format catalog (.sas7bcat), not in the data '
      + 'file. Without it this imports as bare codes — 1, 2, 3 — where SAS itself would show '
      + 'the labels. Attach the catalog now if you have it.',
    items: [{ value: 'yes', label: 'Choose a .sas7bcat catalog…' }, { value: 'no', label: 'Import codes only' }],
    multiple: false,
    okLabel: 'Continue',
  });
  if (!pick || pick[0] !== 'yes') return { attached: false, sets: 0 };

  const file = await app.ui.pickFile({ accept: '.sas7bcat', hint: 'SAS format catalog' });
  if (!file) return { attached: false, sets: 0 };
  try {
    const sets = await readCatalogInto(app, file, labelSets);
    return { attached: true, sets };
  } catch (err) {
    // Never sink a data import that already succeeded over a catalog that didn't parse.
    return { attached: false, sets: 0, error: err?.message || String(err) };
  }
}

/** Catalog (dictionary only) — for the row count, the declared types and the picker. */
async function catalog(app, file, format) {
  const Module = await getModule(app);
  installRead(Module, file);
  const ctx = makeContext(Module);
  Module.ctValueDouble = () => {};
  Module.ctValueString = () => {};
  const err = await Module.ccall('ct_parse', 'number', ['number', 'number', 'number'], [FORMATS[format] ?? 0, file.size, 0], { async: true });
  if (err !== 0) throw readError(Module, err);
  const { variables } = finalizeVariables(ctx);
  // `__format` rides along so the caller can tell "references a format, has no labels"
  // from "has nothing to label" — the difference between a useful prompt and a nag.
  for (const v of variables) v.__format = ctx.rawVars.find((r) => r.name === v.name)?.format ?? '';
  return {
    rowCount: ctx.meta.rowCount, varCount: ctx.meta.varCount, encoding: ctx.meta.encoding,
    variables, labelSets: ctx.labelSets,
  };
}

/** Stream a file's rows into the host ingest as column batches, in order. `keep`
 * restricts to chosen columns. Returns total row count. */
async function stream(app, file, format, { onVariables, onBatch, variables = null, labelSets = null }) {
  const Module = await getModule(app);
  installRead(Module, file);
  const keep = Array.isArray(variables) && variables.length ? new Set(variables) : null;
  const ctx = makeContext(Module, keep);
  // Seed with anything a companion `.sas7bcat` supplied, so the streamed variables carry
  // their labels on the FIRST delivery — the host builds the dataset from this schema,
  // and a label arriving later would mean re-typing the column after the fact.
  if (labelSets) Object.assign(ctx.labelSets, labelSets);

  let started = false;
  let names = [];
  let types = [];
  let batchRows = 0;
  let cols = [];
  let batchStart = 0;
  let total = 0;
  let pending = Promise.resolve(); // serialises begin + batches so they arrive in order
  let failed = null;

  const alloc = () => { cols = names.map((_, i) => (types[i] === 'numeric' ? new Float64Array(batchRows) : new Array(batchRows))); };
  const flush = (n) => {
    if (n <= 0) return;
    const columns = {};
    for (let i = 0; i < names.length; i++) columns[names[i]] = n === batchRows ? cols[i] : cols[i].slice(0, n);
    pending = pending.then(() => onBatch(columns)).catch((e) => { failed = failed || e; });
    batchStart += n;
    alloc();
  };
  const start = () => {
    const fin = finalizeVariables(ctx);
    names = fin.variables.map((v) => v.name);
    types = names.map((nm) => fin.storageTypes[nm]);
    batchRows = Math.max(100, Math.floor(BATCH_BYTES / Math.max(1, names.length * 8)));
    alloc();
    pending = pending.then(() => onVariables(fin.variables, fin.storageTypes)).catch((e) => { failed = failed || e; });
    started = true;
  };
  const onValue = (obs, vi, val) => {
    if (!started) start();
    const pos = ctx.keptIndexMap[vi];
    if (pos === undefined) return;
    while (obs - batchStart >= batchRows) flush(batchRows);
    cols[pos][obs - batchStart] = val;
    if (obs + 1 > total) total = obs + 1;
  };
  Module.ctValueDouble = (obs, vi, v, sysmiss) => onValue(obs, vi, sysmiss ? NaN : v);
  Module.ctValueString = (obs, vi, v, sysmiss) => onValue(obs, vi, sysmiss ? null : v);

  const err = await Module.ccall('ct_parse', 'number', ['number', 'number', 'number'], [FORMATS[format] ?? 0, file.size, -1], { async: true });
  if (err !== 0) throw readError(Module, err);
  if (!started) start(); // zero-row file: still deliver the schema
  flush(total - batchStart);
  await pending; // all batches reached the host (in order)
  if (failed) throw failed;
  return total;
}

// --- read --------------------------------------------------------------------

/**
 * Read an SPSS/Stata/SAS file, optionally narrowed to the variables the host chose.
 *
 * `select` was this codec's own feature and is now the host's, asked once on the import
 * picker for every format. What stays here is the only part that was ever format-specific:
 * ReadStat can be told which columns to materialise (`stream`'s `variables`), so an
 * unselected variable is never built — which is the whole reason picking 50 of the GSS's
 * 7,000 is worth doing.
 *
 * The row count and the declared types come from the dictionary, which is what the host
 * routes on — so narrowing is reflected in the routing for free: the 50 columns the user
 * picked are declared as 50, not as 7,000, and the estimate follows.
 */
export async function readImport(app, { select } = {}) {
  const file = await app.codec.sourceFile();
  const format = formatForName(file.name);
  if (!format) throw new Error(`Unsupported file: ${file.name}`);
  const cat = await catalog(app, file, format);
  const attach = format === 'sas7bdat' ? await offerCatalog(app, cat, cat.labelSets) : { attached: false };
  // Names the file does not have are ignored rather than fatal, the same as the shared
  // ingest: a recorded import may carry a selection made against another revision.
  const have = new Set(cat.variables.map((v) => v.name));
  const keep = select == null ? null : [...select].filter((n) => have.has(n));
  if (keep !== null && !keep.length) {
    throw new Error('None of the selected variables are in this file.');
  }
  await stream(app, file, format, {
    ...(keep === null ? {} : { variables: keep }),
    labelSets: cat.labelSets,
    onVariables: (variables, storageTypes) => app.codec.begin(variables, storageTypes, { rowCount: cat.rowCount }),
    onBatch: (columns) => app.codec.batch(columns),
  });
  reportCatalog(app, attach);
}

/**
 * The variable list without the data — the file's dictionary.
 *
 * The format this capability started in, and the one where it is cheapest: SPSS, Stata and
 * SAS all carry a header block naming every variable, so `ct_parse` is run with the value
 * callbacks stubbed out and no cell is ever decoded. Labels come along, because a
 * 7,000-variable file is navigable by label and not by name.
 */
export async function catalogImport(app) {
  const file = await app.codec.sourceFile();
  const format = formatForName(file.name);
  if (!format) throw new Error(`Unsupported file: ${file.name}`);
  const cat = await catalog(app, file, format);
  return {
    rowCount: cat.rowCount,
    variables: cat.variables.map((v) => ({ name: v.name, label: v.label || '' })),
  };
}

/** Say what happened with the catalog — silence would leave the user unable to tell
 * "no labels in this file" from "the catalog didn't load". */
function reportCatalog(app, attach) {
  if (!attach) return;
  if (attach.error) app.results?.appendError?.(`Value-label catalog could not be read (${attach.error}). The data imported without labels.`);
  else if (attach.attached) app.results?.appendText?.(`Attached ${attach.sets} value-label set${attach.sets === 1 ? '' : 's'} from the SAS format catalog.`);
}

// --- write -------------------------------------------------------------------

export function writeSav(app) { return writeFormat(app, 'sav'); }
export function writeDta(app) { return writeFormat(app, 'dta'); }

async function writeFormat(app, format) {
  const fmt = FORMATS_W[format];
  if (fmt === undefined) throw new Error(`Cannot write format "${format}".`);
  const Module = await getModule(app);
  const meta = await app.data.getVariableMeta();
  if (!meta.length) throw new Error('no variables to export');
  const schema = await buildWriteSchema(app, meta);
  const rowCount = await app.data.getRowCount();

  // Schema getters (var order) + cell getters (current batch); output sink streams
  // each chunk to the host (bounded memory). The wasm SUSPENDS at the sink (ASYNCIFY),
  // so writeChunk can be awaited — back-pressure on the export, no full-file buffer.
  let wq = Promise.resolve();
  Object.assign(Module, {
    ctwNVars: () => schema.length,
    ctwVarType: (i) => (schema[i].type === 'double' ? 1 : 0),
    ctwVarWidth: (i) => schema[i].width || 1,
    ctwVarName: (i) => schema[i].name,
    ctwVarLabel: (i) => schema[i].label || '',
    ctwVarMeasure: (i) => schema[i].measure || 0,
    ctwVarNLabels: (i) => (schema[i].labels ? schema[i].labels.length : 0),
    ctwLabelIsString: (i) => (schema[i].labelsAreString ? 1 : 0),
    ctwLabelDval: (i, j) => Number(schema[i].labels[j].value),
    ctwLabelSval: (i, j) => String(schema[i].labels[j].sval ?? ''),
    ctwLabelText: (i, j) => String(schema[i].labels[j].text ?? ''),
    ctwVarNMissing: (i) => (schema[i].missing ? schema[i].missing.length : 0),
    ctwMissingLo: (i, j) => Number(schema[i].missing[j].lo),
    ctwMissingHi: (i, j) => Number(schema[i].missing[j].hi),
  });
  let wcols = null;
  Module.ctwCellDouble = (c, r) => { const v = wcols[c][r]; return v == null || v !== v ? NaN : +v; };
  Module.ctwCellString = (c, r) => { const v = wcols[c][r]; return v == null ? null : String(v); };
  Module.ctwSink = (u8) => { const bytes = u8.slice(); wq = wq.then(() => app.codec.writeChunk(bytes)); };

  const check = (err) => { if (err !== 0) throw new Error(`ReadStat write: ${Module.ccall('ct_error_message', 'string', ['number'], [err])}${logTail(Module)}`); };
  check(await Module.ccall('ct_write_begin', 'number', ['number', 'number'], [fmt, rowCount], { async: true }));
  const BATCH = 20000;
  for (let off = 0; off < rowCount; off += BATCH) {
    const rows = await app.data.getRows({ offset: off, limit: BATCH });
    if (!rows.length) break;
    wcols = schema.map((sv) => rows.map((row) => cellFor(sv, row[sv.name])));
    check(await Module.ccall('ct_write_batch', 'number', ['number'], [rows.length], { async: true }));
  }
  check(await Module.ccall('ct_write_end', 'number', [], [], { async: true }));
  await wq; // every output chunk reached the host
  return { filename: `data.${format}`, mimeType: MIME[format] || 'application/octet-stream' };
}

/**
 * The missing declarations a .sav/.dta variable can actually carry.
 *
 * SPSS allows a numeric variable at most THREE missing entries. CrossTab stores what
 * the source file said, and `splitMissing` expands a declared integer RANGE into its
 * individual values on the way in — so `MISSING VALUES x (-100 THRU -10)` is held as 91
 * discrete codes. Writing those back as 91 entries is what every GSS export died on:
 *
 *     Export failed: ReadStat write: The number of defined missing values exceeds the
 *     format limit
 *
 * The repair is a merge, not a cap: contiguous integers fold back into the range they
 * came from, which for all 980 GSS variables is exactly one entry and loses nothing.
 * A cap is still the last resort for a genuinely scattered set, and then it SAYS so
 * rather than writing a file that quietly means something else.
 *
 * @param {Array<number|string>} [values] discrete codes
 * @param {Array<Array<number>>} [ranges] `[lo, hi]` pairs
 * @param {{limit?: number}} [opts]
 * @returns {{missing: Array<{lo: number, hi: number}>, dropped: number}}
 */
export function packMissing(values = [], ranges = [], { limit = 3 } = {}) {
  const entries = [];
  // `Number('')` and `Number(null)` are both 0, so a blank in the list would declare
  // ZERO missing — a real value, in a lot of datasets, silently struck out. Reject
  // anything that is not already a number or a non-empty numeric string.
  const num = (x) => {
    if (typeof x === 'number') return Number.isFinite(x) ? x : null;
    if (typeof x !== 'string' || x.trim() === '') return null;
    const n = Number(x);
    return Number.isFinite(n) ? n : null;
  };
  for (const r of Array.isArray(ranges) ? ranges : []) {
    const lo = num(r?.[0]);
    const hi = num(r?.[1]);
    if (lo != null && hi != null) entries.push({ lo: Math.min(lo, hi), hi: Math.max(lo, hi) });
  }
  for (const x of Array.isArray(values) ? values : []) {
    const n = num(x);
    if (n != null) entries.push({ lo: n, hi: n });
  }
  entries.sort((a, b) => a.lo - b.lo || a.hi - b.hi);

  const merged = [];
  for (const e of entries) {
    const last = merged[merged.length - 1];
    // Overlapping, or integer-adjacent: 8 and 9 are one run, 8.0 and 9.0 likewise, but
    // 8.5 and 9.5 are not — joining those would mark 8.6 missing, which nobody said.
    const adjacent = last
      && (e.lo <= last.hi
        || (Number.isInteger(e.lo) && Number.isInteger(last.hi) && e.lo === last.hi + 1));
    if (adjacent) last.hi = Math.max(last.hi, e.hi);
    else merged.push({ ...e });
  }
  return { missing: merged.slice(0, limit), dropped: Math.max(0, merged.length - limit) };
}

async function buildWriteSchema(app, meta) {
  /** Variables whose declarations would not fit, reported once at the end. */
  const overflow = [];
  const schema = meta.map((m) => {
    const measure = MEASURE_CODE[m.measurementLevel] || 0;
    const v = { name: m.name, label: m.label || '', measure, type: 'double', width: 1, labels: [], labelsAreString: false, missing: [] };
    const valueLabels = m.valueLabels && Object.keys(m.valueLabels).length ? m.valueLabels : null;
    if (m.type === 'string') {
      v.type = 'string';
    } else if (m.type === 'factor' && valueLabels) {
      const codes = Object.keys(valueLabels);
      const allNumeric = codes.every((c) => c !== '' && Number.isFinite(Number(c)));
      if (allNumeric) {
        v.type = 'double';
        v.labels = codes.map((c) => ({ value: Number(c), text: String(valueLabels[c]) }));
      } else {
        v.type = 'string';
        v.labelsAreString = true;
        v.labels = codes.map((c) => ({ sval: c, text: String(valueLabels[c]) }));
      }
    } else if (valueLabels) {
      v.type = 'double';
      v.labels = Object.keys(valueLabels).filter((c) => Number.isFinite(Number(c))).map((c) => ({ value: Number(c), text: String(valueLabels[c]) }));
    }
    if (v.type === 'double') {
      const packed = packMissing(m.missingValues, m.missingRanges);
      v.missing = packed.missing;
      if (packed.dropped) overflow.push(`${m.name} (${packed.dropped} more)`);
    }
    return v;
  });
  if (overflow.length) {
    // Loud, because the file now says something slightly different from the dataset.
    const names = overflow.slice(0, 5).join(', ');
    console.warn(`[readstat] ${overflow.length} variable(s) had more missing-value declarations than the format allows; kept the first 3 for ${names}${overflow.length > 5 ? ', …' : ''}`);
  }
  const stringNames = schema.filter((s) => s.type === 'string').map((s) => s.name);
  if (stringNames.length) {
    const widths = await app.data.maxOctetLengths(stringNames);
    for (const s of schema) if (s.type === 'string') s.width = Math.max(1, (widths && widths[s.name]) || 1);
  }
  return schema;
}

function cellFor(sv, val) {
  if (sv.type === 'string') return val == null ? null : String(val);
  if (val == null || val === '') return NaN;
  const n = Number(val);
  return Number.isNaN(n) ? NaN : n;
}
