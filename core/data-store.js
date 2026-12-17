/**
 * @file data-store.js
 * The canonical dataset and its published API surface.
 *
 * ## Source-immutable architecture: sources + transform log → derived view
 *
 * The imported data is the **immutable source of truth** and is never
 * overwritten (see the README principle). Concretely:
 *
 *  - **Source tables** (`ct_source_1`, …) hold each imported/appended file's
 *    data in DuckDB. They are created once and never altered.
 *  - **The universal log** (`#log`) is one ordered list of *every* operation —
 *    data loads (import/append/join) and data transforms (recode/retype/compute/
 *    cell edit) alike. It is data, not mutation — inspectable, undoable, and
 *    exportable as a script. {@link DataStore#rederive} partitions it by op kind.
 *  - **`dataset`** is a DuckDB **VIEW** derived from the sources + the log. Every
 *    read in the app queries it. Metadata-only transforms (relabel, designate
 *    missing, retype-to-factor) just recompute the JS-side metadata; only
 *    retype-to-numeric (a `CAST` in the view) and append (another source in the
 *    `UNION ALL BY NAME`) change the view definition — a cheap DDL redefine, no
 *    data copy. So sources stay immutable and there is no source/working
 *    duplication.
 *
 * Values live in DuckDB-WASM (see {@link DuckDBManager}); this class is a facade.
 * The decision to use DuckDB — rather than in-memory JS arrays — was proven out
 * before the rewrite; see `spike/RESULTS.md`.
 *
 * What stays in JS, synchronously, is only the small stuff every part of the UI
 * needs without awaiting: variable **metadata** (labels, value labels, missing
 * codes, measurement level), the **row count**, and the user's **selection**.
 * That keeps the sidebar and dialog code synchronous. Anything that pulls actual
 * cell data — {@link DataStore#getColumns}, {@link DataStore#getDataFrame} — is
 * **async**, because it queries DuckDB.
 *
 * The *public* API hands plugins row-oriented objects (`[{col: val}, ...]`) and
 * columnar arrays, the shapes plugin authors expect and that map cleanly onto an
 * R `data.frame`. Metadata (SPSS/Haven semantics) lives here because SQL columns
 * don't carry labels, value labels, missing codes, or measurement level.
 *
 * ### Bridge rules baked in (from the spikes)
 * Numeric columns are read back with an explicit `CAST(... AS DOUBLE)`: DuckDB
 * can store a column as DECIMAL, and pulling a decimal through Arrow-JS without
 * the cast silently scales it wrong (the `mean=590000` bug — see RESULTS.md).
 */

import { CoreEvents } from './event-bus.js';
import { safeText, rowGroupFor } from './plugin-stdlib.js';
import { quoteIdent, estimateTableBytes } from './duckdb-manager.js';
import { openIngest } from './ingest.js';
import { debug } from './debug.js';
import { newOpId } from './merge.js';
import { foldDataOps, flattenStep, barrierDroppedIds } from './data-fold.js';
import { isCategorical, isQuantitative } from './var-role.js';
import { ProjectLog } from './project-log.js';
import { appliedState, addressPart } from './op-log.js';

/** Column auto-added when stacking files, tagging each row with its origin so a
 * pooled multi-file/multi-year dataset stays distinguishable (group/filter by
 * it). Chosen to be unlikely to collide with real variable names. */
const SOURCE_COL = 'source_file';

/**
 * Hidden, **stable per-row id** baked into each immutable source table. Cell
 * edits ({@link DataStore#setCell}) key on it instead of a positional index, so
 * an edited value follows its row through appends and row-reordering joins. It's
 * part of the immutable source (created once, persisted in the source Parquet,
 * never regenerated on restore), travels through the derived view, and is kept
 * out of the user-facing variable list. Not a real variable — never in `#variables`.
 */
const ROWID_COL = '__ct_rid';

/** Row-id namespacing: `sourceIndex * ROWID_STRIDE + rowNumber`. The stride caps
 * a single source at 1e9 rows (far beyond what the runtimes carry) while keeping
 * ids well under 2^53 for realistic source counts, so they survive the BIGINT→JS
 * trip exactly. (Ids are also passed as digit strings, never parsed to float.) */
const ROWID_STRIDE = 1_000_000_000;

/** Values per batch when the host has to slice an already-materialised payload.
 *
 * The same million the delimited, spreadsheet and JSON-lines readers each arrived at
 * separately (see `ingestTable` in plugin-stdlib, which carries the measurement). Nothing
 * crosses a postMessage boundary here — the columns are already host-side — so the figure
 * is about what Arrow and the IPC stream hold per batch rather than about a clone, but a
 * second number would only invite the two to drift. */
const INGEST_CELLS = 1_000_000;

/** When an unwindowed read is worth a log line.
 *
 * The same million the ingest batches by, for the same reason — it is the point at which
 * a copy stops being incidental. Below it a read is a grid window or a 40-column survey
 * and saying so would be noise; above it, someone is pulling a dataset into JS and that is
 * worth being able to see in a log. */
const BIG_READ_CELLS = 1_000_000;

/** Per-row sequential index baked into a **wide source**'s Parquet file (assigned
 * in import order). The stable row id is derived from it; it also gives reads a
 * cheap ordering key. Internal; never surfaced as a variable. */
const CT_ROW = '__ct_row';

/** Log op types that are *data transforms* (vs. load/append/join source ops).
 * `getTransforms()` and the persisted `transforms` array carry only these. */
// NB `setWeight` belongs here, and its absence was a real bug: `getTransforms()`
// excluded it while `replaceTransforms` (which filters on !SOURCE_OPS) retracted it,
// so rebuilding a pipeline from getTransforms() dropped the dataset's weight. It also
// put an analysis's generated `at` one behind the position the script writer gave it.
// One definition now lives in core/timeline.js; this is the data tier's view of it,
// which is the same list minus nothing.
const DATA_OPS = new Set(['setVariable', 'setCell', 'computeVar', 'recodeVar', 'filterCases', 'dropVars', 'keepVars', 'renameVar', 'setWeight']);

/** Log op types that are *source* operations (data loads). */
const SOURCE_OPS = new Set(['load', 'append', 'join']);

/**
 * @typedef {'numeric' | 'string' | 'factor'} VariableType
 * Storage/semantics of a variable. `numeric` is stored as a DuckDB DOUBLE and
 * returned as a `Float64Array`; `string` and `factor` are stored as DuckDB
 * VARCHAR and returned as plain arrays. A `factor` additionally expects
 * `valueLabels` mapping codes to human-readable categories.
 */

/**
 * @typedef {'nominal' | 'ordinal' | 'scale'} MeasurementLevel
 * SPSS-style measurement level, used by analyses to decide which procedures are
 * appropriate (e.g. a mean is meaningful for `scale`, not for `nominal`).
 */

/**
 * @typedef {Object} VariableMeta
 * @property {string} name - Machine name / column identifier. Unique per dataset.
 * @property {string} [label] - Human-readable description shown in the UI.
 * @property {VariableType} type - How the column is stored and interpreted.
 * @property {Object<string|number, string>} [valueLabels] - Code → label map,
 *   e.g. `{1: "Low", 2: "Medium", 3: "High"}`.
 * @property {Array<number|string>} [missingValues] - Sentinel values that mean
 *   "missing", e.g. `[-99, -98]`. These are *user-defined* missing values; a
 *   genuine empty cell is represented as `null` (numeric: `NaN`).
 * @property {MeasurementLevel} [measurementLevel] - Analytic role of the variable.
 */

/**
 * The canonical dataset for the session. There is exactly one live instance,
 * created by the app bootstrap and exposed to plugins (read-mostly) through the
 * {@link DataStore#api} surface.
 */
/**
 * The missing-value codes an import applied, normalised for the op log.
 *
 * Recorded because an exported script that re-reads the file WITHOUT them reads
 * different data: `read.csv` leaves "PS" as text, so the 3,347 columns CrossTab typed as
 * numeric come back as character and every analysis below them runs on something else.
 * The script-export rule is "emit only what the matching importer can read back", and
 * without this the import line quietly breaks it.
 *
 * Always an array — never undefined — so the op shape does not change depending on
 * whether anyone was asked.
 *
 * @param {unknown} codes
 * @returns {string[]}
 */
function normaliseCodes(codes) {
  return Array.isArray(codes) ? codes.filter((c) => typeof c === 'string') : [];
}

export class DataStore {
  /** @type {import('./event-bus.js').EventBus} */
  #bus;

  /** Storage engine: the live DuckDB-WASM runtime. @type {import('./duckdb-manager.js').DuckDBManager} */
  #duckdb;

  /** Stable id of this dataset within the {@link DatasetManager}. */
  #id;

  /** Name of the **working view** this dataset's reads query. Namespaced by id so
   * many datasets coexist in one DuckDB. Derived from sources + the log. */
  #view;

  /** Prefix for this dataset's immutable per-file source tables (namespaced). */
  #sourcePrefix;

  /** Human-readable dataset name (shown in the switcher); mutable (rename). */
  name;

  /** Library binding: `{ id, name }` of the saved entry this dataset autosaves
   * to, or `null` if unsaved. Per-dataset so each can bind independently.
   * (Legacy of the pre-projects model; projects now own autosave — kept harmless.) */
  binding = null;

  /**
   * The project's **single** operation log (see docs/ARCHITECTURE-unified-log.md).
   * This dataset does NOT own a private log — its history is the slice of the shared
   * log whose target is `ds:<id>/…` ({@link DataStore#dataSlice}). Every mutator
   * appends such an op via `#log.append`; {@link DataStore#rederive} folds the slice
   * ({@link foldDataOps}: retract tombstones + reorder applied) and replays the live
   * steps into DuckDB. Undo/redo are scoped to this dataset's ops on the shared log
   * (`undoWhere`/`redoWhere`).
   * @type {import('./project-log.js').ProjectLog}
   */
  #log;

  /** Monotonic source-table counter (never reused), so an undone source op leaves
   * no naming/row-id collision for a later one. Also the row-id namespace. Restarts at
   * 0 on a fresh instance, so every restore path pushes it back past the ids already
   * baked into the sources it materialises — see {@link DataStore#noteRowidBase}. */
  #sourceSeq = 0;

  /** Every source table this dataset has materialised, for reliable cleanup
   * (undone/redo-discarded sources would otherwise leak until dispose). @type {Set<string>} */
  #sourceTables = new Set();

  /** Every registered OPFS Parquet file backing a wide source, for the same
   * reliable cleanup — these are files, not tables. @type {Set<string>} */
  #wideFiles = new Set();

  /**
   * The OPFS working files this dataset is holding right now.
   *
   * Read by the lost-file scan (`core/storage-scan.js`), which has to tell a stranded
   * file from one in use and can only do that by asking every live store. A copy, not
   * the set: a caller that could delete from it would be editing the cleanup list.
   *
   * @returns {string[]}
   */
  wideFiles() {
    return [...this.#wideFiles];
  }

  /** @type {string|null} the folded frequency weight — see {@link DataStore#weightVar}. */
  #weightVar = null;

  /** DERIVED: source ops the last {@link DataStore#rederive} had to skip because this
   * peer holds no bytes for them (undone past a released generation, restored without
   * them, or awaiting gap-fill). Surfaced on the DATA_CHANGED summary so the UI can say
   * the view is incomplete rather than silently showing short data.
   * @type {Array<{id: string, label: string|null}>} */
  #missingSources = [];

  /**
   * DERIVED: variable metadata in display order — the synchronous cache the UI
   * reads. Recomputed by {@link DataStore#rederive} from the sources' metadata
   * with the transform log applied.
   * @type {VariableMeta[]}
   */
  #variables = [];

  /** DERIVED: name → meta, for O(1) lookup. @type {Map<string, VariableMeta>} */
  #byName = new Map();

  /**
   * DERIVED: name → the working view's DuckDB SQL type string (e.g. `DOUBLE`,
   * `BIGINT`, `DATE`). Refreshed on rederive; drives the type-aware casting in
   * {@link DataStore#getColumns}/{@link DataStore#getInjectionParquet}.
   * @type {Map<string, string>}
   */
  #sqlTypes = new Map();

  /** DERIVED: number of cases (rows) in the working view. */
  #rowCount = 0;

  /**
   * Names of variables the user has highlighted in the UI. Selection *state*,
   * not data, but dataset-scoped and needed by every analysis dialog.
   * @type {string[]}
   */
  #selected = [];
  /** HLC stamp of the last selection change, for the per-key merge in `datasetMeta`. */
  #selectedAt = null;

  /**
   * @param {import('./event-bus.js').EventBus} bus - App event bus.
   * @param {import('./duckdb-manager.js').DuckDBManager} duckdb - Storage engine.
   * @param {Object} [opts]
   * @param {number|string} [opts.id=1] - Unique id; namespaces this dataset's
   *   DuckDB tables/view so multiple datasets coexist.
   * @param {string} [opts.name='Dataset'] - Display name.
   */
  constructor(bus, duckdb, { id = 1, name = 'Dataset', log } = {}) {
    this.#bus = bus;
    this.#duckdb = duckdb;
    this.#id = id;
    this.name = name;
    this.#view = `ct_view_${id}`;
    this.#sourcePrefix = `ct_src_${id}_`;
    this.#log = log ?? new ProjectLog();
  }

  /** @returns {number|string} This dataset's id. */
  get id() {
    return this.#id;
  }

  /** This dataset's op-target prefix in the shared log (`ds:<id>/`). */
  get #prefix() {
    return `ds:${this.#id}/`;
  }

  /** Does an op belong to THIS dataset's slice of the shared log? */
  #mine = (op) => op.owner === 'core' && typeof op.target === 'string' && op.target.startsWith(this.#prefix);

  /** This dataset's ops in HLC order (its slice of the shared log). */
  #dataSlice() {
    return this.#log.slice(this.#mine);
  }

  /** The live, ordered data steps to replay (retract + reorder applied), flattened
   * to `{id, author, type, …payload}` — the shape the {@link DataStore#rederive}
   * switch reads (identical to when the log was a plain array). */
  #steps() {
    return foldDataOps(this.#dataSlice());
  }

  /**
   * Append one data op to the shared log, targeted at this dataset. `type` is the
   * verb; `payload` carries the op's fields (the flattened form the fold produces);
   * `targetSuffix` sets merge granularity (e.g. `var:income`, `source:<tok>`, `order`),
   * matching {@link module:core/merge~opTarget} so concurrent edits of the same thing
   * collide and disjoint ones auto-merge.
   * @returns {import('./op-log.js').Op}
   */
  #append(type, payload, targetSuffix, reads = [], author) {
    const body = { target: this.#prefix + targetSuffix, owner: 'core', type, payload, reads };
    if (author) body.author = author; // replaying someone else's recipe step (#149 A6)
    return this.#log.append(body);
  }

  /** Retract (log-native delete) a data op of this dataset by id — the fold then
   * drops it. Deletion is an explicit op so it survives a merge (physical removal is
   * merge-unsafe under shared-id ancestry). */
  #retract(opId) {
    return this.#append('retract', { opId }, `op:${opId}`);
  }

  // ---------------------------------------------------------------------------
  // Mutation (engine-side; not part of the plugin API yet)
  // ---------------------------------------------------------------------------

  /**
   * Replace the entire dataset. This is how an importer (CSV, .sav, …) loads
   * data, and how tests/the demo seed a dataset. Loads the columns into DuckDB
   * and refreshes the metadata cache. Emits {@link CoreEvents.DATA_CHANGED}.
   *
   * @param {Object} dataset
   * @param {VariableMeta[]} dataset.variables - Column metadata, in display order.
   * @param {Object<string, Array>} dataset.columns - name → raw value array.
   *   Each array must have the same length, which becomes the row count.
   * @returns {Promise<void>}
   */
  async setDataset({ variables, columns }) {
    await this.loadDataset({ variables, columns, mode: 'replace' });
  }

  /**
   * Load a dataset delivered by an importer plugin. Accepts either shape of the
   * importer contract — `{ variables, columns }` (JS-parsed, e.g. CSV) or
   * `{ variables, parquet }` (R/`haven`-parsed) — and either **replaces** the
   * current dataset or **appends** (stacks rows) onto it.
   *
   * Replace resets the sources and the transform log to a fresh import; append
   * adds another immutable source (reconciled by name via `UNION ALL BY NAME` in
   * the derived view, NULL-filling vars a file lacks, with each file's rows tagged
   * by a `source_file` column). The engine — never a plugin — calls this, only in
   * response to a user import action.
   *
   * @param {Object} dataset
   * @param {VariableMeta[]} dataset.variables
   * @param {Object<string, Array>} [dataset.columns]
   * @param {Uint8Array} [dataset.parquet]
   * @param {'replace'|'append'|'join'} [dataset.mode='replace'] - `replace` resets
   *   to a single base source; `append` stacks rows (UNION); `join` adds the new
   *   dataset's columns by matching a key (LEFT JOIN onto the stacked base).
   * @param {string} [dataset.source] - Provenance label for this file's rows, written
   *   into a `source_file` column once more than one source is stacked.
   * @param {string} [dataset.origin] - The file this data came from, for History, Syntax
   *   and the script exporters. Metadata about the import, never a column.
   * @param {{left: string, right: string}} [dataset.joinKey] - For `join`: the key
   *   column on the current data (`left`) and the incoming data (`right`).
   * @param {Array<{base: string, incoming: string}>} [dataset.aliases] - For `join`:
   *   manual key matches the user paired up in review (incoming value → base value),
   *   applied on top of normalized-exact matching.
   * @returns {Promise<void>}
   */
  async loadDataset({ variables, columns, parquet, mode = 'replace', source, origin, importer, joinKey, aliases, joinType, producedBy }) {
    if (parquet) {
      // Still the one-shot path: bytes, not columns. Folded into `load` separately,
      // because what that needs is a Parquet front door rather than a slicer.
      const had = this.#hasData();
      const combine = had && (mode === 'append' || mode === 'join') ? mode : 'replace';
      if (combine === 'replace') await this.#pruneDeadSources();
      const src = await this.#createSource({ variables, parquet, source, origin, importer });
      this.#addSourceOp(combine === 'replace' ? 'load' : combine === 'join' ? 'join' : 'append', src, {
        joinKey, aliases, joinType, producedBy,
      });
      await this.rederive(this.#loadReason(combine, had));
      return;
    }
    const cols = columns ?? {};
    const lengths = variables.map((v) => (cols[v.name] ?? []).length);
    const rowCount = lengths.length ? lengths[0] : 0;
    if (lengths.some((len) => len !== rowCount)) {
      throw new Error('DataStore: all columns must have equal length');
    }
    await this.load({
      mode, variables, rowCount, source, origin, importer, producedBy, joinKey, aliases, joinType,
      stream: (batch) => this.#streamWholeColumns(variables, cols, rowCount, batch),
    });
  }

  /**
   * Feed already-materialised columns to the one `load` in host-sized batches.
   *
   * ## Why this exists rather than one `replaceTable` call
   *
   * This is the shape `app.data.create` has — a plugin, a demo seed, or a reverse bridge
   * from Run R script hands over whole columns — and it used to go straight to DuckDB as
   * a single Arrow table: `tableFromArrays` → `tableToIPC` → one `insertArrowFromIPCStream`.
   * So the *entire* dataset existed as Arrow buffers, again as one contiguous IPC byte
   * array, and again in the wasm heap, all at once, with no budget check and no entry in
   * the table accounting.
   *
   * The owner put the distinction correctly: a caller that builds a whole table in its own
   * JS heap is spending its own memory, and that is its business. What cannot happen is
   * that table reaching the ENGINE in one piece, because the ceiling there is the
   * checkpoint and its failure is fatal to the whole database. Slicing fixes exactly that
   * half: the Arrow/IPC/wasm copies become one batch each instead of one dataset each, and
   * the ingest is accounted for like any other.
   *
   * Coercion is per batch for the same reason. `coerceColumn` makes a typed copy of every
   * column, and doing it up front meant a second full copy of the dataset before a byte
   * reached DuckDB; doing it per slice means a second copy of one batch.
   *
   * Batched by CELLS rather than rows, because width is what decides what a batch costs —
   * 50,000 rows is 500,000 values at ten columns and 165 million at 3,300.
   *
   * @param {VariableMeta[]} variables
   * @param {Object<string, ArrayLike>} cols
   * @param {number} rowCount
   * @param {(columns: object) => Promise<void>} batch
   */
  async #streamWholeColumns(variables, cols, rowCount, batch) {
    if (rowCount === 0) {
      // An empty dataset still needs its schema to reach the engine, so send one empty
      // batch rather than nothing: the ingest creates the table on its first batch.
      await batch(Object.fromEntries(variables.map((v) => [v.name, coerceColumn(v, [])])));
      return;
    }
    const width = Math.max(1, variables.length);
    const perBatch = Math.max(1, Math.min(rowCount, Math.floor(INGEST_CELLS / width)));
    for (let off = 0; off < rowCount; off += perBatch) {
      const end = Math.min(rowCount, off + perBatch);
      const slice = {};
      for (const v of variables) {
        const raw = cols[v.name] ?? [];
        // `subarray`/`slice` first so `coerceColumn` walks one batch, not the dataset.
        const part = typeof raw.subarray === 'function' ? raw.subarray(off, end) : Array.prototype.slice.call(raw, off, end);
        slice[v.name] = coerceColumn(v, part);
      }
      // eslint-disable-next-line no-await-in-loop -- one batch in flight, by design
      await batch(slice);
    }
  }

  /** The DATA_CHANGED reason for a source load. A `replace` that *destroyed* existing
   * data reports `replace`; a first load into an empty dataset reports `load`, because
   * nothing was swapped out from under anything. Listeners that react destructively to
   * a replace (clearing the analyses that ran against the old data) must not fire for
   * a dataset being filled for the first time — creating a derived/extracted dataset,
   * or seeding a blank one, goes through the same `replace` code path. */
  #loadReason(combine, hadData) {
    if (combine !== 'replace') return combine;
    return hadData ? 'replace' : 'load';
  }

  /**
   * Append a source op (`load`/`append`/`join`) to the shared log, targeted uniquely
   * so two independent source adds never collide on merge (`source:<random>`). The
   * live DuckDB handle rides in `payload.src` for now; moving the *bytes* to a
   * content-addressed asset (and the table name to a peer-local map) is Layer 4/7.
   * @returns {import('./op-log.js').Op}
   */
  #addSourceOp(type, src, { joinKey, aliases, joinType, author, producedBy } = {}) {
    const payload = { src };
    if (type === 'join') {
      payload.joinKey = joinKey;
      payload.aliases = aliases ?? [];
      payload.joinType = joinType ?? 'left';
    }
    // WHICH RUN IN THIS PROJECT MADE THE DATA (#160), and until 2026-11-20 it went
    // nowhere. `createWithData` accepted it, `loadDataset` passed it, and this function
    // destructured four fields and not this one — so the reverse bridge from Run R script
    // had been recording the run id into a void since it shipped, and the log held bytes
    // with no account of where they came from, which is the exact thing the field was
    // added to fix. Found while counting the ingest routes, not by anything failing: it
    // has one producer and, until now, zero readers.
    if (producedBy) payload.producedBy = producedBy;
    return this.#append(type, payload, `source:${newOpId()}`, [], author);
  }

  /**
   * Free the DuckDB state of sources the fold has already dropped — everything behind
   * the *current* replace barrier ({@link barrierDroppedIds}). Called just before a new
   * `replace` import, which is what makes the retention bounded: the generation being
   * replaced right now stays materialised (so one Ctrl+Z genuinely brings it back —
   * undoing the new `load` lifts the barrier), while the generation before it, which
   * only a second undo could reach, is released.
   *
   * A replace therefore appends **no** ops at all: the new `load` *is* the reset (see
   * {@link foldDataOps}). Nothing is retracted, so nothing has to be un-retracted, and
   * there is no merge-unsafe physical removal.
   *
   * Bytes freed here are gone for the session; if a deep undo chain does revive such a
   * source, {@link DataStore#rederive} reports it as missing instead of throwing.
   */
  async #pruneDeadSources() {
    const dropped = new Set(barrierDroppedIds(this.#dataSlice()));
    if (!dropped.size) return;
    for (const op of this.#dataSlice()) {
      if (!dropped.has(op.id) || !SOURCE_OPS.has(op.type)) continue;
      const src = op.payload?.src;
      if (!src) continue;
      if (src.wide) {
        if (src.file && this.#wideFiles.delete(src.file)) {
          try { await this.#duckdb.dropRegisteredFile(src.file, { removeFromOpfs: true }); } catch { /* best-effort */ }
        }
      } else if (src.table && this.#sourceTables.delete(src.table)) {
        this.#duckdb.forgetTable(src.table); // the budget is about what is LOADED now
        await this.#duckdb.query(`DROP TABLE IF EXISTS ${quoteIdent(src.table)}`);
      }
    }
  }

  /**
   * Replace this dataset's data from an **in-DuckDB SELECT** — no round-trip through
   * JS. The SELECT runs against the shared DuckDB instance (typically another
   * dataset's view, via {@link DataStore#relationSql}), so an extract of a few
   * columns from a multi-GB / ultra-wide source stays out-of-core in the engine
   * (#121). `variables` supplies the metadata (labels, value labels, measurement)
   * that SQL alone can't carry; column SQL types are taken from the SELECT result.
   *
   * @param {{selectSql: string, variables: VariableMeta[], source?: string}} arg
   */
  async loadFromSql({ selectSql, variables, source }) {
    const had = this.#hasData();
    await this.#pruneDeadSources();
    const src = await this.#createSourceFromSql(selectSql, variables, source);
    this.#addSourceOp('load', src);
    await this.rederive(this.#loadReason('replace', had));
  }

  /**
   * Join another relation into this dataset by key, built from an **in-DuckDB
   * SELECT** (no JS materialisation) — the dataset⋈dataset path (#121). Mirrors the
   * `join` branch of {@link DataStore#loadDataset} but sources the incoming columns
   * via SQL (e.g. another dataset's view) rather than JS-delivered arrays. The
   * rederive step does the actual join in DuckDB and renames any non-key name clash.
   *
   * @param {{selectSql: string, variables: VariableMeta[], source?: string,
   *   joinKey: {left: string, right: string}, joinType?: string}} arg
   */
  async joinFromSql({ selectSql, variables, source, joinKey, joinType }) {
    if (!this.#hasData()) throw new Error('Join needs a base dataset with data.');
    const src = await this.#createSourceFromSql(selectSql, variables, source);
    this.#addSourceOp('join', src, { joinKey, aliases: [], joinType });
    await this.rederive('join');
  }

  /**
   * A SQL `SELECT` reading the given user columns (default: all) from this dataset's
   * current derived relation — its view, or its backing `read_parquet` for a wide
   * dataset. The internal row id is excluded (the consuming source bakes a fresh
   * one). Lets another dataset extract/join *from* this one entirely in DuckDB (#121).
   *
   * @param {string[]} [varNames]
   * @returns {string}
   */
  relationSql(varNames) {
    const rel = this.#readRelation();
    const names = (varNames ?? this.#variables.map((v) => v.name)).filter((n) => this.#byName.has(n));
    const cols = names.map((n) => quoteIdent(n)).join(', ');
    return `SELECT ${cols} FROM ${rel.from}`;
  }

  /**
   * **The** way data enters this dataset from outside the engine.
   *
   * Everything that is not an in-engine `SELECT` comes through here: a file import, a
   * plugin's `app.data.create`, the demo seed, a restored project. Before 2026-11-20
   * there were five separate routes and only one of them recorded what the shared table
   * budget needs, which is how an unaccounted table could poison the budget for a
   * perfectly well-behaved import and take the whole database down with it. See
   * `core/ingest.js` for the count and the reasoning.
   *
   * The caller says what it has and streams it; this decides how it lands. Specifically,
   * this owns — once, for every caller:
   *
   *  - the route (a DuckDB table, or out-of-core Parquet that DuckDB only reads),
   *  - the batch budget, so nothing reaches the engine in one piece,
   *  - the table-bytes accounting the cumulative budget is computed from,
   *  - the row-id namespace, the source table/file naming,
   *  - the one `src` descriptor shape, the op append, and the rederive.
   *
   * `stream(batch)` is called once and must `await batch(columns)` for each chunk — that
   * await IS the backpressure, and on the out-of-core route it is what keeps one Parquet
   * row group in flight instead of all of them.
   *
   * @param {Object} opts
   * @param {'replace'|'append'|'join'} [opts.mode='replace'] - `replace` resets to a
   *   single base source; `append` stacks rows (UNION ALL BY NAME); `join` adds the
   *   incoming columns by matching a key.
   * @param {VariableMeta[]} opts.variables - column metadata, in order
   * @param {Object<string, string>} [opts.storageTypes] - name → 'numeric'|'string';
   *   derived from `variables` when absent
   * @param {number} [opts.rowCount=-1] - total rows if known; -1 routes pessimistically
   *   (`routingRows` charges it as 100,000, since guessing small is the guess that
   *   crashes). This and `variables` ARE the routing input — there is no override, and
   *   there used to be a `declaredWide` one; see `planIngest`.
   * @param {number} [opts.rowGroupRows] - override the derived Parquet row-group size
   * @param {string} [opts.source] - provenance label (the `source_file` column's value)
   * @param {string} [opts.origin] - the file name it came from
   * @param {string} [opts.importer] - which reader parsed it
   * @param {string[]} [opts.missingCodes] - codes the read treated as missing
   * @param {object} [opts.producedBy] - which run in this project made the data
   * @param {(batch: (columns: object) => Promise<void>) => Promise<void>} opts.stream
   * @param {(done: number, total: number) => void} [opts.onProgress]
   * @returns {Promise<void>}
   */
  async load({
    mode = 'replace', variables, storageTypes, rowCount = -1,
    rowGroupRows = 0, source, origin, importer, missingCodes, producedBy, stream, onProgress,
    joinKey, aliases, joinType,
  }) {
    if (!Array.isArray(variables) || variables.length === 0) {
      throw new Error('load: variables are required');
    }
    const had = this.#hasData();
    const combine = had && (mode === 'append' || mode === 'join') ? mode : 'replace';
    if (combine === 'replace') await this.#pruneDeadSources();

    // THE INGRESS FOR COLUMN NAMES — and it is here now because the comment that used to
    // say "every route that puts data in a dataset comes through this function" was in
    // `#createSource`, which is the route a FILE IMPORT does not take. Codec-delivered
    // names were never cleaned at all; the claim was true of one route in five.
    //
    // Only the unrepresentable goes: a NUL (which R cannot hold, and which reached its
    // parser as a raw byte) and a lone surrogate (which survives JSON, IndexedDB and a
    // sync hop, then silently becomes U+FFFD the first time anything UTF-8 encodes it, so
    // two peers end up holding different values with nothing reporting a problem). A name
    // is otherwise taken exactly as the source gave it — bounding or slugging it here
    // would rename people's columns to suit us.
    const renamed = [];
    const clean = variables.map((v) => {
      const safe = safeText(v.name);
      if (safe !== v.name) renamed.push([v.name, safe]);
      return { ...v, name: safe };
    });
    if (renamed.length) {
      // Not silent. A column whose name changed under the user is exactly the kind of
      // thing that is impossible to diagnose later, and a NUL in a header means the file
      // is damaged — worth saying so even when the import succeeds.
      console.warn('[data] column names carried characters that cannot be stored, and were cleaned:',
        renamed.map(([from, to]) => `${JSON.stringify(from)} -> ${JSON.stringify(to)}`).join(', '));
    }
    variables = clean; // eslint-disable-line no-param-reassign -- cleaned, same order

    const types = storageTypes
      ? Object.fromEntries(Object.entries(storageTypes).map(([k, t]) => [safeText(k), t]))
      : Object.fromEntries(variables.map((v) => [v.name, v.type === 'string' ? 'string' : 'numeric']));
    // A batch arrives keyed by the names the PRODUCER used, so when cleaning changed one
    // the keys have to be translated on the way past. Key aliasing only — no data is
    // copied — and skipped entirely when nothing changed, which is every normal file.
    const rekey = renamed.length
      ? (columns) => {
        const out = {};
        for (const k of Object.keys(columns)) out[safeText(k)] = columns[k];
        return out;
      }
      : (columns) => columns;
    // One decision, from the data AND from what the engine already holds — and AWAITED,
    // because whether this browser can stream out of core is probed during init and the
    // first import routes before anything has touched DuckDB. Reading that capability
    // synchronously is the bug that killed an iPhone; see `planIngest`.
    const route = await this.#duckdb.planIngest(variables, rowCount);
    // Everything the decision was made FROM, not just what it decided — two sessions were
    // spent reasoning about `canStream` from the outside when printing it would have ended
    // the question.
    debug('data', 'route', {
      wide: route.wide,
      overBudget: route.overBudget,
      columns: variables.length,
      rows: rowCount,
      estMiB: Math.round(route.estBytes / 1048576),
      loadedMiB: Math.round(route.loadedBytes / 1048576),
      canStream: route.canStream,
    });

    const seq = ++this.#sourceSeq;
    const table = `${this.#sourcePrefix}${seq}`;
    const base = seq * ROWID_STRIDE;
    const ingest = await openIngest({
      duckdb: this.#duckdb,
      wide: route.wide,
      variables,
      storageTypes: types,
      table,
      file: `${this.#sourcePrefix}${seq}.parquet`,
      rowidCol: ROWID_COL,
      rowidBase: base,
      rowGroupRows,
    });

    let done = 0;
    let out;
    try {
      await stream(async (raw) => {
        const columns = rekey(raw);
        await ingest.batch(columns);
        const first = Object.keys(columns)[0];
        done += first ? columns[first].length : 0;
        onProgress?.(done, rowCount);
      });
      out = await ingest.finish();
    } catch (err) {
      // Roll back a half-built source so the dataset is not left broken, and sweep any
      // leftover OPFS parts or a locked half-written file.
      debug('data', 'ingest FAILED', { rows: done, message: String(err?.message ?? err).slice(0, 200) });
      await ingest.abort();
      throw err;
    }

    const meta = variables.map((m) => ({ ...m }));
    let src;
    if (route.wide) {
      src = { wide: true, file: out.file, rowidBase: base, meta };
      this.#wideFiles.add(out.file);
    } else {
      src = { table, meta };
      this.#sourceTables.add(table);
      // THE LINE THAT HAD ONE CALLER. Four of the five routes into the engine built a
      // real table and never registered its cost, so `loadedTableBytes` under-reported
      // and the next import's budget check passed when it should not have — the failure
      // being a FATAL checkpoint that also destroys what had already loaded.
      this.#duckdb.noteTableBytes(table, estimateTableBytes(meta, out.rows));
    }
    src.label = source ?? null;
    src.origin = origin ?? null;
    src.importer = importer ?? null;
    src.missingCodes = normaliseCodes(missingCodes);

    const opType = combine === 'replace' ? 'load' : combine;
    this.#addSourceOp(opType, src, { producedBy, joinKey, aliases, joinType });
    debug('data', 'rederiving', { rows: out.rows, columns: meta.length, wide: route.wide });
    await this.rederive(this.#loadReason(combine, had));
    debug('data', 'source ready', route.wide ? { file: out.file } : { table });
  }

  /** Estimated bytes the source TABLES are holding — across EVERY dataset, because they
   * share one DuckDB and it is that instance's checkpoint which fails. Delegated for
   * exactly that reason: a per-store total is per-dataset, and a freshly created store
   * always answers ~0. */
  get loadedTableBytes() {
    return this.#duckdb.loadedTableBytes;
  }


  /** Whether the ingest can stream out of core here — false on WebKit. Exposed so the
   * import can LOG it: two round trips were spent reasoning about this value when
   * printing it would have settled the question immediately. */
  get canStreamOutOfCore() {
    return this.#duckdb.canStreamOutOfCore;
  }

  /** Whether any data is loaded (the log has a source op). */
  #hasData() {
    return this.#sourceOps().length > 0;
  }

  /**
   * The read relation for the column readers. Normally the working view, but for a
   * dataset that is exactly one wide source with no transforms (the common case
   * right after importing a huge file), reads go **straight to `read_parquet`**.
   * Going through the view would force DuckDB to bind all ~6,942 column expressions
   * on every query (~0.8 s of pure overhead) even to fetch a 12-column grid window;
   * reading the Parquet directly with just the needed columns skips that.
   *
   * @returns {{ from: string, rid: string }} `from` SQL relation + row-id expression.
   */
  #readRelation() {
    const steps = this.#steps();
    if (steps.length === 1) {
      const op = steps[0];
      if (op.type === 'load' && op.src.wide) {
        return {
          from: `read_parquet(${sqlString(op.src.file)})`,
          rid: `CAST(${op.src.rowidBase} AS BIGINT) + CAST(${quoteIdent(CT_ROW)} AS BIGINT) + 1`,
          // __ct_row is a contiguous 0-based index here (one wide load, no transforms),
          // so it equals the display row offset — usable as a range key for windowed
          // reads that prune Parquet row groups instead of LIMIT/OFFSET (#128).
          rowKey: quoteIdent(CT_ROW),
        };
      }
    }
    return { from: quoteIdent(this.#view), rid: quoteIdent(ROWID_COL), rowKey: null };
  }

  /** The load/append/join steps among the dataset's live ops, in fold order (the
   * base `load` first). */
  #sourceOps() {
    return this.#steps().filter((o) => SOURCE_OPS.has(o.type));
  }

  /**
   * Materialise one immutable source table from a loaded file and return its
   * descriptor `{table, meta, label}`. A fresh, never-reused sequence number names
   * the table and namespaces its row ids. Does not touch the working view.
   *
   * @returns {Promise<{table: string, meta: VariableMeta[], label: string|null}>}
   */
  async #createSource({ variables, columns, parquet, source, origin, importer }) {
    const seq = ++this.#sourceSeq;
    const table = `${this.#sourcePrefix}${seq}`;
    if (parquet) {
      await this.#tableFromParquet(table, parquet);
    } else {
      const cols = columns ?? {};
      const lengths = variables.map((v) => (cols[v.name] ?? []).length);
      const rowCount = lengths.length ? lengths[0] : 0;
      if (lengths.some((len) => len !== rowCount)) {
        throw new Error('DataStore: all columns must have equal length');
      }
      // THE INGRESS FOR COLUMN NAMES, and the reason it is here rather than in the
      // importer: every route that puts data in a dataset comes through this function —
      // a file import, a plugin calling `data.create`, and a sync op replayed from a
      // peer. Cleaning in the CSV parser would have left the other two open.
      //
      // Only the unrepresentable goes: a NUL (which R cannot hold at all, and which
      // reached its parser as a raw byte) and a lone surrogate (which survives JSON,
      // IndexedDB and a sync hop, then silently becomes U+FFFD the first time anything
      // UTF-8 encodes it). A name is otherwise taken exactly as the file gave it —
      // bounding or slugging it here would rename people's columns to suit us.
      const coerced = {};
      const renamed = [];
      for (const meta of variables) {
        const safe = safeText(meta.name);
        if (safe !== meta.name) renamed.push([meta.name, safe]);
        coerced[safe] = coerceColumn(meta, cols[meta.name] ?? []);
      }
      if (renamed.length) {
        // Not silent. A column whose name changed under the user is exactly the kind of
        // thing that is impossible to diagnose later, and a NUL in a header means the
        // file is damaged — worth saying so even if the import succeeds.
        console.warn('[data] column names carried characters that cannot be stored, and were cleaned:',
          renamed.map(([from, to]) => `${JSON.stringify(from)} -> ${JSON.stringify(to)}`).join(', '));
      }
      await this.#duckdb.replaceTable(table, coerced);
    }
    this.#sourceTables.add(table);
    this.#noteRowidBase(await this.#ensureRowId(table, seq));
    // RECORD WHAT IT COSTS. This path is reopening a project, and it never did: every
    // source op materialises its own table and the cumulative budget saw none of them.
    // So three files that were each cleared against the running total at import time —
    // which is what the budget is for — reopened with nothing guarding them, and the
    // next thing the user did got a budget answer computed from zero.
    try {
      const n = await this.#duckdb.query(`SELECT count(*) AS n FROM ${quoteIdent(table)}`);
      const rowCount = n.numRows ? Number(n.get(0).n ?? 0) : 0;
      this.#duckdb.noteTableBytes(table, estimateTableBytes(variables ?? [], rowCount));
    } catch { /* the count is for the budget, not for correctness */ }
    // The meta carries the SAME names the table now has, or every later lookup by name
    // would miss the column it just wrote.
    return {
      table,
      meta: variables.map((m) => ({ ...m, name: safeText(m.name) })),
      label: source ?? null,
      // WHERE THE ROWS CAME FROM, which is not the same thing as `label`.
      //
      // `label` is the value of the `source_file` provenance COLUMN, and it is
      // deliberately absent on the commonest case — a single file replacing the
      // dataset — because a constant column repeating one filename on every row is
      // noise. The consequence was that the one import everybody does recorded no
      // filename at all: History and Syntax fell back to `src.table`, an internal
      // DuckDB name like `src_1`, and the exported R said `read.csv("your-data.csv")`
      // with a note telling you to go and fix it. A script you must edit before it runs
      // does not reproduce anything (owner, 2026-11-17).
      //
      // So the filename rides separately. It is metadata ABOUT the op, never data: it
      // adds no column and changes no row, and only the surfaces that describe the
      // import to a human read it.
      //
      // A browser gives a File its basename and nothing more — no API yields the full
      // path from a file input or a drop — so this is a NAME, not a path, and the
      // exporters word it as one.
      origin: origin ?? null,
      // WHICH READER PARSED IT, which is better evidence than the name.
      //
      // A file's extension is a claim; the importer is what actually read the bytes. The
      // two usually agree, and where they do not the importer is right: a `.txt` opened
      // by the CSV codec IS comma-delimited, whatever the name suggests, and the codec
      // is the only thing that knows.
      //
      // It does not replace the extension, because one importer can span formats —
      // `readstat` reads six across three packages — and in that case the extension is
      // not a guess either: the codec dispatches on it itself and refuses anything it
      // does not recognise, so a file it accepted has an extension it vouched for.
      importer: importer ?? null,
    };
  }

  /**
   * Build a source table from persisted Parquet bytes — the restore path.
   *
   * ## Why not `registerFileBuffer`
   *
   * That is what this did, and it put the WHOLE Parquet into the wasm heap and then built
   * the table beside it, so peak was the file plus the table at once. Registering the
   * bytes as an OPFS file instead means DuckDB reads them off disk: the same route
   * `registerParquetFile` already gave the wide sources, which is where it was proved to
   * work on WebKit as well as Chromium (by NAME — the one OPFS registration WebKit
   * accepts). The table still costs what a table costs; what is gone is paying for the
   * file twice at the same time.
   *
   * The registered file is dropped afterwards: once the table exists it owns the data, and
   * leaving the file would persist a second copy for the rest of the session.
   *
   * ## Why restore does NOT re-decide the route, which is the obvious next question
   *
   * It would be a better answer to "this project is too big to reopen" — route the later
   * sources out of core instead of materialising all of them. It cannot be done here, and
   * the reason is row ids rather than effort.
   *
   * A table source carries `__ct_rid`: absolute, namespaced by the source sequence, and
   * **persisted in the saved Parquet** — `#ensureRowId` recovers both the ids and their
   * base on restore. A wide source carries `__ct_row`: a 0-based contiguous index, with
   * the id derived as `rowidBase + __ct_row + 1`. The saved bytes of a narrow source have
   * no `__ct_row` in them at all, so re-routing one would mean minting new row ids — and
   * every cell edit in the op log ADDRESSES ITS ROW BY ID. New ids would silently
   * re-point, or orphan, every edit the project has ever recorded.
   *
   * So restoring is rehydration and not ingest: it must be byte-faithful first. A project
   * genuinely too big to reopen needs the route decided at IMPORT time — which it now is,
   * for every path in — or a migration that rewrites ids deliberately, which is a
   * different piece of work with a different risk.
   *
   * @param {string} table
   * @param {Uint8Array} parquet
   */
  async #tableFromParquet(table, parquet) {
    const name = `${table}_restore.parquet`;
    // Resolves to the reference DuckDB answers to — `opfs://<name>` on the by-name route,
    // the plain name on the fallbacks — so it is taken from the registration rather than
    // assumed.
    const ref = await this.#duckdb.registerParquetFile(name, parquet);
    try {
      await this.#duckdb.query(
        `CREATE OR REPLACE TABLE ${quoteIdent(table)} AS SELECT * FROM read_parquet(${sqlString(ref)})`,
      );
    } finally {
      // Best-effort: a leftover registration costs a session's worth of OPFS, while
      // failing the restore over it would cost the project.
      try { await this.#duckdb.dropRegisteredFile(ref, { removeFromOpfs: true }); } catch { /* best-effort */ }
    }
  }

  /**
   * Materialise an immutable source table directly from a SQL `SELECT` evaluated in
   * the shared DuckDB instance — no JS round-trip (#121). Used by
   * {@link DataStore#loadFromSql}/{@link DataStore#joinFromSql} to copy columns from
   * another dataset's relation entirely in-engine. The SELECT must NOT include the
   * internal row id (`relationSql` excludes it); a fresh, sequence-namespaced one is
   * baked in. Column SQL types are inherited from the SELECT; `variables` carries the
   * metadata. Returns the same `{table, meta, label}` descriptor as {@link #createSource}.
   */
  async #createSourceFromSql(selectSql, variables, source) {
    const seq = ++this.#sourceSeq;
    const table = `${this.#sourcePrefix}${seq}`;
    await this.#duckdb.query(`CREATE OR REPLACE TABLE ${quoteIdent(table)} AS ${selectSql}`);
    this.#sourceTables.add(table);
    this.#noteRowidBase(await this.#ensureRowId(table, seq));
    // RECORD WHAT IT COSTS, same as every other route that builds a table. This path
    // stays separate on purpose — it never materialises in JS, which makes it the best
    // ingest in the file — but "does not go through JS" was never a reason not to be
    // accounted for: an Extract of 3,000 columns is as real a table as an import of them,
    // and the budget is about what the ENGINE is holding.
    try {
      const n = await this.#duckdb.query(`SELECT count(*) AS n FROM ${quoteIdent(table)}`);
      const rowCount = n.numRows ? Number(n.get(0).n ?? 0) : 0;
      this.#duckdb.noteTableBytes(table, estimateTableBytes(variables ?? [], rowCount));
    } catch { /* the count is for the budget, not for correctness */ }
    // The meta carries the SAME names the table now has, or every later lookup by name
    // would miss the column it just wrote.
    return {
      table,
      meta: variables.map((m) => ({ ...m, name: safeText(m.name) })),
      label: source ?? null,
    };
  }

  /** Restore a wide source from its persisted Parquet bytes: write the file back to
   * OPFS and register it for `read_parquet` (it carries `__ct_row`). The saved
   * row-id base is kept so row ids are stable across save/restore. */
  async #restoreWideSource(src) {
    const seq = ++this.#sourceSeq;
    const name = `${this.#sourcePrefix}${seq}.parquet`;
    // The reference DuckDB will answer to, which is `opfs://<name>` when it registered
    // by name — the route that works on WebKit as well as Chromium. Taken from the
    // registration rather than assumed, because the fallbacks register under the plain
    // name. Session-local either way: this is minted fresh on every restore.
    const file = await this.#duckdb.registerParquetFile(name, src.parquet);
    this.#wideFiles.add(file);
    const rowidBase = src.rowidBase ?? seq * ROWID_STRIDE;
    this.#noteRowidBase(rowidBase); // the saved base may be ahead of a restart-from-0 seq
    return {
      wide: true,
      file,
      rowidBase,
      meta: src.meta.map((m) => ({ ...m })),
      label: src.label ?? null,
      origin: src.origin ?? null,
      importer: src.importer ?? null,
    };
  }

  /**
   * Bake the stable {@link ROWID_COL} into a freshly created source — unless it
   * already carries one (the restore path: the id was persisted in the source
   * Parquet, so keep it). Ids are namespaced by the source sequence number so
   * they're unique across a pooled/joined dataset and never collide.
   *
   * @param {string} table - The source table name.
   * @param {number} seq - The source's sequence number (namespaces the id range).
   * @returns {Promise<number>} The row-id base actually in the table — `seq *
   *   ROWID_STRIDE` when freshly baked, or the *original* base read back off a
   *   restored source, which is what {@link DataStore#noteRowidBase} needs.
   */
  async #ensureRowId(table, seq) {
    const desc = await this.#duckdb.query(`DESCRIBE ${quoteIdent(table)}`);
    for (let i = 0; i < desc.numRows; i++) {
      if (String(desc.get(i).column_name) === ROWID_COL) {
        // Restored — keep the persisted ids and report the namespace they were baked
        // in. Row numbers start at 1, so `min` is always base + 1: floor-dividing it
        // by the stride recovers the base exactly.
        const t = await this.#duckdb.query(`SELECT min(${quoteIdent(ROWID_COL)}) AS m FROM ${quoteIdent(table)}`);
        const min = t.numRows ? Number(t.get(0).m ?? 0) : 0;
        return Math.floor(min / ROWID_STRIDE) * ROWID_STRIDE;
      }
    }
    const base = seq * ROWID_STRIDE;
    await this.#duckdb.query(
      `CREATE OR REPLACE TABLE ${quoteIdent(table)} AS SELECT *, ` +
        `CAST(${base} AS BIGINT) + CAST(row_number() OVER () AS BIGINT) AS ${quoteIdent(ROWID_COL)} ` +
        `FROM ${quoteIdent(table)}`,
    );
    return base;
  }

  /**
   * Record that a source occupies the row-id namespace starting at `base`, advancing
   * `#sourceSeq` past it so no later source is handed the same range.
   *
   * This is what keeps row ids unique across a reload. A restored source keeps the ids
   * baked into its Parquet — assigned from the sequence number it had in the session
   * that created it — while `#sourceSeq` restarts at 0. When the log has gaps (a source
   * superseded by a replace is persisted byte-less and never re-materialises, so it
   * consumes no sequence number on restore), the counter falls *behind* the baked ids,
   * and the next appended file collides with a restored one: two rows share a
   * `__ct_rid`, and a `setCell` on either silently edits both.
   */
  #noteRowidBase(base) {
    const seq = Math.floor(Number(base) / ROWID_STRIDE);
    if (Number.isFinite(seq) && seq > this.#sourceSeq) this.#sourceSeq = seq;
  }

  /** Drop this dataset's DuckDB state — the working view, every source table, and
   * every registered chunk file it ever materialised (including ones left by
   * undone/retracted ops). Wholesale teardown — dispose or a hard restore; a `replace`
   * uses the bounded {@link DataStore#pruneDeadSources} instead so undo still works. */
  async #dropDuckDB() {
    await this.#duckdb.query(`DROP VIEW IF EXISTS ${quoteIdent(this.#view)}`);
    for (const table of this.#sourceTables) {
      await this.#duckdb.query(`DROP TABLE IF EXISTS ${quoteIdent(table)}`);
    }
    for (const table of this.#sourceTables) this.#duckdb.forgetTable(table);
    this.#sourceTables.clear();
    for (const file of this.#wideFiles) {
      try { await this.#duckdb.dropRegisteredFile(file, { removeFromOpfs: true }); } catch { /* best-effort */ }
    }
    this.#wideFiles.clear();
  }

  /**
   * Recompute everything derived from the operation log (`#log`): the variable
   * metadata cache, the working `dataset` view, the SQL types, and the row count.
   * Then emit {@link CoreEvents.DATA_CHANGED}. This is the single place the
   * "source + log → derived" projection happens.
   *
   * @param {string} [reason='change'] - What prompted the re-derivation
   *   (`'replace'`/`'append'`/`'transform'`/`'undo'`/`'redo'`/`'restore'`). Passed
   *   through on the DATA_CHANGED event so the library sync can decide whether to
   *   autosave, unbind, or ignore.
   * @returns {Promise<void>}
   */
  /**
   * Replay this dataset's pipeline into DuckDB.
   *
   * `steps` materialises an ARBITRARY list instead of the live fold — used to show the
   * data as of some earlier point (an analysis being re-run at its own position, the
   * History cursor) without touching the log. Materialising is not editing: no op is
   * written, no id changes, and the next plain `rederive()` puts the live pipeline back.
   *
   * @param {string} [reason]
   * @param {{steps?: object[]|null}} [opts]
   */
  async rederive(reason = 'change', { steps = null } = {}) {
    // STRICT SEQUENTIAL REPLAY: fold this dataset's slice of the shared log (retract
    // tombstones + reorder applied → the ordered live steps), so each op sees exactly
    // the dataset state the ops before it produced — true script semantics. A compute
    // logged before a join is evaluated over the pre-join data (and appended rows
    // added after it get NULL for it, via UNION ALL BY NAME). This guarantees the
    // engine's result matches running the log as a script.
    const log = steps ?? this.#steps();
    // A source op whose bytes this peer doesn't hold is SKIPPED, not fatal: it can be
    // one a deep undo revived after its bytes were released (#pruneDeadSources), one
    // restored from a save that no longer carries them, or one that arrived from a peer
    // ahead of its Parquet (live gap-fill). Replaying it would throw on a table that
    // isn't there and — because the failing op is already durable — every later rederive
    // would throw too, bricking the dataset. Skipping degrades instead: the pipeline
    // replays without it and the gap is reported on the DATA_CHANGED summary.
    const missing = [];
    const usable = log.filter((o) => {
      if (!SOURCE_OPS.has(o.type) || this.#hasSourceBytes(o.src)) return true;
      missing.push({ id: o.id, label: o.src?.label ?? null });
      return false;
    });
    // source_file provenance appears once there's >1 stacked source (load+append).
    const multiStacked = usable.filter((o) => o.type === 'load' || o.type === 'append').length > 1;

    /** @type {Map<string, VariableMeta>} */
    const byName = new Map();
    let sql = null;
    // The frequency weight, as SPSS's WEIGHT BY: a property of the DATASET, not of a
    // variable and not of the reader, so it is folded from the log like everything else
    // and travels with the project.
    let weightVar = null;

    const addSourceFile = () => {
      if (multiStacked && !byName.has(SOURCE_COL)) {
        byName.set(SOURCE_COL, { name: SOURCE_COL, label: 'Source file', type: 'factor', measurementLevel: 'nominal' });
      }
    };

    for (const op of usable) {
      // Nothing to build on yet (the base source was skipped): a transform has no
      // relation to wrap and a join has nothing to join onto, so they drop out too.
      if (sql === null && op.type !== 'load' && op.type !== 'append') continue;
      if (op.type === 'load' || (op.type === 'append' && sql === null)) {
        byName.clear();
        for (const m of op.src.meta) if (!byName.has(m.name)) byName.set(m.name, { ...m });
        addSourceFile();
        sql = this.#sourceSelectSql(op.src, multiStacked);
      } else if (op.type === 'append') {
        for (const m of op.src.meta) if (!byName.has(m.name)) byName.set(m.name, { ...m });
        addSourceFile();
        sql = `(${sql}) UNION ALL BY NAME (${this.#sourceSelectSql(op.src, multiStacked)})`;
      } else if (op.type === 'join') {
        const jt = ({ left: 'LEFT', inner: 'INNER', right: 'RIGHT', full: 'FULL' })[
          (op.joinType || 'left').toLowerCase()
        ] || 'LEFT';
        const addsRightRows = jt === 'RIGHT' || jt === 'FULL';
        const keyNumeric = byName.get(op.joinKey?.left)?.type === 'numeric';
        const cols = [];
        for (const m of op.src.meta) {
          if (m.name === op.joinKey?.right) continue; // drop the redundant right key (kept via the base key below)
          let out = m.name;
          if (byName.has(out)) out = uniqueName(`${m.name}${op.src.label ? ` (${op.src.label})` : ' (joined)'}`, byName);
          byName.set(out, { ...m, name: out });
          cols.push({ orig: m.name, out });
        }
        const joinedSel = cols.map((c) => {
          const ref = `J.${quoteIdent(c.orig)}`;
          return `${byName.get(c.out)?.type === 'numeric' ? `TRY_CAST(${ref} AS DOUBLE)` : ref} AS ${quoteIdent(c.out)}`;
        });
        const cond = joinConditionSql('C', 'J', { joinKey: op.joinKey, aliases: op.aliases });
        if (addsRightRows) {
          // RIGHT/FULL introduce rows with no left match → for those, C.* is all NULL.
          // Coalesce the row id (J's ids are stride-namespaced per source, so they
          // stay unique) and the key column from the join source, so the right-only
          // rows keep a stable id and a populated key instead of NULLs.
          const rid = quoteIdent(ROWID_COL);
          const lk = quoteIdent(op.joinKey.left);
          const rk = quoteIdent(op.joinKey.right);
          const keyCoalesce = keyNumeric
            ? `COALESCE(C.${lk}, TRY_CAST(J.${rk} AS DOUBLE))`
            : `COALESCE(CAST(C.${lk} AS VARCHAR), CAST(J.${rk} AS VARCHAR))`;
          const base =
            `C.* EXCLUDE (${rid}, ${lk}), ` +
            `COALESCE(C.${rid}, J.${rid}) AS ${rid}, ${keyCoalesce} AS ${lk}`;
          sql =
            `SELECT ${base}${joinedSel.length ? ', ' + joinedSel.join(', ') : ''} ` +
            `FROM (${sql}) AS C ${jt} JOIN ${quoteIdent(op.src.table)} AS J ON ${cond}`;
        } else {
          sql =
            `SELECT ${['C.*', ...joinedSel].join(', ')} FROM (${sql}) AS C ` +
            `${jt} JOIN ${quoteIdent(op.src.table)} AS J ON ${cond}`;
        }
      } else if (op.type === 'setWeight') {
        // No SQL: the weight does not change the data, only what every analysis is
        // offered as its weight. Cleared when the named column is gone, so dropping a
        // variable cannot leave a dangling weight behind.
        weightVar = op.name == null ? null : String(op.name);
      } else if (op.type === 'setVariable') {
        applyPatch(byName.get(op.name), op.patch);
        // The only op with a *data* effect: retype-to-numeric casts the column now.
        if (op.patch && op.patch.type === 'numeric' && byName.has(op.name)) {
          const q = quoteIdent(op.name);
          sql = `SELECT * EXCLUDE (${q}), TRY_CAST(${q} AS DOUBLE) AS ${q} FROM (${sql})`;
        }
      } else if (op.type === 'computeVar' || op.type === 'recodeVar') {
        const cast = normType(op.varType) === 'numeric' ? 'DOUBLE' : 'VARCHAR';
        // A recode may carry its own label / value labels / measure (folded on so the
        // dialog is one undoable op, #—); apply them here. A later setVariable still
        // overrides, since ops apply in order. computeVar carries none, so it's unchanged.
        const derived = {
          name: op.name,
          label: op.label,
          type: normType(op.varType),
          measurementLevel: op.measure || (cast === 'DOUBLE' ? 'scale' : 'nominal'),
        };
        if (op.valueLabels && Object.keys(op.valueLabels).length) derived.valueLabels = op.valueLabels;
        byName.set(op.name, derived);
        // The source's metadata AS OF THIS STEP, so a `missing` rule sees exactly the
        // designated codes that were declared before the recode ran (#174n).
        const scalar = op.type === 'computeVar' ? `(${op.expr})` : recodeCaseSql(op, byName.get(op.source));
        sql = `SELECT *, TRY_CAST(${scalar} AS ${cast}) AS ${quoteIdent(op.name)} FROM (${sql})`;
      } else if (op.type === 'filterCases') {
        // Select cases: keep rows where the condition holds. Wrap the running query
        // in a WHERE; rows are filtered in the view, never deleted from sources.
        if (sql !== null) sql = `SELECT * FROM (${sql}) WHERE (${op.expr})`;
      } else if (op.type === 'setCell') {
        if (sql && byName.has(op.column) && /^\d+$/.test(String(op.rid ?? ''))) {
          const q = quoteIdent(op.column);
          const isNum = byName.get(op.column)?.type === 'numeric';
          sql =
            `SELECT * EXCLUDE (${q}), CASE ${quoteIdent(ROWID_COL)} WHEN ${op.rid} ` +
            `THEN ${cellLiteral(op.value, isNum)} ELSE ${q} END AS ${q} FROM (${sql})`;
        }
      } else if (op.type === 'dropVars') {
        // Remove columns from the view (the row id is never droppable). Sources stay
        // intact — this only narrows the derived projection.
        const drop = (op.names || []).filter((n) => n !== ROWID_COL && byName.has(n));
        for (const n of drop) byName.delete(n);
        if (sql !== null && drop.length) {
          sql = `SELECT * EXCLUDE (${drop.map(quoteIdent).join(', ')}) FROM (${sql})`;
        }
      } else if (op.type === 'keepVars') {
        // Keep only the named columns (plus the stable row id). Order follows the
        // request; unknown names are ignored.
        const keep = (op.names || []).filter((n) => byName.has(n));
        for (const n of [...byName.keys()]) if (!keep.includes(n)) byName.delete(n);
        if (sql !== null) {
          const cols = [quoteIdent(ROWID_COL), ...keep.map(quoteIdent)];
          sql = `SELECT ${cols.join(', ')} FROM (${sql})`;
        }
      } else if (op.type === 'renameVar') {
        // Rename a column in place (DuckDB `* RENAME` keeps column position). The row
        // id isn't renamable; a no-op if the source is gone or the target collides.
        if (sql !== null && op.from !== ROWID_COL && byName.has(op.from) && !byName.has(op.to)) {
          sql = `SELECT * RENAME (${quoteIdent(op.from)} AS ${quoteIdent(op.to)}) FROM (${sql})`;
          const next = new Map();
          for (const [k, v] of byName) next.set(k === op.from ? op.to : k, k === op.from ? { ...v, name: op.to } : v);
          byName.clear();
          for (const [k, v] of next) byName.set(k, v);
        }
      }
    }

    this.#variables = [...byName.values()];
    this.#byName = byName;
    // A weight naming a column that no longer exists is no weight at all — dropping or
    // renaming the column silently un-sets it rather than leaving every analysis
    // pre-filled with something that cannot be resolved.
    this.#weightVar = weightVar && byName.has(weightVar) ? weightVar : null;

    if (sql === null) {
      await this.#duckdb.query(`DROP VIEW IF EXISTS ${quoteIdent(this.#view)}`);
      this.#sqlTypes = new Map();
      this.#rowCount = 0;
    } else {
      await this.#duckdb.query(`CREATE OR REPLACE VIEW ${quoteIdent(this.#view)} AS ${sql}`);
      await this.#refreshSqlTypes();
      const c = await this.#duckdb.query(`SELECT count(*) AS n FROM ${quoteIdent(this.#view)}`);
      this.#rowCount = Number(c.get(0).n);
    }

    this.#selected = this.#selected.filter((n) => this.#byName.has(n));
    this.#missingSources = missing;
    if (missing.length) {
      console.warn(`DataStore ${this.#id}: ${missing.length} source op(s) have no data on this peer and were skipped`, missing);
    }
    this.#bus.emit(CoreEvents.DATA_CHANGED, this.#snapshotSummary(reason));
  }

  /** Are this source op's bytes materialised on THIS peer? (A source op can outlive
   * its bytes — released by {@link DataStore#pruneDeadSources}, dropped at save, or not
   * yet gap-filled from a peer.) */
  #hasSourceBytes(src) {
    if (!src) return false;
    return src.wide ? !!src.file && this.#wideFiles.has(src.file) : !!src.table && this.#sourceTables.has(src.table);
  }

  /** One immutable source's SELECT: its columns (numeric-typed → cast to DOUBLE),
   * the stable row id, and (when pooling >1 stacked source) a `source_file` tag.
   * A chunked source inlines a join across its narrow chunk tables on `__ct_row`
   * (projection pushdown means a read only scans the chunks it needs); its row id
   * is derived from that index. */
  #sourceSelectSql(src, multiStacked) {
    const colExprs = src.meta.map((col) => {
      const q = quoteIdent(col.name);
      return col.type === 'numeric' ? `TRY_CAST(${q} AS DOUBLE) AS ${q}` : q;
    });
    const prov = multiStacked ? `, ${sqlString(src.label ?? 'dataset')} AS ${quoteIdent(SOURCE_COL)}` : '';

    if (src.wide) {
      // Wide source: read the single OPFS Parquet file out-of-core; derive the row
      // id from the baked __ct_row index. Projection pushdown means a read only
      // decodes the selected columns.
      colExprs.push(
        `CAST(${src.rowidBase} AS BIGINT) + CAST(${quoteIdent(CT_ROW)} AS BIGINT) + 1 AS ${quoteIdent(ROWID_COL)}`,
      );
      return `SELECT ${colExprs.join(', ')}${prov} FROM read_parquet(${sqlString(src.file)})`;
    }

    colExprs.push(quoteIdent(ROWID_COL));
    return `SELECT ${colExprs.join(', ')}${prov} FROM ${quoteIdent(src.table)}`;
  }

  /**
   * Apply a metadata transform to one variable: change its label, type,
   * measurement level, value labels, or missing-value codes. Non-destructive —
   * the data is not rewritten — with one exception: re-typing **to numeric**
   * casts the underlying column to DOUBLE (via `TRY_CAST`, non-numeric → NULL) so
   * numeric analyses actually receive numbers. Other type changes are
   * metadata-only (categorical analyses read the column's native storage fine).
   *
   * Designating missing values is the SPSS model: the codes stay in the data and
   * analyses honour `missingValues` (the Frequencies plugin recodes them to NA),
   * so it's fully reversible. Emits {@link CoreEvents.DATA_CHANGED}.
   *
   * @param {string} name
   * @param {Partial<VariableMeta>} patch
   * @returns {Promise<void>}
   */
  /**
   * The dataset's frequency weight, or null.
   *
   * SPSS's Data ▸ Weight Cases, and the reason this exists: every analysis that takes a
   * weight was making the reader find it in a list of 900 variables, every single run
   * (owner, 2026-10-09: *"CrossTab is making me set the weights every run"*).
   *
   * It only ever PRE-FILLS the picker. The weight that an analysis actually ran with is
   * whatever the reader confirmed, and that is what gets recorded in the log — so
   * changing this later cannot retroactively alter what an old result claims to be.
   */
  get weightVar() { return this.#weightVar ?? null; }

  /**
   * Set or clear the dataset's frequency weight.
   *
   * An op rather than a field, like every other change to a dataset: it belongs in the
   * project, it survives a reopen, it merges, and it undoes.
   *
   * @param {string|null} name - a variable in this dataset, or null to weight nothing
   */
  async setWeight(name) {
    const next = name == null || name === '' ? null : String(name);
    if (next !== null && !this.#byName.has(next)) {
      throw new Error(`setWeight: unknown variable "${next}"`);
    }
    if (next === this.weightVar) return;
    await this.#appendGuarded('setWeight', { name: next }, 'weight');
  }

  async updateVariable(name, patch) {
    if (!this.#byName.has(name)) throw new Error(`updateVariable: unknown variable "${name}"`);

    // Sanitise (this is plugin-callable via app.transform): drop invalid enum
    // values rather than letting them corrupt the metadata.
    patch = { ...patch };
    if ('type' in patch && !['numeric', 'string', 'factor'].includes(patch.type)) {
      delete patch.type;
    }
    if (
      'measurementLevel' in patch &&
      patch.measurementLevel != null &&
      !['nominal', 'ordinal', 'scale'].includes(patch.measurementLevel)
    ) {
      delete patch.measurementLevel;
    }
    if (Object.keys(patch).length === 0) return;

    // Append to the transform log and re-derive — never a destructive edit. The
    // retype-to-numeric cast is applied in the derived view (see rederive), so the
    // source column is untouched and the change is reversible via undo(). A fresh
    // edit discards any redo branch (standard undo/redo semantics).
    await this.#appendGuarded('setVariable', { name, patch }, `var:${name}`);
  }

  /**
   * Append a transform op and re-derive, hard-dropping the op if the re-derive fails —
   * the rollback the derived-variable path already had, made uniform (#149 C6). Without
   * it a throwing op stays in the log and every LATER fold throws on it too, so one bad
   * edit bricks the dataset rather than just failing. {@link ProjectLog#discardLocal} is
   * sanctioned here because the op was appended microseconds ago and was never durable.
   */
  async #appendGuarded(type, payload, targetSuffix, reads = []) {
    const op = this.#append(type, payload, targetSuffix, reads);
    try {
      await this.rederive('transform');
    } catch (err) {
      this.#log.discardLocal(op.id);
      await this.rederive('transform');
      throw err;
    }
  }

  /**
   * Edit a single cell — a **sparse override** logged like any transform, so it's
   * non-destructive (the source table is untouched), undoable, shows in the
   * History panel, and exports to syntax. The override is applied at its position
   * in the sequential {@link DataStore#rederive} (a `CASE` on the stable row id);
   * the immutable sources never change. `value` is the raw value the user typed
   * (`''`/null clears the cell to
   * NA); numeric columns parse it, others store it as text.
   *
   * Row identity is a **stable per-row id** ({@link ROWID_COL}) carried from the
   * immutable source, so the edit follows its row through appends and
   * row-reordering joins — not a positional index. `row` is kept only as a
   * human-readable label for the History panel / syntax export.
   *
   * @param {string|number} rid - The row's stable id (from `getRows({includeRowId})`).
   * @param {string} column - Variable name.
   * @param {string|number|null} value - The new raw value (`''`/null → NA).
   * @param {number} [displayRow=0] - The row's position when edited (label only).
   * @returns {Promise<void>}
   */
  async setCell(rid, column, value, displayRow = 0) {
    if (!this.#byName.has(column)) throw new Error(`setCell: unknown variable "${column}"`);
    if (rid == null || !/^\d+$/.test(String(rid))) throw new Error('setCell: invalid row id');
    await this.#appendGuarded(
      'setCell',
      {
        rid: String(rid),
        column,
        value: value === '' ? null : value,
        row: Math.max(0, Math.floor(Number(displayRow) || 0)),
      },
      `cell:${addressPart(column)}:${String(rid)}`,
    );
  }


  /**
   * Create a **computed variable** from a SQL scalar expression over existing
   * columns (e.g. `weight / (height^2)`). A logged, non-destructive transform: it
   * adds a derived column to the view (sources stay immutable), is undoable, shows
   * in History, and exports to syntax. A later compute may reference an earlier
   * one. Invalid SQL is rejected (the transform is rolled back and the error
   * surfaced) so a bad expression never leaves the dataset broken.
   *
   * @param {string} name - New variable name (must be a fresh identifier).
   * @param {string} expr - A DuckDB scalar expression referencing variable names.
   * @param {VariableType} [varType='numeric']
   * @returns {Promise<void>}
   */
  async computeVariable(name, expr, varType = 'numeric', meta = {}) {
    this.#assertNewVarName(name);
    if (!expr || !String(expr).trim()) throw new Error('Compute: the expression is empty.');
    const payload = { name: name.trim(), expr: String(expr), varType: normType(varType) };
    // Optional PROVENANCE, not a second source of truth: the fold still runs `expr` and
    // nothing reads `series` to compute data. It records what the user actually asked for
    // — "lag gdp by 1 within country" — which the generated window SQL no longer says, and
    // which script export needs to write `L1.gdp` instead of bailing on a construct Stata
    // and SPSS spell completely differently. Captured here because the dialog is the only
    // place that knows; the registry cannot answer once the expression is all that is left.
    if (meta.series && typeof meta.series === 'object') payload.series = { ...meta.series };
    return this.#addDerivedVar('computeVar', payload, `var:${name.trim()}`);
  }

  /**
   * **Try an expression without committing it**: the first few values it would produce,
   * or the reason it would not run. Logs nothing, changes nothing, creates no variable.
   *
   * The expression language is whatever DuckDB accepts, which is a great deal more than
   * the Compute dialog ever advertised and more than anyone can be expected to know. The
   * dialog's answer to that is to show the result before the user commits, which turns a
   * guess into a feedback loop — and turns a DuckDB error message from a dead end into
   * something read *next to* the expression that caused it.
   *
   * Projected through the same read relation `getColumns` uses, so a preview sees exactly
   * the rows (and the prior transforms) the real compute would. Cast to VARCHAR so any
   * result type can be displayed; SQL NULL survives as `null`, because "this produces
   * nothing here" is the single most useful thing a preview can tell someone who has just
   * written their first window function.
   *
   * @param {string} expr - A DuckDB scalar expression over this dataset's variables.
   * @param {{limit?: number}} [opts]
   * @returns {Promise<{values: Array<string|null>, error: string|null, rows: number}>}
   */
  async previewExpression(expr, { limit = 5 } = {}) {
    const text = String(expr ?? '').trim();
    if (!text) return { values: [], error: null, rows: 0 };
    if (this.#rowCount === 0) return { values: [], error: null, rows: 0 };
    const n = Math.max(1, Math.min(50, Math.round(limit)));
    try {
      // The window is computed over the whole relation and only then limited, so a lag
      // previews the value it will really hold rather than a lag within the first n rows.
      const table = await this.#duckdb.query(
        `SELECT TRY_CAST((${text}) AS VARCHAR) AS ct_preview FROM ${this.#readRelation().from} LIMIT ${n}`,
      );
      const col = table.getChild('ct_preview');
      const values = [];
      for (let i = 0; i < table.numRows; i++) {
        const v = col?.get(i);
        values.push(v == null ? null : String(v));
      }
      return { values, error: null, rows: this.#rowCount };
    } catch (err) {
      return { values: [], error: err?.message || String(err), rows: this.#rowCount };
    }
  }

  /**
   * Create a **recoded variable** by mapping an existing variable's values via
   * structured rules (collapse categories, reverse-code, bin a scale). A logged,
   * non-destructive transform (new variable by default), undoable, in History, and
   * exported to syntax. Rules are `{from:'value'|'range'|'missing', value?|lo?,hi?,
   * to:{kind:'value'|'copy'|'sysmis', value?}}`; `elseRule` handles all other
   * values (default: copy the source).
   *
   * @param {string} name
   * @param {string} source - Existing variable to recode from.
   * @param {Array<object>} rules
   * @param {VariableType} [varType='numeric']
   * @param {{kind:string, value?:any}} [elseRule]
   * @returns {Promise<void>}
   */
  async recodeVariable(name, source, rules, varType = 'numeric', elseRule = { kind: 'copy' }, meta = {}) {
    this.#assertNewVarName(name);
    if (!this.#byName.has(source)) throw new Error(`Recode: source variable "${source}" not found.`);
    // Fold the new variable's metadata (label / value labels / measure) onto the recode
    // op itself, so the dialog's recode is ONE step in History and one Undo — instead of
    // a recode op followed by a separate setVariable patch.
    const payload = {
      name: name.trim(),
      source,
      rules: Array.isArray(rules) ? rules : [],
      elseRule: elseRule ?? { kind: 'copy' },
      varType: normType(varType),
    };
    if (meta.label) payload.label = String(meta.label);
    if (meta.valueLabels && Object.keys(meta.valueLabels).length) payload.valueLabels = meta.valueLabels;
    if (meta.measure) payload.measure = meta.measure;
    return this.#addDerivedVar('recodeVar', payload, `var:${name.trim()}`);
  }

  /**
   * **Select cases**: keep only rows matching a boolean condition (a DuckDB scalar
   * expression over existing variables, e.g. `age >= 18 AND grp = 1`). A logged,
   * non-destructive, reversible transform — sources stay intact; undo, History, and
   * syntax export all see it. Rows are filtered in the derived view, not deleted.
   * Invalid SQL is rejected (rolled back) so the dataset is never left broken.
   *
   * @param {string} expr - A DuckDB boolean expression referencing variable names.
   * @param {string} [label] - Human label for History (defaults to the expression).
   * @returns {Promise<void>}
   */
  async filterCases(expr, label) {
    if (!expr || !String(expr).trim()) throw new Error('Select cases: the condition is empty.');
    const cond = String(expr).trim();
    return this.#addDerivedVar('filterCases', { expr: cond, label: label || cond }, 'rows');
  }

  /**
   * **Drop variables**: remove columns from the derived view (sources stay intact;
   * reversible, logged, in History/syntax). The stable row id can't be dropped.
   * @param {string[]} names
   * @returns {Promise<void>}
   */
  async dropVariables(names) {
    const list = (Array.isArray(names) ? names : [names]).map((n) => String(n).trim()).filter(Boolean);
    const drop = list.filter((n) => n !== ROWID_COL && this.#byName.has(n));
    if (!drop.length) throw new Error('Drop variables: none of those variables exist.');
    await this.#addDerivedVar('dropVars', { names: drop }, 'schema');
  }

  /**
   * **Keep variables**: narrow the view to only the named columns (the row id is
   * always kept). Reversible, logged, in History/syntax.
   * @param {string[]} names
   * @returns {Promise<void>}
   */
  async keepVariables(names) {
    const list = (Array.isArray(names) ? names : [names]).map((n) => String(n).trim()).filter(Boolean);
    const keep = list.filter((n) => this.#byName.has(n));
    if (!keep.length) throw new Error('Keep variables: none of those variables exist.');
    await this.#addDerivedVar('keepVars', { names: keep }, 'schema');
  }

  /**
   * **Rename a variable** in the derived view (sources stay intact; reversible,
   * logged, in History/syntax). Later steps must reference the new name.
   * @param {string} oldName
   * @param {string} newName
   * @returns {Promise<void>}
   */
  async renameVariable(oldName, newName) {
    const from = String(oldName ?? '').trim();
    const to = String(newName ?? '').trim();
    if (!from || !to) throw new Error('Rename: both the old and new names are required.');
    if (!this.#byName.has(from)) throw new Error(`Rename: variable "${from}" not found.`);
    if (from === to) return;
    if (this.#byName.has(to)) throw new Error(`Rename: a variable named "${to}" already exists.`);
    if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(to)) {
      throw new Error('Rename: new name must start with a letter and use only letters, digits, _ or .');
    }
    await this.#addDerivedVar('renameVar', { from, to }, `var:${from}`);
  }

  /** Append a compute/recode/filter/schema transform op and re-derive; if the
   * generated SQL is invalid, **hard-drop** the just-appended op (it was never valid,
   * so it is removed outright — not retracted) and re-derive, so the dataset is never
   * left broken. */
  async #addDerivedVar(type, payload, targetSuffix, reads = []) {
    const op = this.#append(type, payload, targetSuffix, reads);
    try {
      await this.rederive('transform');
      return op.id; // so the caller can tie a confirmation/output line to this op (undo removes it)
    } catch (err) {
      this.#log.discardLocal(op.id);
      await this.rederive('transform');
      throw new Error(err?.message || String(err));
    }
  }

  /** Validate a new variable name: a fresh, identifier-like name. */
  #assertNewVarName(name) {
    const err = varNameError(name, this.#byName);
    if (err) throw new Error(err);
  }

  /**
   * The **data** transforms (a copy), in order — the metadata/recode/compute/cell
   * ops only, *not* the load/append/join source ops. This is the contract the
   * library version/pull and the syntax exporter rely on (a plugin reads it via
   * `app.data.getTransforms`), so it stays data-only even though the underlying log
   * is now universal. For the full history (loads included) see
   * {@link DataStore#getHistory}.
   * @returns {Array<object>}
   */
  getTransforms() {
    return this.#steps()
      .filter((t) => DATA_OPS.has(t.type))
      .map((t) => structuredClone(t));
  }

  /**
   * Show the data as of `steps`, or — with no argument — put the live pipeline back.
   *
   * The honest primitive for "rewind the grid for a moment": it rebuilds what DuckDB
   * holds and leaves the log alone. Its predecessor went through `replaceTransforms`,
   * which retracts and re-appends every transform, so a temporary rewind permanently
   * rewrote the history it was only supposed to look at.
   *
   * @param {object[]|null} [steps]
   */
  async materialize(steps = null) {
    await this.rederive('materialize', { steps });
  }

  /**
   * The latest applied timeline `reorder` payload, or null.
   *
   * One order covers BOTH tiers: the payload names data op ids and analysis runIds in one
   * sequence. The data fold already honours it (it sorts the ids it recognises and ignores
   * the rest — see `applyReorder` in data-fold.js), and {@link module:core/timeline} reads
   * the same array to place the analyses. That is what keeps the list the user drags and
   * the pipeline that gets replayed from being two different orders.
   *
   * @returns {string[]|null}
   */
  getOrder() {
    const raw = this.#log.slice(this.#mine);
    const applied = appliedState(raw);
    let latest = null;
    for (const op of raw) {
      if (op.type === 'reorder' && applied(op.id) && Array.isArray(op.payload?.order)) latest = op.payload.order;
    }
    return latest ? [...latest] : null;
  }

  /**
   * Record a new timeline order (the History panel's arrows).
   *
   * Goes through the same guard every structural edit does: the resulting DATA order is
   * validated, the re-derive is rolled back on failure, and the op is discarded so the
   * pipeline is exactly as it was. Analysis ids in the payload are inert here — they
   * matter to the timeline, not to the replay.
   *
   * @param {string[]} order every timeline row id, in the order to show them
   */
  async applyTimelineOrder(order, { rederive = true } = {}) {
    if (rederive) {
      await this.#applyReorder(order, 'reorder');
      return;
    }
    // The DATA order is unchanged — two analyses swapped at the same step — so there is
    // nothing to validate and nothing to replay. The op is still written, because the
    // analyses' places live in it; skipping it would lose the move entirely.
    this.#append('reorder', { order }, 'order');
  }

  /** @returns {boolean} Whether this dataset has an operation to undo. */
  get canUndo() {
    return this.#log.canUndoWhere(this.#mine);
  }

  /** @returns {boolean} Whether this dataset has an undone operation to redo. */
  get canRedo() {
    return this.#log.canRedoWhere(this.#mine);
  }

  /** Undo this dataset's most recent operation (highest-HLC op in its slice, onto
   * the shared redo stack) and re-derive — spans loads/appends/joins and the
   * structural retract/reorder ops too. No-op if this dataset has nothing to undo. */
  async undo() {
    if (!this.#log.undoWhere(this.#mine)) return;
    await this.rederive('undo');
  }

  /** Re-apply this dataset's most recently undone operation and re-derive. No-op if
   * there is nothing to redo. */
  async redo() {
    if (!this.#log.redoWhere(this.#mine)) return;
    await this.rederive('redo');
  }

  /**
   * The full **universal-log** timeline for the History/rewind UI: the **applied**
   * operations (chronological) and the undone ones still **ahead** of the current
   * position (`future`, also chronological — the redo stack un-reversed). The
   * current position is `applied.length` steps in. Includes load/append/join, so
   * data loads appear as their own steps. Order is exact and survives save/restore
   * (the `order` hint in {@link DataStore#exportState}).
   *
   * @returns {{applied: object[], future: object[]}}
   */
  getHistory() {
    // Each row carries its op TARGET as well as its contents, so a caller can tell which
    // step a record is anchored to (“this memo is about `ds:3/cell:age:17`”). The flattened
    // step deliberately does NOT carry it — `replaceTransforms` spreads a step straight into
    // a new op's payload, and an address inside a payload is the identity-shadowing bug
    // class all over again. So it is added here, where nothing writes it back.
    const targets = new Map(this.#log.slice(this.#mine).map((o) => [o.id, o.target]));
    return {
      applied: this.#steps().map((t) => ({ ...structuredClone(t), target: targets.get(t.id) ?? null })),
      future: this.#log
        .undoneOps(this.#mine)
        .reverse() // most-recently-undone first — the next op a redo would re-apply
        .filter((o) => o.type !== 'retract' && o.type !== 'reorder')
        .map((o) => structuredClone(flattenStep(o))),
    };
  }

  /**
   * Rewind (or fast-forward) to a point on the timeline: make exactly `n`
   * operations applied, shifting the rest onto the redo stack (or pulling them
   * back off). `n = 0` is the empty start (before any import); `n = applied +
   * future` re-applies everything. One re-derivation regardless of distance. A
   * subsequent fresh operation discards whatever is still ahead (standard linear
   * branch-discard), so the timeline stays linear.
   *
   * @param {number} n - Target number of applied operations.
   * @returns {Promise<void>}
   */
  async rewindTo(n) {
    const target = Math.max(0, Math.floor(n));
    // Undo down: each undo targets a currently-LIVE step (highest HLC among them),
    // so it removes exactly one from the applied list — robust even with tombstones.
    let guard = 0;
    while (this.#steps().length > target && guard++ < 10000) {
      const liveIds = new Set(this.#steps().map((s) => s.id));
      if (!this.#log.undoWhere((o) => this.#mine(o) && liveIds.has(o.id))) break;
    }
    // Redo up: re-apply the most-recently-undone replayable (non-structural) ops.
    while (this.#steps().length < target && guard++ < 10000) {
      if (!this.#log.redoWhere((o) => this.#mine(o) && o.type !== 'retract' && o.type !== 'reorder')) break;
    }
    await this.rederive('rewind');
  }

  /**
   * Reorder the **applied** log: move the op at `from` to index `to`. Because
   * replay is sequential, this changes the result (the point — e.g. move an append
   * above a transform so the transform then covers the appended rows). Guarded:
   * the base `load` is pinned at 0, a dependency check rejects orders where a step
   * would precede something it needs (e.g. editing `foo` before the compute that
   * creates `foo`), and the re-derive is rolled back if the SQL still fails. A
   * structural edit discards the redo branch.
   *
   * @param {number} from @param {number} to
   * @returns {Promise<void>}
   */
  async moveOp(from, to) {
    const ids = this.#steps().map((s) => s.id);
    const n = ids.length;
    from = Math.floor(from);
    to = Math.floor(to);
    if (from < 0 || from >= n || to < 0 || to >= n || from === to) return;
    if (from === 0 || to === 0) throw new Error('The base import stays first.');
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    await this.#applyReorder(ids, 'move');
  }

  /**
   * Delete the op at `index` from the applied log entirely (its "−" in History).
   * Guarded the same way: can't remove the base import, and can't remove a step a
   * later step depends on. Discards the redo branch.
   *
   * @param {number} index
   * @returns {Promise<void>}
   */
  async removeOp(index) {
    const steps = this.#steps();
    index = Math.floor(index);
    if (index < 0 || index >= steps.length) return;
    if (steps[index]?.type === 'load') throw new Error('The base import can’t be removed — use File ▸ replace instead.');
    // Validate the resulting pipeline first (dependency guard).
    const problem = validateOrder(steps.filter((_, i) => i !== index));
    if (problem) throw new Error(`That removal isn’t valid here: ${problem}`);
    // Deletion is an explicit retract op (survives a merge); hard-drop it only if the
    // re-derive somehow still fails, so the pipeline is never left broken.
    const op = this.#retract(steps[index].id);
    try {
      await this.rederive('reorder');
    } catch (err) {
      this.#log.discardLocal(op.id);
      await this.rederive('reorder');
      throw new Error(`That removal isn’t valid here: ${err?.message || err}`);
    }
  }

  /**
   * "Collect imports": stable-partition the log so every data-loading op
   * (load/append/join) moves to the top, ahead of the transforms — the clean
   * "import all the data, then process it" order. No-op if already arranged.
   * Goes through the same guard, so it's rejected (and rolled back) in the rare
   * case a join's key depends on a transform-created column.
   *
   * @returns {Promise<void>}
   */
  async collectImports() {
    const steps = this.#steps();
    const firstTx = steps.findIndex((o) => !SOURCE_OPS.has(o.type));
    if (firstTx === -1) return; // no transforms — nothing to pull above
    if (!steps.slice(firstTx).some((o) => SOURCE_OPS.has(o.type))) return; // already collected
    const sources = steps.filter((o) => SOURCE_OPS.has(o.type)).map((o) => o.id);
    const transforms = steps.filter((o) => !SOURCE_OPS.has(o.type)).map((o) => o.id);
    await this.#applyReorder([...sources, ...transforms], 'collect imports');
  }

  /**
   * Replace ALL data transforms with a new ordered list (the script editor's
   * "Run", #134), keeping the immutable sources in place. Cell edits ARE editable
   * as text now, so they arrive within `transforms` (a `set cell row N …` line) —
   * the text only carries the display row, so we resolve each one's stable row id
   * here: reuse the id of an existing edit at the same row+column (a value edit), or
   * look up the id at that display row (a fresh edit). The usual validate →
   * re-derive → rollback guard makes it atomic, so a bad script can't corrupt the
   * pipeline. `transforms` are computeVar/recodeVar/filterCases/setVariable/setCell.
   *
   * @param {object[]} transforms
   * @returns {Promise<void>}
   */
  async replaceTransforms(transforms) {
    const steps = this.#steps();
    const liveCells = steps.filter((o) => o.type === 'setCell');
    const priorTx = steps.filter((o) => !SOURCE_OPS.has(o.type)); // the transforms to replace
    const sources = steps.filter((o) => SOURCE_OPS.has(o.type));
    const resolved = [];
    for (const t of transforms) {
      if (t.type !== 'setCell') { resolved.push(structuredClone(t)); continue; }
      if (!this.#byName.has(t.column)) throw new Error(`cell edit: unknown variable "${t.column}"`);
      let rid = t.rid;
      if (rid == null) {
        // value edit of an existing cell override → reuse its stable id…
        const match = liveCells.find((c) => c.row === t.row && c.column === t.column);
        // …otherwise resolve the id at that display row in the current data.
        rid = match ? match.rid : await this.#ridAtRow(t.row); // eslint-disable-line no-await-in-loop
      }
      if (rid == null) throw new Error(`cell edit: row ${(t.row ?? 0) + 1} doesn’t exist`);
      resolved.push({ type: 'setCell', rid: String(rid), column: t.column, value: t.value === '' ? null : t.value, row: t.row ?? 0 });
    }
    // Validate the resulting pipeline (sources kept, transforms replaced) before
    // committing. Sources keep their (older) HLC, the new transforms get newer HLCs,
    // so the fold order is sources-then-new-transforms with no explicit reorder.
    const problem = validateOrder([...sources, ...resolved]);
    if (problem) throw new Error(`That script change isn’t valid here: ${problem}`);
    // Commit atomically: retract every prior transform, append the new ones. On any
    // re-derive failure, hard-drop everything we just created (retracts + appends) so
    // the pipeline is exactly as it was.
    const created = [];
    for (const op of priorTx) created.push(this.#retract(op.id));
    for (const t of resolved) {
      // `id` and `author` belong to the OP, not to the step's content. They arrive here
      // because getTransforms() returns flattened steps and callers hand those straight
      // back; writing them into the new op's payload is what let a stale id shadow a
      // real one in the fold (see flattenStep).
      const { type, id: _id, author: _author, ...payload } = t;
      created.push(this.#append(type, payload, this.#transformTarget(t)));
    }
    try {
      await this.rederive('reorder');
    } catch (err) {
      for (const op of created) this.#log.discardLocal(op.id);
      await this.rederive('reorder');
      throw new Error(`That script change isn’t valid here: ${err?.message || err}`);
    }
  }

  /** The op-target suffix for a transform, matching {@link module:core/merge~opTarget}
   * so concurrent edits of the same thing collide on merge and disjoint ones don't. */
  #transformTarget(t) {
    switch (t.type) {
      case 'setVariable':
      case 'computeVar':
      case 'recodeVar':
        return `var:${addressPart(t.name)}`;
      case 'renameVar':
        return `var:${addressPart(t.from)}`;
      case 'setCell':
        return `cell:${addressPart(t.column)}:${t.rid}`;
      case 'setWeight':
        // One weight per dataset, so two peers setting it are editing the same thing and
        // must collide rather than both "winning" into an undefined order.
        return 'weight';
      case 'dropVars':
      case 'keepVars':
        return 'schema';
      case 'filterCases':
        return 'rows';
      default:
        return `op:${newOpId()}`;
    }
  }

  /** The stable row id ({@link ROWID_COL}) at a 0-based display offset in the current
   * derived view, or null if out of range — used to resolve a `set cell row N` line. */
  async #ridAtRow(displayRow) {
    const rel = this.#readRelation();
    const off = Math.max(0, Math.floor(Number(displayRow) || 0));
    const t = await this.#duckdb.query(`SELECT ${rel.rid} AS rid FROM ${rel.from} LIMIT 1 OFFSET ${off}`);
    if (!t.numRows) return null;
    const v = t.getChild('rid').get(0);
    return v == null ? null : String(v);
  }

  /** Validate a new **order** (a list of this dataset's live step ids), then record it
   * as a `reorder` op and re-derive; on any failure (dependency or SQL) hard-drop the
   * reorder op and surface the reason. Order is thus editable state expressed in the
   * log (the fold applies the latest reorder), not an array mutation. */
  async #applyReorder(order, what) {
    const byId = new Map(this.#steps().map((s) => [s.id, s]));
    const preview = order.map((id) => byId.get(id)).filter(Boolean);
    const problem = validateOrder(preview);
    if (problem) throw new Error(problem);
    const op = this.#append('reorder', { order }, 'order');
    try {
      await this.rederive('reorder');
    } catch (err) {
      this.#log.discardLocal(op.id);
      await this.rederive('reorder');
      throw new Error(`That ${what} isn’t valid here: ${err?.message || err}`);
    }
  }

  /**
   * Serialise this dataset's reproducible recipe for the **library / bundle** tier:
   * its FOLDED live steps as *dataset-relative* ops (the target suffix is added back
   * by {@link DataStore#restoreState}, so the recipe can be re-homed under a fresh
   * id), with each source op carrying its Parquet bytes (unless `includeParquet` is
   * false — the cheap metadata-only path). The main **project** save serialises the
   * whole shared log instead (`ProjectLog.serialize`, Layer 4), not this.
   *
   * @param {Object} [opts]
   * @param {boolean} [opts.includeParquet=true]
   * @returns {Promise<{ops: object[], rowCount: number, varCount: number}>}
   */
  async exportState({ includeParquet = true } = {}) {
    const ops = [];
    for (const step of this.#steps()) {
      const { id, author, type, src, ...rest } = step; // eslint-disable-line no-unused-vars
      const op = { type, ...rest };
      if (author) op.author = author; // provenance snapshot, round-trips the recipe
      if (SOURCE_OPS.has(type)) {
        // `origin` rides the save: a project reopened next year should still say which
        // file it was built from, which is the entire point of recording it.
        op.src = { meta: src.meta.map((m) => ({ ...m })), label: src.label ?? null, origin: src.origin ?? null,
          importer: src.importer ?? null, missingCodes: normaliseCodes(src.missingCodes) };
        if (src.wide) {
          op.src.wide = true;
          op.src.rowidBase = src.rowidBase;
          if (includeParquet) op.src.parquet = await this.#duckdb.readOpfsFile(src.file);
        } else if (includeParquet) {
          op.src.parquet = await this.#duckdb.queryToParquet(`SELECT * FROM ${quoteIdent(src.table)}`);
        }
      }
      ops.push(op);
    }
    return { ops, rowCount: this.#rowCount, varCount: this.#variables.length };
  }

  /**
   * Serialise this dataset's **raw** slice of the shared log for the PROJECT save
   * path — the one-true-log counterpart to {@link DataStore#exportState} (which folds
   * to a re-homeable recipe for the library/bundle tier). Returns the full op
   * envelopes in HLC order, **including the `retract`/`reorder` structural ops** and
   * with each op's stable `id`/`hlc`/`author`/`target` preserved, so save/reload
   * round-trips the log verbatim (a folded save silently dropped the reorder/retract
   * ops — the #148 save-folds-the-data-tier bug) and a later merge can match op
   * identity across peers. Source ops carry their Parquet bytes on `payload.src.parquet`
   * for {@link ProjectStore} to write as a sidecar, with the **peer-local DuckDB
   * `table` name stripped** (re-materialised on load); `includeParquet:false` omits the
   * bytes (metadata-only autosave — the existing sidecar is reused).
   *
   * @param {Object} [opts]
   * @param {boolean} [opts.includeParquet=true]
   * @returns {Promise<{ops: object[]}>}
   */
  async rawExport({ includeParquet = true } = {}) {
    // Only LIVE source ops have bytes worth exporting. A dead one — retracted, undone,
    // or behind a replace barrier — may still be materialised (a replace keeps the
    // generation it superseded so Ctrl+Z can bring it back) but it is not part of the
    // saved data: its op envelope is persisted byte-less, for audit + merge, and the
    // fold drops it on reload anyway.
    const liveSrcIds = new Set(this.#steps().filter((s) => SOURCE_OPS.has(s.type)).map((s) => s.id));
    const ops = [];
    for (const op of this.#dataSlice()) {
      const env = { id: op.id, hlc: op.hlc, target: op.target, owner: op.owner, type: op.type };
      if (op.author) env.author = op.author;
      if (op.reads?.length) env.reads = op.reads;
      if (SOURCE_OPS.has(op.type)) {
        const s = op.payload.src;
        const src = { meta: s.meta.map((m) => ({ ...m })), label: s.label ?? null, origin: s.origin ?? null,
          importer: s.importer ?? null, missingCodes: normaliseCodes(s.missingCodes) };
        if (s.wide) { src.wide = true; src.rowidBase = s.rowidBase; }
        if (liveSrcIds.has(op.id)) {
          // Byte sidecar is keyed by the STABLE op id (not a positional index), so a
          // retracted source interleaved in the log never shifts another's file, and a
          // future merge can find a source's bytes by op identity.
          src.file = `src_${op.id}.parquet`;
          // A source can be LIVE without being MATERIALISED here: a co-author's op
          // arrives over the wire ahead of its bytes, so we hold the envelope and no
          // table (#149 B3's byte-less window, now reachable in live sync). Exporting it
          // used to run `SELECT * FROM "undefined"`, which threw and took the whole
          // caller down with it — on a peer that meant EVERY live apply after the first
          // failed, so no further edits landed and gap-fill's re-apply died too.
          // Export it byte-less instead: the envelope still merges and still names the
          // sidecar, and whoever does hold the bytes can serve them.
          const materialised = s.wide ? !!s.file : !!s.table;
          if (includeParquet && materialised) {
            src.parquet = s.wide
              ? await this.#duckdb.readOpfsFile(s.file)
              : await this.#duckdb.queryToParquet(`SELECT * FROM ${quoteIdent(s.table)}`);
          }
        }
        env.payload = { ...op.payload, src };
      } else {
        env.payload = op.payload;
      }
      ops.push(env);
    }
    return { ops };
  }

  /**
   * Restore this dataset from its **raw** persisted log slice ({@link DataStore#rawExport}):
   * clear this dataset's ops, materialise each source's DuckDB table from its Parquet,
   * then re-home the ops into the shared log **preserving their ids/hlc/author** (via
   * {@link ProjectLog#receiveOps}, NOT re-minting like {@link DataStore#restoreState})
   * so the `retract`/`reorder` structural ops survive and op identity is stable for
   * merge. Each source op's `payload.src` is rebuilt to point at the freshly-created
   * (peer-local) table; the envelope is otherwise verbatim. One re-derive at the end.
   *
   * @param {object[]} ops - raw op envelopes; source ops carry `payload.src.parquet`.
   * @returns {Promise<void>}
   */
  async rawRestore(ops) {
    await this.#resetDataHard();
    const restored = [];
    const failed = [];
    for (const op of Array.isArray(ops) ? ops : []) {
      // A byte-less source op is one the fold had already dropped (superseded by a
      // replace, retracted, or purged) — its bytes weren't saved. Keep the envelope
      // verbatim; don't try to materialise a table it has no Parquet for.
      if (SOURCE_OPS.has(op.type) && op.payload.src?.parquet) {
        const s = op.payload.src;
        try {
          const created = s.wide
            ? await this.#restoreWideSource(s)
            : await this.#createSource({ variables: s.meta, parquet: s.parquet, source: s.label });
          restored.push({ ...op, payload: { ...op.payload, src: created } });
          continue;
        } catch (err) {
          // NEVER drop the envelope because its bytes wouldn't materialise (#149 B3).
          // The ops are this dataset's history; if they don't reach the log, the next
          // save — a blind overwrite, not a merge — writes a manifest permanently
          // missing them, and the work is gone for good. Land it byte-less instead:
          // rederive skips an unmaterialised source and reports it on `missingSources`,
          // so the loss is visible and recoverable (re-open, gap-fill) rather than
          // silent and permanent.
          const { parquet, table, file, ...src } = s; // eslint-disable-line no-unused-vars
          restored.push({ ...op, payload: { ...op.payload, src } });
          failed.push({ id: op.id, label: s.label ?? null, error: String(err?.message || err) });
        }
      } else {
        restored.push(op);
      }
    }
    // Ops first, always — even if the re-derive below throws, the history is durable.
    this.#log.receiveOps(restored);
    if (failed.length) console.error(`[dataset ${this.#id}] ${failed.length} source(s) failed to materialise; kept byte-less`, failed);
    await this.rederive('restore');
  }

  /**
   * Replace the live dataset from a saved recipe ({@link DataStore#exportState}):
   * clear this dataset's ops from the shared log, drop its DuckDB state, then replay
   * the recipe — materialising each source from its Parquet and re-homing every op
   * under THIS dataset's id (fresh op ids/HLC via `#append`). One re-derive at the
   * end. Used by the library/bundle tier; the project-load path restores the whole
   * shared log directly (Layer 4).
   *
   * @param {{ops?: object[]}} state
   * @param {object} [opts]
   * @param {boolean} [opts.replaceHistory=true] - When false, this dataset's existing
   *   ops are LEFT in the log and the recipe is appended alongside them. Use it whenever
   *   the slice being replaced may already exist on a peer (a library pull onto an
   *   established dataset — #149 A2): physically dropping those ops takes them out of
   *   the shared-id ancestor, so the peer's copies read as *additions* on the next merge
   *   and the old pipeline comes back alongside the re-minted one. Appending is safe
   *   because a recipe opens with a `load`, and a `load` is the replace barrier
   *   ({@link foldDataOps}) — the superseded ops stay dead on every peer without anyone
   *   removing anything. Only pass true for a slice that is provably local (a
   *   brand-new dataset).
   * @returns {Promise<void>}
   */
  async restoreState({ ops } = {}, { replaceHistory = true } = {}) {
    if (!replaceHistory) await this.#dropDuckDB();
    else await this.#resetDataHard();
    for (const o of Array.isArray(ops) ? ops : []) {
      if (SOURCE_OPS.has(o.type)) {
        const created = o.src.wide
          ? await this.#restoreWideSource(o.src)
          : await this.#createSource({ variables: o.src.meta, parquet: o.src.parquet, source: o.src.label, origin: o.src.origin, importer: o.src.importer });
        this.#addSourceOp(o.type, created, { joinKey: o.joinKey, aliases: o.aliases, joinType: o.joinType, author: o.author, producedBy: o.producedBy });
      } else {
        // Carry the recipe's recorded author through (#149 A6) — exportState preserves
        // it precisely so a library/recycle round-trip doesn't reassign every step to
        // whoever ran the restore.
        const { type, author, ...payload } = o;
        this.#append(type, payload, this.#transformTarget(o), [], author);
      }
    }
    await this.rederive('restore');
  }

  /** Hard reset for a wholesale restore: remove this dataset's ops from the shared
   * log outright (not retract — we are replacing the recipe, not merging a delete)
   * and drop its DuckDB state. */
  async #resetDataHard() {
    this.#log.clearWhere(this.#mine);
    await this.#dropDuckDB();
  }

  /**
   * Update the user's variable selection. Emits
   * {@link CoreEvents.SELECTION_CHANGED} with the new list of names.
   *
   * @param {string[]} names - Variable names now selected. Unknown names are
   *   dropped silently so callers can pass UI state without pre-filtering.
   */
  setSelectedVariables(names, { at = null } = {}) {
    this.#selected = names.filter((n) => this.#byName.has(n));
    // When, on this project's own clock — so a merge can tell a selection made at home
    // from one made in the lab. `at` is passed when RESTORING a saved one, which must
    // keep the stamp it was saved with rather than claiming to be the newest thing that
    // ever happened.
    // A loaded stamp advances the clock past itself first, so the NEXT local change
    // outranks it even if the machine that wrote it had a faster wall clock.
    if (at) this.#log?.receiveStamp?.(at);
    this.#selectedAt = at ?? this.#log?.stampNow?.() ?? null;
    this.#bus.emit(CoreEvents.SELECTION_CHANGED, [...this.#selected]);
  }

  /** The stamp of the last selection change — see {@link DataStore#setSelectedVariables}. */
  get selectedAt() {
    return this.#selectedAt;
  }

  // ---------------------------------------------------------------------------
  // Read accessors (back the public API)
  // ---------------------------------------------------------------------------

  /** @returns {number} Current number of cases (rows). */
  get rowCount() {
    return this.#rowCount;
  }

  /**
   * Build the row-oriented view of the dataset.
   *
   * This allocates `rowCount` objects, so it is O(rows × cols). For large data
   * an analysis should prefer to push computation into R/DuckDB rather than pull
   * a full materialised copy; this method exists for plugin convenience and
   * small-to-medium datasets.
   *
   * @param {Object} [opts]
   * @param {string[]} [opts.variables] - Restrict to these columns, in this
   *   order. Defaults to all variables in display order.
   * @returns {Promise<Array<Object<string, number|string|null>>>}
   */
  async getDataFrame({ variables } = {}) {
    // On top of `getColumns`'s copy this allocates one object per ROW, so it is the more
    // expensive of the two and the one whose doc has always said "small-to-medium". The
    // row objects are the part `getColumns` does not pay for, so it gets its own line
    // rather than relying on the one below.
    const cols = await this.getColumns({ variables });
    const names = (variables ?? this.#variables.map((v) => v.name)).filter((n) => n in cols);
    const rows = new Array(this.#rowCount);
    for (let r = 0; r < this.#rowCount; r++) {
      const row = {};
      for (const n of names) {
        const v = cols[n][r];
        row[n] = typeof v === 'number' && Number.isNaN(v) ? null : v;
      }
      rows[r] = row;
    }
    if (this.#rowCount * names.length >= BIG_READ_CELLS) {
      debug('data', 'row objects built for the whole dataset', {
        rows: this.#rowCount, columns: names.length,
      });
    }
    return rows;
  }

  /**
   * Columnar view of the dataset — the efficient path for code that injects data
   * into R. Numeric columns come back as `Float64Array` (missing → `NaN`); text
   * and factor columns as `Array<string|null>`.
   *
   * @param {Object} [opts]
   * @param {string[]} [opts.variables] - Restrict/reorder columns.
   * @returns {Promise<Object<string, Float64Array | Array<string|null>>>}
   */
  async getColumns({ variables, applyMissing = false } = {}) {
    const plan = this.#columnPlan(variables, { applyMissing });
    if (this.#rowCount === 0 || plan.length === 0) return {};
    // SAY HOW MUCH IS BEING PULLED INTO JS. This is the one read verb with no window —
    // `getRows` pages, this takes everything — and it is also the one plugins are steered
    // toward for efficiency, so the convenience and the cliff sit on the same call.
    //
    // Not a guard: a caller that asks for the whole dataset gets it, and the failure is in
    // its own heap rather than the engine's. What was missing is that a plugin author
    // watching the log could not see the moment it became expensive. Logged past a
    // threshold so a 40-column read stays silent and a 21-million-cell one does not.
    const cells = plan.length * this.#rowCount;
    if (cells >= BIG_READ_CELLS) {
      debug('data', 'materialising the whole dataset into JS', {
        columns: plan.length, rows: this.#rowCount, cells, applyMissing,
      });
    }

    const table = await this.#duckdb.query(
      `SELECT ${plan.map((p) => p.expr).join(', ')} FROM ${this.#readRelation().from}`,
    );

    const out = {};
    const n = table.numRows;
    for (const p of plan) {
      const col = table.getChild(p.name);
      if (p.numeric) {
        const arr = new Float64Array(n);
        // `.get(i)` (not `.toArray()`) so SQL NULLs are preserved, not dropped;
        // map them to NaN, our numeric "missing" sentinel.
        for (let i = 0; i < n; i++) {
          const v = col.get(i);
          arr[i] = v == null ? NaN : Number(v);
        }
        out[p.name] = arr;
      } else {
        const arr = new Array(n);
        for (let i = 0; i < n; i++) {
          const v = col.get(i);
          arr[i] = v == null ? null : String(v);
        }
        out[p.name] = arr;
      }
    }
    return out;
  }

  /**
   * Per-column SELECT plan from each column's actual SQL type (see `#sqlTypes`).
   * Shared by {@link DataStore#getColumns} and {@link DataStore#getRows}. The
   * casts encode the bridge rules: numeric → DOUBLE (decimals can't come back
   * scaled wrong), 64-bit ints → VARCHAR (no exact int64 in R/JS), temporal → ISO
   * text, boolean → text.
   *
   * @param {string[]} [variables]
   * @returns {Array<{name: string, expr: string, numeric: boolean}>}
   */
  #columnPlan(variables, { applyMissing = false } = {}) {
    const names = variables ?? this.#variables.map((v) => v.name);
    return names
      .filter((n) => this.#byName.has(n))
      .map((name) => {
        const kind = classifySqlType(this.#sqlTypes.get(name));
        const q = quoteIdent(name);
        let value;
        switch (kind) {
          case 'numeric':
            value = `CAST(${q} AS DOUBLE)`;
            break;
          case 'date':
            value = `strftime(${q}, '%Y-%m-%d')`;
            break;
          case 'timestamp':
            value = `strftime(${q}, '%Y-%m-%d %H:%M:%S')`;
            break;
          case 'int64':
          case 'time':
          case 'bool':
            value = `CAST(${q} AS VARCHAR)`;
            break;
          default: // text
            value = `${q}`;
        }
        const expr = `${this.#missingWrap(name, q, value, applyMissing)} AS ${q}`;
        return { name, expr, numeric: kind === 'numeric' };
      });
  }

  /** Numeric user-missing codes designated for a variable (finite numbers only —
   * mirrors the per-plugin `filter(Number.isFinite)` this centralises). */
  #numericMissing(name) {
    const mv = this.#byName.get(name)?.missingValues;
    return Array.isArray(mv) ? mv.map(Number).filter(Number.isFinite) : [];
  }

  /**
   * Designated missing RANGES for a variable, as `[lo, hi]` pairs.
   *
   * SPSS/Stata let a variable declare a range missing — `MISSING VALUES income (LO THRU
   * 0)` is ordinary practice — and a range is not a list. The importer used to force one
   * into the other: a span it could not enumerate contributed only its two ENDPOINTS to
   * `missingValues`, so with `(-999999 THRU 0)` a value of -50 read as a valid income and
   * went into every mean, correlation and regression as real data. Wrong numbers,
   * presented as right ones, with nothing on screen to suggest it.
   */
  #numericMissingRanges(name) {
    const mr = this.#byName.get(name)?.missingRanges;
    if (!Array.isArray(mr)) return [];
    return mr
      .map((r) => (Array.isArray(r) ? [Number(r[0]), Number(r[1])] : [Number(r?.lo), Number(r?.hi)]))
      .filter(([lo, hi]) => Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo);
  }

  /**
   * Wrap a column's value expression so its designated missing codes become SQL
   * `NULL` (→ R `NA`) when `applyMissing` — the central version of the
   * `x[x %in% c(codes)] <- NA` recode ~45 analysis plugins each used to emit
   * (#missing-values). Applied only at analysis **injection** (see
   * {@link getColumns}/{@link getInjectionParquet}), never in {@link getRows} — the
   * Data grid must keep showing the raw codes (SPSS model). Compares via `TRY_CAST`
   * so a non-numeric column simply never matches a numeric code (no error, no false
   * strip). Returns `value` unchanged when off or when the column has no codes.
   */
  #missingWrap(name, q, value, applyMissing) {
    if (!applyMissing) return value;
    const test = designatedMissingSql(q, this.#numericMissing(name), this.#numericMissingRanges(name));
    if (!test) return value;
    return `CASE WHEN ${test} THEN NULL ELSE ${value} END`;
  }

  /**
   * A window of rows as row objects — the backing accessor for the virtualised
   * data grid. Pushes the windowing into DuckDB (`LIMIT/OFFSET`) so only the
   * visible rows are ever fetched, regardless of dataset size.
   *
   * @param {Object} [opts]
   * @param {number} [opts.offset=0]
   * @param {number} [opts.limit=100]
   * @param {string[]} [opts.variables]
   * @param {boolean} [opts.includeRowId=false] - Also return each row's stable id
   *   as `__rid` (a digit string), so the grid can edit a cell by identity.
   * @returns {Promise<Array<Object<string, number|string|null>>>}
   */
  async getRows({ offset = 0, limit = 100, variables, includeRowId = false } = {}) {
    const plan = this.#columnPlan(variables);
    if (this.#rowCount === 0 || plan.length === 0) return [];
    const lim = Math.max(0, Math.floor(limit));
    const off = Math.max(0, Math.floor(offset));
    const rel = this.#readRelation();
    const exprs = plan.map((p) => p.expr);
    if (includeRowId) exprs.push(`CAST(${rel.rid} AS VARCHAR) AS __rid`);
    // Windowing. For the wide direct-Parquet path, range-filter on the contiguous
    // __ct_row index (= display offset) so DuckDB prunes to the row group(s) holding
    // the window via Parquet statistics — far cheaper than LIMIT/OFFSET on a ~6,700-
    // column file, where each scroll otherwise re-pays the metadata cost (#128). The
    // view path (any transform) keeps LIMIT/OFFSET. ORDER BY keeps grid order stable.
    const windowed = rel.rowKey
      ? `SELECT ${exprs.join(', ')} FROM ${rel.from} WHERE ${rel.rowKey} >= ${off} AND ${rel.rowKey} < ${off + lim} ORDER BY ${rel.rowKey}`
      : `SELECT ${exprs.join(', ')} FROM ${rel.from} LIMIT ${lim} OFFSET ${off}`;
    const table = await this.#duckdb.query(windowed);
    const rows = [];
    const n = table.numRows;
    for (let i = 0; i < n; i++) {
      const r = table.get(i);
      const row = {};
      for (const p of plan) {
        const v = r[p.name];
        if (v == null) row[p.name] = null;
        else if (p.numeric) {
          const num = Number(v);
          row[p.name] = Number.isNaN(num) ? null : num;
        } else row[p.name] = String(v);
      }
      if (includeRowId) row.__rid = r.__rid == null ? null : String(r.__rid);
      rows.push(row);
    }
    return rows;
  }

  /**
   * Build a Parquet snapshot of the dataset (or a subset) for injection into
   * WebR — the fast lane that preserves column types natively in R. Values are
   * passed through *raw* (no user-missing recode; analyses do that themselves),
   * except 64-bit integers, which are cast to VARCHAR because neither Parquet's
   * R reader nor JS can represent them exactly.
   *
   * @param {Object} [opts]
   * @param {string[]} [opts.variables]
   * @returns {Promise<Uint8Array | null>} Parquet bytes, or `null` if empty.
   */
  async getInjectionParquet({ variables, applyMissing = false } = {}) {
    const names = (variables ?? this.#variables.map((v) => v.name)).filter((n) =>
      this.#byName.has(n),
    );
    if (this.#rowCount === 0 || names.length === 0) return null;

    const selectList = names
      .map((name) => {
        const q = quoteIdent(name);
        // Keep everything native (Parquet carries dates/decimals/bools/text
        // faithfully); only 64-bit ints need the character cast. When applyMissing,
        // designated missing codes are folded to NULL here (→ R NA) so every analysis
        // honours them without its own recode (#missing-values).
        const value =
          classifySqlType(this.#sqlTypes.get(name)) === 'int64' ? `CAST(${q} AS VARCHAR)` : `${q}`;
        return `${this.#missingWrap(name, q, value, applyMissing)} AS ${q}`;
      })
      .join(', ');
    return this.#duckdb.queryToParquet(
      `SELECT ${selectList} FROM ${this.#readRelation().from}`,
    );
  }

  /**
   * Max byte length of each named column's string form — the fixed storage width
   * a .sav/.dta export must declare up front for its string variables. One
   * aggregate query over the working view; bounded memory regardless of size.
   *
   * @param {string[]} names
   * @returns {Promise<Object<string, number>>} name → max octet length (≥0).
   */
  async maxOctetLengths(names) {
    const cols = (names ?? []).filter((n) => this.#byName.has(n));
    if (!cols.length || this.#rowCount === 0) return {};
    const rel = this.#readRelation();
    // `strlen`, not `octet_length`: this DuckDB build offers octet_length for BLOB and
    // BIT only, so the VARCHAR call was a binder error and EVERY .sav/.dta export died
    // on it — "Export failed: No function matches 'octet_length(VARCHAR)'". The obvious
    // repair, casting to BLOB, is worse than the bug: it throws "Invalid byte
    // encountered in STRING -> BLOB conversion" on any non-ASCII text, which is exactly
    // the data whose width this has to measure. `strlen` counts BYTES ('héllo' → 6,
    // where `length` → 5), which is the number a fixed-width string variable needs.
    const sel = cols
      .map((n, i) => `max(strlen(CAST(${quoteIdent(n)} AS VARCHAR))) AS m${i}`)
      .join(', ');
    const t = await this.#duckdb.query(`SELECT ${sel} FROM ${rel.from}`);
    const r = t.get(0);
    const out = {};
    cols.forEach((n, i) => (out[n] = Number(r?.[`m${i}`] ?? 0) || 0));
    return out;
  }

  /** Refresh the cached SQL column types from the working view. `DESCRIBE` works
   * on views (unlike a table-name lookup in information_schema). */
  async #refreshSqlTypes() {
    this.#sqlTypes = new Map();
    const rows = await this.#duckdb.query(`DESCRIBE ${quoteIdent(this.#view)}`);
    for (let i = 0; i < rows.numRows; i++) {
      const r = rows.get(i);
      this.#sqlTypes.set(String(r.column_name), String(r.column_type));
    }
  }

  /**
   * Variable metadata for every column (or a subset), in display order. Reads
   * from the synchronous cache.
   *
   * @param {Object} [opts]
   * @param {string[]} [opts.variables] - Restrict/reorder.
   * @returns {VariableMeta[]} Deep copies; safe for the caller to read.
   */
  getVariableMeta({ variables } = {}) {
    const names = variables ?? this.#variables.map((v) => v.name);
    return names
      .map((n) => this.#byName.get(n))
      .filter(Boolean)
      // `categorical` / `quantitative` are DERIVED, computed here so core and plugins
      // read one answer instead of each re-deriving it from `type` (#188). They are not
      // stored and not persisted: they are a view of `type` + `measurementLevel`, and
      // computing them at the door is what stops 22 copies of the rule drifting apart.
      .map((meta) => ({
        ...structuredClone(meta),
        categorical: isCategorical(meta),
        quantitative: isQuantitative(meta),
      }));
  }

  /** @returns {string[]} Names of currently selected variables. */
  getSelectedVariables() {
    return [...this.#selected];
  }

  // ---------------------------------------------------------------------------
  // Public API surface handed to plugins
  // ---------------------------------------------------------------------------

  /**
   * The frozen, plugin-facing slice of this store. This is what becomes
   * `app.data`. It is deliberately read-only: plugins consume data and react to
   * changes but do not mutate the canonical dataset directly (a future "recode"
   * plugin will go through an explicit transform API, not these methods).
   *
   * `getDataFrame`/`getColumns` are async (they hit DuckDB); the plugin broker
   * awaits every call, so this is transparent to plugin authors.
   *
   * @returns {Readonly<{
   *   getDataFrame: (opts?: {variables?: string[]}) => Promise<Array<Object>>,
   *   getColumns: (opts?: {variables?: string[]}) => Promise<Object>,
   *   getVariableMeta: (opts?: {variables?: string[]}) => VariableMeta[],
   *   getSelectedVariables: () => string[],
   *   getRowCount: () => number,
   *   onDataChanged: (fn: Function) => (() => void),
   *   onSelectionChanged: (fn: Function) => (() => void),
   * }>}
   */
  get api() {
    return Object.freeze({
      getDataFrame: (opts) => this.getDataFrame(opts),
      getColumns: (opts) => this.getColumns(opts),
      getVariableMeta: (opts) => this.getVariableMeta(opts),
      getSelectedVariables: () => this.getSelectedVariables(),
      getRowCount: () => this.rowCount,
      /**
       * Subscribe to dataset replacement/mutation.
       * @param {(summary: object) => void} fn
       * @returns {() => void} unsubscribe
       */
      onDataChanged: (fn) => this.#bus.on(CoreEvents.DATA_CHANGED, fn),
      /**
       * Subscribe to selection changes.
       * @param {(names: string[]) => void} fn
       * @returns {() => void} unsubscribe
       */
      onSelectionChanged: (fn) => this.#bus.on(CoreEvents.SELECTION_CHANGED, fn),
    });
  }

  /**
   * The plugin-facing **write** surface, exposed as `app.transform`. Kept
   * separate from the read-only `app.data` so the distinction stays clear. This
   * is what lets a third-party (e.g. an AI auto-recode) plugin apply metadata
   * transforms programmatically — read with `app.data.getVariableMeta`, decide,
   * then `app.transform.updateVariable`. Phase 2's compute/recode will join here.
   *
   * @returns {Readonly<{ updateVariable: (name: string, patch: object) => Promise<void> }>}
   */
  get transformApi() {
    return Object.freeze({
      updateVariable: (name, patch) => this.updateVariable(name, patch),
    });
  }

  /**
   * Lightweight description of the dataset, emitted with DATA_CHANGED so
   * listeners can update without pulling the whole frame. `reason` lets the
   * library sync distinguish a persistable edit from a replace/restore.
   * @param {string} [reason]
   * @returns {{rowCount: number, variables: string[], reason?: string}}
   */
  #snapshotSummary(reason) {
    return {
      datasetId: this.#id,
      rowCount: this.#rowCount,
      variables: this.#variables.map((v) => v.name),
      missingSources: this.#missingSources.map((m) => ({ ...m })),
      reason,
    };
  }

  /** Source ops skipped by the last re-derive for want of bytes on this peer — empty
   * in the normal case. See {@link DataStore#rederive}. */
  get missingSources() {
    return this.#missingSources.map((m) => ({ ...m }));
  }

  /** Drop this dataset's DuckDB tables/view (called when it's removed from the
   * workspace). After this the instance must not be used. */
  async dispose() {
    await this.#dropDuckDB();
  }
}

/**
 * Render a JS string as a single-quoted SQL string literal (internal quotes
 * doubled). Used for the provenance tag injected into the append query.
 *
 * @param {string} s
 * @returns {string}
 */
function sqlString(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * SQL literal for a cell-override value, typed to the column. Blank/null → `NULL`;
 * a numeric column parses the value (junk → `NULL`); other columns quote it.
 *
 * @param {string|number|null} val
 * @param {boolean} isNumeric
 * @returns {string}
 */
function cellLiteral(val, isNumeric) {
  if (val === null || val === undefined || val === '') return 'NULL';
  if (isNumeric) {
    const n = Number(val);
    return Number.isFinite(n) ? String(n) : 'NULL';
  }
  return sqlString(val);
}

/** Clamp a variable type to a known value (defaults to numeric). */
function normType(t) {
  return t === 'string' || t === 'factor' ? t : 'numeric';
}

/**
 * The reason a proposed NEW variable name is invalid, or `null` if it's fine — the
 * single source of truth shared by the store's assert (throws it) and the dialogs
 * (show it live under the field), so the live hint and the submit error never disagree.
 *
 * @param {string} name - The proposed name (trimmed here).
 * @param {{has: (n: string) => boolean}} [taken] - Existing names (Map or Set) to
 *   reject a collision against.
 * @returns {string|null}
 */
export function varNameError(name, taken) {
  const n = (name ?? '').trim();
  if (!n) return 'A variable name is required.';
  if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(n)) {
    return 'Name must start with a letter and use only letters, digits, _ or .';
  }
  if (taken && taken.has(n)) return `A variable named “${n}” already exists.`;
  return null;
}

/**
 * Check a proposed operation order for dependency violations — the guard for
 * History reorder/delete. Walks the log tracking which columns are *available* at
 * each point (sources add their columns; compute/recode add their new variable)
 * and rejects when a step would run before something it needs: editing/recoding/
 * cell-editing a column that doesn't exist yet, a join whose key isn't present, or
 * a non-load op landing before the base import. Returns an error message, or null
 * if the order is sound. (Compute *expression* reads aren't statically known —
 * those are caught by the re-derive itself; this catches the silent ones.)
 *
 * @param {Array<object>} log
 * @returns {string|null}
 */
function validateOrder(log) {
  const available = new Set();
  let haveBase = false;
  for (const op of log) {
    if (op.type === 'load') {
      available.clear();
      for (const m of op.src.meta) available.add(m.name);
      haveBase = true;
      continue;
    }
    if (!haveBase) return 'Steps must come after the base import.';
    if (op.type === 'append') {
      for (const m of op.src.meta) available.add(m.name);
    } else if (op.type === 'join') {
      if (op.joinKey?.left && !available.has(op.joinKey.left)) {
        return `This join needs the key “${op.joinKey.left}”, which isn’t available at that point.`;
      }
      for (const m of op.src.meta) if (m.name !== op.joinKey?.right) available.add(m.name);
    } else if (op.type === 'setVariable') {
      if (!available.has(op.name)) return `“${op.name}” must be created before it’s edited.`;
    } else if (op.type === 'recodeVar') {
      if (!available.has(op.source)) return `“${op.source}” must exist before it’s recoded into “${op.name}”.`;
      available.add(op.name);
    } else if (op.type === 'computeVar') {
      available.add(op.name); // expression reads are validated by the re-derive
    } else if (op.type === 'setCell') {
      if (!available.has(op.column)) return `“${op.column}” must exist before a cell of it is edited.`;
    } else if (op.type === 'dropVars') {
      for (const n of op.names || []) available.delete(n);
    } else if (op.type === 'keepVars') {
      const keep = new Set((op.names || []).filter((n) => available.has(n)));
      for (const n of [...available]) if (!keep.has(n)) available.delete(n);
    } else if (op.type === 'renameVar') {
      if (!available.has(op.from)) return `“${op.from}” must exist before it’s renamed.`;
      if (available.has(op.to)) return `Cannot rename to “${op.to}” — a variable with that name already exists.`;
      available.delete(op.from);
      available.add(op.to);
    }
  }
  return null;
}

/**
 * Build the `CASE … END` SQL for a recode transform. Exact-value rules compare on
 * text (so factor codes match); range rules compare numerically; `missing` checks
 * NULL. `to`/`elseRule` map to a typed literal, the source value (`copy`), or NULL
 * (`sysmis`). Unmatched falls to `elseRule` (default: copy).
 *
 * @param {{source:string, rules:Array, elseRule:object, varType:string}} t
 * @param {{missingValues?: Array, missingRanges?: Array}} [srcMeta] - The SOURCE
   variable's metadata at this point in the replay, for the `missing` rule.
 * @returns {string}
 */
function recodeCaseSql(t, srcMeta) {
  const src = quoteIdent(t.source);
  const isNum = normType(t.varType) === 'numeric';
  const whens = (t.rules ?? [])
    .map((r) => {
      let cond;
      if (r.from === 'range') {
        const lo = Number(r.lo);
        const hi = Number(r.hi);
        cond =
          Number.isFinite(lo) && Number.isFinite(hi)
            ? `TRY_CAST(${src} AS DOUBLE) BETWEEN ${lo} AND ${hi}`
            : '1 = 0';
      } else if (r.from === 'missing') {
        // "Missing" means what it means everywhere else in the app: blank, OR one
        // of the variable's DESIGNATED codes or ranges (#174n). This used to test
        // `IS NULL` alone, so `recode IMMRGHTS into X: missing -> sysmis` quietly
        // matched nothing on a GSS variable whose 8 and 9 are Don't know / No
        // answer — the codes stay in the raw column by design (the Data grid shows
        // them, SPSS-style), so only a declaration makes them missing.
        const test = designatedMissingSql(src, srcMeta?.missingValues ?? [], srcMeta?.missingRanges ?? []);
        cond = test ? `(${src} IS NULL OR ${test})` : `${src} IS NULL`;
      } else {
        // Match numerically when the typed value reads as a number, so a code stored as
        // a DOUBLE (GSS/ReadStat imports render the code 1 as "1.0") still matches the
        // "1" the user typed — a plain CAST-to-VARCHAR compare is "1.0" = "1" → false, so
        // recode silently matched nothing on such data. Non-numeric text (a string
        // category like "North") still compares as text.
        const raw = String(r.value ?? '').trim();
        const num = Number(raw);
        cond =
          raw !== '' && Number.isFinite(num)
            ? `TRY_CAST(${src} AS DOUBLE) = ${num}`
            : `CAST(${src} AS VARCHAR) = ${sqlString(raw)}`;
      }
      return `WHEN ${cond} THEN ${recodeTo(r.to, isNum, src)}`;
    })
    .join(' ');
  const elseSql = recodeTo(t.elseRule ?? { kind: 'copy' }, isNum, src);
  return `CASE ${whens} ELSE ${elseSql} END`;
}

/**
 * The SQL test for "this value is one of the variable's DESIGNATED missing codes
 * or ranges" — `null` when the variable declares none.
 *
 * Shared by {@link DataStore#missingWrap} (which folds them to NULL at analysis
 * injection) and by a recode's `missing` rule, so both agree on what missing
 * means. Compared through `TRY_CAST` so a text column never matches a numeric
 * code instead of erroring.
 */
function designatedMissingSql(q, codes, ranges) {
  const tests = [];
  const nums = (Array.isArray(codes) ? codes : []).map(Number).filter(Number.isFinite);
  if (nums.length) tests.push(`TRY_CAST(${q} AS DOUBLE) IN (${nums.join(', ')})`);
  for (const r of Array.isArray(ranges) ? ranges : []) {
    const lo = Number(Array.isArray(r) ? r[0] : r?.lo);
    const hi = Number(Array.isArray(r) ? r[1] : r?.hi);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      tests.push(`TRY_CAST(${q} AS DOUBLE) BETWEEN ${lo} AND ${hi}`);
    }
  }
  return tests.length ? tests.join(' OR ') : null;
}

/** SQL for a recode target: a typed literal, the source value (copy), or NULL. */
function recodeTo(to, isNum, srcQ) {
  if (!to || to.kind === 'sysmis') return 'NULL';
  if (to.kind === 'copy') return `CAST(${srcQ} AS ${isNum ? 'DOUBLE' : 'VARCHAR'})`;
  return cellLiteral(to.value, isNum);
}

/**
 * Ensure `base` is unique against a Map/Set of taken names, appending ` 2`, ` 3`…
 * Used when a joined source's column name collides with an existing column.
 *
 * @param {string} base
 * @param {{has: (k: string) => boolean}} taken
 * @returns {string}
 */
function uniqueName(base, taken) {
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base} ${i}`)) i++;
  return `${base} ${i}`;
}

/**
 * Build the ON condition for a LEFT JOIN of a join source. Both keys are
 * normalised (cast to text, lower-cased, trimmed) so case/whitespace differences
 * don't block a match; manual `aliases` remap specific incoming key values to the
 * base value *before* normalisation (the user's review-step pairings).
 *
 * @param {string} left - The stacked-rows alias (e.g. `R`).
 * @param {string} right - The join-source alias (e.g. `J1`).
 * @param {{joinKey: {left: string, right: string}, aliases?: Array<{base: string, incoming: string}>}} s
 * @returns {string}
 */
function joinConditionSql(left, right, s) {
  const leftRaw = `CAST(${left}.${quoteIdent(s.joinKey.left)} AS VARCHAR)`;
  const rightRaw = `CAST(${right}.${quoteIdent(s.joinKey.right)} AS VARCHAR)`;
  let rightExpr = rightRaw;
  const aliases = s.aliases ?? [];
  if (aliases.length) {
    const whens = aliases
      .map((a) => `WHEN ${sqlString(String(a.incoming))} THEN ${sqlString(String(a.base))}`)
      .join(' ');
    rightExpr = `CASE ${rightRaw} ${whens} ELSE ${rightRaw} END`;
  }
  const norm = (e) => `lower(trim(${e}))`;
  return `${norm(leftRaw)} = ${norm(rightExpr)}`;
}

/**
 * Apply a `setVariable` patch to a variable's metadata in place (used when
 * replaying the transform log). Empty values clear the field. No-op if the named
 * variable isn't present (e.g. an edit to a variable a later replace removed).
 *
 * @param {VariableMeta|undefined} meta
 * @param {object} patch
 */
function applyPatch(meta, patch) {
  if (!meta || !patch) return;
  // `missingRanges` is here for the same reason as `missingValues`: SPSS/Stata declare
  // range-style missing (`MISSING VALUES income (LO THRU 0)`), and a range cannot be
  // flattened into a list without losing everything between its endpoints.
  for (const key of ['label', 'type', 'measurementLevel', 'valueLabels', 'missingValues', 'missingRanges']) {
    if (!(key in patch)) continue;
    const v = patch[key];
    const empty =
      v == null ||
      v === '' ||
      (Array.isArray(v) && v.length === 0) ||
      (key === 'valueLabels' && typeof v === 'object' && Object.keys(v).length === 0);
    if (empty) delete meta[key];
    else meta[key] = v;
  }
}

/**
 * Coerce a raw value array into the storage representation for a variable's
 * type. Numeric columns become `Float64Array` with empty/`null` cells as `NaN`;
 * other columns become `Array<string|null>` with `null` for empties. These are
 * exactly the shapes {@link DuckDBManager#replaceTable} turns into Arrow
 * Float64 / Utf8 columns.
 *
 * @param {VariableMeta} meta
 * @param {Array} raw
 * @returns {Float64Array | Array<string|null>}
 */
function coerceColumn(meta, raw) {
  if (meta.type === 'numeric') {
    const out = new Float64Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const v = raw[i];
      out[i] = v === null || v === undefined || v === '' ? NaN : Number(v);
    }
    return out;
  }
  return raw.map((v) => {
    if (v === null || v === undefined) return null;
    const str = String(v);
    // A VALUE is data and is not tidied here — a tab, a newline, a NUL inside a cell are
    // all things a file may legitimately contain, and a store that quietly edits them is
    // a store you cannot trust with the thing you gave it.
    //
    // A LONE SURROGATE is the exception, and it is not tidying: an unpaired code unit is
    // not representable in UTF-8 at all, so it is already broken. Left alone it survives
    // JSON, IndexedDB and a sync hop looking fine, then becomes U+FFFD the first time
    // anything encodes it — a file export, a post to WebR — which means two peers can
    // hold different values with nothing reporting a problem. Repairing it HERE makes
    // that substitution deterministic and in one place instead of arbitrary and late.
    //
    // The guard is what keeps this free: almost no string contains a surrogate code unit
    // at all, and the ones that do are usually emoji, which pass as valid pairs.
    return SURROGATE.test(str) ? safeText(str) : str;
  });
}

/** Any surrogate code unit — the cheap pre-test before the real pairing check. */
const SURROGATE = /[\uD800-\uDFFF]/;

/**
 * Map a DuckDB SQL type string to the bridge category that decides how a column
 * is cast and represented. Order matters: 64-bit ints are matched before the
 * general numeric family so they take the character path (R/JS have no exact
 * int64). See `spike/datatypes-spike.html`.
 *
 * @param {string} [sqlType] - e.g. `DOUBLE`, `BIGINT`, `DATE`, `DECIMAL(9,2)`.
 * @returns {'numeric'|'int64'|'date'|'timestamp'|'time'|'bool'|'text'}
 */
function classifySqlType(sqlType) {
  const t = String(sqlType ?? '').toUpperCase();
  if (/^(BIGINT|HUGEINT|UBIGINT|UHUGEINT)\b/.test(t)) return 'int64';
  if (t.startsWith('DATE')) return 'date';
  if (t.startsWith('TIMESTAMP')) return 'timestamp';
  if (t.startsWith('TIME')) return 'time';
  if (t === 'BOOLEAN' || t === 'BOOL') return 'bool';
  if (/^(DECIMAL|NUMERIC|DOUBLE|FLOAT|REAL|TINYINT|SMALLINT|INTEGER|INT|UINTEGER|USMALLINT|UTINYINT)\b/.test(t)) {
    return 'numeric';
  }
  return 'text';
}
