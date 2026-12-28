/**
 * @file loader.js
 * Plugin lifecycle: fetch → sandbox → import → version-check → activate → unload.
 *
 * ## Isolation: all plugins are equal
 * There is no privileged loading path. Every plugin — the built-in Frequencies
 * analysis included — runs inside its own sandboxed `<iframe>` and talks to the
 * engine only over `postMessage`. The engine never imports plugin code into its
 * own realm. This is the Factorio / VS Code principle taken literally: the
 * official content is just the official mod, subject to the exact same boundary,
 * trust level, and API as any third-party plugin. Concretely that means a plugin
 * cannot reach the engine's JS heap or the host DOM, and anything it returns
 * (e.g. result HTML) is treated as untrusted.
 *
 * The mechanics: the loader fetches the plugin's entry-module source, spins up a
 * sandboxed {@link plugin-host.html} iframe, and hands the source to that iframe
 * to import from a blob URL. A {@link PluginBroker} per iframe services the
 * plugin's API calls against the core services. See plugin-broker.js for the
 * wire protocol.
 */

import { PluginBroker } from './plugin-broker.js';
import { debug } from './debug.js';
import { attachSandbox } from './plugin-sandbox.js';
import { bareSpecifiers, collectModuleClosure } from './plugin-modules.js';
import { scopedAssetList } from './asset-store.js';
import { textRef, mediaRef, resolveAnchor, needsAttention } from './anchors.js';
import { assetRefDecls, declaredCollections } from './collections.js';

/**
 * API contract version the engine implements. A plugin declares the version it
 * targets in its manifest. The loader is **warn-and-allow**: any mismatch (different
 * major, or a newer minor than the engine) still loads the plugin but marks it with a
 * compat level ({@link apiCompatStatus}) the plugin manager shows as a red "built for
 * a different version" badge — no shims, no hard break.
 * @type {string}
 */
/**
 * The chart-drawing stdlib's SOURCE, fetched once and cached.
 *
 * Handed to every plugin sandbox so a plugin declaring `manifest.charts` can be given
 * the library as a real module namespace. It has to travel as text: a module cannot be
 * structured-cloned, and a blob URL minted in this realm is not fetchable from an
 * opaque-origin frame. Resolved against `import.meta.url` so it follows the app wherever
 * it is served from, and cached because every plugin load would otherwise re-read it.
 *
 * A failure here is not fatal — a plugin with no `charts` section never looks at it, and
 * one that does gets a clear error from the frame instead of a broken import.
 */
/**
 * The general plugin stdlib's SOURCE, fetched once and cached.
 *
 * Travels the same way, and for the same reasons, as the chart stdlib below: a module
 * cannot be structured-cloned, and a blob URL minted in this realm is not fetchable from
 * an opaque-origin frame — so the text goes over and the frame blobs it in its own realm.
 *
 * Unlike the chart library this is handed to EVERY plugin rather than only to those
 * declaring a `charts` section, because it carries what any plugin might need (escaping,
 * filenames, the app's formatting voice) and there is no useful declaration to gate it
 * behind. A failure here is not fatal: `app.std` is simply absent, and a plugin that
 * feature-detects carries on.
 */
let pluginStdlibPromise = null;
export function pluginStdlibSource() {
  if (!pluginStdlibPromise) {
    pluginStdlibPromise = fetch(new URL('./plugin-stdlib.js', import.meta.url))
      .then((r) => (r.ok ? r.text() : ''))
      .catch(() => '');
  }
  return pluginStdlibPromise;
}

let chartStdlibPromise = null;
function chartStdlibSource() {
  if (!chartStdlibPromise) {
    chartStdlibPromise = fetch(new URL('./charts/stdlib.js', import.meta.url))
      .then((r) => (r.ok ? r.text() : ''))
      .catch(() => '');
  }
  return chartStdlibPromise;
}

export const API_VERSION = '0.1.0';

// The sandbox document + its per-capability CSP live in one place now
// (plugin-sandbox.js); the loader just asks for a capability by name. A codec plugin
// needs the WASM/worker CSP; a media plugin (importer probing bytes, or a coding
// workspace) needs the media CSP in this compute frame too; everything else is
// `strict`. (A media workspace ALSO gets the media CSP on its separate visible frame,
// granted by the workspace manager, since that's where it renders.)

/**
 * Compute a plugin's **qualified id** — its globally-unique identity — by
 * namespacing the author-declared `manifest.id` (a short *local* name) with its
 * **origin**, so two unrelated plugins can never collide (#102). Built-ins are the
 * reserved `builtin-…` namespace and pass through unchanged (zero churn; they're
 * already unique and app-controlled). A third-party plugin loaded from a URL is
 * namespaced by its **host** (verifiable — the author had to serve it from there);
 * a file/authored plugin by its self-declared `manifest.author` (unverifiable, so
 * it only guards against *accidental* clashes), falling back to `local`.
 *
 * Because the namespace is prepended by the host (never by the author's id text),
 * a third-party plugin can't forge a `builtin-…` identity or squat another's.
 *
 * A **site** plugin — one this deployment serves from its own directory (#185) — is namespaced
 * by the deployment's declared prefix (`sdsu-attendance`). That prefix is prepended by the HOST
 * from `deploy.json`, never taken from the plugin's own id, which is what makes it worth
 * anything: a site plugin cannot mint `builtin-…`, and two deployments' plugins cannot collide
 * inside one saved project.
 *
 * @param {{kind:'builtin'|'site'|'url'|'file'|'authored', url?:string, namespace?:string}} origin
 * @param {{id:string, author?:string}} manifest
 * @returns {string} the qualified id, e.g. `builtin-regression`, `sdsu-attendance`,
 *   or `alice.dev:regression`.
 */
/**
 * A plugin id is a KEY, so it is VALIDATED rather than cleaned.
 *
 * Cleaning a key silently is how two plugins come to share one: `#ensureIdAvailable`
 * guarantees qualified-id uniqueness (#102) by comparing exact strings, so if a character
 * were stripped after that comparison the guarantee would be checking a value that no
 * longer exists. Rejecting instead keeps the check and the key talking about the same
 * string, and matches the rule the rest of the manifest already follows — a bad
 * declaration costs that plugin the feature, never the whole app.
 *
 * ASCII, lowercase-or-upper letters, digits, dot, underscore, hyphen; must begin with a
 * letter or digit; 64 characters. Every one of the sixty built-ins and every id the
 * in-app creator generates (`authored-<8 hex>`) is already inside this, so it describes
 * what the project actually uses rather than inventing a new convention.
 *
 * No colon: that is the namespace separator this function inserts and
 * {@link module:core/workspace-store~ownerToken} splits on. No slash, whitespace,
 * control character, NUL, surrogate or invisible — an id appears in two `confirm()`
 * prompts in the plugin manager, where a newline forges extra lines of dialog text.
 */
const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Render an untrusted string safely INSIDE AN ERROR MESSAGE about that string.
 *
 * The messages below name the offending id, and the whole reason it is being rejected is
 * that it may carry newlines or bidi overrides — which would then be carried by the
 * complaint, into the same `confirm()` and `alert()` surfaces. A validator that quotes
 * its input verbatim re-introduces exactly what it is there to stop.
 */
function idPreview(s) {
  const printable = String(s ?? '').replace(/[^\x20-\x7E]/g, '?');
  return printable.length > 40 ? printable.slice(0, 40) + '…' : printable;
}

/**
 * Slug a self-declared or parsed string into an id NAMESPACE.
 *
 * Restricted to the same ASCII class as the id itself, because the namespace is half of
 * the key and is shown beside it. It grants nothing — `ownerToken` stopped reading
 * authority off this prefix — so mangling it costs nothing but legibility, which is why
 * this cleans where the id proper rejects.
 */
function slugNamespace(s, fallback) {
  const slug = String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9._-]/g, '-')  // anything else, a colon in an IPv6 host included
    .replace(/-{2,}/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 40);
  return slug || fallback;
}

export function qualifyId(origin, manifest) {
  const local = String(manifest?.id ?? '').trim();
  if (!local) throw new Error('Plugin manifest is missing an id.');
  if (!LOCAL_ID.test(local)) {
    throw new Error(
      'Plugin id "' + idPreview(local) + '" is not usable. An id is a storage key: it may '
      + 'contain only ASCII letters, digits, dot, underscore and hyphen, must start with a '
      + 'letter or digit, and must be at most 64 characters.',
    );
  }
  if (!origin || origin.kind === 'builtin') return local; // reserved builtin namespace
  if (origin.kind === 'site') {
    const ns = slugNamespace(origin.namespace, 'site');
    // Already prefixed by its author? Leave it — `sdsu-sdsu-attendance` helps nobody. Anything
    // else gets the prefix even if it starts with `builtin-`, so a would-be forgery reads as
    // exactly what it is: `sdsu-builtin-frequencies`.
    return local === ns || local.startsWith(`${ns}-`) ? local : `${ns}-${local}`;
  }
  if (origin.kind === 'url') {
    let host = '';
    try {
      // `hostname`, not `host`: `host` carries the PORT, so a plugin served from
      // `https://example.com:8080/p.js` produced the id `example.com:8080:thing` — two
      // colons, and `ownerToken` splits on the first, so the namespace silently became
      // `example.com` with `8080:thing` dangling. An IPv6 literal arrives bracketed and
      // full of colons; `slugNamespace` flattens both cases.
      host = new URL(origin.url).hostname;
    } catch {
      /* relative/garbage URL → fall back below */
    }
    return `${slugNamespace(host, 'url')}:${local}`;
  }
  // file / authored: the author tag is the namespace (self-declared); else 'local'.
  return `${slugNamespace(manifest?.author, 'local')}:${local}`;
}

/**
 * Deny-all service bundle for the {@link Loader#probe} path. Probing only reads a
 * plugin's manifest, but importing the plugin runs its top-level module code,
 * which can RPC the broker before the plugin is ever activated or consented to.
 * Handing that code the real services would let a merely-*inspected* plugin read
 * the active dataset, run arbitrary R, etc. So the probe broker gets these stubs:
 * any `app.<ns>.<method>()` throws. A `Proxy` covers every namespace/method the
 * broker's dispatch might reference (present and future) without enumeration.
 *
 * @returns {{data:object, results:object, webr:object, ui:object, web:object}}
 */
function probeServices() {
  const deny = (ns) =>
    new Proxy(
      {},
      {
        get: (_t, prop) => () => {
          throw new Error(
            `app.${ns}.${String(prop)} is unavailable while inspecting a plugin (it isn't activated yet).`,
          );
        },
      },
    );
  return { data: deny('data'), results: deny('results'), webr: deny('webr'), ui: deny('ui'), web: deny('web') };
}

/**
 * A plugin is **fully declarative**: a `manifest` (data) describing what it
 * contributes, plus **named exported functions** the manifest references. The host
 * does all wiring — there is no `activate`, and the `app` surface exposes no
 * registration verbs. A plugin can only do what a manifest section exists for.
 *
 * @typedef {Object} PluginManifest
 * @property {string} id - Globally unique, stable id, e.g. `'builtin-frequencies'`.
 * @property {string} name - Human-readable name.
 * @property {string} version - The plugin's own semver version.
 * @property {string} apiVersion - Engine API version targeted, e.g. `'0.1.0'`.
 * @property {string[]} [rPackages] - R packages to pre-install on load.
 * @property {string} [category] - Section the plugin manager files it under, and
 *   the **top-level menu** its items appear under (the two always agree — the host
 *   owns placement; a plugin can't choose). Use a **specific** category by *method
 *   family*, not a generic "Analysis" bucket. Recommended vocabulary: `'Import'`,
 *   `'Descriptive Statistics'`, `'Comparison'`, `'Correlation'`, `'Regression'`,
 *   `'Multivariate'`, `'Time Series'`, `'Resampling'`, `'Graphs'`, `'Export'`. An
 *   unrecognised value just makes a new section; missing → "Other".
 * @property {string[]} [keywords] - Extra search terms for the plugin manager.
 * @property {string} [howto] - Optional usage note shown behind the 🔍 in the plugin
 *   manager and in the Syntax guide. Write a line or two on using it from the GUI,
 *   then the syntax call form, e.g. `Pick variables in Descriptive Statistics ▸
 *   Frequencies. Syntax: run builtin-frequencies.run {"vars": ["gender","region"]}`.
 * @property {Array<HowtoTopic>} [howtoIndex] - The plugin's how-to topics, INDEX ONLY
 *   (#192). Small and always-resident: the catalogue is cached in localStorage and read
 *   on every boot, so the prose lives in {@link PluginManifest.howtoFile} instead. Any
 *   plugin may contribute — core's own topics are declared exactly this way.
 * @property {string} [howtoFile] - The markdown sidecar holding those topics' bodies,
 *   resolved like any other declared asset (the plugin's bundle, or a same-origin
 *   sibling). Sections are delimited by a line reading `--- id: <topic-id>`, and each id
 *   MUST appear in `howtoIndex`: an undeclared section is unreachable and a declared topic
 *   with no section is a dead row, so both are reported to the author.
 * @property {Array<MenuItem>} [menu] - Menu actions. Each item is filed under
 *   `category`; clicking it gathers the item's `inputs`, binds them into R by name,
 *   then calls the named `run` function. Each variable's **designated missing codes
 *   are folded to `NA` at injection** by the host, so an analysis never needs to
 *   recode user-missing values itself (see `MenuItem.keepMissing` to opt out).
 * @property {Array<ImporterDecl>} [imports] - File/web importers (File ▸ Import).
 * @property {Array<ExporterDecl>} [exports] - Data exporters (File ▸ Export).
 * @property {Array<ExporterDecl>} [outputExports] - Report exporters (Export output…).
 *
 * @typedef {Object} HowtoTopic
 * @property {string} id - Stable, globally unique, and the address a `howto:` link uses.
 * @property {string} title - What the index row says.
 * @property {string} [category] - Groups the index; free text (missing — "Other").
 * @property {string[]} [keywords] - Search terms. Search covers titles, categories,
 *   keywords and the plugin name — NOT bodies, which would mean fetching every sidecar.
 *   Be generous here; it is the only thing standing between a reader's word and a miss.
 * @property {string[]} [needs] - Plugin ids this topic's instructions require. Rendered
 *   as an inline Enable rather than a warning: discovering the plugin you actually meant
 *   to use is the common case, not an error case.
 * @property {string[]} [seeAlso] - Related topic ids, including other plugins'.
 * @property {string} [file] - Override the plugin's `howtoFile` for this one topic.
 *
 * @typedef {Object} MenuItem
 * @property {string} label - Menu item text, e.g. `'Descriptives…'`.
 * @property {string} [howto] - The how-to topic this item's dialogs offer behind a ⓘ
 *   (#192). Optional: without it the ⓘ falls back to the plugin's entry page, so every
 *   dialog has one either way. Name it when a plugin's items want DIFFERENT pages.
 * @property {string} run - Name of the exported function to call: `run(app, inputs)`.
 * @property {number} [order] - Sort weight within the category menu (lower first).
 * @property {Array<InputDecl>} [inputs] - Inputs gathered (in order) before `run`.
 * @property {boolean} [keepMissing] - By default the host strips each bound
 *   variable's designated `missingValues` to `NA` at injection, so the analysis sees
 *   clean data with no recode of its own. Set `true` to receive the **raw codes**
 *   instead — only for analyses that report missingness themselves (e.g. Frequencies'
 *   valid/missing breakdown). The Data grid is never stripped — it shows what is stored.
 *   The **R Console and Run R script now share this default** (#159): `vars` and `data`
 *   arrive NA-folded like a plugin's inputs, with an "include missing values" checkbox
 *   in the console for the `keepMissing: true` case. They used to bind raw values while
 *   this file claimed the console mirrored the plugin contract — so an author prototyped
 *   against different data from the one their plugin would receive, which shows up as
 *   wrong numbers rather than an error.
 *
 * @typedef {Object} InputDecl
 * @property {string} name - Key under which the value is passed in `inputs` and
 *   bound in R (single variable → vector, multi → data.frame, scalar → value).
 * @property {'variables'|'number'|'choice'|'text'|'file'} [kind='variables']
 * @property {string} [label] - Role label (e.g. 'Outcome'); the host composes the
 *   dialog title/hint.
 * @property {string[]} [extensions] - (file) picker filter, e.g. `['.geojson']`.
 *   A `file` input opens a picker and passes the plugin `{ name, bytes:Uint8Array }`
 *   (a supplementary file — distinct from an importer, which makes a dataset).
 * @property {boolean} [multiple] - (variables) allow several; (choice) render a
 *   tick-list and deliver an array, the shape an SPSS "Statistics…" panel has.
 * @property {string[]} [types] - (variables) restrict to types, e.g. `['numeric']`.
 * @property {boolean} [optional] - cancel yields null/empty instead of aborting.
 * @property {boolean} [unique] - (variables) exclude vars chosen by earlier
 *   `unique` inputs in the same action (e.g. scatter X ≠ Y).
 * @property {Array<{value:string,label?:string}>} [options] - (choice) the choices.
 * @property {*} [default] - (number/choice/text) default value.
 *
 * @typedef {Object} ImporterDecl
 * @property {string} label
 * @property {string} parse - Named function `parse(app, {name, file})` →
 *   `{variables, columns|parquet}` (or null to abort). Returns the dataset; the
 *   host commits it.
 * @property {'file'|'web'} [source='file'] - `'web'` opens no picker.
 *   Declare it only when the endpoint is **directly fetchable from a browser** — i.e. it
 *   sends its own `Access-Control-Allow-Origin`. Needing a CORS proxy is a sign the source
 *   wants a file importer instead: the FRED importer was removed on 2026-10-26 for exactly
 *   that, having routed a user's API key through a third party to reach data that
 *   downloads keylessly.
 * @property {string[]} [extensions] - Picker filter (file source).
 * @property {boolean} [multiple] - Allow several files (pooled).
 * @property {boolean} [stage] - Host-mount the upload into WebR and pass `parse`
 *   the mounted `path` (no `file`). For large, R-parsed formats — avoids cloning
 *   a multi-GB file through the sandbox; the host owns the mount lifecycle.
 * @property {number} [order]
 *
 * @typedef {Object} ExporterDecl
 * @property {string} label
 * @property {string} export - Named function returning
 *   `{filename, mimeType, data}` for the host to download.
 * @property {string[]} [extensions]
 * @property {number} [order]
 *
 * @typedef {Object} WorkspaceDecl
 * @property {string} id - Unique workspace id, e.g. `'caqdas-coding'`.
 * @property {string} [title] - Tab title; defaults to `id`.
 * @property {Array<VerbDecl>} [verbs] - Operations the workspace exposes to the
 *   host. The host renders them (toolbar buttons, import/export picker entries,
 *   menu items) and routes clicks to the plugin's named function; the plugin owns
 *   the semantics and returns a typed envelope.
 *
 * @typedef {Object} VerbDecl
 * @property {string} id - Unique within this workspace, e.g. `'import-qdpx'`.
 * @property {string} label - User-facing label, e.g. `'Import QDPX project…'`.
 * @property {string} run - Name of the exported function: `run(app, {file?})` →
 *   `VerbResult`. The host calls this when the user clicks the verb.
 * @property {'toolbar'|'import'|'export'|'menu'} [category='toolbar'] - Where the
 *   host surfaces the verb: `toolbar` = workspace tab toolbar strip, `import` =
 *   File ▸ Import picker, `export` = File ▸ Export picker, `menu` = top-level menu.
 * @property {{extensions: string[]}} [needsFile] - If present, the host opens a
 *   file picker synchronously on the click (preserving user activation) and passes
 *   the `File` to the verb function. Required for any verb that consumes a file —
 *   the browser's activation rule prevents the plugin from opening its own picker.
 * @property {string[]} [extensions] - For `category: 'export'`: the file extensions
 *   this verb WRITES, e.g. `['.qdpx']`. The first one is the extension Save As puts
 *   on the file. Declare it or the file is saved with none, and the browser then
 *   names it from the MIME type — a `.qdpx` export landed as `.zip`, invisible to
 *   the matching importer's own `.qdpx` filter. (Import verbs declare what they READ
 *   via `needsFile.extensions`; these are different directions, not one field.)
 * @property {Array<InputDecl>} [inputs] - Optional host-gathered inputs (variable
 *   pickers, number fields, etc.) collected before invoking the verb. Most workspace
 *   verbs gather their own inputs via `app.ui.*`; use this for the rare case where
 *   host-gathered variable selection is needed before running.
 * @property {number} [order] - Sort weight within the category (lower first).
 * @property {string} [group] - Picker group heading (import/export categories).
 *
 * @typedef {Object} VerbResult
 * @property {boolean} ok - Whether the verb succeeded.
 * @property {string} [message] - Status text shown as a toast/inline message.
 * @property {string|string[]} [refresh] - What the host should re-read after the
 *   verb completes. Vocabulary: `'columns'` (variable metadata changed), `'dataset'`
 *   (a new dataset was created), `'output'` (results appended — flip to Output tab),
 *   `'workspace'` (workspace state changed — trigger autosave).
 */

/**
 * @typedef {Object} LoadedPlugin
 * @property {PluginManifest} manifest
 * @property {HTMLIFrameElement} iframe
 * @property {PluginBroker} broker
 */

/**
 * Loads, activates and unloads plugins, each in its own sandboxed iframe.
 */
export class PluginLoader {
  /** Core services bundle handed to each broker. @type {object} */
  #services;

  /** Hidden container holding all plugin iframes. @type {HTMLElement} */
  #sandboxContainer;

  /** id → loaded plugin record. @type {Map<string, LoadedPlugin>} */
  #plugins = new Map();

  /** hostUrl → fetched sandbox-document HTML (memoised). The sandbox iframes load
   * from a **blob: URL** of this HTML rather than the host URL directly: a sandboxed
   * opaque-origin iframe's navigation to a same-origin URL is NOT controlled by the
   * service worker, so `src=./plugin-host.html` can't be served from cache and would
   * fail offline once the SW controls the page (installed PWAs). Fetching the host
   * HTML on the (SW-controlled) main thread caches it; loading the iframe from a
   * blob: URL then needs no network or SW — same isolation (opaque origin), but works
   * offline (#92). Fetch + blob caching now lives in plugin-sandbox.js. */

  /** Asks the user to allow a plugin's first `app.web.get`. A *remembered* grant
   * resolves true without prompting; otherwise the user is prompted (and an allow
   * is remembered host-side). `(plugin: {id, name}, url) => Promise<boolean>`.
   * Defaults to deny. */
  #confirmNetwork;

  /**
   * @param {object} services - `{ data, results, webr, menus, ui, bus }`. These
   *   are the published service surfaces; the broker exposes a reviewed subset
   *   of them to plugins.
   * @param {Object} [opts]
   * @param {HTMLElement} [opts.sandboxContainer] - Where plugin iframes are
   *   appended. Defaults to a hidden `<div>` added to `document.body`.
   * @param {(plugin: {id: string, name: string}, url: string) => Promise<boolean>} [opts.confirmNetwork]
   *   - Consent gate for a plugin's first network request (resolves a remembered
   *     grant without prompting).
   */
  constructor(services, opts = {}) {
    this.#services = services;
    this.#sandboxContainer = opts.sandboxContainer ?? createHiddenContainer();
    this.#confirmNetwork = opts.confirmNetwork ?? (async () => false);
  }

  /**
   * Load and activate a plugin from a module URL.
   *
   * @param {string} url - Same-origin URL of the plugin's entry module, e.g.
   *   `'./plugins/builtin-frequencies/index.js'`. The loader fetches its source
   *   and runs it inside a sandbox; the URL is never `import()`ed by the engine.
   * @returns {Promise<PluginManifest>} The activated plugin's manifest.
   */
  async activate(url, origin = { kind: 'url', url }) {
    // Fetch the plugin source on the host so we can hand it to the opaque-origin
    // sandbox, which cannot fetch it itself. Same-origin always works; a
    // cross-origin URL needs the author to CORS-enable it (no proxy here).
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch plugin ${url}: HTTP ${res.status}`);
    const code = await res.text();
    // Record the entry URL so the plugin's declared assets can resolve from
    // *siblings* of it — same author-controlled origin, verifiable (#119).
    return this.#instantiate(code, url, origin, { entryUrl: url });
  }

  /**
   * Activate a plugin from its **source text** directly (no fetch) — used for
   * file-picked plugins and any case where the host already has the code.
   *
   * @param {string} code - The plugin's entry-module source.
   * @param {string} [label='plugin'] - A label for errors/consent prompts.
   * @param {object} [origin] - Origin descriptor (for id namespacing).
   * @param {Map<string,Uint8Array>} [assets] - Bundled package assets by entry name,
   *   for a multi-file plugin loaded from a `.ctplugin` zip — its declared assets
   *   resolve from this bundle rather than a URL sibling (#119).
   * @returns {Promise<PluginManifest>}
   */
  async activateSource(code, label = 'plugin', origin = { kind: 'authored' }, assets = null) {
    return this.#instantiate(code, label, origin, { assets });
  }

  /**
   * Read a plugin's manifest **without activating it** — sandbox the code, grab
   * the exported manifest, then tear the sandbox down. Used to populate the
   * plugin picker/launcher with full metadata (category, disciplines) for
   * plugins the user hasn't switched on, without keeping ~N iframes alive or
   * doing any R work. The probe is throwaway: it never enters `#plugins`.
   *
   * @param {string} url
   * @returns {Promise<PluginManifest>}
   */
  async probeManifest(url, origin = { kind: 'url', url }) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch plugin ${url}: HTTP ${res.status}`);
    return this.#probe(await res.text(), url, origin, { entryUrl: url });
  }

  /** Like {@link probeManifest} but from source text (file/authored plugins). */
  async probeManifestSource(code, label = 'plugin', origin = { kind: 'authored' }) {
    return this.#probe(code, label, origin);
  }

  /**
   * Read one of a plugin's own modules by filename — from its `.ctplugin` bundle, or from a
   * sibling of its entry URL. Returns null when there is no such file, which is not an error:
   * see {@link PluginLoader#moduleClosure}.
   */
  #moduleReader({ entryUrl = null, assets = null } = {}) {
    return async (name) => {
      if (assets && assets.has(name)) return new TextDecoder().decode(assets.get(name));
      if (!entryUrl) return null;
      const base = new URL(entryUrl, location.href);
      const target = new URL(`./${name}`, base);
      // The same rule a declared asset follows: a plugin's files come from the plugin's own
      // origin, never from wherever a specifier happens to point.
      if (target.origin !== base.origin) return null;
      const res = await fetch(target.href);
      return res.ok ? res.text() : null;
    };
  }

  /**
   * The plugin's own modules, discovered from its source so they can be sent with it.
   *
   * **Nothing here is fatal, deliberately.** The specifiers are found by scanning text, so a
   * commented-out `import './old.js'` looks exactly like a real one. Throwing on a module that
   * cannot be read would turn a stale comment into a broken plugin — and every built-in is
   * single-file today, so the failure would be new, not pre-existing. Unreadable or
   * unsupported specifiers are reported and skipped; if one was genuinely needed, the import
   * itself fails next, naming it.
   */
  async #moduleClosure(code, label, opts) {
    const { modules, issues } = await collectModuleClosure(code, this.#moduleReader(opts));
    for (const issue of issues) {
      try { console.warn(`[plugin ${label}] ${issue.why}`); } catch { /* console may be gone */ }
    }
    return modules;
  }

  /** Sandbox `code`, return its manifest (id qualified by origin), and dispose the
   * sandbox. No activation. */
  async #probe(code, label, origin, opts = {}) {
    const iframe = this.#createIframe();
    // A probe only reads the manifest — it must expose NO capabilities. Importing
    // the plugin runs its top-level module code, which can synchronously RPC the
    // broker before any activation/consent; with the real service bundle that would
    // let a merely-inspected (never-trusted) plugin read the active dataset or run R.
    // So the probe broker gets deny-all stubs: every `app.*` call throws.
    const broker = new PluginBroker({ iframe, services: probeServices(), onError: () => {} });
    this.#sandboxContainer.append(iframe);
    const { loaded } = await attachSandbox(iframe, 'strict');
    try {
      await loaded;
      await broker.whenReady();
      // A multi-file plugin has to be READABLE as well as runnable: without its modules the
      // probe's import fails and the plugin cannot even be catalogued.
      const modules = await this.#moduleClosure(code, label, opts);
      const manifest = await broker.sendLoad(bareSpecifiers(code), await chartStdlibSource(), modules, await pluginStdlibSource());
      if (!manifest || typeof manifest.id !== 'string') {
        throw new Error(`Plugin at ${label} exported no valid manifest`);
      }
      manifest.id = qualifyId(origin, manifest); // origin-namespaced identity (#102)
      return manifest;
    } finally {
      broker.dispose();
      iframe.remove();
    }
  }

  /**
   * Sandbox, import, version-check and activate a plugin from source text. Every
   * plugin is treated identically (see the file header): each gets a
   * **network-gated** `app.web` whose first request needs user consent — the
   * host-mediated path is the only network a plugin has (the sandbox CSP blocks
   * its own; see plugin-host.html). An allow is remembered host-side.
   *
   * @param {string} code
   * @param {string} label - URL or filename, for errors/consent.
   * @returns {Promise<PluginManifest>}
   */
  async #instantiate(code, label, origin, { capability = 'strict', entryUrl = null, assets = null } = {}) {
    // Identity for the consent gate. The manifest id isn't known until the plugin
    // loads, so the gate reads it from this holder — `web.get` only ever fires
    // after load + activate, by which point it's filled in.
    const ctx = { id: null, name: label };
    // PHASE MARKERS for the chain in this file's own header — fetch → sandbox → import →
    // version-check → activate. A plugin that does not appear in the menus has failed at
    // exactly one of those, and they fail differently: a blocked fetch, a frame that never
    // signals ready, a module that throws on import, an apiVersion mismatch, an
    // `activate` that rejects. The log had nothing from this file at all, so the symptom
    // ("the plugin isn't there") carried no information about which.
    const t0 = Date.now();
    debug('plugin-load', 'instantiating', { label, capability, bytes: code?.length ?? null });
    const iframe = this.#createIframe();
    const broker = new PluginBroker({
      iframe,
      services: this.#gatedServices(ctx),
      onError: (err) => console.error(`[plugin ${label}]`, err),
      // Reads the holder above, filled in once the manifest has been parsed — so log
      // lines carry the plugin's real id rather than `unknown`.
      pluginId: () => ctx.id ?? ctx.name ?? null,
    });


    // Append + point the iframe at a blob: URL of the sandbox document; the runtime
    // posts {t:'ready'} once wired up. blob: (not the host URL) so it works offline —
    // see plugin-sandbox.js.
    this.#sandboxContainer.append(iframe);
    // The blob URL now lives exactly as long as the frame loading it (#154 stage 1);
    // it used to self-destruct on a 15 s timer, which could revoke a slow frame's
    // source mid-load and guarantee the failure the deadline then reported.
    const { loaded } = await attachSandbox(iframe, capability);

    try {
      await loaded;             // the frame's own load/error — not a clock
      debug('plugin-load', 'frame loaded', { label, ms: Date.now() - t0 });
      await broker.whenReady(); // …and the guest's own ready signal
      debug('plugin-load', 'sandbox ready', { label, ms: Date.now() - t0 });
      const modules = await this.#moduleClosure(code, label, { entryUrl, assets });
      const manifest = await broker.sendLoad(bareSpecifiers(code), await chartStdlibSource(), modules, await pluginStdlibSource());

      if (!manifest || typeof manifest.id !== 'string') {
        throw new Error(`Plugin at ${label} exported no valid manifest`);
      }
      manifest.id = qualifyId(origin, manifest); // origin-namespaced identity (#102)
      // A codec plugin needs the WASM/worker-enabled sandbox. We load into the
      // default (strict) host just to read the manifest; if it declares codecs,
      // re-instantiate it in the codec host (cheap — the source is already fetched).
      if (Array.isArray(manifest.codecs) && manifest.codecs.length && capability !== 'codec') {
        broker.dispose();
        iframe.remove();
        return this.#instantiate(code, label, origin, { capability: 'codec', entryUrl, assets });
      }
      // A media plugin (importer or workspace) needs the media CSP to decode/probe or
      // render media in this frame. (#139). A media importer probes its file HERE, in
      // the compute frame — so unlike the visible-only workspace case, the loader grants
      // it too. blob: only, so it's still egress-safe.
      if (manifest.media === true && capability !== 'media' && capability !== 'codec') {
        broker.dispose();
        iframe.remove();
        return this.#instantiate(code, label, origin, { capability: 'media', entryUrl, assets });
      }
      if (this.#plugins.has(manifest.id)) {
        throw new Error(`Plugin "${manifest.id}" is already activated`);
      }
      // Warn-and-allow: a version mismatch is surfaced (a red badge in the plugin
      // manager) but does NOT stop the plugin loading — the user can still attempt it.
      const compat = apiCompatStatus(manifest); // throws only on missing/malformed apiVersion
      if (compat.level !== 'ok') {
        console.warn(
          `[loader] "${manifest.id}" targets API ${compat.declared} vs engine ${API_VERSION} ` +
            `(${compat.level}) — loading anyway`,
        );
      }

      // The gate's consent prompt / remembered-grant lookup keys off the plugin's
      // own identity, now that it's known.
      ctx.id = manifest.id;
      ctx.name = manifest.name || label;

      // NOTE: declared R packages are installed lazily on the plugin's first
      // invoke (see #ensurePackages), NOT here. Eagerly installing every
      // plugin's packages at load time fires dozens of concurrent WebR installs
      // at app start once many plugins are registered, which overwhelms/wedges
      // the runtime. Deferring to first real use keeps startup free of R work.

      await broker.sendActivate({ ...manifest, apiVersion: API_VERSION });

      // Retain origin/entryUrl + any bundled package assets so the plugin's
      // declared assets can be resolved on demand (#119) — from its own bundle, or
      // from a same-origin sibling of its entry URL.
      this.#plugins.set(manifest.id, { manifest, iframe, broker, origin, entryUrl, assets, apiCompat: compat.level });
      debug('plugin-load', 'loaded', {
        id: manifest.id, label, apiCompat: compat.level, ms: Date.now() - t0,
      });
      return manifest;
    } catch (err) {
      // WHERE it got to, which is the whole point of the markers above: this line plus the
      // last one that printed localises the failure to one step.
      debug('plugin-load', 'FAILED', {
        label, ms: Date.now() - t0, message: String(err?.message ?? err).slice(0, 200),
      });
      // Roll back a partially-loaded plugin so a failure leaves no orphan iframe.
      broker.dispose();
      iframe.remove();
      throw err;
    }
  }

  /** Services for a plugin: every host service as-is, but `web.get` gated behind
   * the consent callback. The first decision is cached for this instance (so a
   * mid-session block isn't re-prompted); a remembered allow is resolved by the
   * callback without a prompt. `ctx` carries the plugin identity, filled in once
   * the manifest loads (before any `web.get` can fire). */
  /** This plugin's own collection declarations — the scope for its asset refs. */
  #collectionsOf(id) {
    const rec = id ? this.#plugins.get(id) : null;
    return rec?.manifest ? declaredCollections([rec.manifest], () => id) : [];
  }

  #gatedServices(ctx) {
    const realWeb = this.#services.web;
    const confirmNetwork = this.#confirmNetwork;
    // Per-origin decision cache: consent is asked once per *host*, not once per
    // plugin. A new origin re-prompts, so an allow for one host never silently
    // authorises fetching (and exfiltrating to) another (#89).
    const decided = new Map(); // origin → boolean
    const web = Object.freeze({
      get: async (url) => {
        let origin;
        try {
          origin = new URL(String(url)).origin;
        } catch {
          throw new Error('web.get: invalid URL');
        }
        if (!decided.has(origin)) {
          decided.set(origin, await confirmNetwork({ id: ctx.id, name: ctx.name }, String(url)));
        }
        if (!decided.get(origin)) throw new Error('Network access was blocked for this plugin.');
        return realWeb.get(url);
      },
    });
    // Owner-scoped read/write of a workspace blob this plugin declares (#139) — bound
    // to the calling plugin's id so a plugin can only ever reach its own declared
    // workspaces (for a dataset it chooses, or the active one).
    const stateRead = (wsId, slotId) => this.#services.workspaceRead?.(ctx.id, wsId, slotId) ?? null;
    const stateWrite = (wsId, value, dsId, slotId) => this.#services.workspaceWrite?.(ctx.id, wsId, value, dsId, slotId);
    // The same binding for item records (#152), so a verb running here — an exporter,
    // an importer — reaches the plugin's own records without a workspace mount.
    const items = {
      list: (collection) => this.#services.itemsRead?.(ctx.id, collection) ?? [],
      put: (collection, id, fields) => this.#services.itemsWrite?.(ctx.id, collection, id, fields) ?? null,
      remove: (collection, id) => this.#services.itemsRemove?.(ctx.id, collection, id),
      // Read a collection ANOTHER plugin declared `read: 'public'` (#196). The host
      // decides; this is a pass-through with the caller's id stamped on it, exactly like
      // the three above. Returns [] for a collection that is undeclared or owner-only —
      // the same answer either way, so this cannot be used to enumerate what is installed.
      listFrom: (owner, collection) => this.#services.itemsReadFrom?.(ctx.id, owner, collection) ?? [],
      // What is readable at all, so a consumer need not hard-code an owner token.
      publicCollections: () => this.#services.itemsPublic?.() ?? [],
    };
    const selection = {
      get: (collection) => this.#services.selectionRead?.get(ctx.id, collection) ?? null,
      dataset: () => this.#services.selectionRead?.dataset() ?? null,
    };
    // Anchors (#166), on the compute frame as well as the workspace mount (#199).
    //
    // #196 let any activated plugin READ another's codings, and left this behind: a
    // coding's `anchor` field arrived with no way to ask where that region is NOW, because
    // `anchors` existed only if you were a mounted workspace. The options that leaves a
    // consumer are both bad — cache the offsets, which is the exact rot the anchor model
    // exists to prevent, or re-implement selector resolution, after which the host can no
    // longer report drift for records it did not resolve.
    //
    // Nothing is granted by exposing it. These are PURE functions over arguments the
    // caller supplies, including the subject: the mount is itself only a pass-through
    // (core/workspace-manager.js), so a compute frame is not getting a weaker version of
    // something a mount had earned. Host-owned so that resolution does not depend on the
    // plugin being activated — a deactivated plugin's records must still be reportable as
    // stale, which is why this never lived in plugin code.
    //
    // The subject is reachable from here too, which is what makes this complete rather
    // than ornamental: a coding's `doc` is a `__ct_rid`, and `app.data.getRows({
    // includeRowId: true })` returns rows keyed by it. Read the codings, read the column,
    // resolve.
    const anchors = {
      text: (text, start, end) => textRef(text, start, end),
      media: (selector, assetId) => mediaRef(selector, assetId),
      // A BATCH, so a consumer resolving a whole document's codings pays one round trip
      // rather than one per coding. Same signature as the mount's, deliberately: a plugin
      // that works in a workspace must work in a verb without being rewritten.
      resolve: (refs, subject) => (Array.isArray(refs) ? refs : [refs]).map((r) => resolveAnchor(r, subject)),
      // Which resolutions to flag. Exposed rather than left for the caller to derive from
      // `status`, because deriving it means hard-coding the confidence vocabulary — and
      // then a new status is silently treated as fine by every plugin that guessed.
      needsAttention: (res) => needsAttention(res),
    };
    // `assets.list()`, scoped to this plugin's own refs (#150). It existed only on the
    // workspace mount, so an exporter or importer holding item records could load and
    // put bytes but never ask what it was holding. Same scoping either way: the refs
    // come from the caller's own records, never from the shared, deduped pool.
    const assets = this.#services.assets
      ? {
        ...this.#services.assets,
        list: scopedAssetList({
          decls: () => assetRefDecls(this.#collectionsOf(ctx.id)),
          items: { list: (_owner, collection) => this.#services.itemsRead?.(ctx.id, collection) ?? [] },
          owner: ctx.id,
          assets: this.#services.assets,
        }),
      }
      : this.#services.assets;
    return Object.freeze({ ...this.#services, web, stateRead, stateWrite, items, selection, anchors, assets });
  }

  /**
   * Deactivate and unload a plugin: dispose its broker (which undoes its menu
   * items and subscriptions) and remove its iframe (which destroys its heap).
   *
   * @param {string} id
   * @returns {Promise<void>}
   */
  async unload(id) {
    const record = this.#plugins.get(id);
    if (!record) return;
    this.#plugins.delete(id);
    record.broker.dispose();
    record.iframe.remove();
  }

  /** @returns {PluginManifest[]} Manifests of all currently loaded plugins. */
  list() {
    return [...this.#plugins.values()].map((p) => p.manifest);
  }

  /** API-compat level of a loaded plugin: `'ok' | 'older' | 'newer'` (see
   * {@link apiCompatStatus}); `'ok'` if the id isn't loaded. Drives the plugin
   * manager's version-mismatch badge. */
  apiCompat(id) {
    return this.#plugins.get(id)?.apiCompat ?? 'ok';
  }

  /** Push a `pluginsChanged` notification to every loaded plugin's iframe so
   * workspace plugins that registered `app.plugins.onChange(cb)` can re-query. */
  broadcastPluginsChanged() {
    for (const record of this.#plugins.values()) {
      record.broker.sendPluginsChanged();
    }
  }

  /**
   * Invoke a named export on a loaded plugin (declarative API entry path). The
   * host gathers inputs and calls `run`/`parse`/`export` this way.
   * @param {string} id - Plugin id.
   * @param {string} fn - Exported function name.
   * @param {any[]} [args]
   * @returns {Promise<any>}
   */
  async invoke(id, fn, args = []) {
    const record = this.#plugins.get(id);
    if (!record) throw new Error(`Plugin "${id}" is not loaded`);
    await this.#ensurePackages(record);
    return record.broker.invoke(fn, args);
  }

  /**
   * Ask a loaded plugin's chart kind to describe itself for a model, or to render one.
   * Deliberately NOT routed through {@link Loader#invoke}: that path installs R packages
   * and calls a manifest-named export with `app`, neither of which a chart kind wants —
   * a render happens on every control tweak and must stay cheap.
   *
   * @param {string} id @param {string} kind
   * @param {'describe'|'render'} op @param {object} model @param {object} [view]
   */
  async chartCall(id, kind, op, model, view) {
    const record = this.#plugins.get(id);
    if (!record) throw new Error(`Plugin "${id}" is not loaded`);
    return record.broker.chartCall(kind, op, model, view);
  }

  /**
   * Install a plugin's declared R packages on first use, exactly once. The
   * promise is cached on the plugin record so concurrent/later invokes reuse it;
   * a failed install is not cached (so a later invoke can retry). Deferring to
   * first invoke keeps app startup from firing every plugin's installs at once.
   * @param {{manifest: PluginManifest, pkgs?: Promise<void>|null}} record
   */
  #ensurePackages(record) {
    const pkgs = record.manifest.rPackages;
    if (!pkgs?.length) return Promise.resolve();
    if (!record.pkgs) {
      record.pkgs = Promise.resolve(this.#services.webr.installPackages(pkgs)).catch((err) => {
        record.pkgs = null; // allow retry on a later invoke
        throw err;
      });
    }
    return record.pkgs;
  }

  /**
   * Resolve a **plugin-declared asset** to its bytes/text — the no-lock-in path
   * that lets a multi-file plugin bring its own dependencies instead of relying on
   * the host's shared-runtime allowlist (#119). A plugin declares its assets in the
   * manifest (`manifest.assets` and/or `codecs[].assets`: `{name, path?, kind?}`);
   * only *declared* names resolve here (the per-plugin allowlist), and only from:
   *  1. its own **bundle** (a `.ctplugin` package's entries), or
   *  2. a **same-origin sibling** of its entry URL (author-controlled + verifiable —
   *     the same trust basis as the host namespace in {@link qualifyId}).
   *
   * Off-origin targets are refused, preserving the sandbox boundary (no arbitrary
   * host fetches). Returns `null` when the plugin didn't declare `name`, so the
   * caller can fall back to the host's shared-library allowlist.
   *
   * @param {string} pluginId
   * @param {string} name
   * @returns {Promise<{kind:'text'|'bytes', value:string|Uint8Array}|null>}
   */
  async resolveAsset(pluginId, name) {
    const rec = this.#plugins.get(pluginId);
    if (!rec) return null;
    const decl = assetDecl(rec.manifest, name);
    if (!decl) return null; // not declared by this plugin → caller may use the host allowlist
    const kind = decl.kind === 'bytes' ? 'bytes' : 'text';
    const path = decl.path || name;
    // 1. The plugin's own bundle (a packaged .ctplugin) — bytes keyed by entry name.
    if (rec.assets && rec.assets.has(path)) {
      const raw = rec.assets.get(path);
      return { kind, value: kind === 'bytes' ? raw : new TextDecoder().decode(raw) };
    }
    // 2. A same-origin sibling of the entry URL (URL/built-in plugins).
    if (rec.entryUrl) {
      const base = new URL(rec.entryUrl, location.href);
      const target = new URL(path, base);
      if (target.origin !== base.origin) {
        throw new Error(`Plugin asset "${name}" resolves off-origin (${target.origin}) — blocked.`);
      }
      const res = await fetch(target.href);
      if (!res.ok) throw new Error(`Plugin asset "${name}" failed to load (HTTP ${res.status}).`);
      return { kind, value: kind === 'bytes' ? new Uint8Array(await res.arrayBuffer()) : await res.text() };
    }
    throw new Error(`Plugin asset "${name}" is declared but neither bundled nor reachable from an entry URL.`);
  }

  /** Bind the host-gathered inputs for a plugin's in-flight action (auto-injected
   * into its `webr.run`). Paired with {@link PluginLoader#clearActiveInputs}. */
  setActiveInputs(id, inputs, opts) {
    this.#plugins.get(id)?.broker.setActiveInputs(inputs, opts);
  }

  clearActiveInputs(id) {
    this.#plugins.get(id)?.broker.clearActiveInputs();
  }

  /** Open a plugin's read ledger for a run about to start (#211). */
  beginReads(id) {
    this.#plugins.get(id)?.broker.beginReads();
  }

  /** Dataset ids that plugin read since {@link PluginLoader#beginReads}; closes the ledger.
   * `[]` for a plugin that is no longer loaded -- the run is over either way. */
  takeReads(id) {
    return this.#plugins.get(id)?.broker.takeReads() ?? [];
  }

  /** Set a loaded plugin's host-tracked output attribution ("Name · origin"), so
   * any output it appends outside an analysis bracket is still traceable (#106).
   * The origin is owned by the plugin manager, hence set here post-load. */
  setAttribution(id, attribution) {
    this.#plugins.get(id)?.broker.setAttribution(attribution);
  }

  /** Build a hidden, sandboxed iframe for a plugin. */
  #createIframe() {
    const iframe = document.createElement('iframe');
    // allow-scripts ONLY: scripts run, but the frame stays a unique opaque
    // origin with no access to the parent DOM. Deliberately NO allow-same-origin
    // (that would defeat heap isolation) and NO allow-forms/popups/etc.
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('title', 'plugin sandbox');
    iframe.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden;';
    return iframe;
  }
}

/**
 * Classify a plugin's declared API version against {@link API_VERSION}.
 *
 * Policy is **warn-and-allow, not hard-break**: a version mismatch does NOT stop the
 * plugin loading — a plugin often uses only parts of the API that didn't change
 * across a bump, so we let the user attempt it and surface the risk instead of
 * refusing outright. The returned `level` drives the plugin manager's red
 * "built for a different version" badge:
 *   - `ok`    — same major, and the plugin's minor ≤ engine minor.
 *   - `older` — plugin's major < engine major (built for an older CrossTab).
 *   - `newer` — plugin's major > engine major, OR same major but a newer minor
 *               (built for a newer CrossTab; may expect APIs we don't have).
 * A call into a genuinely-changed/removed API just errors at runtime, sandbox-
 * contained. A *missing or malformed* apiVersion is still a hard error — that's an
 * invalid manifest, not a version mismatch.
 *
 * @param {PluginManifest} manifest
 * @returns {{ level: 'ok'|'older'|'newer', declared: string }}
 * @throws only when apiVersion is absent or unparseable.
 */
function apiCompatStatus(manifest) {
  const declared = manifest.apiVersion;
  if (typeof declared !== 'string') {
    throw new Error(`Plugin "${manifest.id}" does not declare an apiVersion`);
  }
  const [pMajor, pMinor] = declared.split('.').map(Number);
  const [eMajor, eMinor] = API_VERSION.split('.').map(Number);
  if (!Number.isFinite(pMajor) || !Number.isFinite(pMinor)) {
    throw new Error(`Plugin "${manifest.id}" has a malformed apiVersion "${declared}"`);
  }
  if (pMajor !== eMajor) return { level: pMajor < eMajor ? 'older' : 'newer', declared };
  if (pMinor > eMinor) return { level: 'newer', declared };
  return { level: 'ok', declared };
}

/**
 * Find a plugin's declaration for an asset `name`, searching both `manifest.assets`
 * and each `manifest.codecs[].assets` (a codec may declare its own deps). Returns
 * `{name, path?, kind?}` or null. This declared set is the plugin's *own* allowlist
 * — the host resolves only what the plugin asked for (#119).
 */
function assetDecl(manifest, name) {
  const lists = [manifest?.assets, ...((manifest?.codecs || []).map((c) => c?.assets))];
  for (const list of lists) {
    if (Array.isArray(list)) {
      const found = list.find((a) => a && a.name === name);
      if (found) return found;
    }
  }
  return null;
}

/** Create the hidden container that holds plugin iframes. */
function createHiddenContainer() {
  const el = document.createElement('div');
  el.id = 'crosstab-plugin-sandboxes';
  el.hidden = true;
  document.body.append(el);
  return el;
}
