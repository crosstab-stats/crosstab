/**
 * @file plugin-manager.js
 * Manage the installed plugins — **host-owned** control of the plugin lifecycle
 * (it drives the loader and persists state; a sandboxed plugin has no handle on
 * the loader or its peers, so this can't itself be a plugin).
 *
 * Two kinds of plugin — a provenance label only, **not** a privilege level:
 *  - **Built-in** — the URLs shipped with the app (`urls`).
 *  - **User** — added at runtime, either from a **URL** (re-fetched each boot; the
 *    author must CORS-enable it) or from a **file** (the source is persisted in
 *    localStorage so it survives a restart).
 *
 * Every plugin is sandboxed and gated identically: the only network it has is a
 * host-mediated `app.web`, and the first request needs user consent (the sandbox
 * CSP blocks any other network). There is no built-in bypass — the manager
 * persists per-plugin web grants (keyed by manifest id) so an allowed plugin
 * isn't asked again; {@link grantWeb}/{@link revokeWeb}/{@link isWebAllowed} and
 * the loader's consent gate (app.js) drive that.
 *
 * Exposes **Edit ▸ Plugins…**: a searchable, category-grouped dialog to toggle,
 * add (URL / file), fork, and remove plugins, and to revoke a web grant.
 * Toggling/removing is live — unloading a plugin disposes its broker, which
 * removes its menu items immediately.
 */

import { pickFile } from './pick-file.js';
import { foldPluginOpinions, isPluginOp, pluginTarget } from './plugin-state.js';
import { PluginActions } from './plugin-actions.js';
import { deployConfig } from './deploy-config.js';
import { CoreEvents } from './event-bus.js';
import { packPlugin, unpackPlugin, looksLikeZip } from './plugin-package.js';
import { ownerToken } from './workspace-store.js';
import { escapeHtml } from './text.js';
import { downloadBlob } from './project-bundle.js';
import { el, identityText } from './plugin-stdlib.js';
import { defineSetting } from './settings.js';

const LS_DISABLED = 'crosstab.plugins.disabled';
const LS_CATALOG = 'crosstab.plugins.catalog';
const LS_CATALOG_V = 'crosstab.plugins.catalogVersion';
const LS_USER = 'crosstab.plugins.user';
/** OPFS filename for a user entry's SOURCE (distinct from a `.ctplugin` package's bytes). */
const sourceKey = (key) => `src:${key}`;
const LS_WEB = 'crosstab.plugins.web';

/**
 * The plugins this person has added themselves, as a **routed** setting.
 *
 * `core/settings.js` excluded all of `crosstab.plugins.*` as "install state, not a
 * preference — it is what the plugin manager *is*". That is right about the *enabled* set
 * (sixty-odd built-ins whose on/off state is install state, and which nobody wants
 * enumerated on a preferences screen) and wrong about this key, which is the same half-
 * right shape that hid `crosstab.identity`: the two were lumped together because they
 * share a prefix, not because they are the same kind of thing.
 *
 * What this key actually holds is a set of **sources the user chose**, and one of those
 * kinds is a URL — third-party code re-fetched from someone else's host and executed on
 * every single launch. A screen whose whole purpose is to answer "what have I configured
 * in this app?" cannot omit that and be doing its job; of everything in the registry it is
 * the entry most worth seeing at a glance.
 *
 * **Declared, but the plugin manager stays the only writer.** This is not the usual
 * accessor hand-off: {@link defineSetting}'s `set()` returns whether a value was
 * *accepted*, explicitly not whether it reached the disk, while {@link writeJSON} reports
 * an actual quota failure — a distinction this file paid for once, when a swallowed write
 * meant an authored plugin loaded, worked, and was gone on reload. So the registry
 * describes this key and the manager keeps writing it. Routed settings are never written
 * by the Settings screen anyway, and a routed row offers no Clear — which matters here,
 * because clearing the index would orphan every OPFS source and package it points at.
 */
const addedPluginsSetting = defineSetting({
  id: 'plugins.added',
  key: LS_USER,
  json: true,
  fallback: [],
  coerce: (v) => (Array.isArray(v)
    ? v.filter((e) => e && typeof e === 'object' && typeof e.key === 'string')
    : undefined),
  label: 'Plugins you added or created',
  group: 'Plugins',
  editedAt: 'the plugin manager (Edit ▸ Plugins…)',
  hint: 'A plugin added from a URL is re-fetched from that host and run every time the app '
    + 'starts; one added from a file or created here keeps its own copy on this device. '
    + 'The built-in plugins are not listed — this is only what you added.',
  summary: (v) => {
    const list = Array.isArray(v) ? v : [];
    if (!list.length) return 'None — only the built-ins';
    const hosts = [];
    let web = 0;
    let local = 0;
    let authored = 0;
    for (const e of list) {
      if (e?.kind === 'url') {
        web++;
        try {
          const { host } = new URL(e.url);
          if (host && !hosts.includes(host)) hosts.push(host);
        } catch {
          /* an entry whose URL no longer parses still counts — just unnamed */
        }
      } else if (e?.kind === 'authored') authored++;
      else local++; // 'file' and 'package' are both "a copy lives here"
    }
    const parts = [];
    // Named, and first. The host is the part worth reading: it says whose code this app
    // fetches and runs on every launch. The full URLs stay in the manager — a summary
    // line is not the place for them, and the host is what identifies the trust decision.
    if (web) {
      const shown = hosts.slice(0, 3).join(', ');
      const more = hosts.length > 3 ? `, +${hosts.length - 3} more` : '';
      parts.push(`${web} from the web${shown ? ` (${shown}${more})` : ''}`);
    }
    if (local) parts.push(`${local} from a file`);
    if (authored) parts.push(`${authored} created here`);
    return parts.join(' · ');
  },
});

/**
 * Which plugins may reach which hosts — the standing answers to "allow this plugin to
 * fetch from …?", as a **routed** setting.
 *
 * Found by auditing the rest of `crosstab.*` after the added-plugins gap above, and it is
 * the sharper of the two. A grant here is a **permission the user gave once, in a modal,
 * about a thing that then happens silently forever**: a plugin that was allowed to reach
 * `api.example.com` reaches it on every run from then on, and until now the only trace was
 * a one-letter `web` badge on a row inside the plugin manager. A preferences screen that
 * can tell you your avatar colour but not which third parties your plugins talk to has its
 * priorities inverted.
 *
 * **Routed, and deliberately without a Clear.** The grants live in a `Map` on this manager
 * for the lifetime of the page; the stored object is its persistence, not its source of
 * truth. A Clear button on the Settings screen would delete the key behind the manager's
 * back and leave `#webAllowed` holding every grant in memory — so the "revoked" plugin
 * would keep fetching, with no prompt, until a reload. A revoke that does not revoke is
 * worse than no button at all. {@link revokeWeb} is the real control, per plugin, in the
 * manager this row opens.
 */
const webGrantsSetting = defineSetting({
  id: 'plugins.webAccess',
  key: LS_WEB,
  json: true,
  fallback: {},
  // The same shape `readWebGrants` accepts, and the same refusal: the legacy v1 format was
  // a flat `[id, …]` array meaning "this plugin may reach ANY host", and it is dropped on
  // read rather than migrated (#89). An array here must therefore read as nothing granted,
  // not as something to display.
  coerce: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const out = {};
    for (const [id, origins] of Object.entries(v)) {
      if (!Array.isArray(origins)) continue;
      const kept = origins.filter((o) => typeof o === 'string' && o);
      if (kept.length) out[id] = kept;
    }
    return out;
  },
  label: 'Network access you granted to plugins',
  group: 'Plugins',
  editedAt: 'the plugin manager (Edit ▸ Plugins…)',
  hint: 'A plugin can only fetch from a host you have approved, and it is asked once per '
    + 'host. These are the approvals still standing — open the plugin manager to take one '
    + 'back.',
  summary: (v) => {
    const map = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    const ids = Object.keys(map);
    if (!ids.length) return 'None granted';
    const origins = [];
    for (const list of Object.values(map)) {
      for (const o of list) if (!origins.includes(o)) origins.push(o);
    }
    // `https://` is the unremarkable case and reads as noise; a plain-http grant is the
    // one worth noticing, so it keeps its scheme and the secure ones lose theirs.
    const shown = origins.slice(0, 3).map((o) => o.replace(/^https:\/\//, ''));
    const more = origins.length > 3 ? `, +${origins.length - 3} more` : '';
    const plural = ids.length === 1 ? 'plugin' : 'plugins';
    return `${ids.length} ${plural} · ${shown.join(', ')}${more}`;
  },
});

/** Bump when the catalog shape OR built-in manifests' metadata change, so a
 * stale persisted catalog (e.g. missing newly-declared `disciplines`) is dropped
 * and re-probed on next load. */
const CATALOG_VERSION = 35; // 35: 19 plugins gained the 'Sport Performance Analysis' discipline and builtin-agreement's 'Nursing, Food & Dietetics' typo was fixed — see test/catalog-freshness.test.mjs, which now fails when picker metadata moves without a bump; // 34: builtin-sequence (#226/#227); // 33: builtin-changepoint (#220); // 32: builtin-performance (#213); // 31: collections[].read — cross-plugin reads (#196); // 30: howtoIndex + howtoFile (#192); // 29: builtin-logistic gains the SPSS Options inputs (cats/ref/opts) (#178); // 28: caqdas codebook CSV import moved to the File import picker; // 27: caqdas codebook CSV import/export verbs; // 26: caqdas codebooks collection + per-collection scope; // 25: builtin-charts renamed "Chart engine", filed under Graphs; // 24: builtin-charts — all chart kinds left core for a plugin (#131 Layer 3); // 23: steps+forest kinds, survival+meta drop svglite; // 22: wordcloud kind, textanalytics+caqdas migrated; // 21: builtin-plots boxplot -> box kind, plugin now R-free; // 20: builtin-plots violin/dots/paired (#140); // 19: builtin-sced (single-case design, `sced` chart kind); 18: builtin-agreement (inter-rater κ/α); 16: `howto` authored for all 60 built-ins (#135); 15: `howto` field (#135); 14: builtin-plots scatter+pie → data-driven charts (#131); 13: trends → chart; 12: re-added ReadStat codec (#130); 11: `version` (#91); 10: `codecs` (#98)

export class PluginManager {
  /** @type {() => object} the ambient deps every plugin picker needs (#192). */
  #pickerHost;

  /** @type {import('./loader.js').PluginLoader} */
  #loader;
  /** Built-in plugin entry-module URLs. @type {string[]} */
  #urls;
  /** @type {import('./menu-shell.js').MenuShell} */
  #menus;
  /** ResultsPane#api, for load errors. @type {{appendError: Function}} */
  #results;

  /** Disabled plugin keys (persisted). @type {Set<string>} */
  #disabled;
  /** @type {import('./project-log.js').ProjectLog|null} */
  #log;
  /** key → {id, name, category, keywords} learned when a plugin loads (persisted),
   * so disabled/unloaded plugins still show details in the dialog. @type {Object} */
  #catalog;
  /** @type {{entries: Array<{url:string, defaultOn:boolean}>, namespace: string}} */
  #site = { entries: [], namespace: 'site' };
  /** User-added plugins (persisted): `{key, kind:'url'|'file'|'authored', url?,
   * name?, source?}`. @type {Array<object>} */
  #user;
  /** Manifest ids the user has granted network access (persisted). Every plugin
   * is gated identically — there is no built-in bypass; a grant just means "don't
   * ask again for this plugin." @type {Set<string>} */
  #webAllowed;

  /** In-app plugin creator, attached after construction. @type {?import('./plugin-creator.js').PluginCreator} */
  #creator = null;

  /** Host-side wiring for declarative plugins (menus + invoke). @type {import('./plugin-actions.js').PluginActions} */
  #actions;

  /** Event bus, to announce active-set changes. @type {?import('./event-bus.js').EventBus} */
  #bus = null;

  /** () => string[] : plugin ids the OPEN project references but doesn't have
   * installed — so adding a local plugin that matches one can confirm intent (#102). */
  #projectReferences = null;

  /** Host store for plugin workspace blobs (#93) — to detect/purge a plugin's saved
   * project data when it's deactivated (#118). @type {?import('./workspace-store.js').WorkspaceStore} */
  #workspaceStore = null;

  /** The open project's plugin-association controls (#118): keep a deactivated
   * plugin with the project, or drop it. @type {?{keepPlugin:Function, dropPlugin:Function}} */
  #project = null;

  /** Durable store (OPFS) for added `.ctplugin` package bytes (#119). A packaged
   * plugin's binary assets are too big/binary for localStorage, so the package is
   * kept here and its assets loaded from it on activation. @type {?import('./plugin-package-store.js').PluginPackageStore} */
  #packageStore = null;

  /** key → { assets: Map<string,Uint8Array> } : decoded package assets, cached so a
   * just-added package activates without a second OPFS round-trip. @type {Map<string, {assets: Map}>} */
  #packageCache = new Map();

  /**
   * @param {Object} deps
   * @param {import('./loader.js').PluginLoader} deps.loader
   * @param {string[]} deps.urls - Built-in plugin entry URLs.
   * @param {import('./menu-shell.js').MenuShell} deps.menus
   * @param {{appendError: Function}} deps.results - ResultsPane#api.
   * @param {import('./plugin-actions.js').PluginActions} deps.actions
   * @param {import('./event-bus.js').EventBus} [deps.bus] - To announce active-set
   *   changes (so the project autosave re-records its plugin set).
   * @param {() => string[]} [deps.projectReferences] - The open project's
   *   referenced-but-uninstalled plugin ids (for the add-time conflict prompt).
   * @param {import('./workspace-store.js').WorkspaceStore} [deps.workspaceStore] -
   *   To detect/purge a deactivated plugin's saved project data (#118).
   * @param {{keepPlugin:Function, dropPlugin:Function}} [deps.project] - The open
   *   project's plugin-association controls, to keep or drop a plugin on deactivation (#118).
   * @param {import('./plugin-package-store.js').PluginPackageStore} [deps.packageStore]
   *   - Durable OPFS store for added `.ctplugin` package bytes (#119).
   * @param {import('./project-log.js').ProjectLog} [deps.projectLog] - Where activation
   *   DECISIONS are recorded (#157). Which plugins are active is project state; which
   *   are installed is install state. localStorage keeps the latter, plus the current
   *   set as the next boot's default; the log is what merges, undoes and travels.
   */
  constructor({ loader, urls, sitePlugins, menus, results, actions, bus, projectReferences,
    workspaceStore, project, packageStore, projectLog, pickerHost }) {
    // A THUNK, not a value: the bundle names this manager, which does not exist until
    // this constructor returns. Resolved when a picker is actually opened.
    this.#pickerHost = pickerHost ?? (() => ({ plugins: this }));
    this.#log = projectLog ?? null;
    this.#loader = loader;
    this.#urls = urls;
    // The deployment's own plugins (#185): provided like built-ins (the user cannot remove
    // them from the picker) but namespaced by the site, and only default-on if its index
    // says so. Empty for the stock build.
    this.#site = sitePlugins && Array.isArray(sitePlugins.entries) ? sitePlugins : { entries: [], namespace: 'site' };
    this.#menus = menus;
    this.#results = results;
    this.#actions = actions;
    this.#bus = bus ?? null;
    this.#projectReferences = projectReferences ?? null;
    this.#workspaceStore = workspaceStore ?? null;
    this.#project = project ?? null;
    this.#packageStore = packageStore ?? null;
    this.#disabled = new Set(readJSON(LS_DISABLED, []));
    // Drop a stale catalog if the catalog version changed (e.g. manifests gained
    // `disciplines`), so it's re-probed fresh rather than serving old metadata.
    if (readJSON(LS_CATALOG_V, 0) !== CATALOG_VERSION) {
      writeJSON(LS_CATALOG, {});
      writeJSON(LS_CATALOG_V, CATALOG_VERSION);
    }
    this.#catalog = readJSON(LS_CATALOG, {});
    this.#user = Array.isArray(readJSON(LS_USER, [])) ? readJSON(LS_USER, []) : [];
    this.#webAllowed = readWebGrants(readJSON(LS_WEB, {}));
  }

  /** Has the user granted this plugin (by qualified id) network access? A grant is
   * scoped to specific **origins** the user approved — passing `origin` checks that
   * exact origin; omitting it answers "does this plugin have any grant" (for the
   * manager badge). One "allow" no longer authorises every host (#89). */
  isWebAllowed(id, origin) {
    if (!id) return false;
    const set = this.#webAllowed.get(id);
    if (!set || !set.size) return false;
    return origin == null ? true : set.has(origin);
  }

  /** Remember that the user allowed this plugin to fetch from `origin` (so the same
   * origin isn't asked again). Called by the loader's consent gate after an "allow".
   * A new origin re-prompts — the grant never widens to other hosts on its own. */
  grantWeb(id, origin) {
    if (!id || !origin) return;
    let set = this.#webAllowed.get(id);
    if (!set) this.#webAllowed.set(id, (set = new Set()));
    if (set.has(origin)) return;
    set.add(origin);
    this.#persistWeb();
  }

  /** Forget all of a plugin's network grants — it'll be asked again next time it
   * fetches from any host. */
  revokeWeb(id) {
    if (this.#webAllowed.delete(id)) this.#persistWeb();
  }

  /** Persist the per-plugin origin grants as `{ qualifiedId: [origin, …] }`. */
  #persistWeb() {
    const obj = {};
    for (const [id, set] of this.#webAllowed) if (set.size) obj[id] = [...set];
    writeJSON(LS_WEB, obj);
  }

  activate() {
    this.#menus.register({
      id: 'core:plugins',
      path: ['Edit'],
      label: 'Plugins…',
      order: 40,
      command: () => void this.#showDialog(),
    });
  }

  /** Open the plugin manager dialog. Same thing Edit ▸ Plugins… does, exposed so
   * anything that hits a "you don't have that plugin" wall can offer the way out
   * rather than just naming it (#156). */
  openDialog() {
    void this.#showDialog();
  }

  /** Give the manager a handle on the creator (for Create / Edit actions). */
  attachCreator(creator) {
    this.#creator = creator;
  }

  /** The attached creator, or null. The picker shows Create / Edit / Copy only when
   * there is one — it renders the same rows on two surfaces and cannot assume. */
  get creator() {
    return this.#creator;
  }

  /**
   * Ask for a URL and add the plugin there. Resolves the new load key, or null if the
   * user cancelled; throws with the URL already in the message.
   *
   * The prompt lives here rather than in the picker because the picker is mounted twice
   * and "how do you add a plugin from a URL" is one answer (#177's lesson).
   */
  async addFromUrlPrompt() {
    const url = await this.#promptUrl();
    if (!url) return null;
    try {
      return await this.addFromUrl(url);
    } catch (err) {
      throw new Error(`Couldn’t add ${url}: ${err.message}`);
    }
  }

  /** Pick a file and add the plugin in it. Resolves the new load key, or null. */
  async addFromFilePrompt() {
    const file = await pickFile({ accept: '.js,.mjs,.ctplugin,.zip,text/javascript,application/zip' });
    if (!file) return null;
    try {
      return await this.addFromFile(file);
    } catch (err) {
      throw new Error(`Couldn’t add ${file.name}: ${err.message}`);
    }
  }

  /** The creator spec for "make an editable copy of this plugin" — a fresh manifest id
   * (the original's is taken) and a "(copy)" name. */
  async prepareFork(key) {
    const p = this.list().find((x) => x.key === key);
    const source = await this.getSource(key);
    const copyName = `${p?.name || 'Plugin'} (copy)`;
    return { name: copyName, fromName: p?.name, source: forkSource(source, copyName) };
  }

  /** The creator spec for editing an authored plugin in place. Async because the source
   * is read from OPFS rather than carried in the index (#150). */
  async prepareEdit(key) {
    const entry = await this.getEntry(key).catch(() => null);
    if (!entry) throw new Error('Could not read that plugin’s source.');
    if (entry.source == null) {
      throw new Error('That plugin’s source is missing from storage — it cannot be edited.');
    }
    return { key: entry.key, name: entry.name, source: entry.source };
  }

  /** Export a plugin to a file the user can share — a `.js` module, or a `.ctplugin`
   * package when it declares assets (#102). */
  async exportToFile(key) {
    const out = await this.exportPlugin(key);
    if (out.blob) downloadBlob(out.blob, out.filename);
    else downloadText(out.filename, out.text);
  }

  /**
   * Live bulk toggle, behind the picker's per-section "Select all" / "None" and its
   * in-session preset switch.
   *
   * Activation is unconditional and pooled. **Deactivation refuses any plugin holding data
   * in the open project** and names it instead of switching it off: the single-row path asks
   * a three-way question about that data (#118), and firing that once per plugin would be a
   * prompt storm about decisions the user can only make one plugin at a time. Naming them
   * keeps the promise — nothing silently discards work — without the storm.
   *
   * @param {string[]} keys load keys
   * @param {boolean} enabled
   * @returns {Promise<{changed: string[], held: string[]}>} `held` = NAMES left as they were
   */
  async setManyEnabled(keys, enabled) {
    const byKey = new Map(this.list().map((p) => [p.key, p]));
    const changed = [];
    const held = [];
    const todo = [];
    for (const key of keys || []) {
      const p = byKey.get(key);
      if (!p || p.enabled === enabled) continue;
      if (!enabled && this.#projectDataIds(p).length) {
        held.push(p.name);
        continue;
      }
      todo.push(p);
    }
    // Deactivations first (cheap, and they free the slots the activations want), then the
    // activations pooled — the same order and reasoning as applyActivatedSet.
    for (const p of todo) {
      if (enabled) continue;
      await this.setEnabled(p.key, false);
      this.#project?.dropPlugin?.({ key: p.key, id: p.id });
      changed.push(p.key);
    }
    if (enabled) {
      const want = todo.map((p) => p.key);
      await this.#runPool(want, (key) => this.setEnabled(key, true));
      changed.push(...want);
    }
    return { changed, held };
  }

  /** Every known plugin as a load descriptor (built-ins first, then user). */
  #entries() {
    const builtins = this.#urls.map((url) => ({ key: url, kind: 'url', url, builtin: true }));
    const site = this.#site.entries.map((e) => ({
      key: e.url,
      kind: 'site',
      url: e.url,
      builtin: true, // deployment-provided: catalogued and undeletable like ours
      site: true,
      namespace: this.#site.namespace,
      defaultOn: !!e.defaultOn,
    }));
    return [...builtins, ...site, ...this.#user];
  }

  /** Load every enabled plugin (built-in + user). Call once at boot. Activations run
   * with a small concurrency cap (not one-at-a-time) so a many-plugin launch is fast,
   * especially offline where each cached fetch + sandbox handshake otherwise serialises
   * into tens of seconds (#120). */
  async activateEnabled() {
    const todo = this.#entries().filter((e) => !this.#disabled.has(e.key));
    await this.#runPool(todo, (e) => this.#activateEntry(e));
  }

  /** Run `fn` over `items` with a small concurrency cap — fast but bounded, so a
   * burst of sandbox handshakes at launch isn't dropped (and {@link #activateEntry}
   * already retries once if one is). Never rejects: `fn` is best-effort. */
  async #runPool(items, fn, limit = 6) {
    const queue = [...items];
    const worker = async () => {
      while (queue.length) {
        const item = queue.shift();
        try {
          await fn(item);
        } catch {
          /* best-effort — #activateEntry/setEnabled already surface their own errors */
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  }

  /** Load one entry, recording its manifest in the catalog. Resolves the manifest,
   * or throws (callers that want best-effort use {@link #activateEntry}). */
  async #activateEntryStrict(entry) {
    const originDesc = this.#originDescriptor(entry);
    // A packaged plugin brings its own bundled assets (its WASM/worker/glue) — load
    // them from the stored `.ctplugin` so its declared assets resolve from the bundle
    // (#119). Single-file plugins pass none (null).
    const assets = entry.kind === 'package' ? await this.#loadPackageAssets(entry.key) : null;
    const source = await this.#readSource(entry);
    const manifest =
      source != null
        ? await this.#loader.activateSource(source, entry.name || entry.key, originDesc, assets)
        : await this.#loader.activate(entry.url, originDesc);
    this.#recordCatalog(entry.key, manifest);
    // Stamp the broker with this plugin's host-tracked attribution so any output it
    // appends outside an analysis bracket is still traceable, not unattributed (#106).
    const origin = this.#originLabel(entry);
    this.#loader.setAttribution?.(manifest.id, `${manifest.name} · ${origin}`);
    // Declarative plugins are wired host-side (menus/importers/exporters + invoke);
    // legacy plugins self-register in activate(), so this is a no-op for them.
    if (this.#actions && PluginActions.isDeclarative(manifest)) {
      this.#actions.wire(manifest, origin);
    }
    return manifest;
  }

  /** Record a plugin's manifest metadata in the (persisted) catalog, so disabled
   * or not-yet-activated plugins still show full details in the picker. */
  #recordCatalog(key, manifest) {
    this.#catalog[key] = {
      id: manifest.id,
      // Display strings are cleaned HERE, at the one boundary where an outside manifest
      // becomes something the app stores and draws (#197). `identityText` makes a string
      // equal its own rendering: no bidi override, no zero-width space, no control
      // character, and a length bound.
      //
      // The name specifically: it is the thing a user reads to decide whether to trust a
      // plugin, it is the attribution line, and it is interpolated into two `confirm()`
      // prompts below — where a newline forges extra lines of dialog text ("Replace it
      // with this one?" followed by whatever the plugin wants to claim). The fallback is
      // the id, which `qualifyId` has already validated, so a plugin that supplies no
      // usable name is still identifiable rather than blank.
      name: identityText(manifest.name, { fallback: manifest.id }),
      // Author-declared version (any style). Recorded so the plugin manager can show
      // it — a visible way to confirm a freshly-deployed plugin file actually loaded
      // (#91). Re-read whenever the catalog re-probes (CATALOG_VERSION bump / new id).
      version: manifest.version != null ? String(manifest.version) : null,
      // Optional author-written usage note (GUI how-to + the syntax call form). Shown
      // behind the 🔍 in the plugin manager and surfaced in the Syntax guide.
      howto: typeof manifest.howto === 'string' ? manifest.howto : null,
      // The how-to INDEX (#192) — ids, titles and search terms only. Deliberately not the
      // prose: this object is JSON in localStorage, parsed on every boot and re-probed in
      // full on a CATALOG_VERSION bump, and #150 already moved plugin sources out of that
      // store for being too big for it. Bodies live in `howtoFile`, which ships with the
      // plugin and is fetched when a topic is opened.
      howtoIndex: Array.isArray(manifest.howtoIndex) ? manifest.howtoIndex : [],
      howtoFile: typeof manifest.howtoFile === 'string' ? manifest.howtoFile : null,
      // The category groups the picker and is drawn as a heading.
      category: identityText(manifest.category, { max: 40 }),
      // Keywords are search text, matched against what the user types and never shown
      // alone, so the cap is per-keyword and the list length is bounded too: this object
      // is JSON in localStorage, re-parsed on every boot.
      keywords: (Array.isArray(manifest.keywords) ? manifest.keywords : [])
        .slice(0, 40)
        .map((k) => identityText(k, { max: 40 }))
        .filter(Boolean),
      disciplines: Array.isArray(manifest.disciplines) ? manifest.disciplines : [],
      // R packages the plugin declares — used by the offline cache to pre-fetch the
      // dependency closure of the *enabled* plugins.
      rPackages: Array.isArray(manifest.rPackages) ? manifest.rPackages : [],
      // Workspace tabs the plugin declares (#93): [{id, title, verbs}]. Recorded so
      // the workspace manager can mount tabs and toolbar verb buttons.
      workspaces: Array.isArray(manifest.workspaces)
        ? manifest.workspaces.filter((w) => w && typeof w.id === 'string').map((w) => ({
          id: w.id, title: String(w.title || w.id),
          scope: w.scope === 'project' ? 'project' : 'dataset',
          tab: w.tab !== false,
          verbs: Array.isArray(w.verbs) ? w.verbs : [],
        }))
        : [],
      // Item collections the plugin declares (#152): [{id, label, labelField, sidebar,
      // assetRefs}]. TOP-LEVEL, not per-workspace — a collection is keyed by (owner,
      // collection) with no workspace in the address, so a plugin owns its collections
      // even if two of its workspaces both write to one. Recorded verbatim; the host
      // normalises and validates in core/collections.js.
      collections: Array.isArray(manifest.collections) ? manifest.collections : [],
      // Media-render capability (#139): a workspace that codes audio/image/video. The
      // workspace manager mounts it in the media-CSP sandbox so it can render media.
      media: manifest.media === true,
      // Streaming format codecs the plugin declares (#98): [{id, label, extensions}].
      codecs: Array.isArray(manifest.codecs)
        ? manifest.codecs
            .filter((c) => c && (c.read || c.write))
            .map((c) => ({ id: c.id || c.label, label: String(c.label || c.id), extensions: Array.isArray(c.extensions) ? c.extensions : [] }))
        : [],
      // The plugin's action labels — the "what you get" list shown on hover in
      // the picker (ellipsis trimmed). Aggregated across ALL the declarative
      // action fields a plugin can expose, so importers/exporters are treated
      // identically to analyses (none is privileged): menu (analyses), imports
      // (file importers), exports (data exporters), outputExports (output exporters).
      menu: ['menu', 'imports', 'exports', 'outputExports', 'codecs']
        .flatMap((k) => (Array.isArray(manifest[k]) ? manifest[k] : []))
        .map((m) => String(m?.label ?? '').replace(/\s*[.…]+\s*$/, ''))
        .filter(Boolean),
    };
    writeJSON(LS_CATALOG, this.#catalog);
  }

  /**
   * Populate the catalog with manifest metadata for every known plugin —
   * including ones the user hasn't activated — by probing their manifests
   * without activating them (no iframe kept alive, no R work). Only probes
   * entries not already cataloged, so it's cheap after the first run. Drives the
   * launcher/picker grouping (category + disciplines) for the full plugin set.
   *
   * @param {(done:number, total:number, name:string)=>void} [onProgress]
   */
  async primeCatalog(onProgress) {
    const todo = this.#entries().filter((e) => !this.#catalog[e.key]?.id);
    let done = 0;
    for (const e of todo) {
      try {
        const originDesc = this.#originDescriptor(e);
        const src = await this.#readSource(e);
        const manifest =
          src != null
            ? await this.#loader.probeManifestSource(src, e.name || e.key, originDesc)
            : await this.#loader.probeManifest(e.url, originDesc);
        this.#recordCatalog(e.key, manifest);
      } catch (err) {
        console.warn(`Manifest probe failed for ${e.key}`, err);
      }
      onProgress?.(++done, todo.length, this.#catalog[e.key]?.name || e.key);
    }
  }

  /** Origin descriptor for {@link qualifyId} — how the loader namespaces a plugin's
   * id (#102). Built-ins are the reserved namespace; everything else is namespaced
   * by its verifiable host (URL) or self-declared author (file/authored). */
  #originDescriptor(entry) {
    // Checked BEFORE `builtin`, which a site entry also sets: it is provided like a built-in
    // but must not be namespaced like one, or it could mint `builtin-…` ids.
    if (entry.site) return { kind: 'site', namespace: entry.namespace };
    if (entry.builtin) return { kind: 'builtin' };
    if (entry.kind === 'url') return { kind: 'url', url: entry.url };
    // A package is a file you added — namespaced like a file/authored plugin.
    if (entry.kind === 'package') return { kind: 'file' };
    return { kind: entry.kind === 'file' ? 'file' : 'authored' };
  }

  /** Host-tracked origin for output attribution — the part a plugin can't forge. */
  #originLabel(entry) {
    if (entry.site) return deployConfig().siteName ? `from ${deployConfig().siteName}` : 'from this site';
    if (entry.builtin) return 'built-in';
    if (entry.kind === 'authored') return 'created here';
    if (entry.kind === 'package') return 'from package';
    if (entry.kind === 'file') return 'from file';
    if (entry.kind === 'url') {
      try {
        return `from ${new URL(entry.url).host}`;
      } catch {
        return 'from URL';
      }
    }
    return 'external';
  }

  /** Decoded bundled assets for a packaged plugin — from the just-added in-memory
   * cache, else unpacked from its stored `.ctplugin` bytes in OPFS (#119). */
  async #loadPackageAssets(key) {
    const cached = this.#packageCache.get(key);
    if (cached) return cached.assets;
    if (!this.#packageStore) throw new Error('Plugin packages require OPFS, which is unavailable here.');
    const bytes = await this.#packageStore.load(key);
    if (!bytes) throw new Error('Plugin package data is missing (browser storage may have been cleared).');
    const { assets } = unpackPlugin(bytes);
    this.#packageCache.set(key, { assets });
    return assets;
  }

  /** Unload a plugin's host-side wiring (menus) + its sandbox. */
  async #unload(id) {
    if (!id) return;
    this.#actions?.unwire(id);
    await this.#loader.unload(id);
  }

  /** Best-effort load (boot/toggle): surfaces errors, never throws. Retries once
   * on failure — bulk loads at launcher start can drop a plugin's sandbox
   * handshake, and a retry is exactly what the user's manual uncheck/re-check did.
   * #instantiate rolls back fully on a throw, so the retry starts clean. */
  async #activateEntry(entry) {
    try {
      return await this.#activateEntryStrict(entry);
    } catch (err1) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        return await this.#activateEntryStrict(entry);
      } catch (err2) {
        console.error(`Failed to load plugin ${entry.key}`, err2);
        this.#results.appendError(`Failed to load plugin ${entry.name || entry.key}: ${err2.message}`);
        return null;
      }
    }
  }

  /**
   * Guard a not-yet-registered entry against a **qualified-id collision** with a
   * plugin already catalogued here (#102). The id is globally unique by
   * construction (origin-namespaced — see {@link qualifyId}), so a clash means the
   * *same* plugin (same host/author + local id) — i.e. you're re-adding or updating
   * it. We confirm a replace rather than silently creating a second registered entry
   * with the same id (which would make project restore ambiguous). Returns the
   * qualified id; throws if the user cancels or the clash is an un-replaceable built-in.
   */
  async #ensureIdAvailable(entry) {
    const originDesc = this.#originDescriptor(entry);
    const entrySrc = await this.#readSource(entry);
    const probed = entrySrc != null
      ? await this.#loader.probeManifestSource(entrySrc, entry.name || entry.key, originDesc)
      : await this.#loader.probeManifest(entry.url, originDesc);
    const qid = probed.id;
    const clash = Object.entries(this.#catalog).find(([k, c]) => c?.id === qid && k !== entry.key);
    if (clash) {
      const [clashKey, clashCat] = clash;
      const clashEntry = this.#entries().find((e) => e.key === clashKey);
      if (clashEntry?.builtin) {
        throw new Error(`Plugin id "${qid}" is reserved by a built-in ("${clashCat.name}").`);
      }
      const ok = confirm(`A plugin with id "${qid}" is already installed: "${clashCat.name}".\n\nReplace it with this one?`);
      if (!ok) throw new Error(`Plugin id "${qid}" is already in use by "${clashCat.name}".`);
      await this.removePlugin(clashKey);
      return qid;
    }
    // Adding a LOCAL plugin (file/authored) whose id matches one the OPEN project
    // references but doesn't have installed (#102). Its namespace (author) is
    // self-declared/unverifiable, so the match could be the genuinely-missing plugin
    // (or a compatible upgrade) — or an honest mistake. Ask. (URL plugins skip this:
    // a host-namespaced match is verifiably the same plugin, so it just resolves.)
    if (!entry.builtin && entry.kind !== 'url') {
      const referenced = (this.#projectReferences ? this.#projectReferences() : []) || [];
      if (referenced.includes(qid)) {
        const ok = confirm(
          `Your open project refers to a plugin "${qid}" that isn't installed here.\n\n` +
            `This plugin has the same id. Add it as the one your project is missing ` +
            `(or a compatible upgrade)?\n\nOK = use it for the project · Cancel = stop.`,
        );
        if (!ok) throw new Error(`Cancelled: "${qid}" matches a plugin your open project refers to.`);
      }
    }
    return qid;
  }

  /** Add a plugin from a URL (untrusted, re-fetched each boot). Throws if it
   * doesn't load, so nothing is persisted on failure. */
  async addFromUrl(url) {
    url = String(url || '').trim();
    if (!url) throw new Error('Enter a plugin URL.');
    if (this.#entries().some((e) => e.key === url)) throw new Error('That URL is already added.');
    const entry = { key: url, kind: 'url', url };
    await this.#ensureIdAvailable(entry); // qualified-id uniqueness (#102)
    const manifest = await this.#activateEntryStrict(entry);
    this.#user.push(entry);
    writeJSON(LS_USER, this.#user);
    return manifest;
  }

  /** Add a plugin from a local file (untrusted, source persisted). Accepts either a
   * single `.js` entry module or a multi-file `.ctplugin` package (a ZIP carrying
   * index.js + bundled assets — #119). A package's source is persisted in
   * localStorage like a file plugin; its (possibly large, binary) assets live in the
   * OPFS package store and load on activation. */
  async addFromFile(file) {
    const buf = new Uint8Array(await file.arrayBuffer());
    if (looksLikeZip(buf)) return this.#addPackage(buf);
    const source = new TextDecoder().decode(buf);
    const entry = { key: `local:${crypto.randomUUID()}`, kind: 'file', name: file.name, hasSource: true };
    await this.#writeSource(entry.key, source); // OPFS, like an authored plugin (#150)
    await this.#ensureIdAvailable(entry); // qualified-id uniqueness (#102)
    const manifest = await this.#activateEntryStrict(entry);
    this.#user.push(entry);
    writeJSON(LS_USER, this.#user);
    return manifest;
  }

  /** Add a `.ctplugin` package: unpack it, cache its assets for the immediate
   * activation, then (only once it loads) persist the entry + the raw package bytes
   * to OPFS so it survives reload. Nothing is persisted on failure. */
  async #addPackage(buf) {
    if (!this.#packageStore?.available) {
      throw new Error('Plugin packages need storage (OPFS), which is unavailable in this browser.');
    }
    const { name, indexSource, assets } = unpackPlugin(buf);
    const key = `package:${crypto.randomUUID()}`;
    const entry = { key, kind: 'package', name, source: indexSource };
    this.#packageCache.set(key, { assets }); // so #activateEntryStrict needn't re-read OPFS
    try {
      await this.#ensureIdAvailable(entry); // qualified-id uniqueness (#102)
      const manifest = await this.#activateEntryStrict(entry);
      await this.#packageStore.save(key, buf); // durable: assets survive reload
      this.#user.push(entry);
      writeJSON(LS_USER, this.#user);
      return manifest;
    } catch (err) {
      this.#packageCache.delete(key); // rolled back — leave nothing behind
      throw err;
    }
  }

  /** Create or update an **authored** plugin from editor source. The source is
   * persisted first (so work is never lost), then (re)loaded — a load failure
   * throws (for the creator to show) but leaves the source saved + editable.
   *
   * @param {{name:string, source:string, key?:string}} arg
   * @returns {Promise<{key:string, manifest:object}>}
   */
  async saveAuthored({ name, source, key }) {
    let entry = key ? this.#user.find((e) => e.key === key) : null;
    if (entry) {
      // Editing: unload the previous version so its id frees up for the reload.
      const oldId = this.#catalog[key]?.id;
      if (oldId) {
        try {
          await this.#unload(oldId);
        } catch {
          /* ignore */
        }
      }
      entry.name = name;
    } else {
      entry = { key: `authored:${crypto.randomUUID()}`, kind: 'authored', name, hasSource: true };
      this.#user.push(entry);
    }
    entry.hasSource = true;
    delete entry.source; // the text lives in OPFS now, never in the index
    // Source FIRST, and let a failure propagate. The old order wrote a swallowed
    // localStorage record and then loaded the plugin, so a quota failure produced a
    // working plugin whose only copy did not exist — discovered on the next reload.
    await this.#writeSource(entry.key, source);
    writeJSON(LS_USER, this.#user); // just the index now: key, name, kind
    const manifest = await this.#activateEntryStrict(entry);
    return { key: entry.key, manifest };
  }

  /** The persisted authored/user entry for a key, for editing. Async because the
   * SOURCE lives in OPFS, not in the entry (#150 tier-1: localStorage silently dropped
   * it under quota pressure). Returns the entry with `source` hydrated. */
  async getEntry(key) {
    const e = this.#user.find((x) => x.key === key) ?? null;
    if (!e) return null;
    return { ...e, source: await this.#readSource(e) };
  }

  /**
   * A user entry's source text, from OPFS — with a one-time migration of any source
   * still sitting in the localStorage index.
   *
   * Source used to live in the `#user` record itself, which `writeJSON` persisted with a
   * swallowed try/catch. An authored plugin would load and run perfectly while its only
   * copy failed to write, and the loss surfaced on the next reload with nothing to
   * explain it. OPFS is where the projects and the `.ctplugin` packages already live; a
   * plugin someone WROTE deserves at least the durability of one they downloaded.
   */
  async #readSource(entry) {
    if (!entry) return null;
    if (entry.source != null) {
      // Legacy record: move it to OPFS now, then drop it from the index.
      await this.#writeSource(entry.key, entry.source);
      const held = entry.source;
      delete entry.source;
      writeJSON(LS_USER, this.#user);
      return held;
    }
    if (!entry.hasSource || !this.#packageStore?.available) return null;
    const bytes = await this.#packageStore.load(sourceKey(entry.key));
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  /** Persist a user entry's source to OPFS. Throws if it cannot be written — the
   * caller must not report success for work that was not stored. */
  async #writeSource(key, source) {
    if (!this.#packageStore?.available) throw new Error('no durable storage available for plugin source');
    await this.#packageStore.save(sourceKey(key), new TextEncoder().encode(String(source ?? '')));
  }

  /** Any plugin's entry — built-in or user — keyed by its load key. */
  #entryFor(key) {
    return this.#entries().find((e) => e.key === key) ?? null;
  }

  /** A plugin's source text, for forking. User plugins (authored/file) carry it;
   * built-in and URL plugins are re-fetched from their URL — built-ins are
   * same-origin and URL plugins are CORS-enabled by definition (they loaded). */
  async getSource(key) {
    const e = this.#entryFor(key);
    if (!e) throw new Error('Unknown plugin.');
    if (e.hasSource || e.source != null) return this.#readSource(e);
    if (!e.url) throw new Error('No source available for this plugin.');
    const res = await fetch(e.url);
    if (!res.ok) throw new Error(`couldn’t fetch source (HTTP ${res.status})`);
    return res.text();
  }

  /**
   * Produce a shareable artifact for a plugin (#119): a multi-file plugin (one that
   * declares assets) exports as a `.ctplugin` package bundling its entry + every
   * declared asset; a single-file plugin exports as plain `.js` (the format
   * {@link addFromFile} also accepts). Either re-imports here or on another machine.
   *
   * @param {string} key
   * @returns {Promise<{blob: Blob, filename: string} | {text: string, filename: string}>}
   */
  async exportPlugin(key) {
    const entry = this.#entryFor(key);
    if (!entry) throw new Error('Unknown plugin.');
    const source = await this.getSource(key);
    const manifest = await this.#manifestFor(entry, source);
    const decls = declaredAssets(manifest);
    const slug = pluginSlug(manifest.name || entry.name || 'plugin');
    if (!decls.length) return { text: source, filename: `${slug}.js` }; // single-file
    // Multi-file → bundle each declared asset's bytes alongside the entry.
    const assets = [];
    for (const d of decls) {
      const bytes = await this.#assetBytes(entry, d);
      assets.push({ key: d.path || d.name, bytes });
    }
    const blob = packPlugin({ name: manifest.name, indexSource: source, assets });
    return { blob, filename: `${slug}.ctplugin` };
  }

  /** This plugin's manifest, for export — from its already-decoded package assets if
   * any, else probed from source (cheap; the sandbox just returns the manifest). */
  async #manifestFor(entry, source) {
    const originDesc = this.#originDescriptor(entry);
    return entry.hasSource || entry.source != null || entry.kind === 'package'
      ? this.#loader.probeManifestSource(source, entry.name || entry.key, originDesc)
      : this.#loader.probeManifest(entry.url, originDesc);
  }

  /** Bytes for one declared asset when packaging a plugin: from the package bundle
   * if it's already a package, else fetched from a same-origin sibling of its entry
   * URL (built-in / URL plugins) — the same resolution the loader uses (#119). */
  async #assetBytes(entry, decl) {
    const want = decl.path || decl.name;
    if (entry.kind === 'package') {
      const assets = await this.#loadPackageAssets(entry.key);
      const b = assets.get(want);
      if (!b) throw new Error(`Package is missing declared asset "${want}".`);
      return b;
    }
    const baseUrl = entry.url || entry.key; // built-in/URL entry module URL
    const target = new URL(want, new URL(baseUrl, location.href));
    const res = await fetch(target.href);
    if (!res.ok) throw new Error(`couldn’t fetch asset "${want}" (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Remove a user plugin entirely (unload + forget). Built-ins can't be removed. */
  async removePlugin(key) {
    const i = this.#user.findIndex((e) => e.key === key);
    if (i < 0) return;
    const id = this.#catalog[key]?.id;
    if (id) {
      try {
        await this.#unload(id);
      } catch {
        /* ignore */
      }
    }
    this.#user.splice(i, 1);
    this.#disabled.delete(key);
    if (id) this.revokeWeb(id); // don't leave a dangling grant for a gone plugin
    delete this.#catalog[key];
    // A package also has bytes in OPFS + a decoded cache — drop both (#119).
    this.#packageCache.delete(key);
    if (this.#packageStore) {
      await this.#packageStore.delete(key).catch(() => {});
      await this.#packageStore.delete(sourceKey(key)).catch(() => {}); // its source too (#150)
    }
    writeJSON(LS_USER, this.#user);
    writeJSON(LS_DISABLED, [...this.#disabled]);
    writeJSON(LS_CATALOG, this.#catalog);
  }

  /**
   * Turn a plugin on/off — applies live (load / unload) and persists.
   *
   * `record` separates the DECISION from the mechanism (#157). A user toggling the
   * dialog is deciding, and that belongs on the project's log where it can merge, be
   * undone, and reach a co-author. Boot applying the saved default, or a project open
   * carrying out what it already recorded, is not deciding — writing an op for it would
   * put an entry per plugin per session on the log and make every open look like an edit.
   *
   * @param {string} key
   * @param {boolean} enabled
   * @param {{record?: boolean}} [opts]
   */
  async setEnabled(key, enabled, { record = true } = {}) {
    // Only when a project is OPEN (#158) and it actually changes what that project says.
    // Toggling a plugin at the launcher is a global preference — there is no project for
    // it to be a decision about, and recording it anyway conjured one into existence
    // (autosaved, named "Untitled project") out of a preference change.
    const projectOpen = this.#project ? !!this.#project.hasProject : false;
    if (record && this.#log && projectOpen
        && foldPluginOpinions(this.#log.slice(isPluginOp)).get(key) !== enabled) {
      this.#log.append({
        target: pluginTarget(key), owner: 'core',
        type: enabled ? 'activatePlugin' : 'deactivatePlugin', payload: { key },
      });
    }
    return this.#applyEnabled(key, enabled);
  }

  /** The mechanism half of {@link setEnabled}: load/unload + the persisted default. */
  async #applyEnabled(key, enabled) {
    if (enabled) {
      this.#disabled.delete(key);
      writeJSON(LS_DISABLED, [...this.#disabled]);
      if (!this.#isActivated(key)) {
        const entry = this.#entries().find((e) => e.key === key);
        if (entry) await this.#activateEntry(entry);
      }
    } else {
      this.#disabled.add(key);
      writeJSON(LS_DISABLED, [...this.#disabled]);
      const id = this.#catalog[key]?.id;
      if (id) await this.#unload(id);
    }
    // The active set changed — let the project autosave re-record its plugin set.
    // (applyActivatedSet drives this in a loop, so a set-apply emits once per change;
    // all coalesce into a single debounced save.)
    this.#bus?.emit(CoreEvents.PLUGINS_CHANGED);
  }

  #isActivated(key) {
    const id = this.#catalog[key]?.id;
    return id ? this.#loader.list().some((m) => m.id === id) : false;
  }

  /** The plugin's workspace ids that currently hold saved data in the open project
   * (#118). A plugin's data lives in workspace-store blobs keyed by (owner, workspace
   * id, dataset) — the workspace ids it declares, under its own owner (#145) — held
   * opaquely by the host. */
  #projectDataIds(p) {
    if (!this.#workspaceStore) return [];
    const wsIds = (this.#catalog[p.key]?.workspaces || []).map((w) => w.id).filter(Boolean);
    // Before asking who owns it: no catalogue entry means no declared workspaces AND no
    // qualified id, and `ownerToken` throws rather than inventing a key for a plugin it
    // cannot identify. Nothing can hold data under a workspace it never declared.
    if (!wsIds.length) return [];
    const owner = ownerToken(p);
    return wsIds.filter((id) => this.#workspaceStore.hasAny(owner, id));
  }

  /**
   * Handle a user un-ticking a plugin in the picker (#118). If it has saved data in
   * the open project, ask what to do with that data before deactivating; otherwise
   * deactivate and forget it from the project's plugin set. The plugin stays
   * **installed** either way — this is project-scoped, not an uninstall (use the ✕
   * button for that). Returns false only when the user cancels.
   *
   * @returns {Promise<boolean>} whether deactivation proceeded.
   */
  async deactivateFromPicker(p) {
    const dataIds = this.#projectDataIds(p);
    if (!dataIds.length) {
      // No project data — deactivate and drop it from the project's plugin set (b).
      await this.setEnabled(p.key, false);
      this.#project?.dropPlugin?.({ key: p.key, id: p.id });
      return true;
    }
    const choice = await this.#promptDeactivateData(p);
    if (choice === 'cancel') return false;
    if (choice === 'delete') {
      // Purge the plugin's project data (its own owner's slots), then drop it from the set.
      const owner = ownerToken(p);
      for (const id of dataIds) this.#workspaceStore.clearWorkspace(owner, id);
      this.#project?.dropPlugin?.({ key: p.key, id: p.id });
    } else {
      // Keep the data + the project association; just deactivate for this session.
      this.#project?.keepPlugin?.(p.key);
    }
    await this.setEnabled(p.key, false);
    return true;
  }

  /** Three-way prompt shown when deactivating a plugin that has saved data in the
   * open project (#118). Resolves 'delete' | 'keep' | 'cancel'. */
  #promptDeactivateData(p) {
    return new Promise((resolve) => {
      const d = document.createElement('dialog');
      d.className = 'ct-dialog';
      d.innerHTML = `
        <form method="dialog" class="ct-dialog__form">
          <h2 class="ct-dialog__title">Deactivate “${escapeHtml(p.name)}”?</h2>
          <p class="ct-dialog__hint">This plugin has saved data in the current project
            (for example a coding workspace). Deactivating it won't uninstall the plugin —
            it stays available in this list. What should happen to its project data?</p>
          <menu class="ct-dialog__buttons ct-dialog__buttons--stack">
            <button value="keep" type="submit" class="ct-dialog__primary">Keep data, just deactivate for now</button>
            <button value="delete" type="submit" class="ct-dialog__danger">Delete data and remove from project</button>
            <button value="cancel" type="submit">Cancel</button>
          </menu>
        </form>`;
      d.addEventListener('close', () => {
        const v = d.returnValue;
        d.remove();
        resolve(v === 'delete' || v === 'keep' ? v : 'cancel');
      });
      document.body.append(d);
      d.showModal();
    });
  }

  /** The union of R packages declared by the currently-active (loaded) plugins —
   * what the offline cache must pre-fetch (with their dependency closure) so those
   * analyses work with no network. */
  requiredRPackages() {
    const set = new Set();
    for (const p of this.list()) if (p.activated) for (const pkg of p.rPackages || []) set.add(pkg);
    return [...set];
  }

  /** Union of R packages across ALL known plugins (loaded or not) — for the
   * "cache every plugin for offline" option (plan-ahead, larger download). */
  allRPackages() {
    const set = new Set();
    for (const p of this.list()) for (const pkg of p.rPackages || []) set.add(pkg);
    return [...set];
  }

  /** Union of R packages for a given set of plugin load keys — lets the launcher
   * pre-cache for the *selected* (ticked) plugins, which aren't loaded until Start. */
  rPackagesForKeys(keys) {
    const want = new Set(keys || []);
    const set = new Set();
    for (const p of this.list()) if (want.has(p.key)) for (const pkg of p.rPackages || []) set.add(pkg);
    return [...set];
  }

  /** The keys of every currently-active (loaded) plugin — the set a project
   * persists so reopening it restores the same analyses/importers. Uses *loaded*,
   * not merely `enabled`: a plugin can be un-disabled yet never activated (the
   * launcher only loads what was selected), and we want what's actually wired. */
  activatedKeys() {
    return this.list().filter((p) => p.activated).map((p) => p.key);
  }

  /** Drive the active plugin set to exactly `keys` (accepts load keys or manifest
   * ids): load what's wanted-but-inactive, unload what's active-but-unwanted. The
   * shared primitive behind the launcher's picker *and* per-project plugin restore;
   * unknown keys (e.g. a user plugin absent on this machine) are simply skipped. */
  async applyActivatedSet(keys) {
    const want = new Set(keys || []);
    const list = this.list();
    const keySet = new Set();
    for (const p of list) if (want.has(p.key) || (p.id && want.has(p.id))) keySet.add(p.key);
    const toActivate = [];
    const toDeactivate = [];
    for (const p of list) {
      const w = keySet.has(p.key);
      if (w && !p.activated) toActivate.push(p.key);
      // Disable every non-wanted plugin (not just ones currently loaded), so the
      // disabled set is the exact complement of the active set. Otherwise a
      // never-loaded-but-not-disabled plugin reads as "enabled but not loaded" —
      // which the manager (correctly) labels "failed to load", a false alarm.
      else if (!w && p.enabled) toDeactivate.push(p.key);
    }
    // Deactivations are cheap (dispose) and rare at launch — do them first, in order.
    for (const key of toDeactivate) await this.#applyEnabled(key, false);
    // Activations are the slow part (cached fetch + sandbox handshake + module import
    // + activate). Run them with a concurrency cap instead of one-at-a-time, which cut
    // launch from ~N sequential handshakes to ~N/cap waves — a big win offline (#120).
    await this.#runPool(toActivate, (key) => this.#applyEnabled(key, true));
  }

  /**
   * Bring the live plugin set in line with what the PROJECT says (#157).
   *
   * Takes opinions, not a set, and that difference is the whole reason the tier exists:
   * a plugin the project has never mentioned is left exactly as it is. Only a recorded
   * `false` switches anything off. {@link applyActivatedSet} cannot express that — an
   * absence there means "off", which is the inference that made a deactivation
   * unpropagatable in the first place.
   *
   * Records nothing: carrying out the project's state is not a new decision about it.
   *
   * @param {Map<string, boolean>} opinions  from `foldPluginOpinions`
   * @returns {Promise<string[]>} keys whose live state actually changed
   */
  async applyProjectPlugins(opinions) {
    if (!(opinions instanceof Map) || !opinions.size) return [];
    const list = this.list();
    const byKey = new Map(list.map((p) => [p.key, p]));
    const byId = new Map(list.filter((p) => p.id).map((p) => [p.id, p]));
    const todo = [];
    for (const [key, want] of opinions) {
      const p = byKey.get(key) ?? byId.get(key); // ids appear in migrated legacy sets
      if (!p || p.activated === want) continue; // not installed here, or already right
      todo.push([p.key, want]);
    }
    for (const [key, want] of todo) if (!want) await this.#applyEnabled(key, false);
    await this.#runPool(todo.filter(([, w]) => w).map(([k]) => k), (key) => this.#applyEnabled(key, true));
    return todo.map(([k]) => k);
  }

  /** All known plugins for the dialog, with state + origin. */
  list() {
    const activated = new Set(this.#loader.list().map((m) => m.id));
    return this.#entries().map((e) => {
      const cat = this.#catalog[e.key];
      return {
        key: e.key,
        builtin: !!e.builtin,
        // Deployment-provided (#185): shown as such, and its index may ask for it to be on
        // by default in a fresh launch.
        site: !!e.site,
        siteDefault: !!e.defaultOn,
        id: cat?.id ?? null,
        name: cat?.name ?? e.name ?? prettyName(e.url || e.key),
        category: cat?.category || 'Other',
        version: cat?.version ?? null,
        howto: cat?.howto ?? null,
        howtoIndex: cat?.howtoIndex ?? [],
        howtoFile: cat?.howtoFile ?? null,
        keywords: cat?.keywords ?? [],
        disciplines: cat?.disciplines ?? [],
        rPackages: cat?.rPackages ?? [],
        menu: cat?.menu ?? [],
        workspaces: cat?.workspaces ?? [],
        collections: cat?.collections ?? [],
        media: cat?.media ?? false,
        codecs: cat?.codecs ?? [],
        url: e.url ?? null, // entry source URL (for the workspace manager to fetch)
        enabled: !this.#disabled.has(e.key),
        activated: cat?.id ? activated.has(cat.id) : false,
        // 'ok' | 'older' | 'newer' — API version vs the engine (warn-and-allow).
        // Only meaningful once loaded; a non-'ok' value shows a red mismatch badge.
        apiCompat: cat?.id ? this.#loader.apiCompat(cat.id) : 'ok',
        webAllowed: this.isWebAllowed(cat?.id),
        removable: !e.builtin,
        editable: e.kind === 'authored',
        // The provenance TOKEN — 'built-in' | 'site' | 'url' | 'file' | 'authored' | 'package'.
        // Two renderers consume it (originMeta below, and originText in app.js for the
        // missing-plugin dialog), so a new kind has to be taught to both. A site plugin sets
        // `builtin` too (it is undeletable like ours), which is why it is checked first: it
        // read "built-in" in the picker until a real site plugin proved otherwise.
        origin: e.site ? 'site' : e.builtin ? 'built-in' : e.kind,
      };
    });
  }

  // --- the picker -------------------------------------------------------------

  /**
   * Edit ▸ Plugins. The screen itself is {@link PluginPicker} in its `live` mode — the SAME
   * component the launcher mounts in its centre column, after the owner called the two
   * “almost identical” and asked for one module (2026-10-01). What was here was a second
   * renderer of the same catalogue, which is how the two drifted into different layouts,
   * different glyphs for one verb, and five capabilities on exactly one surface each.
   */
  async #showDialog() {
    // Imported on demand, and that is deliberate: the picker is UI over this manager, so the
    // dependency runs picker -> manager. A static import here would make it a cycle and pull
    // the picker (and its download/preset chain) into every context that only wants the
    // manager - the headless tests among them.
    const { openPluginModal } = await import('./plugin-picker.js');
    openPluginModal(this.#pickerHost());
  }

  /** A nested prompt for a plugin URL. Resolves the trimmed URL, or null. */
  #promptUrl() {
    return new Promise((resolve) => {
      const d = document.createElement('dialog');
      d.className = 'ct-dialog';
      d.innerHTML = `
        <form method="dialog" class="ct-dialog__form">
          <h2 class="ct-dialog__title">Add plugin from URL</h2>
          <p class="ct-dialog__hint">Paste the URL of a plugin's entry module (a <code>.js</code> file).
            A cross-origin URL must be served with CORS enabled by its author (there's no proxy).</p>
          <input name="url" type="url" class="ct-plugins__urlinput" placeholder="https://…/index.js" autocomplete="off">
          <menu class="ct-dialog__buttons">
            <button value="cancel" type="submit">Cancel</button>
            <button value="ok" type="submit" class="ct-dialog__primary">Add</button>
          </menu>
        </form>`;
      d.addEventListener('close', () => {
        const ok = d.returnValue === 'ok';
        const url = d.querySelector('input[name="url"]').value.trim();
        d.remove();
        resolve(ok ? url : null);
      });
      document.body.append(d);
      d.showModal();
      d.querySelector('input').focus();
    });
  }
}

// --- helpers ---------------------------------------------------------------

// `openPluginAbout` was deleted with #192. The ⓘ it served now opens the plugin's page
// in the how-to guide, where its documentation already lived: the dialog showed the
// plugin's one-line `howto`, and the legacy bridge publishes that same string as a
// topic, so a plugin was documented twice in two different renderings. What the dialog
// knew and the guide did not — "adds N items to the menus" — is generated onto the
// entry page from the same catalogue row.
/** A short, collision-resistant hex token. */
function randHex(n) {
  return crypto.randomUUID().replace(/-/g, '').slice(0, n);
}

/** Prepare a forked plugin's source so it loads as a *distinct* plugin: give the
 * manifest a fresh `id` (required — the original's id is already taken) and the
 * "(copy)" display name. Both target the first matching manifest literal; the
 * id rewrite is the load-critical one (the only `id:` in a declarative manifest),
 * the name is cosmetic. If the source has no manifest `id`, it wouldn't load
 * anyway and the save-time error will say so. */
function forkSource(source, copyName) {
  let out = source.replace(
    /(\bid\s*:\s*)(['"`])([^'"`]*)\2/,
    (_m, pre, q, old) => `${pre}${q}${(old || 'plugin') + '-copy-' + randHex(6)}${q}`,
  );
  out = out.replace(
    /(\bname\s*:\s*)(['"`])([^'"`]*)\2/,
    (_m, pre, q) => `${pre}${q}${copyName.replace(new RegExp(q, 'g'), '\\' + q)}${q}`,
  );
  return out;
}

/** Download `text` as a file (used to export a plugin's source). */
function downloadText(filename, text) {
  downloadBlob(new Blob([text], { type: 'text/javascript;charset=utf-8' }), filename);
}

/** Every asset a manifest declares (top-level `assets` + each codec's `assets`) —
 * the plugin's own dependency list, used to decide single-file vs package export. */
function declaredAssets(manifest) {
  const out = [];
  const push = (list) => {
    if (Array.isArray(list)) for (const a of list) if (a && a.name) out.push(a);
  };
  push(manifest?.assets);
  for (const c of manifest?.codecs || []) push(c?.assets);
  return out;
}

/** Filesystem-safe slug for a plugin export filename. */
function pluginSlug(name) {
  return (
    String(name || 'plugin')
      .trim()
      .replace(/[^\w.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'plugin'
  );
}

/** Open a file picker for a plugin source file. Resolves the File, or null. */


/** Does a plugin match the search query? Matches across name, id, category, and
 * keywords — so an oddly-named plugin is still found by what it does. */
/**
 * How a plugin's provenance reads in the picker. Mostly the token itself, except a deployment's
 * own plugin, which names the deployment — “built-in” would be wrong (it is not ours) and
 * “site” would be jargon (#185).
 *
 * @param {{origin?:string}} p a row from {@link PluginManager#list}
 * @param {string|null} [siteName] the deployment's name, for tests; defaults to the config
 */
export function originMeta(p, siteName = deployConfig().siteName) {
  if (p?.origin !== 'site') return p?.origin ?? '';
  return siteName ? `from ${siteName}` : 'from this site';
}

/**
 * Fold the punctuation a user cannot be expected to type. Real menu labels carry EN DASHES
 * (`Kaplan–Meier`, `Shapiro–Wilk`, `Hosmer–Lemeshow`), so someone typing the right name with
 * the hyphen on their keyboard has to match them — under the old substring search that was a
 * silent miss on exactly the analyses people go looking for by name.
 */
function normalizeSearch(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[‐-―−]/g, '-') // hyphens, dashes, minus sign
    .replace(/[‘’ʼ]/g, "'") // curly apostrophes
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Does this plugin answer the query, and **which of its analyses did the answering**?
 *
 * The question this exists to answer is "what do I enable to do X?" (#183). The search used to
 * read `[name, id, category, keywords]` only, so a user after a Hosmer–Lemeshow test or a
 * Kaplan–Meier curve searched the one dialog that could have told them and got "No plugins
 * match your search" — while the plugin providing it sat right there, switched off.
 *
 * The index was already being kept: {@link PluginManager#recordCatalog} stores every
 * catalogued plugin's action labels (`menu`, aggregated across analyses, importers, exporters
 * and codecs) precisely so a not-yet-activated plugin can still show full detail. Nothing here
 * is new data — the search simply never looked at it. `howto` is matched for the same reason.
 *
 * Terms are ANDed and order-independent, so "survival curve" and "curve survival" both reach
 * "Kaplan–Meier & log-rank" — strictly more forgiving than the old whole-string substring.
 *
 * `items` is what makes the answer actionable rather than a bare hit: the action labels a term
 * actually touched, so the row can name the analysis it found, next to the Enable box.
 *
 * @param {{name?:string, id?:string, category?:string, keywords?:string[], menu?:string[], howto?:string}} p
 * @param {string} q
 * @returns {{hit:boolean, items:string[]}}
 */
export function matchPlugin(p, q) {
  const terms = normalizeSearch(q).split(' ').filter(Boolean);
  if (!terms.length) return { hit: true, items: [] };
  const labels = (p?.menu || []).map((m) => String(m ?? '')).filter(Boolean);
  const normLabels = labels.map(normalizeSearch);
  const hay = normalizeSearch(
    [p?.name, p?.id, p?.category, ...(p?.keywords || []), ...labels, p?.howto || ''].join(' '),
  );
  if (!terms.every((t) => hay.includes(t))) return { hit: false, items: [] };
  // Only the labels a term actually touched: a match on the plugin's own name points at no
  // analysis in particular, and listing all of them would bury the one that was asked for.
  return { hit: true, items: labels.filter((_, i) => terms.some((t) => normLabels[i].includes(t))) };
}

/**
 * The "what you get" hover text, in ONE place because the two pickers render the same
 * catalogue and had drifted on exactly this line (#177): the launcher built it inline and the
 * plugin manager had nothing at all. Returns '' for a plugin that declares no actions.
 */
export function addsTooltip(p) {
  const menu = (p?.menu || []).filter(Boolean);
  return menu.length ? `${p.name} adds:\n• ${menu.join('\n• ')}` : '';
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Persist a small record to localStorage. Returns whether it actually landed.
 *
 * The return value is not decoration. This same function persists the disabled set (a
 * preference — losing it is a shrug) AND the `#user` index, which used to carry AUTHORED
 * PLUGIN SOURCE. A quota failure was swallowed with the comment "choices just won't
 * persist", so writing a plugin in the in-app creator, saving it, and watching it load
 * and work told you nothing about whether a single byte had been written. Close the tab
 * and the work was gone, silently. Source now lives in OPFS (see #sourceStore), and this
 * reports failure so a caller can say so rather than imply success.
 */
function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn(`[plugins] could not persist ${key}:`, err?.message || err);
    return false;
  }
}

/** Parse persisted web grants into `Map<qualifiedId, Set<origin>>`. The current
 * format is `{ id: [origin, …] }`. The legacy v1 format was a flat `[id, …]` array
 * (a per-plugin *boolean* "any URL" grant); that is intentionally dropped on read
 * so an over-broad old grant becomes a one-time re-prompt rather than silently
 * carrying forward unbounded host access (#89). */
function readWebGrants(raw) {
  const m = new Map();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, origins] of Object.entries(raw)) {
      if (Array.isArray(origins)) {
        const set = new Set(origins.filter((o) => typeof o === 'string' && o));
        if (set.size) m.set(id, set);
      }
    }
  }
  return m;
}

/** A readable fallback name from a plugin URL (used only if it never loaded). */
function prettyName(url) {
  const m = String(url).match(/([^/]+)\/index\.js$/);
  return (m ? m[1] : url).replace(/^builtin-/, '').replace(/-/g, ' ');
}
