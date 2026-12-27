/**
 * @file plugin-actions.js
 * Host-side wiring for **declarative** plugins. A declarative plugin ships no
 * registration code; it declares its menu items (and their inputs) as manifest
 * data and exports named functions. This module reads that manifest and does all
 * the wiring the plugin used to do imperatively:
 *
 *  - registers each `manifest.menu` item under the plugin's `category` (host-owned
 *    placement — a plugin can't choose where its menu lands);
 *  - on click, **gathers the item's declared `inputs`** with host dialogs (so the
 *    plugin writes no picker code), binds them into R by name (via the broker's
 *    active-inputs), opens the output section (host-owned heading + attribution),
 *    then **invokes the named function** with the gathered inputs;
 *  - emits the analysis lifecycle events around the call.
 *
 * The plugin function therefore receives ready inputs and only does the analysis.
 */

import { pickFile } from './pick-file.js';
import { CoreEvents } from './event-bus.js';
import { datasetsNamed, parseVarRef } from './var-ref.js';
import { datasetIdForName } from './dataset-manager.js';
import { declaredCollections } from './collections.js';
import { registerRemoteChartKind, unregisterChartKind } from './chart-renderer.js';
import { newOpId } from './merge.js';
import { collectR } from './r-capture.js';
import { stripEllipsis } from './text.js';
import { transformCount, prefixForAt } from './timeline.js';

export class PluginActions {
  /** @type {((pluginId: string) => string|null)|null} resolves a plugin's entry how-to page (#192). */
  #howtoPage = null;

  #loader;
  #menus;
  #results;
  #ui;
  #bus;
  #importers;
  #exporters;
  #outputExporters;
  #codecs;
  #analysisLog;
  #dataStore;

  /** pluginId → menu disposers, so unwiring on unload removes its menu items. */
  #disposers = new Map();

  /** `pluginId\0run` → { manifest, item, origin } for every wired menu action, so a
   * script `run id.fn` line can be enriched back into a replayable entry (#134). */
  #runnable = new Map();

  /** Host-action runners (non-plugin analyses like "Run R script", #137): key →
   * async (inputs) => void that appends output between begin/endAnalysis. Lets such
   * actions be recorded + replayed through the same analysis-log machinery. */
  #hostRunners = new Map();

  /** Reads a plugin's own item records, for the `item` input kind. @type {?Function} */
  #items = null;

  /**
   * @param {Object} deps
   * @param {import('./loader.js').PluginLoader} deps.loader
   * @param {object} deps.menus - MenuShell#api (`register` returns a disposer).
   * @param {import('./results-pane.js').ResultsPane} deps.results - The instance
   *   (needs the host-facing `beginAnalysis`/`endAnalysis`, not just the api).
   * @param {object} deps.ui - UiService#api.
   * @param {import('./event-bus.js').EventBus} deps.bus
   * @param {object} deps.importers - ImportService#api (register/deliver).
   * @param {object} deps.exporters - ExportService#api (register/deliver).
   * @param {object} deps.outputExporters - OutputExportService#api.
   */
  constructor({ loader, menus, results, ui, bus, importers, exporters, outputExporters, codecs, analysisLog, dataStore, howtoPage, items }) {
    this.#howtoPage = typeof howtoPage === 'function' ? howtoPage : null;
    // `(pluginId, collection) => records`. A FUNCTION because the items service is wired
    // after this is constructed, the same lazy binding `howtoPage` uses above.
    this.#items = typeof items === 'function' ? items : null;
    this.#loader = loader;
    this.#menus = menus;
    this.#results = results;
    this.#ui = ui;
    this.#bus = bus;
    this.#importers = importers;
    this.#exporters = exporters;
    this.#outputExporters = outputExporters;
    this.#codecs = codecs ?? null;
    this.#analysisLog = analysisLog ?? null;
    this.#dataStore = dataStore ?? null;
  }

  /** True if a manifest uses the declarative model (this module should wire it). */
  static isDeclarative(manifest) {
    if (['menu', 'imports', 'exports', 'outputExports', 'codecs'].some(
      (k) => Array.isArray(manifest?.[k]) && manifest[k].length > 0,
    )) return true;
    for (const ws of manifest?.workspaces ?? []) {
      if (Array.isArray(ws.verbs) && ws.verbs.length > 0) return true;
    }
    // A chart plugin contributes no menu, no importer and no workspace — its whole
    // contribution is the kinds it supplies. Without this it loads, is catalogued, is
    // reported as activated, and is never wired: the manifest arrives intact and
    // nothing reads it.
    if (Array.isArray(manifest?.charts?.kinds) && manifest.charts.kinds.length > 0) return true;
    return false;
  }

  /**
   * Wire a loaded declarative plugin's menu items.
   * @param {object} manifest
   * @param {string} originLabel - Host-tracked origin for attribution
   *   (e.g. "built-in", "from example.com").
   */
  wire(manifest, originLabel) {
    const id = manifest.id;
    const category =
      typeof manifest.category === 'string' && manifest.category ? manifest.category : 'Other';
    const disposers = [];
    for (const item of manifest.menu ?? []) {
      const dispose = this.#menus.register({
        id: `${id}:${item.run}`,
        path: [category],
        label: item.label,
        order: item.order,
        command: () => this.#run(manifest, originLabel, item),
      });
      if (typeof dispose === 'function') disposers.push(dispose);
      // Index it so the script editor can rebuild a replayable entry from a
      // `run <id>.<fn>` line (it needs the item's label/inputs + plugin name).
      this.#runnable.set(`${id}::${item.run}`, { manifest, item, origin: originLabel });
    }

    // Chart kinds: a `charts` manifest section names the kinds this plugin supplies
    // and the exported factory that builds them. The host registers each name against
    // two calls into the frame — describe(model) and render(model, view) — and owns
    // everything else: the registry, the view state, the controls panel, persistence,
    // export. Exactly the menu split: the shell is the host's, the items are not.
    //
    // No `app.charts.registerKind()` verb exists, and deliberately so — loader.js is
    // explicit that the app surface exposes no registration verbs and a plugin can only
    // do what a manifest section exists for.
    for (const name of manifest.charts?.kinds ?? []) {
      registerRemoteChartKind(name, {
        provider: manifest.name || id,
        describe: (model) => this.#loader.chartCall(id, name, 'describe', model),
        render: (model, view) => this.#loader.chartCall(id, name, 'render', model, view),
      });
      disposers.push(() => unregisterChartKind(name));
    }
    if ((manifest.charts?.kinds ?? []).length) {
      // Charts already on screen are showing their saved figure because nothing could
      // draw them. Now something can.
      this.#bus?.emit?.(CoreEvents.CHART_KINDS_CHANGED);
    }

    // Importers/exporters: bridge the declarative named function to each host
    // service's ticket/deliver flow — invoke the function, deliver its return.
    for (const imp of manifest.imports ?? []) {
      const dispose = this.#importers.register({
        id: `${id}:${imp.parse}`,
        label: imp.label,
        order: imp.order,
        extensions: imp.extensions,
        multiple: imp.multiple,
        source: imp.source,
        stage: imp.stage,
        group: imp.group, // optional picker group heading (else inferred by groupFor)
        datasetName: imp.datasetName, // optional collection name for the new dataset
        selfCommit: imp.selfCommit, // importer creates+commits its own dataset(s); no merge dialog
        parse: (req) =>
          this.#bridge(this.#importers, req.ticket, () =>
            this.#loader.invoke(id, imp.parse, [{ name: req.name, file: req.file, path: req.path }]),
          ),
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }
    for (const exp of manifest.exports ?? []) {
      const dispose = this.#exporters.register({
        id: `${id}:${exp.export}`,
        label: exp.label,
        order: exp.order,
        extensions: exp.extensions,
        group: exp.group, // optional picker group heading (else inferred)
        export: (req) =>
          this.#bridge(this.#exporters, req.ticket, () => this.#loader.invoke(id, exp.export, [])),
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }
    for (const exp of manifest.outputExports ?? []) {
      const dispose = this.#outputExporters.register({
        id: `${id}:${exp.export}`,
        label: exp.label,
        order: exp.order,
        extensions: exp.extensions,
        export: (req) =>
          this.#bridge(this.#outputExporters, req.ticket, () =>
            this.#loader.invoke(id, exp.export, [{ title: req.title }]),
          ),
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }

    // Workspace verbs: wire import/export/menu category verbs through the host
    // services. Toolbar verbs are handled by WorkspaceManager (they live in the
    // workspace iframe, not the compute iframe).
    for (const ws of manifest.workspaces ?? []) {
      for (const verb of ws.verbs ?? []) {
        const cat = verb.category || 'toolbar';
        if (cat === 'toolbar') continue; // WorkspaceManager owns these

        if (cat === 'import') {
          const dispose = this.#importers.register({
            id: `${id}:${verb.id}`,
            label: verb.label,
            order: verb.order,
            extensions: verb.needsFile?.extensions,
            group: verb.group,
            selfCommit: true, // workspace verbs always manage their own commits
            parse: (req) =>
              this.#bridge(this.#importers, req.ticket, async () => {
                const result = await this.#loader.invoke(id, verb.run, [{ name: req.name, file: req.file, path: req.path }]);
                if (result?.ok) {
                  this.#handleVerbResult(result);
                  return result;
                }
                return null;
              }),
          });
          if (typeof dispose === 'function') disposers.push(dispose);
        } else if (cat === 'export') {
          const dispose = this.#exporters.register({
            id: `${id}:${verb.id}`,
            label: verb.label,
            order: verb.order,
            // What this verb WRITES. Read from `verb.extensions`, not `needsFile` —
            // `needsFile` says what an IMPORT verb consumes, and an export verb never
            // has one, so this was `undefined` for every workspace exporter ever
            // registered. Save As then offered no extension and the browser named the
            // file from its MIME type: a QDPX export arrived as `.zip`, which the
            // QDPX importer's own `.qdpx` filter then hid from the user.
            extensions: verb.extensions,
            group: verb.group,
            export: (req) =>
              this.#bridge(this.#exporters, req.ticket, () => this.#loader.invoke(id, verb.run, [])),
          });
          if (typeof dispose === 'function') disposers.push(dispose);
        } else if (cat === 'menu') {
          const dispose = this.#menus.register({
            id: `${id}:${verb.id}`,
            path: [category],
            label: verb.label,
            order: verb.order,
            command: () => this.#runVerb(manifest, originLabel, verb),
          });
          if (typeof dispose === 'function') disposers.push(dispose);
          this.#runnable.set(`${id}::${verb.run}`, { manifest, item: verb, origin: originLabel });
        }
      }
    }

    // Streaming format codecs (#98): a unified read/write per format, routed through
    // the codec service's streaming invocation (not the one-shot deliver flow).
    for (const codec of manifest.codecs ?? []) {
      if (!this.#codecs) break;
      const dispose = this.#codecs.register({
        id: `${id}:${codec.id ?? codec.label}`,
        label: codec.label,
        extensions: codec.extensions,
        order: codec.order,
        multiple: codec.multiple,
        pluginId: id,
        read: codec.read,
        // "The variable list without the data", for the import picker's "choose which
        // variables to import". Forwarded here because this is the point in the chain
        // that a new codec verb is most often forgotten at — `progress` was added to the
        // sandbox namespace, the broker and the read session and then dropped exactly
        // here, which is why import-liveness.test.mjs now checks all four.
        catalog: codec.catalog,
        write: codec.write,
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }

    this.#disposers.set(id, disposers);
  }

  /** Every wired analysis action as a callable `run id.fn {…}` descriptor — the data
   * behind the Syntax guide's "running analyses" section. Reads the live #runnable
   * registry, so it lists exactly what a script can actually invoke (active plugins
   * only), with each item's inputs and the plugin's optional `howto`. */
  listRunnable() {
    return [...this.#runnable.values()]
      .map(({ manifest, item, origin }) => ({
        pluginId: manifest.id,
        pluginName: manifest.name || manifest.id,
        category: (typeof manifest.category === 'string' && manifest.category) || 'Other',
        origin: origin || null,
        run: item.run,
        label: String(item.label ?? '').replace(/\s*[.…]+\s*$/, ''),
        howto: typeof manifest.howto === 'string' ? manifest.howto : null,
        inputs: Array.isArray(item.inputs)
          ? item.inputs.map((i) => ({
              name: i.name,
              kind: i.kind || 'variables',
              label: i.label || null,
              multiple: !!i.multiple,
              optional: !!i.optional,
              options: Array.isArray(i.options) ? i.options : null,
              default: i.default,
            }))
          : [],
      }))
      .sort((a, b) => a.pluginName.localeCompare(b.pluginName) || a.label.localeCompare(b.label));
  }

  /** Run a declarative parse/export function and deliver its return to the host
   * service's ticket (delivering null on failure so the in-flight op resolves). */
  #bridge(service, ticket, invoke) {
    invoke()
      .then((payload) => service.deliver(ticket, payload))
      .catch((err) => {
        this.#results.appendError(`Plugin failed: ${err.message}`);
        console.error('[plugin]', err);
        service.deliver(ticket, null);
      });
  }

  /** Remove a plugin's menu items (called on unload). */
  unwire(id) {
    for (const dispose of this.#disposers.get(id) ?? []) {
      try {
        dispose();
      } catch {
        /* ignore */
      }
    }
    this.#disposers.delete(id);
    for (const key of this.#runnable.keys()) {
      if (key.startsWith(`${id}::`)) this.#runnable.delete(key);
    }
    // A chart kind may have just gone away with it, so any chart of that kind on screen
    // has to fall back to its saved figure.
    this.#bus?.emit?.(CoreEvents.CHART_KINDS_CHANGED);
  }

  /**
   * Rebuild a replayable analysis entry from a script `run <pluginId>.<fn>` line
   * (#134): the line carries only the plugin id, function and inputs, so we enrich
   * it with the live menu item's label, declared inputs and plugin name. Returns
   * null if no active plugin provides that action (caller skips it with a warning).
   * @param {{pluginId:string, run:string, inputs?:object}} a
   * @returns {import('./analysis-log.js').AnalysisEntry|null}
   */
  analysisEntryFor(a) {
    const t = this.#runnable.get(`${a.pluginId}::${a.run}`);
    if (!t) return null;
    return {
      pluginId: a.pluginId,
      pluginName: t.manifest.name,
      origin: t.origin,
      label: t.item.label,
      run: a.run,
      specs: Array.isArray(t.item.inputs) ? t.item.inputs : [],
      keepMissing: !!t.item.keepMissing,
      inputs: a.inputs || {},
    };
  }

  /** Run a workspace verb with category:'menu'. Gathers optional inputs, invokes
   * the verb function, and processes the result envelope. */
  /**
   * The how-to topic a dialog should offer, or null.
   *
   * The menu ITEM may name one; otherwise it falls back to the plugin's entry page — the
   * same resolution the ⓘ beside a plugin row uses. So every analysis dialog has a working
   * ⓘ on day one, and an author who wants the precise page says so in their manifest
   * without the host needing to learn anything new.
   */
  #howtoFor(manifest, item) {
    if (typeof item?.howto === 'string' && item.howto.trim()) return item.howto.trim();
    return this.#howtoPage?.(manifest?.id) ?? null;
  }

  async #runVerb(manifest, originLabel, verb) {
    const specs = Array.isArray(verb.inputs) ? verb.inputs : [];
    let gathered = {};
    if (specs.length) {
      gathered = await gatherInputs(this.#ui, specs, verb, this.#dataStore, this.#howtoFor(manifest, verb),
        (c) => this.#itemRows(manifest, c));
      if (gathered === null) return;
    }
    if (verb.needsFile) {
      const file = await pickFile({ accept: verb.needsFile.extensions });
      if (!file) return;
      gathered.__file = { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
    }
    try {
      const result = await this.#loader.invoke(manifest.id, verb.run, [gathered]);
      this.#handleVerbResult(result);
    } catch (err) {
      this.#results.appendError(`${verb.label}: ${err.message}`);
      console.error(`[verb ${manifest.id}.${verb.run}]`, err);
    }
  }

  /** Process a verb's return envelope — show message and trigger host refreshes. */
  #handleVerbResult(result) {
    if (!result) return;
    if (result.message) {
      if (result.ok) this.#results.appendText?.(result.message);
      else this.#results.appendError?.(result.message);
    }
    if (result.refresh) {
      const refreshes = Array.isArray(result.refresh) ? result.refresh : [result.refresh];
      for (const r of refreshes) {
        if (r === 'output') this.#bus.emit('output:written');
        if (r === 'dataset' || r === 'columns') this.#bus.emit(CoreEvents.DATA_CHANGED);
        if (r === 'workspace') this.#bus.emit('workspace:refresh');
      }
    }
  }

  /** Run one menu action: gather inputs → execute → record it for replay (the
   * script). A cancelled input or a failed run is NOT recorded. */
  async #run(manifest, originLabel, item) {
    const specs = Array.isArray(item.inputs) ? item.inputs : [];
    // No project open (#158) — say so instead of opening a variable picker with nothing
    // in it. An analysis needs data by definition; the honest answer is which step is
    // missing, not an empty dialog followed by an empty result.
    if (specs.some((sp) => sp?.kind === 'variables') && !this.#dataStore?.active) {
      this.#results.appendError(`${item.label}: open or start a project first — there's no data to analyse.`);
      return;
    }
    const gathered = await gatherInputs(this.#ui, specs, item, this.#dataStore, this.#howtoFor(manifest, item),
      (c) => this.#itemRows(manifest, c));
    if (gathered === null) return; // a required input was cancelled

    const entry = {
      pluginId: manifest.id,
      pluginName: manifest.name,
      origin: originLabel,
      label: item.label,
      run: item.run,
      specs,
      keepMissing: !!item.keepMissing,
      inputs: gathered,
      // The data position this analysis was run at: how many data transforms were
      // applied at the time. The script places/replays it here so its output
      // reflects the data AS OF this point (e.g. before a later filter), not the
      // final dataset — the order shown is the order computed.
      at: this.#dataStore?.getTransforms?.().length ?? 0,
      // Which dataset this ran against, so a destructive re-import of THAT dataset
      // clears only its own analyses (#149 A1) instead of every analysis in the project.
      datasetId: this.#dataStore?.activeId ?? null,
      // Every dataset this run READ, not just the one it belongs to (#179) — so a
      // destructive re-import of any of them invalidates it. Absent for the ordinary
      // single-dataset run, where `datasetId` already says everything.
      ...this.#parentDatasets(gathered, specs),
      // Output position before this run, so undo can remove exactly this analysis's
      // output blocks (the tail it's about to append).
      outputMark: this.#results.getModel ? this.#results.getModel().length : 0,
    };
    const ok = await this.#execute(entry, { live: true });
    if (ok) this.#analysisLog?.record(entry);
  }

  /**
   * Execute one analysis (live or replayed): emit lifecycle events, open the
   * host-owned output section, bind R inputs, and invoke the plugin function.
   * Returns true on success (so the caller can decide whether to log it). Shared by
   * {@link PluginActions#run} and {@link PluginActions#replay} so a replayed analysis
   * is framed identically to a live one.
   *
   * `live` marks the three callers that go on to `record()` this entry, and gates the one
   * thing that must not happen on a replay: writing the read ledger back onto `e`. A replay
   * is handed the STORED entry object, so a mutation there edits saved provenance in place
   * — and a replay runs against whatever is active NOW, which need not be what the run read
   * when it was real. That is the history-that-lies failure, written by the very mechanism
   * meant to prevent it.
   *
   * @param {import('./analysis-log.js').AnalysisEntry} e
   * @param {{live?: boolean}} [opts]
   * @returns {Promise<boolean>}
   */
  async #execute(e, { live = false } = {}) {
    // Stable identity for this run + the output it is about to append. Minted here (a
    // live run has none yet; a replay carries its stored runId), so record() and the
    // output blocks share ONE id — output is then removed by identity, not position.
    if (!e.runId) e.runId = newOpId();
    const outMark = this.#results.getModel ? this.#results.getModel().length : 0;
    this.#bus.emit(CoreEvents.ANALYSIS_STARTED, { plugin: e.pluginId, title: e.label });
    this.#results.beginAnalysis(stripEllipsis(e.label), `${e.pluginName} · ${e.origin}`);
    // Watchdog: if a run goes quiet for a long time it may be a legitimately slow
    // analysis (resampling/MCMC/first-run installs) OR a stuck R job. Either way,
    // don't leave the user staring at a silent spinner — post a non-destructive
    // notice so they know it's still going and what to do if it's wedged.
    const watchdog = setTimeout(() => {
      this.#results.appendText(
        '_Still working… resampling, MCMC, and first-run package installs can take a while. ' +
          'If it seems stuck, reloading the page is safe — your saved project is kept._',
      );
    }, 45000);
    let ok = false;
    // Collect the R this run evaluates, so the result carries the code that produced it
    // (#r-capture). Opened around the whole invocation because a plugin may evaluate more
    // than once — a package check, then the model.
    //
    // Only a LIVE run persists what this collects: `run()` reads it off the entry just
    // before `record()`. A replay deliberately does not write it back, because replays
    // happen when a project is opened, and appending to the log on open is the clobber
    // this project has already been bitten by (see workspace-state-persistence). The cost
    // is that projects saved before this existed never gain a source, and the R export
    // falls back to the idiomatic line alone for them — which is what it did anyway.
    const capture = collectR();
    try {
      if (e.host) {
        // A host action (e.g. "Run R script", #137) — no plugin/sandbox; the runner
        // appends its output into the section opened above.
        const runner = this.#hostRunners.get(e.host);
        if (!runner) throw new Error(`no host runner registered for "${e.host}"`);
        await runner(e.inputs || {});
      } else {
        this.#loader.setActiveInputs(e.pluginId, toInjectInputs(e.specs || [], e.inputs), {
          keepMissing: !!e.keepMissing,
        });
        // Opened immediately before the invoke and drained unconditionally below, so the
        // window is exactly this run (#211). A workspace plugin reads data outside any run —
        // that traffic belongs to no analysis and must not land on whichever one follows it.
        // Optional call, like `assignRun` below: provenance must never be the thing that
        // takes a run down. A loader without the ledger degrades to the inputs-derived
        // answer this augments, which is what every run had before #211.
        this.#loader.beginReads?.(e.pluginId);
        await this.#loader.invoke(e.pluginId, e.run, [e.inputs]);
      }
      ok = true;
    } catch (err) {
      this.#results.appendError(`${e.label}: ${err.message}`);
      console.error(`[${e.host ? 'host' : 'plugin'} ${e.pluginId}]`, err);
    } finally {
      capture.dispose();
      clearTimeout(watchdog);
      if (!e.host) this.#loader.clearActiveInputs(e.pluginId);
      this.#results.endAnalysis();
      this.#bus.emit(CoreEvents.ANALYSIS_FINISHED, { plugin: e.pluginId });
    }
    // The R that produced this result, for the log entry and the R export. Set on the
    // entry (not returned) because every caller of #execute already holds `e`, and only
    // the two that record it will persist it.
    if (ok) {
      const got = capture.take();
      if (got) {
        e.rSource = got.runs;
        if (got.dropped) e.rSourceDropped = got.dropped;
      }
    }
    // Drained unconditionally — a failed or replayed run would otherwise leave the ledger
    // open, and the next run would inherit its reads.
    const read = e.host ? [] : (this.#loader.takeReads?.(e.pluginId) ?? []);
    if (ok && live) this.#recordReads(e, read);
    // A run that reached across datasets says so, in the output (#179).
    //
    // The host will not decide whether those variables are related — that is the plugin's
    // business, and joining or padding them to a common length would silently change an N. What
    // the host CAN do, and is the only party able to, is disclose: how many rows each dataset
    // brought, and that nothing was matched up. Without this the reader of a saved analysis has
    // no way to tell that its inputs came from two places.
    if (ok) this.#discloseSpan(e);
    // Tag the output this run produced with its runId (only on success — a failed run
    // isn't recorded, so its error block has no analysis to be removed with).
    if (ok) this.#results.assignRun?.(outMark, e.runId);
    return ok;
  }

  /**
   * Fold the datasets this run ACTUALLY read into its provenance (#211).
   *
   * A union, never a replacement. `#parentDatasets` below answers from the declared inputs
   * before the run — the only answer available at that point, and the right one for every
   * run that reads what it declared. This adds what the run turned out to touch. Each covers
   * a case the other cannot: a declared input the plugin never read still belongs (the user
   * chose it, and the entry replays with it), while an imperative read of an undeclared
   * dataset is invisible to the declaration.
   *
   * Still absent for the ordinary single-dataset run, so the saved shape of the thousands of
   * entries where `datasetId` already says everything does not change.
   *
   * @param {import('./analysis-log.js').AnalysisEntry} e
   * @param {string[]} read - dataset ids from the broker's ledger
   */
  #recordReads(e, read) {
    const ids = new Set();
    if (e.datasetId != null) ids.add(String(e.datasetId));
    for (const id of e.datasetIds ?? []) if (id != null) ids.add(String(id));
    for (const id of read) if (id != null) ids.add(String(id));
    if (ids.size > 1) e.datasetIds = [...ids];
  }

  /**
   * The ids of every dataset a run READ (#179), as `{datasetIds}` — or nothing at all for the
   * ordinary single-dataset run, where `datasetId` already says everything and an extra field
   * would only bloat every saved project.
   *
   * Ids, not names, because this outlives a rename: it is what `clearFor` matches when a
   * dataset is destructively re-imported, and a renamed dataset is still the same data.
   */
  #parentDatasets(inputs, specs) {
    const named = datasetsNamed(inputs || {}, specs || []);
    if (named.length < 2) return {};
    const list = this.#dataStore?.list?.() ?? [];
    // The shared name→id rule, not a second copy of it: the broker's ledger resolves the
    // same names through the same function, and two matching rules is how a read and the
    // record of that read come to disagree. See `datasetIdForName`.
    const idOf = (name) => (name == null
      ? this.#dataStore?.activeId ?? null
      : datasetIdForName(list, name));
    const ids = [...new Set(named.map(idOf).filter((x) => x != null).map(String))];
    return ids.length > 1 ? { datasetIds: ids } : {};
  }

  /**
   * The cross-dataset note's text, from an entry's CURRENT inputs — or null when the run reads
   * only one dataset and there is nothing to disclose.
   */
  #spanNote(e) {
    const named = datasetsNamed(e.inputs || {}, e.specs || []);
    if (named.length < 2) return null;
    const list = this.#dataStore?.list?.() ?? [];
    const rows = new Map(list.map((d) => [String(d.name), d.rowCount]));
    const own = list.find((d) => d.active)?.name ?? 'this dataset';
    const parts = named.map((ds) => {
      const label = ds ?? own;
      const n = rows.get(String(label));
      return Number.isFinite(n) ? `${label} (${n.toLocaleString()} rows)` : String(label);
    });
    return `_Variables from ${named.length} datasets: ${parts.join(', ')}. `
      + 'Rows are not matched across datasets — each variable keeps its own cases._';
  }

  /** The tag tying a run's disclosure note to the run, so it can be refreshed in place. */
  static #spanTag(runId) {
    return `span:${runId}`;
  }

  /** @see the disclosure note in {@link PluginActions##execute}. */
  #discloseSpan(e) {
    const text = this.#spanNote(e);
    if (!text) return;
    this.#results.appendText(text, { tag: PluginActions.#spanTag(e.runId) });
  }

  /**
   * Re-state every cross-dataset note from the inputs as they stand now (#179).
   *
   * **Why output gets rewritten here, when output is otherwise immutable.** This note is not a
   * finding — it is the host saying which datasets a run read, and it says so by NAME. A rename
   * makes that sentence wrong, and the owner spotted the worse case: rename Wave 2 → Wave 1 and
   * Wave 3 → Wave 2, and a note still reading "Wave 2" now names a dataset that exists and is
   * not the one the analysis used. A dangling reference is a puzzle; a confidently wrong one is
   * a false record.
   *
   * So the rule stands unchanged — a plugin's output is the artefact of its run and keeps what
   * it said — and what is refreshed is text the HOST wrote, from facts the host still holds.
   * Idempotent, and cheap enough to run over every analysis, because a rename is rare.
   *
   * @returns {number} notes restated
   */
  refreshSpanNotes() {
    let n = 0;
    for (const e of this.#analysisLog?.entries() ?? []) {
      const text = this.#spanNote(e);
      if (!text) continue;
      if (this.#results.updateTextByTag?.(PluginActions.#spanTag(e.runId), text)) n += 1;
    }
    return n;
  }

  /**
   * One of a plugin's own collections as picker rows, for the `item` input kind (#214).
   *
   * Reuse rather than new machinery, which is the whole point of this kind: `itemsRead`
   * already returns a plugin's records scoped to its own owner token, `labelField` already
   * lets the host name a record without learning its schema (it is what the sidebar
   * inventory renders), and `level` already proves the enumerate-at-gather-time pattern.
   * This is the wiring between the three.
   *
   * **The recorded value is the record's NAME, not its id.** Every other input kind here
   * records something human-meaningful — `variables` records column names, `level` records
   * a category value — and a saved script reading
   * `{"rubric": "#6/8 hybrid midfielder"}` is something a coach can read and edit, where an
   * opaque `rub_m4k2x` is not. The cost is the same one variable names already carry: a
   * renamed record no longer matches a saved run. That is an accepted property of this
   * input system rather than something new here.
   *
   * Two names that collide resolve to whichever the plugin's own lookup prefers. The host
   * does not arbitrate, because what a name means belongs to the plugin — the same reason
   * it never learns the schema.
   *
   * @returns {Array<{value: string, label: string}>}
   */
  #itemRows(manifest, collection) {
    if (!this.#items || !collection) return [];
    const decl = declaredCollections([manifest], () => manifest?.id)
      .find((d) => d.id === String(collection));
    return itemRowsFrom(this.#items(manifest?.id, collection), decl?.labelField);
  }

  /** Register a host-action runner (see {@link PluginActions#runHost}). */
  registerHost(key, fn) {
    this.#hostRunners.set(key, fn);
  }

  /**
   * Run a host action (a non-plugin analysis) and record it for replay — the
   * host-side analog of {@link PluginActions#run}. Framed + logged identically, so it
   * shows in History, persists in the project, and re-runs on replay/undo.
   * @param {{host:string, label:string, inputs?:object, pluginName?:string, origin?:string}} a
   * @returns {Promise<boolean>}
   */
  async runHost({ host, label, inputs = {}, pluginName = 'R script', origin = 'built-in' }) {
    const entry = {
      host,
      pluginId: `host:${host}`,
      pluginName,
      origin,
      label,
      run: '',
      specs: [],
      inputs,
      at: this.#dataStore?.getTransforms?.().length ?? 0,
      // Which dataset this ran against, so a destructive re-import of THAT dataset
      // clears only its own analyses (#149 A1) instead of every analysis in the project.
      datasetId: this.#dataStore?.activeId ?? null,
      // Every dataset this run READ, not just the one it belongs to (#179) — so a
      // destructive re-import of any of them invalidates it. Absent for the ordinary
      // single-dataset run, where `datasetId` already says everything.
      ...this.#parentDatasets(inputs, []),
      outputMark: this.#results.getModel ? this.#results.getModel().length : 0,
    };
    const ok = await this.#execute(entry, { live: true });
    if (ok) this.#analysisLog?.record(entry);
    // The runId, not just success: a host action that PRODUCES data needs to stamp the
    // data with the run that made it (#160), and `#execute` is where the id is minted.
    return ok ? { ok, runId: entry.runId } : { ok, runId: null };
  }

  /**
   * Cross-plugin invocation (#147): run another plugin's analysis function.
   * The caller supplies `target` as `"pluginId.fnName"` and optional pre-filled
   * `inputs`. Any declared inputs NOT supplied are gathered via host dialogs;
   * fully pre-filled inputs skip the picker entirely. The analysis runs on
   * whatever dataset is currently active — the caller should create/activate a
   * filtered dataset beforehand if needed (via `app.data.create`).
   *
   * @param {string} target - `"pluginId.fnName"` identifying the analysis.
   * @param {{inputs?: object}} [opts]
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async runAnalysis(target, opts = {}) {
    const dot = target.indexOf('.');
    if (dot < 1) return { ok: false, error: `invalid target "${target}" — use "pluginId.fnName"` };
    const pluginId = target.slice(0, dot);
    const run = target.slice(dot + 1);
    const t = this.#runnable.get(`${pluginId}::${run}`);
    if (!t) return { ok: false, error: `no active analysis "${target}"` };

    const specs = Array.isArray(t.item.inputs) ? t.item.inputs : [];
    const supplied = opts.inputs || {};
    const missing = specs.filter((s) => !(s.name in supplied) && !s.optional);

    let gathered;
    if (missing.length) {
      gathered = await gatherInputs(this.#ui, specs, t.item, this.#dataStore, this.#howtoFor(t.manifest, t.item),
        (c) => this.#itemRows(t.manifest, c));
      if (gathered === null) return { ok: false, error: 'cancelled' };
      Object.assign(gathered, supplied);
    } else {
      gathered = { ...supplied };
      for (const s of specs) {
        if (!(s.name in gathered) && s.optional) gathered[s.name] = s.default ?? null;
      }
    }

    const entry = {
      pluginId,
      pluginName: t.manifest.name,
      origin: t.origin,
      label: t.item.label,
      run,
      specs,
      keepMissing: !!t.item.keepMissing,
      inputs: gathered,
      at: this.#dataStore?.getTransforms?.().length ?? 0,
      // Which dataset this ran against, so a destructive re-import of THAT dataset
      // clears only its own analyses (#149 A1) instead of every analysis in the project.
      datasetId: this.#dataStore?.activeId ?? null,
      // Every dataset this run READ, not just the one it belongs to (#179) — so a
      // destructive re-import of any of them invalidates it. Absent for the ordinary
      // single-dataset run, where `datasetId` already says everything.
      ...this.#parentDatasets(gathered, specs),
      outputMark: this.#results.getModel ? this.#results.getModel().length : 0,
    };
    const ok = await this.#execute(entry, { live: true });
    if (ok) this.#analysisLog?.record(entry);
    return { ok };
  }

  /**
   * Re-execute one recorded analysis entry (does NOT re-record it — replay must be
   * idempotent). Used by {@link PluginActions#replayAnalyses} and the script editor.
   * @param {import('./analysis-log.js').AnalysisEntry} entry
   */
  async replay(entry) {
    return this.#execute(entry);
  }

  /**
   * Replay every logged analysis in order, against the CURRENT dataset, reproducing
   * the Output pane. Optionally clears Output first. The plugin functions run via
   * the same path as a live run, so output framing/attribution match.
   * @param {{clear?: boolean}} [opts]
   */
  async replayAnalyses({ clear = false } = {}) {
    if (!this.#analysisLog) return;
    if (clear) this.#results.clear?.();
    for (const entry of this.#analysisLog.entries()) {
      // eslint-disable-next-line no-await-in-loop -- analyses must run in order
      await this.#execute(entry);
    }
  }

  /**
   * Move one analysis to a new data position and **recompute it there** (#190).
   *
   * `at` is which data the result describes, so changing it without re-running would file the
   * old numbers under the new position — the history-that-lies failure the position-faithful
   * replay exists to prevent. This is the single-analysis version of what a Syntax Run does to
   * the whole script: rebuild the data to that prefix, execute just this one, put the data
   * back, and then reorder the OUTPUT so it reads in the same order History does (the moved
   * run's fresh output would otherwise sit at the bottom).
   *
   * Only this analysis re-runs. Nothing else moved, so nothing else needs recomputing.
   *
   * @param {string} runId @param {number} at  the new transform count to run it after
   * @returns {Promise<boolean>} whether it moved
   */
  async repositionAnalysis(runId, at, { prefix = null } = {}) {
    if (!this.#analysisLog || !this.#dataStore) return false;
    // Its OWN dataset, not whatever is active (#179). `at` counts the transforms of the dataset
    // the analysis ran against, so measuring it against a different dataset's transform list
    // would clamp it to the wrong length and rebuild the wrong data underneath it.
    const existing = this.#analysisLog.entries().find((e) => e.runId === runId);
    const restoreTo = this.#dataStore.activeId ?? null;
    if (existing?.datasetId != null) this.#activate(existing.datasetId);
    const all = this.#dataStore.getHistory?.().applied ?? [];
    const target = Math.max(0, Math.min(Math.floor(Number(at) || 0), transformCount(all)));
    // `reposition` is a no-op when the position has not changed, which is right for a
    // move and wrong for a RE-RUN: without a fresh op the log still reads the result as
    // older than whatever made it stale, so the mark would never clear.
    const moved = (existing && existing.at === target)
      ? this.#analysisLog.touch(runId)
      : this.#analysisLog.reposition(runId, target);
    if (!moved) { this.#activate(restoreTo); return false; }

    const entry = this.#analysisLog.entries().find((e) => e.runId === runId);
    if (!entry) { this.#activate(restoreTo); return false; }
    // Drop the stale output first: if the re-run fails, an empty slot is honest, whereas the
    // old block left in place would claim a result for a position it never ran at.
    this.#results.removeRun?.(runId);
    try {
      // A caller holding the timeline rows passes the exact prefix; `at` alone cannot say
      // where an analysis sits among sources that follow a transform.
      await this.#dataStore.materialize(prefix ?? prefixForAt(all, target));
      await this.#execute(entry);
    } finally {
      // Always put the dataset back, even if the analysis threw: leaving the grid rewound to a
      // prefix because a plugin failed would be a much worse outcome than a missing table.
      await this.#dataStore.materialize();
      this.#activate(restoreTo); // and the user's dataset tab back where they left it
    }
    this.#results.reorderRuns?.(runOrderFromLog(this.#analysisLog.entries()));
    return true;
  }

  /**
   * Split a parsed script into per-dataset sections (#179).
   *
   * Everything before the first `dataset` statement belongs to whatever is active — which is
   * what makes a script written before the statement existed mean exactly what it meant, and
   * what keeps a single-dataset project's Run byte-for-byte the same operation.
   *
   * Names are resolved here, up front and all at once, so an unknown dataset aborts the Run
   * before a single transform is applied or a single output block cleared. A script naming a
   * dataset this project does not have is a typo or a script from another project; either way
   * the honest answer is to refuse, not to silently run it against whatever is in front of us.
   *
   * @param {Array<object>} steps from {@link parse}
   * @returns {Array<{id: number|string|null, name: string|null, steps: Array<object>}>}
   */
  #sectionize(steps) {
    const known = (this.#dataStore?.list?.() ?? []);
    const resolve = (name) => {
      const want = String(name).trim();
      const hit = known.find((d) => String(d.name).trim() === want)
        ?? known.find((d) => String(d.name).trim().toLowerCase() === want.toLowerCase());
      if (!hit) {
        throw new Error(
          `dataset "${want}" is not open in this project`
          + (known.length ? ` — it has ${known.map((d) => `"${d.name}"`).join(', ')}.` : '.'),
        );
      }
      return hit;
    };

    // One section per dataset, in first-mention order. Re-entering a dataset CONTINUES its
    // section rather than starting a second one, so its transform count stays the count of its
    // own transforms however the script is laid out.
    const byId = new Map();
    const order = [];
    const sectionFor = (id, name) => {
      const key = String(id);
      if (!byId.has(key)) {
        const made = { id, name, steps: [] };
        byId.set(key, made);
        order.push(made);
      }
      const sec = byId.get(key);
      if (name != null) sec.name = name;
      return sec;
    };

    let current = sectionFor(this.#dataStore?.activeId ?? null, null);
    for (const step of steps || []) {
      if (step.kind === 'dataset') {
        const d = resolve(step.name);
        current = sectionFor(d.id, d.name);
        continue;
      }
      current.steps.push(step);
    }
    // Drop the implicit leading section when the script opened with a `dataset` statement and
    // put nothing in it. An empty script still gets one, so "Run an empty script" keeps
    // meaning "clear this dataset's transforms".
    const used = order.filter((sec) => sec.steps.length || sec.name != null);
    return used.length ? used : order.slice(0, 1);
  }

  /**
   * Run a parsed script (#134), **position-faithfully and per dataset** (#179): each analysis
   * is executed against the dataset it belongs to, as of its place within that dataset's
   * section — so the output matches the order shown (an analysis above a `keep if` reflects the
   * pre-filter data), and a two-dataset project no longer re-runs one dataset's analyses
   * against the other's data.
   *
   * Atomic in the way that matters: every section's transform set is validated (applied) before
   * any output is cleared, so a bad data step anywhere aborts the whole Run with the previous
   * output still on screen.
   *
   * @param {Array<{kind:'transform',op:object}|{kind:'analysis',ref:object}|{kind:'dataset',name:string}>} steps
   * @returns {Promise<{unknown:number}>} count of analysis lines whose plugin wasn't active.
   */
  async replayScript(steps) {
    const sections = this.#sectionize(steps); // throws on an unknown dataset, before any change
    const restoreTo = this.#dataStore?.activeId ?? null;
    const plan = sections.map((s) => ({
      ...s,
      transforms: s.steps.filter((x) => x.kind === 'transform').map((x) => x.op),
    }));

    // Validate + apply every section's full transform set FIRST — throws (having changed data
    // but no output) if a data step is invalid, before the output pane is cleared.
    for (const sec of plan) {
      this.#activate(sec.id);
      // eslint-disable-next-line no-await-in-loop -- one dataset at a time, by construction
      await this.#dataStore.replaceTransforms(sec.transforms);
    }

    this.#results.clear?.();
    const entries = [];
    let unknown = 0;
    for (const sec of plan) {
      this.#activate(sec.id);
      const acc = [];
      let appliedLen = sec.transforms.length; // data currently reflects all of this section
      for (const step of sec.steps) {
        if (step.kind === 'transform') { acc.push(step.op); continue; }
        const entry = this.analysisEntryFor(step.ref);
        if (!entry) { unknown += 1; continue; }
        // The count of THIS dataset's transforms, which is what `at` has always meant.
        entry.at = acc.length;
        // And WHICH dataset that count is of. `analysisEntryFor` rebuilds an entry from a script
        // line, which names a plugin and its inputs and nothing about data — and `#execute` does
        // not stamp provenance either (only the live `run`/`runVerb`/`runHost` paths do). So
        // before this, every Syntax Run silently dropped `datasetId` from every analysis it
        // replayed: harmless in a one-dataset project, and in a two-dataset one it un-attributed
        // the whole log, which is what `clearFor` and the script sections both read.
        entry.datasetId = sec.id ?? this.#dataStore?.activeId ?? null;
        if (appliedLen !== acc.length) {
          // eslint-disable-next-line no-await-in-loop -- rebuild to this analysis's data state
          await this.#dataStore.replaceTransforms(acc.slice());
          appliedLen = acc.length;
        }
        // eslint-disable-next-line no-await-in-loop -- analyses run in script order
        // `live`: these entries REPLACE the log at the end of this method, so they are
        // records of runs that just happened rather than replays of runs that already
        // carry provenance — the one replay-shaped path where writing the ledger is right.
        await this.#execute(entry, { live: true });
        entries.push(entry);
      }
      // Leave this dataset at its final state before moving to the next.
      if (appliedLen !== sec.transforms.length) {
        // eslint-disable-next-line no-await-in-loop -- per section
        await this.#dataStore.replaceTransforms(sec.transforms);
      }
    }
    this.#activate(restoreTo); // the user's dataset tab is theirs, not the script's

    // R-script (host) steps aren't part of the native syntax text, so they're not in
    // `steps` — preserve them across a Syntax Run: re-run at the end and keep them in
    // the log (else a Run would silently drop them).
    const hostEntries = (this.#analysisLog?.entries() || []).filter((e) => e.host);
    for (const h of hostEntries) {
      // eslint-disable-next-line no-await-in-loop -- run in order after the native replay
      await this.#execute(h);
      entries.push(h);
    }
    // Make the log hold exactly the analyses this script ran, log-natively: retire the
    // previous set (a removeAnalysis op each — see AnalysisLog#clear on why this is not a
    // physical drop) and append the replayed ones in script order.
    //
    // This used to be `load(entries)`, which was a contract bug from the #148 migration:
    // `load` is the PROJECT-RESTORE path and takes raw envelope ops, so it dereferences
    // `op.hlc` — and a folded entry has none. Any script containing a single `run` line
    // therefore threw "Cannot read properties of undefined (reading 'wall')" from the
    // HLC, at the very last statement here, AFTER every analysis had already executed and
    // rendered. That is why it read as an error with correct output behind it.
    if (this.#analysisLog) {
      this.#analysisLog.clear();
      for (const entry of entries) this.#analysisLog.restore(entry);
    }
    return { unknown };
  }

  /** Switch the active dataset, tolerating a manager that has none (tests, no project). */
  #activate(id) {
    if (id == null) return;
    this.#dataStore?.setActive?.(id);
  }
}


/**
 * The runIds in the order the timeline shows them: by data position, and within one position
 * by the order they were run. The same ordering `serialize()` and the History list use, so
 * Output, History and the script text cannot disagree about sequence.
 *
 * NOT `timeline.analysisOrder`, which this was named until the two were told apart.
 * That one takes timeline ROWS and keeps only the live ones; this takes LOG ENTRIES and
 * keeps every one, because a withdrawn run has no blocks in the model so naming it is
 * free. Same name, different input, opposite answer on liveness — `data-views` already
 * carried a comment spelling out which of the two it meant at one call site.
 */
function runOrderFromLog(entries) {
  return [...(entries || [])]
    .map((e, i) => ({ e, i }))
    .sort((a, b) => {
      const at = (Number.isFinite(a.e.at) ? a.e.at : Infinity) - (Number.isFinite(b.e.at) ? b.e.at : Infinity);
      return at || a.i - b.i;
    })
    .map(({ e }) => e.runId)
    .filter(Boolean);
}

/**
 * Item records → picker rows. The pure half of the `item` input kind (#214).
 *
 * Exported because this is where the decisions are, and a pure function is testable
 * without standing up a PluginActions and its ten collaborators — the alternative was a
 * test-only accessor on the class, which is a seam that exists for nobody's benefit.
 *
 * @param {Array<{id: string, fields: object}>} records - as `itemsRead` returns them
 * @param {?string} labelField - the collection's declared display field
 * @returns {Array<{value: string, label: string}>}
 */
export function itemRowsFrom(records, labelField) {
  return (records || []).map((rec) => {
    const name = labelField ? rec?.fields?.[labelField] : null;
    const label = typeof name === 'string' && name.trim() ? name.trim() : null;
    // No usable label → fall back to the id so the record stays selectable. Ugly in a
    // script and deliberately so: it is visible evidence the collection should declare a
    // `labelField`, rather than a silent gap in the list.
    return label ? { value: label, label } : { value: String(rec.id), label: `(unnamed · ${rec.id})` };
  }).sort((a, b) => a.label.localeCompare(b.label));
}

// --- input gathering ---------------------------------------------------------

/**
 * Gather an action's declared inputs with host dialogs, in order. Returns a map
 * of input name → value (single-variable → name string, multi → string[],
 * number → Number, choice/text → string), or `null` if a *required* input was
 * cancelled. A cancelled `optional` input yields a null/empty value and continues.
 *
 * @param {object} ui - UiService#api
 * @param {Array<object>} specs
 * @param {object} item - The menu item (for composing dialog titles).
 * @param {object} [data] - Read-only data accessor (DatasetManager/DataStore api),
 *   used by dynamic input kinds (e.g. `level`) that enumerate a chosen variable's
 *   categories at gather time so the pick is recorded and replays non-interactively.
 */
/**
 * @param {object} ui @param {object[]} specs @param {object} item @param {object} data
 * @param {string|null} [howto] a topic id, put on every dialog this gathers through so the
 *   ⓘ is there at the moment the question is asked rather than three menus away (#192).
 * @param {?(collection: string) => Array<{value: string, label: string}>} [itemRows] the
 *   calling plugin's own records as picker rows, for the `item` kind (#214). Bound to that
 *   plugin by the caller, so this function never sees an owner token and a plugin can only
 *   ever list its own collections.
 */
async function gatherInputs(ui, specs, item, data, howto = null, itemRows = null) {
  const out = {};
  const takenUnique = []; // variables chosen by earlier `unique` inputs → excluded later

  for (const spec of specs) {
    const title = composeTitle(item.label, spec.label);
    const kind = spec.kind || 'variables';
    const hint = hintFor(spec); // explicit manifest hint, else a sensible default

    if (kind === 'variables') {
      // The dataset's frequency weight pre-fills the weight picker — SPSS's WEIGHT BY,
      // which you set once rather than hunting for in a 900-variable list every run
      // (owner, 2026-10-09). Two properties make this safe rather than spooky:
      //
      //  1. It PRE-TICKS; it does not decide. The picker still opens, the weight is
      //     visible in it, and unticking is one click — so a run without the weight
      //     stays as easy as it was.
      //  2. What the reader confirmed is what gets recorded. `gathered` is the object
      //     written into the log (see #run), so an analysis records the weight it
      //     actually used. Changing the dataset's weight later cannot reach back and
      //     alter what an old result claims.
      //
      // `role: 'weight'` is the explicit marker; `name === 'weight'` is the convention
      // every built-in already follows, honoured so none of them had to be edited and
      // so third-party plugins written the same way get it too.
      const wantsWeight = spec.role === 'weight' || spec.name === 'weight';
      const dsWeight = wantsWeight && !spec.multiple ? (data?.active?.weightVar ?? null) : null;
      const res = await ui.selectVariables({ howto,
        title,
        hint,
        multiple: !!spec.multiple,
        types: spec.types,
        optional: !!spec.optional,
        preselect: dsWeight ? [dsWeight] : undefined,
        exclude: spec.unique ? takenUnique.slice() : undefined,
      });
      if (res === null) {
        if (spec.optional) {
          out[spec.name] = spec.multiple ? [] : null;
          continue;
        }
        return null;
      }
      out[spec.name] = spec.multiple ? res : res[0] ?? null;
      if (spec.unique) takenUnique.push(...(spec.multiple ? res : res.slice(0, 1)));
    } else if (kind === 'number' || kind === 'text') {
      const r = await ui.showForm({ howto,
        title,
        fields: [
          {
            name: spec.name,
            label: spec.label || spec.name,
            type: kind === 'number' ? 'number' : 'text',
            value: spec.default != null ? String(spec.default) : '',
            hint,
            // Numbers accept any decimal by default; a plugin may pin step/min/max.
            step: spec.step,
            min: spec.min,
            max: spec.max,
          },
        ],
      });
      if (r === null) {
        if (spec.optional) {
          out[spec.name] = spec.default ?? null;
          continue;
        }
        return null;
      }
      out[spec.name] = kind === 'number' ? Number(r[spec.name]) : r[spec.name];
    } else if (kind === 'choice') {
      const items = (spec.options || []).map((o) =>
        typeof o === 'object' ? { value: String(o.value), label: o.label } : { value: String(o) },
      );
      // `multiple` turns a choice into a tick-list — the shape SPSS's
      // "Statistics…" sub-dialogs have, where several options are ticked at once
      // (#174d). A multi choice hands the plugin an array; a single one a string.
      const many = !!spec.multiple;
      const seed = spec.default == null ? [] : [].concat(spec.default).map(String);
      const r = await ui.selectFromList({ howto, title, hint, items, multiple: many, selected: seed });
      if (r === null) {
        if (spec.optional) {
          out[spec.name] = many ? seed : spec.default ?? null;
          continue;
        }
        return null;
      }
      out[spec.name] = many ? r : r[0] ?? null;
    } else if (kind === 'level') {
      // One (or, with `multiple`, several) categories of a variable chosen by an EARLIER
      // `variables` input (spec.of). Enumerated at gather time so the pick is captured in
      // the recorded inputs and replays without re-prompting (a mid-run app.ui prompt
      // couldn't be recorded). `spec.exclude` drops a category a sibling input already
      // took (e.g. Group 2 must differ from Group 1).
      const many = !!spec.multiple;
      const emptyVal = () => (many ? [] : null);
      const srcName = out[spec.of];
      const varName = Array.isArray(srcName) ? srcName[0] : srcName;
      if (!varName || !data) {
        out[spec.name] = emptyVal();
        if (!spec.optional) return null;
        continue;
      }
      let cats = await variableCategories(data, varName);
      if (spec.exclude) {
        const taken = new Set([].concat(out[spec.exclude] ?? []).map(String));
        cats = cats.filter((c) => !taken.has(c.value));
      }
      if (!cats.length) {
        out[spec.name] = emptyVal();
        if (!spec.optional) return null;
        continue;
      }
      // Which category to pre-tick when the plugin names no explicit default.
      //
      // `preferLast` exists because almost every binary recode in the codebase spells
      // the same convention — `as.integer(v == u[2])`, the HIGHER of the two observed
      // values is the event/exposed/positive case. A picker that silently seeded the
      // LOWER one would quietly invert those analyses the first time someone accepted
      // the default, which is the failure #186 was (see #187). There is no
      // coding-independent right answer — 0/1 data wants the higher, 1=Yes/2=No data
      // wants the lower — which is exactly why the user gets to choose; this only
      // decides which choice is already ticked when the dialog opens.
      const fallback = spec.preferLast ? cats[cats.length - 1].value : cats[0].value;
      const seed = spec.default != null ? [].concat(spec.default).map(String) : many ? [] : [fallback];
      const r = await ui.selectFromList({ howto, title, hint, items: cats, multiple: many, selected: seed });
      if (r === null) {
        if (spec.optional) {
          out[spec.name] = spec.default != null ? (many ? [].concat(spec.default).map(String) : String(spec.default)) : emptyVal();
          continue;
        }
        return null;
      }
      out[spec.name] = many ? r : r[0] ?? null;
    } else if (kind === 'item') {
      // One of the plugin's OWN records — a role profile, a codebook, a boundary set
      // (#214). The generic form of what `level` does for a variable's categories:
      // enumerated at gather time so the pick lands in the recorded inputs and replays
      // without re-prompting, which a mid-run `app.ui` prompt could never do.
      //
      // Before this, a plugin wanting "pick one of mine" had only `choice`, whose options
      // are a literal array in the manifest — parsed once at load, so it cannot name a
      // record the user created five minutes ago. `builtin-performance` shipped a
      // free-text box for exactly that reason.
      const many = !!spec.multiple;
      const emptyVal = () => (many ? [] : null);
      const rows = itemRows ? itemRows(spec.collection) : [];
      if (!rows.length) {
        // Nothing to choose from is not a cancellation — the plugin's own run reports the
        // empty case far better than a dialog can, because it knows what the records ARE
        // ("define a role profile in the Performance tab first").
        out[spec.name] = emptyVal();
        continue;
      }
      const seed = spec.default != null
        ? [].concat(spec.default).map(String)
        : (many ? [] : [rows[0].value]);
      const r = await ui.selectFromList({ howto, title, hint, items: rows, multiple: many, selected: seed });
      if (r === null) {
        if (spec.optional) { out[spec.name] = emptyVal(); continue; }
        return null;
      }
      out[spec.name] = many ? r : r[0] ?? null;
    } else if (kind === 'file') {
      // A supplementary file the analysis needs (boundary map, dictionary, weights
      // matrix…) — distinct from the importer flow, which produces a dataset. The
      // plugin receives { name, bytes } and does what it likes (e.g. writes the
      // bytes to WebR's FS and reads them in R).
      const file = await pickFile({ accept: spec.extensions });
      if (!file) {
        if (spec.optional) {
          out[spec.name] = null;
          continue;
        }
        return null;
      }
      out[spec.name] = { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
    } else {
      out[spec.name] = null;
    }
  }
  return out;
}

/** The sub-heading shown under a picker explaining the choice. Uses the input's
 * explicit `hint` when the plugin author provided one; otherwise synthesises a
 * sensible default from the input's kind/types so *no* picker is ever a bare
 * "pick variable". Plugins should still add a `hint` to say *why* a variable is
 * needed for that specific analysis. */
function hintFor(spec) {
  if (spec && typeof spec.hint === 'string' && spec.hint.trim()) return spec.hint;
  const kind = spec?.kind || 'variables';
  if (kind === 'number') return 'Enter a number for this setting.';
  if (kind === 'text') return 'Enter a value for this setting.';
  if (kind === 'choice') {
    return spec?.multiple ? 'Tick every option you want.' : 'Choose one of the options.';
  }
  if (kind === 'item') {
    return spec?.multiple ? 'Tick every one you want.' : 'Choose one.';
  }
  if (kind === 'file') return 'Choose a file to use for this analysis.';
  const types = Array.isArray(spec?.types) ? spec.types : [];
  const numeric = types.length === 1 && types[0] === 'numeric';
  const categorical = types.length > 0 && types.every((t) => t === 'factor' || t === 'string');
  const adj = numeric ? 'numeric ' : categorical ? 'categorical ' : '';
  let s = spec?.multiple
    ? `Choose one or more ${adj}variables to include.`
    : `Choose the ${adj}variable for this role.`;
  if (spec?.unique) s += ' Each variable can be used in only one role.';
  return s;
}

/** Build the R-binding descriptor (for {@link webr.run}'s `injectInputs`). */
function toInjectInputs(specs, gathered) {
  const inj = {};
  for (const spec of specs) {
    const v = gathered[spec.name];
    const kind = spec.kind || 'variables';
    if (kind === 'file') continue; // not an R binding — the plugin handles the bytes
    if (kind === 'variables') {
      const columns = v == null ? [] : Array.isArray(v) ? v : [v];
      inj[spec.name] = { kind: 'variables', columns, multiple: !!spec.multiple };
    } else if (kind === 'number') {
      inj[spec.name] = { kind: 'number', value: v };
    } else {
      inj[spec.name] = { kind: 'text', value: v == null ? null : String(v) };
    }
  }
  return inj;
}

/**
 * Distinct categories of `varName` as pickable items, in value order, each labelled
 * with its value label (if any) and observed count — so a `level` input shows the
 * user what SPSS calls the value labels rather than bare codes. Returns
 * `[{ value:string, label:string }]` (empty if the variable is unreadable).
 */
async function variableCategories(data, varName) {
  // The variable may live in another dataset (#179). Read it from there: the store keys columns
  // by BARE name, so a qualified reference would come back empty and this would report "no
  // categories" — which, for a non-optional level input, aborts the dialog with no explanation.
  const { dataset, name } = parseVarRef(varName);
  const where = dataset ? { dataset } : {};
  let cols = {};
  try {
    cols = (await data.getColumns?.({ variables: [name], ...where })) || {};
  } catch {
    return [];
  }
  const col = cols[name];
  if (!col || !col.length) return [];
  const meta = (data.getVariableMeta?.(where) || []).find((m) => m.name === name);
  const vlabs = meta?.valueLabels || {};
  const counts = new Map(); // value(string) → count; skips nulls/NaN (missing)
  for (const raw of col) {
    if (raw == null || (typeof raw === 'number' && Number.isNaN(raw))) continue;
    const key = String(raw);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const numeric = [...counts.keys()].every((k) => k !== '' && Number.isFinite(Number(k)));
  const keys = [...counts.keys()].sort((a, b) => (numeric ? Number(a) - Number(b) : a.localeCompare(b)));
  return keys.map((k) => {
    const lab = vlabs[k] ?? vlabs[Number(k)];
    const shown = lab != null && lab !== '' ? `${lab}` : k;
    return { value: k, label: `${shown}  (n=${counts.get(k).toLocaleString()})` };
  });
}

/** Dialog title from the menu label (minus its trailing "…") and an input role. */
function composeTitle(label, role) {
  const base = stripEllipsis(label);
  return role ? `${base} — ${role}` : base;
}

