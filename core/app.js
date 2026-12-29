/**
 * @file app.js
 * Composition root. Wires the core modules together, mounts the shell UI, seeds
 * a temporary demo dataset, and loads the built-in plugins.
 *
 * This is the only place that knows about every module at once. Everything below
 * it talks through narrow interfaces (the event bus and the published service
 * APIs), which is what keeps the architecture pluggable. If you want to
 * understand how the pieces fit, read this file top to bottom.
 */

import { showSharingSettings } from './sharing-settings.js';
import { EventBus, CoreEvents } from './event-bus.js';
import { DatasetManager, DATASETS_CHANGED } from './dataset-manager.js';
import { DuckDBManager, opfsName } from './duckdb-manager.js';
import { WebRManager } from './webr-manager.js';
import { ResultsPane } from './results-pane.js';
import { MenuShell } from './menu-shell.js';
import { UiService } from './ui-service.js';
import { ImportService } from './import-service.js';
import { ExportService } from './export-service.js';
import { installPassphraseUI } from './passphrase-ui.js';
import { DropboxSession, loadConfig as loadDbxConfig, saveConfig as saveDbxConfig } from './dropbox-session.js';
import {
  DropboxBackend, WebDavBackend, FolderBackend, OpfsBackend, backendFor,
} from './storage-backend.js';
import { openProjectManager } from './project-manager.js';
import { holdSessionLock, scanLostFiles, deleteLostFiles } from './storage-scan.js';
import { registerHelpMenu, environmentRows, showBugReport } from './help.js';
import { addDeployIssues, loadDeployConfig } from './deploy-config.js';
import { pinnedLabel } from './update-state.js';
import { loadSitePlugins } from './site-plugins.js';
import { openSyntaxGuide } from './syntax-guide.js';
import { createHowtoLibrary } from './howto-library.js';
import { openHowto } from './howto-ui.js';
import { CORE_HOWTO } from './howto-core.js';
import { installIdentityChip, getIdentity, onIdentityChange, currentAuthor } from './user-identity.js';
import { ProjectLog } from './project-log.js';
import { ItemStore, newItemId, parseItemTarget, itemTarget } from './item-store.js';
import { MemoStore, createMemoService, ANCHOR_KINDS, datasetOfTarget } from './memo-store.js';
import { SelectionStore, createSelectionService, SELECTION_CHANGED } from './selection.js';
import { parseInviteLink } from './live-invite.js';
import { findOrphans, itemRefSources, refsIn } from './asset-refs.js';
import { openRehomeDialog } from './rehome-ui.js';
import { declaredCollections, assetRefDecls, undeclaredItemsGuard, CORE_COLLECTIONS,
         sidebarCollections, recordLabel, surfacesConflicts, canPluginRead,
         publicCollections } from './collections.js';
import { LivePresence } from './live-presence.js';
import { mergersFor } from './builtin-mergers.js';
import { OutputExportService } from './output-export.js';
import { ComputeRecode } from './compute-recode.js';
import { ModelCompare } from './model-table.js';
import { DatasetOps } from './dataset-ops.js';
import { PluginManager } from './plugin-manager.js';
import { PluginActions } from './plugin-actions.js';
import { AnalysisLog } from './analysis-log.js';
import { UndoCoordinator } from './undo-coordinator.js';
import { runRScript, registerRScriptRunner } from './r-script.js';
import { CodecService } from './codec-service.js';
import { PluginCreator } from './plugin-creator.js';
import { debug, isDebug, setDebug, saveLog, installErrorCapture } from './debug.js';
import {
  currentScreenMode, initScreenMode, onScreenModeChange, showAutoNote, toggleScreenMode,
} from './screen-mode.js';
import { mountSidebarResizer } from './sidebar-resize.js';
import { ProjectStore } from './project-store.js';
import { ProjectSync, PROJECT_CHANGED } from './project-sync.js';
import { pickWeight } from './project-settings.js';
import { createEmbedService } from './embed.js';
import { announceWorkOffline, isWorkOffline, offlineNow } from './work-offline.js';
import { renderProjectList } from './project-list.js';
import {
  createTranscribeService,
  LIMITATIONS,
  formatClock as clock,
} from './transcribe.js';
import { DataView, VariableView, HistoryPanel } from './data-views.js';
import { RConsole } from './r-console.js';
import { PluginLoader } from './loader.js';
import { installDialogKeybindings } from './dialog-keys.js';
import { Launcher } from './launcher.js';
import { OfflineManager } from './offline.js';
import { exportProjectBundle, importProjectBundle, pickBundleFile, downloadBlob, slug } from './project-bundle.js';
import { WorkspaceStore, ownerToken } from './workspace-store.js';
import { WorkspaceManager } from './workspace-manager.js';
import { PluginPackageStore } from './plugin-package-store.js';
import { AssetStore, createAssetService, ASSETS_CHANGED } from './asset-store.js';
import { makeZip, readZipEntries } from './zip.js';
import { escapeHtml, stripEllipsis } from './text.js';
import { describeStep } from './timeline.js';
import { flattenStep } from './data-fold.js';
import { el } from './plugin-stdlib.js';
import { foldChartViews, applyChartViews, describeChartViewOp } from './chart-view-log.js';

/**
 * URLs of the built-in plugins to load at startup. These load through the exact
 * same sandboxed-iframe path as any third-party plugin (see loader.js) — there
 * is no privileged loader. Adding a built-in analysis is just adding an entry
 * here. URLs are fetched by the host, so they are resolved relative to the
 * document (index.html), not this module.
 * @type {string[]}
 */
const BUILTIN_PLUGINS = [
  // File formats (CSV, Parquet, NDJSON, SPSS/Stata/SAS) are streaming codec plugins
  // (#98), grouped near the bottom of this list.
  './plugins/builtin-frequencies/index.js',
  './plugins/builtin-descriptives/index.js',
  './plugins/builtin-crosstabs/index.js',
  './plugins/builtin-regression/index.js',
  './plugins/builtin-wikipedia/index.js',
  './plugins/builtin-syntax-export/index.js',
  './plugins/builtin-rdata-export/index.js',
  './plugins/builtin-html-export/index.js',
  './plugins/builtin-docx-export/index.js',
  './plugins/builtin-correlation/index.js',
  './plugins/builtin-logistic/index.js',
  // Charts first: it supplies no menu of its own, but every plugin that draws a figure
  // needs its kinds registered. Order here is only cosmetic (loads are concurrent), but
  // it says what depends on what.
  './plugins/builtin-charts/index.js',
  './plugins/builtin-plots/index.js',
  './plugins/builtin-bootstrap/index.js',
  './plugins/builtin-compare/index.js',
  './plugins/builtin-nonparametric/index.js',
  './plugins/builtin-reliability/index.js',
  './plugins/builtin-agreement/index.js',
  './plugins/builtin-sced/index.js',
  './plugins/builtin-factor/index.js',
  './plugins/builtin-assumptions/index.js',
  './plugins/builtin-categorical/index.js',
  './plugins/builtin-anova/index.js',
  './plugins/builtin-timeseries/index.js',
  './plugins/builtin-manova/index.js',
  './plugins/builtin-econometrics/index.js',
  './plugins/builtin-aggregate/index.js',
  './plugins/builtin-bayesian/index.js',
  './plugins/builtin-survey/index.js',
  './plugins/builtin-sem/index.js',
  './plugins/builtin-cluster/index.js',
  './plugins/builtin-countmodels/index.js',
  './plugins/builtin-margins/index.js',
  './plugins/builtin-ordinal/index.js',
  './plugins/builtin-textanalytics/index.js',
  './plugins/builtin-causal/index.js',
  './plugins/builtin-survival/index.js',
  './plugins/builtin-multilevel/index.js',
  './plugins/builtin-mediation/index.js',
  './plugins/builtin-meta/index.js',
  './plugins/builtin-mixedanova/index.js',
  './plugins/builtin-var/index.js',
  './plugins/builtin-cointegration/index.js',
  './plugins/builtin-limdep/index.js',
  './plugins/builtin-clusterse/index.js',
  './plugins/builtin-imputation/index.js',
  './plugins/builtin-epi/index.js',
  './plugins/builtin-inequality/index.js',
  './plugins/builtin-trend/index.js',
  // Change detection (#220) — WHERE a trend changed, as opposed to whether it trends
  // at all (builtin-trend) or what it will do next (builtin-timeseries). Its own
  // plugin because strucchange + segmented are a package closure nobody running a
  // correlogram should have to carry.
  './plugins/builtin-changepoint/index.js',
  // Sequences and transitions (#226/#227) — what FOLLOWS what, and how predictable
  // that is. The notational-analysis question, and the one thing nothing else here
  // consumed a sequence to answer. No R packages: a transition tally is a tally,
  // and the test it needs is base R's chisq.test.
  './plugins/builtin-sequence/index.js',
  './plugins/builtin-ecology/index.js',
  './plugins/builtin-detection/index.js',
  './plugins/builtin-ordination/index.js',
  './plugins/builtin-doe/index.js',
  './plugins/builtin-sna/index.js',
  './plugins/builtin-spatial/index.js',
  // Latent class / profile analysis (#141) — the Mplus mixture-model gap. poLCA + flexmix,
  // both with tiny dependency closures in WebR (checked against its repo index, not guessed).
  './plugins/builtin-mixture/index.js',
  // Reference workspace plugin (#93): proves the manifest→tab→sandboxed UI→state
  // loop. Off by default; enable in Edit ▸ Plugins to see the workspace tab.
  './plugins/builtin-hello-workspace/index.js',
  // Qualitative coding workspace (#67) — the first real workspace plugin.
  './plugins/builtin-caqdas/index.js',
  // Decision-support workspace (#53/#54) — ICER + decision matrix, extensible.
  './plugins/builtin-decisions/index.js',
  // Performance analysis workspace (#213) — rate a squad against a role profile. The
  // CAQDAS loop with different nouns: a rubric is a codebook, a criterion a code, a
  // rating a coding. Ships no rubrics, by the same rule that ships no curriculum.
  './plugins/builtin-performance/index.js',
  // Streaming format codecs (#98) — all file import/export rides this interface.
  './plugins/builtin-csv-codec/index.js',
  './plugins/builtin-ndjson-codec/index.js',
  './plugins/builtin-parquet-codec/index.js',
  // Excel (.xlsx/.xls) via SheetJS — read-only codec (import), whole-file (not
  // streaming: Excel is inherently bounded), then batched into the host ingest.
  './plugins/builtin-excel-codec/index.js',
  // ReadStat (SPSS/Stata/SAS) — a sandboxed codec again (#130). It runs on the codec
  // sandbox's MAIN thread (no worker — iOS won't start one there, #123) because the
  // WASM is built with ASYNCIFY, so its sync read/write IO can suspend for async JS.
  './plugins/builtin-readstat-codec/index.js',
];

/**
 * Host-side network fetch exposed to plugins as `app.web`. The engine performs
 * the fetch from the host origin (more reliable than a sandboxed iframe's
 * opaque-origin request). Only enables "web" data-source importers; cross-origin
 * targets still need CORS (or a proxy). Restricted to http(s) GET.
 *
 * @type {Readonly<{ get: (url: string) => Promise<{ok: boolean, status: number, text: string}> }>}
 */
/** A URL's origin, for the log. Never the path or the query: a scrape's parameters live
 * there, and so would a leak. Unparseable input is reported as such rather than echoed. */
function safeOrigin(url) {
  try { return new URL(String(url)).origin; } catch { return '(unparseable)'; }
}

const webService = Object.freeze({
  get: async (url) => {
    if (!/^https?:\/\//i.test(String(url))) throw new Error('web.get: only http(s) URLs');
    // Do NOT auto-follow redirects. The per-origin consent gate (loader.js
    // #gatedServices) approves the *requested* origin only; if fetch silently
    // followed a 30x, a grant for a trusted host would let its (open-)redirect
    // bounce the request — carrying data in the URL — to an origin the user never
    // approved, defeating the gate (#89). `redirect: 'manual'` makes a redirect a
    // dead-stop opaque response, so the cross-origin hop never fires; we surface a
    // clear error instead of leaking. Callers must use a direct endpoint.
    // The ONE network path a plugin has (the sandbox CSP blocks the rest), so it is the
    // one place that can say a plugin went out to the network at all. Origin only — never
    // the path or the query, which is where a scrape puts its parameters and where a
    // leak would show up as data in a URL. The gate that approves this is per-ORIGIN too,
    // so the origin is also the unit the decision was made in.
    const t0 = Date.now();
    debug('net', 'web.get →', { origin: safeOrigin(url) });
    const res = await fetch(String(url), { redirect: 'manual' });
    debug('net', 'web.get ←', { origin: safeOrigin(url), status: res.status, ms: Date.now() - t0 });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new Error(
        'web.get: the server returned a redirect, which is not followed for your safety ' +
          '(a redirect could send your data to a site you did not approve). Use the direct URL.',
      );
    }
    return { ok: res.ok, status: res.status, text: await res.text() };
  },
});

/**
 * Prompt the user to allow a plugin's first `app.web.get` — the one network path
 * a plugin has (the sandbox CSP blocks the rest). Lets the user stop a plugin from
 * sending the loaded data out. Resolves a boolean. This is just the dialog; the
 * remember/persist decision is layered on in {@link boot} (every plugin is gated
 * identically — there is no trusted bypass).
 *
 * @param {string} name - The plugin's display name.
 * @param {string} url - The URL it wants to fetch.
 * @returns {Promise<boolean>}
 */
function promptNetworkDialog(name, url) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'ct-dialog ct-dialog--wide';
    d.innerHTML = `
      <form method="dialog" class="ct-dialog__form">
        <h2 class="ct-dialog__title">Allow network access?</h2>
        <p class="ct-dialog__hint">The plugin <strong>${escapeHtml(name)}</strong> wants to
          fetch from the site below. This is the only way it can send data off your device —
          allow it only if you trust this plugin. If you allow, CrossTab remembers your choice
          <strong>for this site only</strong>; a different host will ask again. Revoke any time
          in Edit ▸ Plugins….</p>
        <p class="ct-dialog__hint" style="word-break:break-all"><code>${escapeHtml(url)}</code></p>
        <menu class="ct-dialog__buttons">
          <button value="allow" type="submit">Allow</button>
          <button value="block" type="submit" class="ct-dialog__primary">Block</button>
        </menu>
      </form>`;
    d.addEventListener('close', () => {
      const allow = d.returnValue === 'allow';
      d.remove();
      resolve(allow);
    });
    document.body.append(d);
    d.showModal();
  });
}

/**
 * Ask where a WebDAV project lives, and for the password to reach it.
 *
 * The address and username are remembered between sessions; the password never is
 * (project-locations.js explains why), so this dialog is the whole credential story:
 * it is typed here, handed to the driver, and exists nowhere else. `autocomplete`
 * attributes are set so a browser password manager can fill it, which is where a stored
 * secret actually belongs — under the user's own lock, not ours.
 *
 * @param {Array<{id: string, url: string, username?: string}>} saved
 * @param {(c: object) => string} label
 * @returns {Promise<{url: string, username: string, password: string}|null>}
 */
function promptWebDav(saved, { move = false } = {}) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'ct-dialog ct-dialog--wide';
    const options = saved
      .map((c, i) => `<option value="${i}">${escapeHtml(c.name || c.config?.url || 'Saved location')}</option>`)
      .join('');
    d.innerHTML = `
      <form method="dialog" class="ct-dialog__form">
        <h2 class="ct-dialog__title">${move ? 'Move project to WebDAV' : 'Open from WebDAV'}</h2>
        <p class="ct-dialog__hint">ownCloud, Nextcloud, Synology — anything speaking WebDAV.
          Use an <strong>app password</strong>, not your account password: it is revocable and
          cannot log in to the web interface. CrossTab remembers the address and username,
          never the password.</p>
        ${saved.length ? `<p><label>Saved <select name="saved"><option value="">New location…</option>${options}</select></label></p>` : ''}
        <p><label>Address<br><input name="url" type="url" required style="width:100%"
          placeholder="https://cloud.example.org/remote.php/dav/files/jane/study"></label></p>
        <p><label>Username<br><input name="username" autocomplete="username" style="width:100%"></label></p>
        <p><label>App password<br><input name="password" type="password" autocomplete="current-password" style="width:100%"></label></p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">${move ? 'Move' : 'Open'}</button>
        </menu>
      </form>`;
    const f = d.querySelector('form');
    // Choosing a saved location fills the address and username, and leaves the cursor
    // where the only thing still missing is.
    f.saved?.addEventListener('change', () => {
      const c = saved[Number(f.saved.value)];
      if (!c) return;
      f.url.value = c.config?.url ?? '';
      f.username.value = c.config?.username ?? '';
      f.password.focus();
    });
    d.addEventListener('close', () => {
      const ok = d.returnValue === 'ok' && f.url.value.trim();
      const out = ok
        ? { url: f.url.value.trim(), username: f.username.value.trim(), password: f.password.value }
        : null;
      d.remove();
      resolve(out);
    });
    document.body.append(d);
    d.showModal();
  });
}

/**
 * Ask for the Dropbox app key and folder.
 *
 * The app key is an OAuth client id — PKCE publishes it by design — so it is remembered
 * in the clear and the dialog says as much rather than implying a secret is being
 * handled. What is NOT remembered is the token the sign-in produces.
 *
 * @returns {Promise<{appKey: string, basePath: string}|null>}
 */
/**
 * The Dropbox app key + folder dialog.
 *
 * `settings: true` is the same form with no sign-in attached: opened from the Settings
 * screen's Dropbox row, it edits the remembered setup and offers to forget it. The two
 * flow modes (`move`, and the default open) still end in a sign-in, which is why their
 * primary buttons say so — a button labelled "Save" that signed you in would be the kind
 * of surprise this dialog's own hint text exists to prevent.
 */
function promptDropbox(saved, { move = false, settings = false } = {}) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'ct-dialog ct-dialog--wide';
    d.innerHTML = `
      <form method="dialog" class="ct-dialog__form">
        <h2 class="ct-dialog__title">${settings ? 'Dropbox setup' : (move ? 'Move project to Dropbox' : 'Open from Dropbox')}</h2>
        <p class="ct-dialog__hint">CrossTab uses <strong>your own</strong> Dropbox app
          registration rather than one of ours, so the permission screen names your app and
          nothing is routed through a third party. Create one at
          <code>dropbox.com/developers/apps</code> — scoped access, full Dropbox — and paste
          its <strong>app key</strong> below. The app key is not a secret; the app
          <em>secret</em> is, and is not used here.</p>
        <p><label>App key<br><input name="appKey" required style="width:100%"
          value="${escapeHtml(saved.appKey ?? '')}" placeholder="abcdefghijklmno"></label></p>
        <p><label>Folder<br><input name="basePath" style="width:100%"
          value="${escapeHtml(saved.basePath ?? '')}" placeholder="/CrossTab/my-study"></label></p>
        <p class="ct-dialog__hint">${settings
          ? 'The folder CrossTab uses for Dropbox projects, unless a flow asks for another.'
          : (move
            ? 'The folder must be empty or not yet exist — CrossTab will not write over a project already there. It is created if missing.'
            : 'The folder CrossTab should open the project from.')}</p>
        <p class="ct-dialog__hint">${settings
          ? 'Nothing here signs you in. The sign-in happens when you open or move a project, is kept for that session only, and is never written to disk.'
          : 'You will be asked to sign in. The sign-in is kept for this session only and never written to disk, so you will sign in again after a reload.'}</p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          ${settings ? '<button value="forget" type="submit" formnovalidate>Forget</button>' : ''}
          <button value="ok" type="submit" class="ct-dialog__primary">${settings ? 'Save' : (move ? 'Sign in and move' : 'Sign in and open')}</button>
        </menu>
      </form>`;
    const f = d.querySelector('form');
    d.addEventListener('close', () => {
      // `formnovalidate` on Forget is what lets it through with the required app key
      // emptied or untouched — it is the one action that does not need a valid form.
      const forget = d.returnValue === 'forget';
      const ok = d.returnValue === 'ok' && f.appKey.value.trim();
      const out = forget
        ? { forget: true }
        : (ok ? { appKey: f.appKey.value.trim(), basePath: f.basePath.value.trim() } : null);
      d.remove();
      resolve(out);
    });
    document.body.append(d);
    d.showModal();
  });
}

/** Ask only for a password — the address is already remembered. */
function promptPassword(title, hint) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'ct-dialog';
    d.innerHTML = `
      <form method="dialog" class="ct-dialog__form">
        <h2 class="ct-dialog__title">${escapeHtml(title)}</h2>
        <p class="ct-dialog__hint">${escapeHtml(hint)}</p>
        <p><input name="password" type="password" autocomplete="current-password"
          style="width:100%" placeholder="App password"></p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Open</button>
        </menu>
      </form>`;
    const f = d.querySelector('form');
    d.addEventListener('close', () => {
      const out = d.returnValue === 'ok' ? f.password.value : null;
      d.remove();
      resolve(out);
    });
    document.body.append(d);
    d.showModal();
  });
}

/**
 * How many recent projects the sidebar shows.
 *
 * Five, which is what fits without the navigation list crowding out the open project's
 * own contents — the thing this panel is actually for. The full list lives in the manager.
 */
const SIDEBAR_RECENTS = 5;

/**
 * After opening a shared `.crosstab` bundle, warn about analyses/plugins it used
 * that aren't installed here (#102). Built-ins are always present, so these are
 * always third-party (a URL/file/authored plugin); we show each with its origin
 * (and URL, when known, so the user can re-add it via Edit ▸ Plugins…). Informational
 * only — the project still opens; those analyses just won't be in the menu.
 *
 * @param {Array<{name:string, origin?:string, url?:string}>} missing
 */
function showMissingPluginsDialog(missing) {
  const d = document.createElement('dialog');
  d.className = 'ct-dialog ct-dialog--wide';
  const items = missing
    .map((p) => {
      const where = p.url
        ? `<code style="word-break:break-all">${escapeHtml(p.url)}</code>`
        : `<span class="ct-dialog__hint">${escapeHtml(originText(p.origin))}</span>`;
      return `<li><strong>${escapeHtml(p.name || 'Unnamed plugin')}</strong> — ${where}</li>`;
    })
    .join('');
  d.innerHTML = `
    <form method="dialog" class="ct-dialog__form">
      <h2 class="ct-dialog__title">Some analyses aren't installed</h2>
      <p class="ct-dialog__hint">This shared project used ${missing.length} plugin${missing.length === 1 ? '' : 's'}
        that ${missing.length === 1 ? "isn't" : "aren't"} installed on this device. Your data and
        saved output opened fine — these analyses just won't appear in the menus until you add them
        (Edit ▸ Plugins…). Add a plugin by its URL when one is shown below.</p>
      <ul class="ct-dialog__list">${items}</ul>
      <menu class="ct-dialog__buttons">
        <button value="ok" type="submit" class="ct-dialog__primary">Got it</button>
      </menu>
    </form>`;
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

/** Human-readable origin label for a recorded plugin descriptor. */
function originText(origin) {
  // A project made on a deployment that serves its own plugins, opened somewhere else (#185):
  // the plugin is not missing because the sharer did something odd, it is missing because it
  // belongs to their install. Say that, rather than "not a built-in plugin".
  if (origin === 'site') return 'provided by the site that hosts the sharer’s copy of CrossTab';
  if (origin === 'url') return 'from a URL (not recorded)';
  if (origin === 'file') return 'added from a file on the sharer’s device';
  if (origin === 'authored') return 'authored in CrossTab on the sharer’s device';
  return 'not a built-in plugin';
}

/** True while a crash dialog is open, so a burst of failed jobs shows just one. */
let crashDialogOpen = false;

/**
 * Offer to restart the R subsystem after it crashed (out of memory). A restart is
 * far less destructive than the page reload it would otherwise take: datasets,
 * projects, and output survive — only installed R packages and R Console variables
 * are cleared (and reinstall / can be redefined on demand).
 *
 * @param {import('./webr-manager.js').WebRManager} webr
 * @param {{appendText: Function, appendError: Function}} resultsApi
 */
function offerRestartR(webr, resultsApi) {
  if (crashDialogOpen) return;
  crashDialogOpen = true;
  const d = document.createElement('dialog');
  d.className = 'ct-dialog';
  d.innerHTML = `
    <form method="dialog" class="ct-dialog__form">
      <h2 class="ct-dialog__title">R ran out of memory</h2>
      <p class="ct-dialog__hint">The R runtime hit the browser's memory limit and has stopped — no more
        analyses will run until it's restarted. <strong>Restarting keeps your datasets, projects, and
        output</strong>; it only clears installed R packages and any R Console variables (packages
        reinstall on demand). This is much gentler than reloading the page.</p>
      <menu class="ct-dialog__buttons">
        <button value="later" type="submit">Not now</button>
        <button value="restart" type="submit" class="ct-dialog__primary">Restart R</button>
      </menu>
    </form>`;
  d.addEventListener('close', async () => {
    const restart = d.returnValue === 'restart';
    d.remove();
    crashDialogOpen = false;
    if (!restart) return;
    try {
      await webr.restart();
      resultsApi.appendText('R restarted — installed packages and R Console variables were cleared; your data and output are intact.');
    } catch (err) {
      resultsApi.appendError(`Couldn’t restart R: ${err.message}`);
    }
  });
  document.body.append(d);
  d.showModal();
}

/**
 * Boot the application into the given root element.
 *
 * @param {Object} mounts
 * @param {HTMLElement} mounts.menubar - Host for the menubar.
 * @param {HTMLElement} mounts.sidebar - Host for the variables list.
 * @param {HTMLElement} mounts.results - Host for the results pane shadow root.
 * @param {HTMLElement} mounts.status - Small status/health line.
 * @param {HTMLElement} [mounts.busy] - Optional "working" indicator overlay.
 * @param {HTMLElement} [mounts.tabs] - Workspace tab bar.
 * @param {HTMLElement} [mounts.viewData] - Host for the Data View grid.
 * @param {HTMLElement} [mounts.viewVars] - Host for the Variable View.
 * @returns {Promise<object>} The assembled engine (handy for console debugging).
 */
export async function boot(mounts) {
  // The deployment's own settings (#185), first: support routes, asset mode and (slice 2) a
  // site plugin directory all read it. Absent by default, and a bad file never blocks boot —
  // it warns and leaves every built-in default standing.
  const deploy = await loadDeployConfig();
  // ...and the plugins that deployment serves of its own (#185). Read here, once, so the
  // plugin manager is constructed with the full set: a site plugin is catalogued, activated and
  // sandboxed by exactly the same path as a built-in — provided, not privileged.
  const sitePlugins = await loadSitePlugins({ cfg: deploy });
  // Fold them into the ONE list the config owns, so nothing downstream has to compose (or
  // double-count) them — which is exactly what went wrong the first time.
  addDeployIssues(sitePlugins.issues);
  // Also to the console: a deep-link boot (`?launch=…`) never opens the launcher, so that
  // surface cannot be the only place a deployment problem is reported.
  for (const issue of sitePlugins.issues) console.warn(`[deploy] ${issue.field}: ${issue.why}`);
  // Enter activates each dialog's primary (blue) button, app-wide (see dialog-keys).
  installDialogKeybindings();
  // Remember the last uncaught error so Help ▸ Report a bug… can include it (#175).
  // First thing in boot, because the errors most worth catching are the ones that
  // happen while the rest of this function is still running.
  installErrorCapture();
  // Which layout: full, or the small-screen arrangement. BEFORE any rendering, because every
  // layout rule keys off the attribute this sets and a later flip would be a visible reflow.
  // The viewport only supplies a DEFAULT — see core/screen-mode.js for why that is not a
  // media query and why an explicit choice is never overridden.
  const screen = initScreenMode();
  // Tell the service worker whether the network is refused (#239). Fire-and-forget and
  // early: the worker persists its own copy, so this is not what makes the switch
  // survive a restart -- it is what keeps the worker honest if the setting changed while
  // no worker was running, or the cache was cleared under it. Awaiting it would put a
  // `serviceWorker.ready` on the boot path for a message nothing downstream waits on.
  void announceWorkOffline();

  // --- core services ---------------------------------------------------------
  const bus = new EventBus();
  const duckdb = new DuckDBManager();
  // The project's single unified operation log (docs/ARCHITECTURE-unified-log.md).
  // Shared across the tiers that fold from it — the dataset collection and the
  // analysis-run list today; more to come. Created once here, injected into each.
  const projectLog = new ProjectLog({ author: currentAuthor });
  // `datasets` owns the open datasets and presents the active one through the
  // same surface a single DataStore used to (it delegates). Everything that used
  // to hold "the dataset" now holds the manager.
  const datasets = new DatasetManager(bus, duckdb, projectLog);
  const itemStore = new ItemStore({ log: projectLog, bus });

  /**
   * Project epoch (#153). Advances every time the project boundary is crossed — a new
   * project, an open, a switch — i.e. exactly when workspace plugins are re-mounted.
   *
   * It exists because a workspace mount OUTLIVES the project it was made in, by however
   * long its iframe takes to notice. A plugin holds its records in memory and writes them
   * back on various triggers, so a mount belonging to the CLOSED project could write the
   * old project's state into the new one. Ordering the tier resets helps but cannot close
   * it: the write originates in a sandbox, asynchronously, after the host has moved on.
   *
   * Symptom that led here: switching away from the spatial demo intermittently kept
   * exactly the ACTIVE map layer — the one `wsSaveState` writes — in the new project.
   *
   * So writes carry the epoch they were mounted under, and a stale one is dropped. This
   * is a guard, not a policy: legitimate writes from a live mount always match.
   */
  let projectEpoch = 0;
  const currentEpoch = () => projectEpoch;

  // What the user has selected, per kind (#153 D2). Not one global slot: an active
  // dataset and an active map layer coexist, because they answer different questions.
  const selection = new SelectionStore({ bus });
  // Memos (#152 Layer 2): anchored notes, host-owned so a note written in the coding
  // workspace and one written on an analysis are the SAME record in the same collection.
  // Scope follows the anchor, so a note about a dataset nests under it in the sidebar.
  const memoStore = new MemoStore({
    items: itemStore,
    // Parse the dataset out properly: a cell anchor is `ds:3/cell:age:1000000001`, so a
    // bare slice(3) would have produced a nonsense id and scoped the memo nowhere.
    scopeFor: (a) => datasetOfTarget(a?.target),
  });
  // NO dataset is created at boot (#158). This line used to exist so "there's always an
  // active dataset for the UI to render against" — a convenience that made a project the
  // engine's only representable state, and the launcher and an invite joiner then had to
  // fake one. Its `addDataset` op is literally the phantom "Dataset 1" that turned up in
  // a co-author's sidebar. The UI renders an empty state instead; a project makes its
  // own first dataset when one is actually opened.
  const webr = new WebRManager(
    {
      bus,
      getColumns: (opts) => datasets.getColumns(opts),
      getInjectionParquet: (opts) => datasets.getInjectionParquet(opts),
    },
    { preloadPackages: [] }, // built-in plugins declare their own R deps
  );
  // `redrawBaked` lets a baked figure's PARAMETER controls ask the plugin for a new
  // picture (#203). Wired here because this is where the loader lives; the results pane
  // is handed a function and never learns what a plugin is. Returns the plugin's value
  // verbatim — an SVG string — and lets a rejection propagate, because the pane's own
  // handler is what decides to keep the previous figure.
  //
  // `loader` is declared BELOW this line and that is fine, deliberately: the arrow
  // resolves it when a user moves a chart control, which is long after boot. Hoisting the
  // loader up here to "fix" the ordering would move a large construction for no reason.
  const results = new ResultsPane(mounts.results, {
    bus,
    redrawBaked: (plugin, fn, args) => loader.invoke(plugin, fn, args),
    // A chart edit — a dragged title, a recoloured series — becomes an op, so it is
    // undoable, mergeable between co-authors, and carried by anything that carries the
    // log. See chart-view-log.js for why it is a patch rather than the whole view, and
    // why it deliberately does not appear in History.
    recordChartView: (target, patch) => {
      projectLog.append({ target, owner: 'core', type: 'setChartView', payload: patch });
    },
  });
  // A menu command that fails says so. It used to reach the console and nowhere else,
  // which made a broken item (File ▸ Copy dataset…, after a rename) indistinguishable from
  // one that does nothing — reported as exactly that (owner, 2026-10-02).
  const menus = new MenuShell(mounts.menubar, {
    onError: (item, err) => results.api.appendError?.(
      `“${item?.label ?? 'That menu item'}” failed: ${err?.message || err}`,
    ),
  });
  // `onHowto` puts a ⓘ beside a dialog's title when the caller names a topic (#192).
  // A thunk through `services`, because the guide is built further down.
  const ui = new UiService(datasets, { onHowto: (topicId) => services.howto?.open(topicId) });
  // Offered at a SWAP (the moment coding would otherwise be orphaned) and from the Data
  // menu (for an import to a NEW dataset, where nothing detaches but the user may still
  // want the coding moved). Both go through the same dialog (#151).
  const rehomeDeps = () => ({
    datasets,
    itemStore,
    analysisLog,
    decls: [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)],
    replay: (entry) => pluginActions.replay(entry),
    newId: newItemId,
  });
  const offerRehome = async ({ fromId, toId, reason }) => {
    const res = await openRehomeDialog({ fromId, toId, deps: rehomeDeps(), reason });
    if (!res || res.nothing) return;
    const bits = [];
    if (res.moved) bits.push(`${res.moved} record(s) brought across`);
    if (res.replayed) bits.push(`${res.replayed} analysis/analyses re-run`);
    if (res.stranded?.length) bits.push(`${res.stranded.length} left behind (no matching row)`);
    if (res.failed) bits.push(`${res.failed} analysis/analyses could not be re-run`);
    if (bits.length) results.api.appendText?.(`**Coding & analyses:** ${bits.join('; ')}.`);
  };

  const importers = new ImportService({
    menus, data: datasets, results: results.api, bus, webr, ui,
    onSwap: ({ fromId, toId }) => offerRehome({
      fromId,
      toId,
      reason: 'The dataset you just replaced had coding or analyses attached. '
        + 'They are not part of the data, so they did not come across with the import.',
    }),
  });
  // SPSS/Stata/SAS (ReadStat) is a sandboxed codec plugin (builtin-readstat-codec, #130),
  // joining this same Import/Export picker via the codec interface like CSV/Parquet.
  const exporters = new ExportService({ menus, data: datasets, results: results.api, bus });
  installPassphraseUI(); // register the at-rest passphrase prompt (#144) for export/import/folder
  // Output export: host owns the "Export output…" dialog + the (host-only) print
  // path; formats (HTML, Word, …) are plugins that register via app.outputExporters
  // and read the result model through app.results.getModel.
  const outputExporters = new OutputExportService({
    resultsHost: mounts.results,
    menus,
    results: results.api,
    bus,
  });
  // NOTE: the recycle bin used to be a second store rooted at OPFS `recycle/` — a full
  // byte-for-byte copy of every deleted dataset, in a store that couldn't follow the
  // project into a bundle, a folder, or a peer. It is now a projection over the project's
  // own log (#149 A8); nothing is copied and there is no second store.

  // The service bundle the plugin broker dispatches against. `data`/`results`/
  // `menus`/`ui` expose only their published `api` slices, never the full class
  // instances; `webr` and `bus` are passed directly (the broker exposes a
  // reviewed subset of each — see plugin-broker.js `buildDispatch`).
  const services = {
    bus,
    data: datasets.api,
    transform: datasets.transformApi,
    webr,
    results: results.api,
    menus: menus.api,
    ui: ui.api,
    importers: importers.api,
    exporters: exporters.api,
    outputExporters: outputExporters.api,
    web: webService,
    // Host-only, and never added to the broker's verb allowlist -- the allowlist is the
    // plugin boundary, so a service the dispatch table does not name is unreachable from a
    // sandbox. It exists so the broker's read ledger (#211) can resolve what a plugin just
    // read to a stable dataset ID at the moment of the read.
    //
    // Ids rather than names because the analysis log is id-keyed: a name is what a script
    // quotes and a user renames, an id is what survives that. See `datasetIdForName` for
    // why the translation between the two has exactly one owner.
    datasetRef: {
      activeId: () => datasets.activeId ?? null,
      idForName: (name) => datasets.idForName(name),
    },
  };
  // `plugins` (the manager) owns the persisted web-access grants; it's created
  // below but the loader needs the consent gate now, so the gate closes over it.
  // The gate only ever fires on a user action long after `plugins` is assigned.
  let plugins;
  const loader = new PluginLoader(services, {
    confirmNetwork: async (plugin, url) => {
      let origin = '';
      try { origin = new URL(url).origin; } catch { /* invalid URL → no remembered grant */ }
      if (plugin.id && origin && plugins.isWebAllowed(plugin.id, origin)) return true; // remembered for this origin
      const allow = await promptNetworkDialog(plugin.name, url);
      if (allow && plugin.id && origin) plugins.grantWeb(plugin.id, origin); // remember it, scoped to this origin
      return allow;
    },
  });
  // Streaming format codecs (#98): a unified read/write per format, sandboxed like
  // any plugin but driving the host's streaming ingest/download. `services.codec`
  // is added to the (already-passed-to-loader) bundle now; plugins load post-boot,
  // so the broker sees it. Codecs are registered from manifests via pluginActions.
  const codecs = new CodecService({ importers, exporters, loader, results: results.api });
  services.codec = codecs.serviceApi;
  // Media assets (#139): qualitative audio/image/video are content-addressed and live
  // INSIDE the project (#149 A5) — bytes in its `assets/` directory, metadata as
  // `addAsset` ops in the same log as everything else — so they're encrypted with the
  // project, land in a synced folder with it, and travel with a bundle. The dataset
  // holds only `asset:<id>` refs. The `assets.load(ref) -> Blob` service is the ONLY door
  // a (media-CSP) plugin has to them — it never sees the store, a handle, or the
  // filesystem. Wired below, once `projects` exists; the broker sees it because plugins
  // load post-boot.
  const assetStore = new AssetStore();
  services.assets = createAssetService(assetStore);
  // ZIP for plugins (#139): surface the host's zip module so an archive-format
  // exporter/importer (e.g. REFI-QDA .qdpx) can build/read a ZIP without bundling its
  // own lib or being host-owned. Pure computation on bytes the plugin already holds —
  // `make` returns the archive bytes; `read` unwraps stored + deflated entries.
  services.zip = {
    make: async (entries) => new Uint8Array(await makeZip(entries).arrayBuffer()),
    read: (bytes) => readZipEntries(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)),
  };
  // On-device transcription for plugins (#139 Phase 2). Core owns the worker and the
  // model fetch because a sandbox can have neither — an opaque-origin frame cannot create
  // a Worker, and every plugin CSP tier is `connect-src 'none'`. Everything else about
  // the feature belongs to whichever plugin builds on it.
  //
  // The progress dialog is host-rendered for the same reason `webr.installPackages` is: a
  // callback cannot survive the broker's structured clone. It is not politeness — a first
  // run fetches 39–238 MB and then works for minutes, and silence there reads as a hang.
  // The similarity index (#240) behind find-similar and code suggestion. Core owns it
  // for the same reason it owns transcription: a sandbox frame cannot create a Worker
  // and cannot fetch 22 MB of weights through `connect-src 'none'`. No progress dialog
  // here -- a plugin indexing its own documents owns its own UI and polls `status`.
  services.embed = createEmbedService();

  services.transcribe = createTranscribeService({
    showProgress: ({ title, hint, onCancel }) => {
      const dlg = el('dialog', { class: 'ct-dialog ct-transcribe' });
      const status = el('p', { class: 'ct-transcribe__status', text: 'Starting…' });
      // Its OWN line, not the status line: the status line is overwritten by the next
      // progress tick a second later, and which language a transcript was read as is the
      // one fact the user needs to keep seeing. A wrong language produces fluent,
      // confident, entirely fictional text — there is no other symptom to notice.
      const lang = el('p', { class: 'ct-hint ct-transcribe__lang', hidden: true });
      // Detection loads the model first, so its loader progress arrives on the same
      // channel. Without this the status sticks at "Downloading the model… 100%" for the
      // seconds detection takes — a finished-looking bar that is still working, which is
      // the exact appearance of a hang this dialog exists to avoid.
      let detecting = false;
      // Which stretch is being transcribed, kept on screen for the same reason the
      // language is: a transcript of the wrong five minutes is not obviously wrong, it is
      // just a transcript. Shown only when a range was actually asked for.
      const span = el('p', { class: 'ct-hint ct-transcribe__range', hidden: true });
      const bar = el('progress', { class: 'ct-transcribe__bar' });
      bar.max = 1;
      const stop = el('button', { type: 'button', class: 'ct-btn', text: 'Stop' });
      stop.addEventListener('click', () => { stop.disabled = true; status.textContent = 'Stopping…'; onCancel?.(); });
      // Said every time, where it cannot be missed. Measured: Whisper kept 17 of the 168
      // filler tokens a human transcriber recorded for the same audio, and filler rate
      // varies 1.9x between speakers — so anyone studying disfluency would be handed a
      // confident number drawn from a tenth of the data. Better they learn it here than
      // after building an analysis on it.
      const fillers = LIMITATIONS.find((l) => l.id === 'disfluencies');
      dlg.append(
        el('h2', { text: title }),
        el('p', { class: 'ct-hint', text: hint }),
        el('p', { class: 'ct-hint ct-transcribe__caveat', text: fillers ? fillers.detail : '' }),
        status,
        span,
        lang,
        bar,
        // `children` goes in the OPTIONS object. Passed positionally it is silently
        // dropped, which is how this dialog shipped without a Stop button at all: the
        // element existed, had its handler, and was never appended to anything.
        el('div', { class: 'ct-dialog__actions', children: [stop] }),
      );
      document.body.append(dlg);
      dlg.showModal();
      return {
        update(p) {
          // A clock, because the model call reports nothing from inside it. transformers.js
          // has no per-chunk callback, so an hour of audio is one opaque await of twenty
          // minutes — silence long enough to read as a crash. An estimate shown AS an
          // estimate beats an indeterminate bar that never moves.
          if (p.type === 'range') {
            span.hidden = false;
            span.textContent = `Transcribing ${clock(p.from)}–${clock(p.to)} only `
              + `(${(p.seconds / 60).toFixed(1)} min of a longer recording).`;
            return;
          }
          if (p.stage === 'detect') {
            detecting = true;
            bar.removeAttribute('value');
            status.textContent = 'Working out the language…';
            return;
          }
          if (p.type === 'language') {
            detecting = false;
            const pct = Math.round((p.confidence ?? 0) * 100);
            lang.hidden = false;
            lang.textContent = p.mixed
              // Disagreement among the windows is the code-switching signal, and it is
              // worth more than the headline guess: it tells the user WHY a stretch of
              // their transcript is going to be wrong, and that they should run passes.
              ? `Language: ${p.name} (${pct}%) — but ${p.dissenting.map((d) => d.name).join(', ')} `
                + 'was heard elsewhere in the recording. Only one language is used for the '
                + 'whole file, so transcribe the other stretches separately.'
              : `Language: ${p.name} (${pct}% confident). Whisper reads the whole file as `
                + 'this one language; set it yourself if that is wrong.';
            return;
          }
          if (p.type === 'elapsed') {
            const mins = (ms) => {
              const t = Math.max(0, Math.round(ms / 1000));
              return t < 60 ? `${t}s` : `${Math.floor(t / 60)}m${String(t % 60).padStart(2, '0')}s`;
            };
            const share = p.estimateMs > 0 ? p.elapsedMs / p.estimateMs : 0;
            if (share < 1) bar.value = Math.min(0.99, share);
            else bar.removeAttribute('value');
            const audio = `${(p.seconds / 60).toFixed(1)} min of audio`;
            status.textContent = share < 1
              ? `Transcribing ${audio} — ${mins(p.elapsedMs)} in, about `
                + `${mins(p.estimateMs - p.elapsedMs)} to go`
              : `Transcribing ${audio} — ${mins(p.elapsedMs)} in, longer than estimated `
                + 'but still working';
            return;
          }
          // Real progress for a segmented job: not an estimate, a count of work finished.
          if (p.type === 'segments') {
            bar.value = p.total ? p.done / p.total : 0;
            status.textContent = `Transcribing — part ${p.done} of ${p.total}`;
            return;
          }
          if (p.stage === 'speakers' && !p.total) { status.textContent = 'Identifying speakers…'; return; }
          if (p.total) {
            const pct = Math.min(1, (p.loaded || 0) / p.total);
            bar.value = pct;
            if (detecting && pct >= 1) {
              bar.removeAttribute('value');
              status.textContent = 'Working out the language…';
              return;
            }
            const what = p.stage === 'model' ? 'Downloading the model' : 'Working';
            status.textContent = `${what}… ${Math.round(pct * 100)}%`;
          } else if (p.stage === 'transcribe') {
            bar.removeAttribute('value'); // indeterminate until the first heartbeat
            status.textContent = 'Transcribing…';
          }
        },
        close() { try { dlg.close(); } catch { /* already closed */ } dlg.remove(); },
      };
    },
  });

  // Media importers are per-medium plugins (builtin-image/audio/video-import, #139):
  // they probe in their own media-CSP sandbox and stream bytes into the store via the
  // `assets.put` sink above — no privileged host importer.
  // SPSS/Stata/SAS (ReadStat) is a sandboxed codec plugin again (#130) — see the codec
  // plugin list above; it runs on the codec sandbox's main thread (ASYNCIFY, no worker).

  // Host-side wiring for declarative plugins: reads manifest.menu, gathers each
  // action's declared inputs, opens the (host-owned) output section, and invokes
  // the plugin's named function. The PluginManager calls wire/unwire on load/unload.
  // Ordered, replayable record of analyses run (the analysis half of the script,
  // #132). Data ops already replay via the data-store log; this covers analyses.
  const analysisLog = new AnalysisLog(bus, projectLog);
  // A dataset rename re-points the qualified variable references that name it (#179). Wired
  // here, once, rather than at each of the three places that can rename: it is a consequence of
  // the verb, not something a caller opts into. Append-only — one fresh runAnalysis per affected
  // analysis — so the re-pointing is part of the history rather than a silent edit behind it.
  datasets.onRenamed((id, from, to) => {
    const n = analysisLog.retargetDataset(from, to);
    // ...and the host's own cross-dataset notes, which name the datasets a run read. Leaving
    // those alone would be worse than a dangling reference: rename Wave 2 → Wave 1 and Wave 3 →
    // Wave 2, and a note still reading "Wave 2" names a dataset that exists and is not the one
    // the analysis used. `pluginActions` is declared below — fine, because this closure runs on a
    // rename, long after boot.
    const notes = pluginActions.refreshSpanNotes();
    if (n || notes) {
      console.info(`[datasets] "${from}" → "${to}": re-pointed ${n} analys${n === 1 ? 'is' : 'es'}, restated ${notes} note${notes === 1 ? '' : 's'}`);
    }
  });
  // A destructive re-import swaps the base data out from under the analyses that ran
  // on it, so those analyses are cleared. Two things keep that narrow (#149 A1):
  // `replace` now fires only when the load actually destroyed existing data (filling a
  // fresh dataset — a derived/extracted one, or a blank being seeded — reports `load`),
  // and the clear is scoped to the dataset that was replaced, not the whole project.
  // Transforms/reorders/appends keep their analyses; project open fires `restore`.
  bus.on(CoreEvents.DATA_CHANGED, (summary) => {
    if (summary && summary.reason === 'replace') analysisLog.clearFor(summary.datasetId);
  });
  const pluginActions = new PluginActions({
    loader,
    menus: menus.api,
    results,
    ui: ui.api,
    bus,
    importers: importers.api,
    exporters: exporters.api,
    outputExporters: outputExporters.api,
    codecs,
    analysisLog,
    dataStore: datasets,
    // A plugin's own records, for the `item` input kind (#214). A function rather than a
    // value because `services.itemsRead` is assigned further down this file — same lazy
    // binding as `howtoPage` below, and the same reason.
    items: (pluginId, collection) => services.itemsRead?.(pluginId, collection) ?? [],
    // Which how-to page a plugin's dialogs offer. Resolved lazily against the live
    // catalogue, so a plugin installed after boot still has one — and so this does not
    // need the guide to exist yet at this point in the wiring.
    howtoPage: (pluginId) => services.howto?.pageFor?.(pluginId) ?? null,
  });

  // Cross-plugin invocation (#147): a plugin can call `app.run.analysis(target, opts)`
  // and the host routes it through pluginActions. Added post-creation like codec.
  services.runAnalysis = (target, opts) => pluginActions.runAnalysis(target, opts);

  // One Undo/Redo across BOTH data ops and analysis runs: when the most recent
  // action is an analysis, Undo removes that analysis + its output (not a data op).
  services.memos = createMemoService(memoStore);
  // Read-only for plugins: a plugin REACTS to what the user selected, it does not decide
  // it. Scoped to the caller's own owner like every other plugin surface.
  // Named `selectionRead` and keyed by plugin id, matching workspaceRead / itemsRead:
  // the binder that knows WHICH plugin is asking lives in workspace-manager (per mount)
  // and loader (per compute frame), not in the broker, which does not know.
  services.selectionRead = createSelectionService(
    selection,
    (pluginId) => {
      const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
      return p ? ownerToken(p) : 'unknown';
    },
    () => datasets.activeId,
  );
  // Selecting a record is a change the workspace showing that kind needs to see. Reuse
  // the existing refresh hook rather than inventing a second notification path — a
  // workspace already knows how to re-read its state and re-render in place.
  bus.on(SELECTION_CHANGED, () => { void workspaceManager?.notifyWorkspaceRefresh?.(); });

  /**
   * A memo control on an analysis's output section (#152 Layer 2's headline case:
   * "why did I run this?"). The anchor is `analysis:<runId>` — an op-log target, so no
   * new addressing was needed — and the note therefore survives the output being
   * regenerated, which is the whole point: output is derived and disposable, the
   * reasoning behind it is not.
   */
  const decorateRunSection = (section, runId) => {
    const anchor = { kind: ANCHOR_KINDS.ANALYSIS, target: `analysis:${runId}` };
    const existing = section.querySelector('.results-section__memos');
    if (existing) existing.remove();
    const wrap = document.createElement('div');
    wrap.className = 'results-section__memos';
    wrap.style.cssText = 'margin:2px 0 8px;font-size:12px;';

    const render = () => {
      wrap.replaceChildren();
      for (const m of memoStore.list(anchor)) {
        const line = document.createElement('div');
        line.style.cssText = 'color:#4a5560;padding:2px 0 2px 10px;border-left:2px solid #c8d0d8;margin:2px 0;';
        const who = m.author?.initials ? `${m.author.initials}: ` : '';
        line.textContent = `${who}${m.text}`;
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '✕';
        del.title = 'Delete this memo';
        del.className = 'ct-iconbtn ct-iconbtn--inline';
        del.addEventListener('click', () => { memoStore.remove(m.id); render(); });
        line.append(del);
        wrap.append(line);
      }
      const add = document.createElement('button');
      add.type = 'button';
      add.textContent = memoStore.countFor(anchor) ? '＋ memo' : '💬 Add a memo';
      add.title = 'Record why this analysis was run, or what to make of it';
      add.className = 'ct-textbtn';
      add.addEventListener('click', () => {
        const input = document.createElement('input');
        input.placeholder = 'Why this analysis, caveats, what you noticed…';
        input.style.cssText = 'width:100%;max-width:520px;font-size:12px;padding:3px 5px;';
        let done = false;
        const finish = (commit) => {
          if (done) return;
          done = true;
          if (commit && input.value.trim()) memoStore.add(anchor, input.value);
          render();
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); finish(true); }
          else if (e.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
        add.replaceWith(input);
        input.focus();
      });
      wrap.append(add);
    };
    render();
    const attr = section.querySelector('.results-section__attr');
    if (attr) attr.insertAdjacentElement('afterend', wrap);
    else section.querySelector('.results-section__title')?.insertAdjacentElement('afterend', wrap);
  };
  results.onRunSection?.(decorateRunSection);

  /**
   * Does a memo's anchor still resolve? (#152 D4)
   *
   * A memo outlives the thing it was written about, on purpose: deleting a dataset is
   * recoverable, but the note explaining WHY it was dropped is often the only record
   * that it happened. So instead of sweeping them, orphans are surfaced.
   *
   * Binned counts as existing — the anchor is recoverable, so the memo is not orphaned,
   * it is merely attached to something in the bin. Only a purge orphans it.
   */
  const memoAnchorExists = (anchor) => {
    const t = String(anchor?.target ?? '');
    if (!t) return false;
    if (t.startsWith('project/')) return true;
    if (t.startsWith('ds:')) {
      // Covers the dataset itself AND everything addressed inside it (cells, variables).
      // A cell anchor resolves as long as its DATASET is around: the target is an address,
      // not a record of an event, so a note on a value nobody has edited is still at home.
      const id = datasetOfTarget(t);
      const live = datasets.list().some((d) => String(d.id) === id);
      const binned = datasets.binnedList().some((d) => String(d.id) === id);
      return live || binned;
    }
    if (t.startsWith('analysis:')) {
      const runId = t.slice('analysis:'.length);
      return analysisLog.entries().some((e) => e.runId === runId);
    }
    if (t.startsWith('item:')) {
      const [owner, collection, id] = parseItemTarget(t);
      if (!owner || !collection || !id) return false;
      return !!itemStore.get(owner, collection, id)
        || itemStore.binned(owner, collection).some((r) => r.id === id);
    }
    return true; // an anchor kind the host doesn't know about is not evidence of absence
  };
  const orphanedMemos = () => memoStore.orphans(memoAnchorExists);

  /**
   * Plugin actions as History rows (#152). The host cannot read a record's schema, so the
   * wording comes from the collection DECLARATION — its label, and which field carries a
   * display name. That is the same declaration the sidebar and the asset refcount read;
   * a plugin describes its records once and every host surface can talk about them.
   *
   * Returns rows oldest-first with their HLC, so the panel can place them in time against
   * the data steps rather than guessing.
   */
  /** The collection declarations, keyed `owner\0id`. Rebuilt per call because a plugin
   * can be activated or deactivated between two of them. */
  const itemDecls = () => new Map(
    [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)]
      .map((d) => [`${d.owner}\u0000${d.id}`, d]),
  );

  /**
   * One item op described: what it did, to which record, in which collection.
   *
   * Describes one item op so the Edit menu can name it —
   * undoing a memo should say so. `seen` is how a first `putItem` reads as an ADD and a
   * later one as an EDIT; omit it (the menu does) and a put reads as an edit, which is
   * the safe way round for a one-off description.
   */
  const describeItemOp = (op, decls = itemDecls(), seen = null) => {
    const [owner, collection, id] = parseItemTarget(op.target);
    // Scope lives on the RECORD rather than on every op, since a later partial put may
    // omit it.
    const scope = itemStore.get(owner, collection, id)?.scope
      ?? itemStore.binned(owner, collection).find((r) => r.id === id)?.scope
      ?? op.payload?.scope ?? null;
    const decl = decls.get(`${owner}\u0000${collection}`);
    const noun = (decl?.label ?? collection).replace(/s$/, '');
    // A removeItem op carries no fields, so read the label off the RECORD instead — it
    // is in the bin, not destroyed. Without this a deletion reads "Removed memo" with no
    // indication of WHICH, which is the one line in the audit trail where knowing what
    // went is the entire point.
    const rec = itemStore.get(owner, collection, id)
      ?? itemStore.binned(owner, collection).find((r) => r.id === id);
    const label = decl?.labelField
      ? (op.payload?.fields?.[decl.labelField] ?? rec?.fields?.[decl.labelField])
      : null;
    const named = typeof label === 'string' && label.trim()
      ? ` “${label.length > 32 ? `${label.slice(0, 31)}…` : label}”` : '';
    const first = seen ? !seen.has(op.target) : false;
    const group = decl?.label ?? collection;
    return {
      scope,
      group,
      // purgeItem must be named explicitly: without it a permanent delete fell through to
      // the else and reported itself as an EDIT — the audit trail describing the one
      // irreversible act as the most routine one.
      title: op.type === 'removeItem' ? `Removed ${noun.toLowerCase()}${named}`
        : op.type === 'purgeItem' ? `Deleted ${noun.toLowerCase()}${named} permanently`
          : first ? `Added ${noun.toLowerCase()}${named}`
            : `Edited ${noun.toLowerCase()}${named}`,
      // Always name the collection, and add the author when there is one. The label used
      // to be DROPPED whenever an author existed, which is how a core-owned memo ended up
      // with nothing identifying it but a heading that called it a plugin.
      detail: op.author?.initials ? `${group} · by ${op.author.initials}` : group,
      who: op.author?.initials ?? null,
    };
  };

  /**
   * The LIVE annotation records for the dataset in view, each with the op-log target it
   * is anchored to — what the History panel nests under the step it is about.
   *
   * One row per RECORD rather than per op, because the question it answers is different:
   * not "what happened" but "what is attached to this step, and how do I get rid of this
   * note". Until #191 the answer to the second was: find the thing it is on. The sidebar
   * lists memos as an inert count, and the only per-memo control lives on the annotated
   * object itself or in the orphan list, which appears only once the anchor is gone.
   */
  const itemRecords = () => {
    const activeDs = datasets.activeId;
    const out = [];
    for (const decl of itemDecls().values()) {
      let recs = [];
      try {
        recs = itemStore.list(decl.owner, decl.id);
      } catch {
        continue; // a collection whose plugin is not activated has nothing to show
      }
      for (const rec of recs) {
        const ds = rec.scope?.dsId;
        if (ds != null && String(ds) !== String(activeDs)) continue;
        const target = rec.fields?.anchor?.target;
        // A note's own words are its name. `recordLabel` falls back to the record id when
        // a collection declares no label field, and an id is not something to show anyone.
        const text = typeof rec.fields?.text === 'string' ? rec.fields.text.trim() : '';
        const title = text
          ? (text.length > 60 ? `${text.slice(0, 59)}…` : text)
          : recordLabel(decl, rec);
        const group = decl.label ?? decl.id;
        out.push({
          id: rec.id,
          owner: decl.owner,
          collection: decl.id,
          group,
          anchorTarget: typeof target === 'string' ? target : null,
          title,
          detail: rec.author?.initials ? `${group} · by ${rec.author.initials}` : group,
        });
      }
    }
    return out;
  };

  const undoCoordinator = new UndoCoordinator({
    datasets,
    analysisLog,
    results,
    pluginActions,
    bus,
    // Undo now orders by HLC across every tier rather than by a private stack (#152),
    // so it needs the log itself, the item fold, and a way to tell a live workspace to
    // re-read — a coding tab holds its own in-memory copy, so refolding is not enough.
    projectLog,
    itemStore,
    onItemsChanged: async () => {
      try { await workspaceManager?.notifyWorkspaceRefresh?.(); } catch { /* not mounted */ }
    },
    // Undoing a chart adjustment folds the op away; the results pane is holding its own
    // copy of that chart's view, so it has to be told to take the fold and redraw. Same
    // shape as `onItemsChanged` and for the same reason.
    onChartViewChanged: async () => {
      // REBUILD rather than merge: undo removes the key from the fold, but the live view
      // still holds the value the undone op put there, so merging would hide the op and
      // leave the title where it was. See ResultsPane#refreshChartViews.
      try { results.refreshChartViews(foldChartViews(projectLog.ops())); } catch (err) {
        console.warn('[undo] chart view not re-applied', err);
      }
    },
  });

  // --- shell wiring ----------------------------------------------------------
  wireStatusLine(bus, mounts.status, webr);
  if (mounts.busy) wireBusyIndicator(bus, mounts.busy);
  // If the R runtime crashes (out of memory), offer a restart instead of leaving
  // the session silently broken until a page reload.
  bus.on(CoreEvents.WEBR_CRASHED, () => offerRestartR(webr, results.api));
  // (The sidebar project manager is created below, once the project services it
  // drives exist.)

  // Tabbed workspace: Data View (grid) / Variable View / Output (results pane).
  // `workspaceTabs` is the runtime add/remove-tab surface plugin workspaces use.
  let workspaceTabs = null;
  // Hoisted like `workspaceTabs` above it, and for the same reason: the project services
  // that need to talk to the console are built further down this function, outside this
  // block. (Reaching the other way — wiring the listener up here — is a temporal-dead-zone
  // error on `projects`, which boots to a blank page.)
  let rConsole = null;
  if (mounts.viewData && mounts.viewVars && mounts.tabs) {
    const dataView = new DataView(mounts.viewData, datasets, { memos: memoStore });
    const variableView = new VariableView(mounts.viewVars, datasets);
    // R Console tab: a live REPL on the persistent WebR session (host feature).
    rConsole = mounts.viewConsole ? new RConsole(mounts.viewConsole, { webr, store: datasets }) : null;
    workspaceTabs = wireWorkspaceTabs(bus, mounts, { dataView, variableView, results: mounts.results, rConsole, resultsPane: results });
    // Keep the grid's header checkboxes AND Variable View's row checkboxes in step when
    // the selection changes elsewhere (the other tab, a picker, the sidebar) — every
    // surface drives the one shared selection, so none of them may drift from it.
    bus.on(CoreEvents.SELECTION_CHANGED, () => {
      dataView.syncSelection();
      variableView.syncSelection();
    });
    // Where the sidebar lives depends on the layout, and it moves on every toggle.
    const shellDeps = { sidebar: mounts.sidebar, main: mounts.sidebar?.parentElement, tabs: workspaceTabs };
    // Before arrangeShell, so the handle is already a sibling in <main> when the sidebar
    // is re-parented out of it — arrangeShell puts the sidebar back as main.firstChild,
    // which lands it ahead of a handle sitting there, and the grip does not travel.
    mountSidebarResizer(mounts.sidebar);
    arrangeShell(screen.mode, shellDeps);
    bus.on(CoreEvents.SCREEN_MODE_CHANGED, () => arrangeShell(currentScreenMode(), shellDeps));
  }

  // Edit ▸ Undo / Redo — routed through the coordinator so a single Undo acts on
  // the most recent action whether it was a data op OR an analysis run. Host-owned
  // (like the data grid), registered through the same `menus.register` everything
  // uses. No-ops when there's nothing to undo/redo; views refresh on DATA_CHANGED.
  // Both items NAME their target, resolved when the Edit menu opens (#191). The
  // coordinator picks the target by HLC across every tier, so this is also the only
  // place that says out loud which tier Undo is about to act on — the question a bare
  // "Undo" leaves you to guess at after you have been reordering things.
  const ACTION_MAX = 34; // characters of the target's name, before the ellipsis
  const clipAction = (text) => (text.length > ACTION_MAX ? `${text.slice(0, ACTION_MAX - 1)}…` : text);

  /** What an undo/redo target is called, or null when it has no useful name. */
  const describeAction = (target) => {
    const op = target?.op;
    if (!op) return null;
    try {
      if (target.kind === 'analysis') return stripEllipsis(op.payload?.label || '') || 'analysis';
      if (target.kind === 'item') return describeItemOp(op).title;
      // A chart adjustment has no History row to borrow a name from — that tier is
      // deliberately invisible there — so it names itself. Without this the menu read
      // "Redo: setChartView", which is the op type leaking into the interface.
      if (target.kind === 'chart') return describeChartViewOp(op);
      return describeStep(flattenStep(op)).title;
    } catch {
      // A target we cannot name is still a target: the item stays enabled and simply
      // reads as the bare verb, rather than the menu losing a working command.
      return null;
    }
  };

  /** "Undo: Computed age2", or a plain "Undo" when there is nothing (and it is disabled). */
  const actionLabel = (verb, target) => {
    const named = describeAction(target);
    return named ? `${verb}: ${clipAction(named)}` : verb;
  };

  menus.register({
    id: 'core:undo',
    path: ['Edit'],
    sortLabel: 'Undo',
    label: () => actionLabel('Undo', undoCoordinator.undoTarget()),
    enabled: () => !!undoCoordinator.undoTarget(),
    order: 10,
    command: () => undoCoordinator.undo(),
  });
  menus.register({
    id: 'core:redo',
    path: ['Edit'],
    sortLabel: 'Redo',
    label: () => actionLabel('Redo', undoCoordinator.redoTarget()),
    enabled: () => !!undoCoordinator.redoTarget(),
    order: 20,
    command: () => undoCoordinator.redo(),
  });

  // Edit ▸ History… — the *actions* log (loads + transforms) in a floating panel
  // beside Undo/Redo. Distinct from the Data/Variables/Output tabs (inputs &
  // outputs); History is what you did. Click a step to rewind live, reorder with
  // ▲▼, or remove with ✕.
  const historyPanel = new HistoryPanel(datasets, bus, {
    analysisLog,
    pluginActions,
    undo: undoCoordinator,
    results,
    itemRecords,
    // Deleting a note from History is a REMOVAL, not a withdrawal: a tombstone that
    // propagates on merge and does not come back on a fast-forward, unlike a record the
    // cursor merely took down with its step.
    openGuide: () => openSyntaxGuide({ library: howtoLibrary }),
    removeRecord: (rec) => {
      itemStore.remove(rec.owner, rec.collection, rec.id);
      void workspaceManager?.notifyWorkspaceRefresh?.();
    },
  });
  menus.register({
    id: 'core:history',
    path: ['Edit'],
    label: 'History…',
    order: 30,
    command: () => historyPanel.toggle(),
  });

  // File ▸ Export analysis script… (#176's loose end). The chooser already existed, on
  // the History panel's toolbar — which is the wrong place to be the ONLY place: someone
  // who wants to hand their steps to a Stata colleague opens the File menu, finds
  // "Export data…" listing data formats, and concludes CrossTab cannot do it.
  //
  // Deliberately NOT a format inside that picker: it lists DATA formats, and a script is
  // not a dataset ([[unified-import-export-picker]]). It is its own item, next to it.
  //
  // Import stays on the panel, and the asymmetry is the point — a script import loads a
  // DRAFT to review and Run, so it only means anything with the editor in front of you.
  menus.register({
    id: 'core:script-export',
    path: ['File'],
    label: 'Export analysis script…',
    order: 33,
    command: () => historyPanel.exportScript(),
  });

  // The reactive half of #151. The swap path offers this automatically, but importing to
  // a NEW dataset detaches nothing, so nothing prompts — and that is exactly what someone
  // does when they want to keep the old data as a backup. Same dialog either way.
  menus.register({
    id: 'core:rehome',
    path: ['Edit'],
    label: 'Move coding & analyses to another dataset…',
    order: 31,
    command: () => void offerRehome({
      fromId: datasets.activeId,
      reason: 'Coding and analyses belong to the dataset they were made on, not to the '
        + 'data itself, so they do not follow an import. Bring them across here.',
    }),
  });

  // Transform ▸ Compute variable… / Recode into new variable… — Phase-2 data
  // transforms that create derived variables (logged, undoable, in History).
  new ComputeRecode({ data: datasets, menus, results: results.api, ui }).activate();
  // Edit ▸ Compare models… — several fitted models in columns, from the estimates the
  // analyses already declared. Host-side because the models come from different plugins
  // and are already in the output; see core/model-table.js.
  new ModelCompare({ menus, results: results.api }).activate();
  // Transform ▸ Extract columns to a new dataset… / Join with another dataset… —
  // dataset-level manipulation: subset columns into a fresh dataset, and join two
  // open project datasets by key (all four join types) (#121).
  new DatasetOps({ datasets, menus, results: results.api, ui }).activate();

  // Transform ▸ Weight cases… — SPSS's Data ▸ Weight Cases. Set the frequency weight
  // once and every analysis that takes one opens with it already ticked, instead of
  // making the reader find it in a 900-variable list on every single run. It only ever
  // PRE-FILLS: the picker still opens, the weight is visible there, and what the reader
  // confirms is what gets recorded — so this cannot reach back and change what an
  // existing result claims to have used.
  menus.register({
    id: 'core:weight-cases',
    path: ['Transform'],
    label: 'Weight cases…',
    order: 85,
    command: async () => {
      const ds = datasets.active;
      // The same answer the analysis path gives: name the missing step rather than
      // opening an empty dialog or doing nothing visible (plugin-actions.js).
      if (!ds) {
        results.api.appendError('Weight cases: open or start a project first — there is no data to weight.');
        return;
      }
      // The picker's configuration lives with the descriptor that the Settings screen
      // renders (core/project-settings.js), so the two doorways cannot drift — the
      // Settings row opens THIS dialog rather than a <select> of its own.
      await pickWeight({ ds, ui });
    },
  });

  // Transform ▸ Run R script… — an interop lane (#136): run a user's .R against the
  // active data in the persistent R session (available as `data`), show output +
  // plots, then optionally import a resulting data frame as a new dataset. R runs in
  // its own WASM sandbox — it can't touch the data store.
  menus.register({
    id: 'core:run-r-script',
    path: ['Transform'],
    label: 'Run R script…',
    order: 90,
    command: () => runRScript({ pluginActions, webr, datasets }),
  });
  // The runner that executes an R script into the Output pane — registered so the run
  // is a recorded, replayable analysis step (#137), re-run on replay/undo.
  registerRScriptRunner({ pluginActions, results: results.api, webr, datasets });

  // Projects (OPFS): the living-document tier — autosaves the whole working set.
  const projStatus = document.createElement('span');
  projStatus.id = 'proj-status';
  projStatus.className = 'lib-status';
  mounts.status.parentElement?.append(projStatus);
  // Host store for plugin workspace state (#93). Persists per-project, keyed per
  // (owner, workspace id, dataset) (#145); opaque to the host. Empty until a
  // workspace plugin writes.
  const workspaceStore = new WorkspaceStore({ bus, log: projectLog });
  // Item tier (#152): fine-grained, host-folded records — the granular counterpart to
  // the workspace blob above. Plugins write them through `app.items`; core memos live
  // here too. Because the fields are host-visible, asset references inside them can be
  // COUNTED, which is what makes garbage collection possible at all (#150).

  /**
   * Every place an `asset:` reference can live (#152 Layer 5). Reference counting is
   * only as safe as this list is COMPLETE — a source that is missing makes the sweep
   * think an asset is garbage — so the two scanners are deliberately broad:
   *
   *  1. **Item fields** a plugin declared as holding refs (`manifest.collections[]`
   *     `.assetRefs`). The host cannot read the schema, but a field NAME is enough.
   *  2. **Dataset cells**, scanned without any declaration — every string column of
   *     every dataset, INCLUDING binned ones. Binned is not purged (#149 A4), so a
   *     deleted dataset's coding is restorable and its media must stay alive. Scanning
   *     everything is slower than a declared-column list but cannot be out of date,
   *     and a sweep is a rare explicit act.
   *
   * A scanner that throws makes `findOrphans` abstain entirely rather than sweep on
   * partial knowledge — see core/asset-refs.js.
   */
  const assetRefSources = () => {
    const declared = [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)];
    const sources = itemRefSources(itemStore, assetRefDecls(declared));
    // Refuse to sweep while ANY item collection is undeclared: the abstain rule catches a
    // scanner that throws, but a declaration nobody wrote would otherwise look exactly
    // like "nothing references this" (found by browser-testing, #152).
    sources.push(undeclaredItemsGuard(itemStore.all(), declared));
    const scanStore = (store, label) => ({
      name: `dataset:${label}`,
      ids: async () => {
        const cols = await store.getColumns();
        const out = [];
        for (const values of Object.values(cols)) {
          if (!Array.isArray(values)) continue; // Float64Array ⇒ numeric, can't hold a ref
          for (const v of values) out.push(...refsIn(v));
        }
        return out;
      },
    });
    for (const ds of datasets.all()) sources.push(scanStore(ds, ds.id));
    for (const ds of datasets.binnedStores()) sources.push(scanStore(ds, `${ds.id} (binned)`));
    return sources;
  };

  /**
   * Delete asset bytes nothing points at any more. Returns what it did — including the
   * abstain case, which must be reported rather than silently treated as "nothing to do".
   * @param {{dryRun?: boolean}} [opts]
   */
  /**
   * Every OPFS working file this session owns — the input the lost-file scan needs to
   * tell stranded bytes from someone's open data.
   *
   * BINNED stores count. A binned dataset is one Undo from being back, its tables and
   * files are deliberately left intact for exactly that reason, and a scan that forgot
   * them would offer to delete the thing the bin exists to protect.
   */
  const liveWorkingFiles = () => {
    const out = new Set();
    for (const ds of [...datasets.all(), ...datasets.binnedStores()]) {
      for (const f of ds.wideFiles?.() ?? []) out.add(opfsName(f));
    }
    return out;
  };

  /** What a lost-file scan would collect, without collecting it. */
  const scanLost = () => scanLostFiles({ live: liveWorkingFiles() });

  /** Collect it. Re-checks inside, so an agreed list cannot outlive its safety. */
  const deleteLost = (names) => deleteLostFiles({ names, live: liveWorkingFiles() });

  const sweepAssets = async ({ dryRun = false } = {}) => {
    const index = (await assetStore.list()).map((a) => a.id);
    const { orphans, incomplete } = await findOrphans(index, assetRefSources());
    if (incomplete.length) {
      console.warn('[assets] sweep abstained — these sources could not be read:', incomplete);
      return { swept: [], abstained: true, incomplete };
    }
    if (!dryRun) for (const id of orphans) await assetStore.delete(id);
    return { swept: orphans, abstained: false, incomplete: [] };
  };
  /**
   * Regenerate the Output pane for analyses that arrived from a co-author (#156).
   *
   * The analysis LOG is shared; the pane is not. That is the right split — output is a
   * projection, and merging two panes wholesale was what replaced one peer's messages
   * with the other's. But it left the other half unbuilt: a co-author's run appeared in
   * History, marked current, with nothing to show for it.
   *
   * So each peer materialises its own pixels from the shared log, exactly as reopening a
   * project or running the script editor does. Replay is idempotent and does not
   * re-record, so this cannot echo back around the room.
   *
   * Failures are remembered, not retried. `#execute` already reports a failed run into
   * the pane, and the same failure would otherwise repeat on every subsequent merge —
   * one bad run becoming an error block per keystroke.
   *
   * The attempted set is never cleared and needs no project scoping: a runId is an op id,
   * unique across projects, and reopening a project restores its saved output, so
   * everything already rendered is seen as rendered.
   */
  const materializedRuns = new Set();
  /** Runs we declined to replay because the plugin isn't here — retried when that
   * changes. runId → entry. @type {Map<string, object>} */
  const blockedRuns = new Map();

  /**
   * Can this peer actually run a co-author's analysis? Three different answers, and the
   * difference matters because two of them are things the user can fix in one click.
   * @returns {{ok:true}|{ok:false, reason:'inactive'|'missing', key?:string, name:string}}
   */
  const analysisAvailability = (entry) => {
    if (entry.host) return { ok: true }; // a host action — no plugin involved
    if (loader.list().some((m) => m.id === entry.pluginId)) return { ok: true };
    const known = plugins.list().find((p) => p.id === entry.pluginId);
    if (known) return { ok: false, reason: 'inactive', key: known.key, name: known.name || entry.pluginName };
    return { ok: false, reason: 'missing', name: entry.pluginName || entry.pluginId };
  };

  /** Re-attempt blocked runs, clearing the notices that stood in for them. */
  const retryBlocked = async (entries) => {
    for (const entry of entries) {
      blockedRuns.delete(entry.runId);
      materializedRuns.delete(entry.runId);
      results.removeRun(entry.runId); // take down the notice; the run replaces it
    }
    await materializeMissingAnalyses();
  };

  const materializeMissingAnalyses = async () => {
    const rendered = new Set(results.getModel().map((b) => b.runId).filter(Boolean));
    const pending = analysisLog.entries().filter((e) => e.runId && !rendered.has(e.runId) && !materializedRuns.has(e.runId));
    if (!pending.length) return;
    debug('live', 'materialising peer analyses', { count: pending.length });
    for (const entry of pending) {
      materializedRuns.add(entry.runId);
      const avail = analysisAvailability(entry);
      if (avail.ok) {
        // eslint-disable-next-line no-await-in-loop -- analyses must run in order
        await pluginActions.replay(entry);
        continue;
      }
      // Not a failure — an unmet condition, and the user is one click from meeting it.
      // Left as a bare error this read as "something is broken"; what it actually means
      // is "your co-author ran something you have turned off".
      blockedRuns.set(entry.runId, entry);
      if (avail.reason === 'inactive') {
        results.appendNotice(
          `“${entry.label}” was run by a co-author using the ${avail.name} plugin, which isn't active here. `
          + 'Activate it to see the results.',
          {
            label: `Activate ${avail.name} and run`,
            runId: entry.runId,
            onClick: async () => { await plugins.setEnabled(avail.key, true); await retryBlocked([entry]); },
          },
        );
      } else {
        results.appendNotice(
          `“${entry.label}” was run by a co-author using the ${avail.name} plugin, which isn't installed here. `
          + 'Install it and this will fill in on its own.',
          { label: 'Open plugin manager…', runId: entry.runId, onClick: () => plugins.openDialog() },
        );
      }
    }
  };

  // A plugin arriving or being switched on is the event those notices are waiting for,
  // so they clear themselves — the manager dialog is a shortcut, not the only route, and
  // someone who installs a plugin for their own reasons shouldn't have to find the
  // notice and press it.
  bus.on(CoreEvents.PLUGINS_CHANGED, () => {
    const ready = [...blockedRuns.values()].filter((e) => analysisAvailability(e).ok);
    if (ready.length) void retryBlocked(ready);
  });

  const projectStoreForProjects = new ProjectStore();
  const projects = new ProjectSync({
    projectStore: projectStoreForProjects,
    datasets,
    ui,
    menus,
    bus,
    results: results.api,
    statusEl: projStatus,
    // A project remembers which analyses were active. `plugins` is assigned later
    // in boot; these closures run on save/open (long after), so the late binding
    // is fine — and they no-op gracefully until then.
    getActivePlugins: () => (plugins ? plugins.activatedKeys() : null),
    applyActivePlugins: (keys) => (plugins ? plugins.applyActivatedSet(keys) : Promise.resolve()),
    // Every installed plugin's identifiers (load key + manifest id), so the project
    // can tell a recorded-but-uninstalled plugin apart from one it simply has, and
    // carry the former forward across saves (#102).
    pluginIdentities: () => (plugins ? plugins.list().flatMap((p) => [p.key, p.id]).filter(Boolean) : []),
    // Merger map for sync (#148 6b): core + the ACTIVE builtin plugins' mergers, so a
    // peer's CAQDAS coding / spatial slots actually MERGE (not clobber) across a shared
    // folder — and, later, live. Third-party plugin blobs need the sandbox bridge (todo).
    getMergers: () => mergersFor(plugins ? plugins.list().filter((p) => p.activated).map((p) => p.id).filter(Boolean) : []),
    // Which collections want a concurrent same-record edit SURFACED rather than decided
    // silently by HLC (#166). Read from the same declaration every other generic
    // behaviour reads, so a plugin says it once — and per collection, so opting codings
    // in leaves spatial's deliberate LWW alone.
    getSurfaces: () => (owner, collection) => surfacesConflicts(
      [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)], owner, collection,
    ),
    // A project also remembers each plugin workspace's state blob. After swapping in
    // the new project's blobs, force-remount any live workspace tabs so they re-read
    // their state — a plugin active in both the old and new project stays mounted, so
    // reconcile() alone wouldn't refresh it and it would keep showing stale data.
    // Workspaces are now the `ws:` tier of the one true log (#148): save carries their
    // ops in manifest.log; load routes them here. The store folds them into its cache.
    projectLog,
    getAssetOps: () => assetStore.ops(),
    applyAssetOps: (ops) => assetStore.restoreOps(ops),
    // Byte-level access for live asset gap-fill (#155). `held` is what we have BYTES
    // for, not what the index lists — a peer holds the ref long before the file lands.
    assetBytes: {
      held: async () => (await assetStore.list({ present: true })).map((a) => a.id),
      read: async (id) => (await assetStore.get(id))?.bytes ?? null,
      // put() re-hashes, and an asset id IS its sha256, so storing verifies identity.
      store: async (id, bytes, meta) => { await assetStore.put(bytes, meta || {}); },
      // Land bytes that were put before a project existed (a launcher demo seed), now
      // that a save has created one. Called from the save path, not the gap-fill one.
      flush: () => assetStore.flushStaged(),
    },
    getItemOps: () => itemStore.ops(),
    applyItemOps: (ops) => itemStore.restoreOps(ops),
    // Reading a record and its children, for "copy this codebook / map layer to another
    // project" — the generalisation of the dataset copy (2026-10-02). The declarations
    // come from the same place every other generic behaviour reads them.
    items: itemStore,
    collections: () => [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)],
    getWorkspaceOps: () => workspaceStore.ops(),
    applyWorkspaces: async (ops, { refresh = false } = {}) => {
      // A non-refresh apply IS the project boundary: it remounts every workspace. Bump
      // first, so mounts created below capture the NEW epoch and any still-in-flight
      // write from the outgoing project's mounts is already stale. A `refresh` is the
      // same project (peer sync / merge), so the epoch must NOT move — the live mounts
      // are legitimate and would be locked out.
      if (!refresh) { projectEpoch += 1; selection.clear(); }
      workspaceStore.restoreOps(Array.isArray(ops) ? ops : []); // ws ops from manifest.log (runs sync, before any await)
      if (!workspaceManager || !plugins) return;
      if (refresh) {
        // A PEER's change (folder/live sync): refresh mounted workspaces IN PLACE via
        // their onRefresh hook — never tear down + remount, because a remount re-runs the
        // sandbox handshake, which times out on a backgrounded window (the "workspace
        // crashed on the other peer" two-window bug). Fall back to remount only if a
        // mounted workspace lacks onRefresh.
        const ok = await workspaceManager.notifyWorkspaceRefresh();
        if (!ok) await workspaceManager.remountActive(plugins.list());
      } else {
        await workspaceManager.remountActive(plugins.list()); // project open/switch → different project's blobs
      }
    },
    // …and the Output tab's results, so reopening shows them (and switching
    // projects clears/reloads output instead of leaving the previous one's).
    getOutput: () => results.getModel(),
    applyOutput: (model) => {
      // The log has the last word on chart adjustments. A project reopened from storage
      // carries both the saved view and the ops and they agree; anything that carries
      // only the log — a bundle, a merge with a co-author — has just these.
      try { applyChartViews(model, foldChartViews(projectLog.ops())); } catch (err) {
        console.warn('[output] chart views not applied', err);
      }
      results.restoreModel(model);
    },
    getAnalysisLog: () => analysisLog.toJSON(),
    // Raw ops, not folded entries — `load` pairs with `toJSON` above (see AnalysisLog).
    applyAnalysisLog: (ops) => analysisLog.load(ops),
    materializeAnalyses: () => materializeMissingAnalyses(),
    getPluginStates: () => (plugins ? plugins.list().map((p) => ({ key: p.key, activated: !!p.activated })) : []),
    applyProjectPlugins: async (opinions) => {
      if (!plugins) return;
      const changed = await plugins.applyProjectPlugins(opinions);
      if (changed.length) debug('project', 'plugin set reconciled from the log', changed);
    },
  });
  // Now that the project exists, point the media store at it: bytes go into the
  // project's own `assets/` dir through the same ProjectStore (so encryption, folder
  // mode and the project layout all apply for free), and the index lives in the shared
  // log. A file dropped into a never-saved project brings the project into being first.
  assetStore.attach({
    store: projectStoreForProjects,
    log: projectLog,
    bus,
    projectId: () => projects.activeId,
    ensureProject: () => projects.ensureProject(),
  });

  // The R Console outlives a project switch on purpose — one REPL against one persistent
  // R session — so the transcript marks where the project changed under it, rather than
  // leaving the previous project's work looking like the current project's.
  //
  // Wired HERE and not beside `new RConsole(...)`: `projects` is declared further down
  // this function, and reading it earlier is a temporal-dead-zone ReferenceError that
  // kills boot. `node --check` cannot see that; the browser reported it immediately.
  //
  // Guarded on projectKey for the reason recorded at the presence listener below:
  // PROJECT_CHANGED fires on every project emit — a save, a co-author toggle — not only
  // on a real switch, so an unguarded listener would stamp a divider after every save.
  if (rConsole) {
    let markedKey = projects.projectKey;
    let markTimer = null;
    bus.on(PROJECT_CHANGED, () => {
      // COALESCED, because a switch emits more than once: the old project closes and the
      // new one opens, and the moment in between has no project at all. Marking each emit
      // printed "project closed" directly above "now in project X" for a single switch.
      clearTimeout(markTimer);
      markTimer = setTimeout(() => {
        const key = projects.projectKey;
        if (key === markedKey) return;
        // Only mark when moving away from a project that EXISTED. Going from no project
        // to one is a project being created around work already in progress — nothing
        // changed underneath the console — and stamping a divider for it means the first
        // dataset a user imports draws one.
        const wasInAProject = markedKey != null;
        markedKey = key;
        if (!wasInAProject) return;
        // `hasProject` is the authority on closed-vs-open; the NAME can still be unbound
        // this soon after the event, and the console words that case without guessing.
        rConsole.noteProjectChange({
          name: projects.activeName ?? null,
          hasProject: !!projects.hasProject,
        });
      }, 400);
    });
  }

  projects.activate();

  // File ▸ Export project bundle — the open, self-describing .crosstab archive
  // (Parquet data + JSON schema + transform log). Host-owned (reads all datasets),
  // not a plugin. Import is a follow-up.
  // Invite a collaborator by link (#156). The only entry to a shared project that
  // needs no data transfer up front: the recipient joins an empty CrossTab and the
  // project arrives over the wire (op log, then Parquet + assets via gap-fill).
  menus.register({
    id: 'core:invite-link',
    path: ['File'],
    label: 'Copy invite link…',
    order: 12,
    command: async () => {
      try {
        // A room only exists once the project has a collab identity, which is minted on
        // save — so an unsaved project genuinely has nowhere to invite anyone to.
        const link = await projects.inviteLink();
        if (!link) {
          results.appendError('Save the project first — an invite link needs a room to point at.');
          return;
        }
        let copied = false;
        try { await navigator.clipboard.writeText(link); copied = true; } catch { /* no permission */ }
        results.appendText(
          `**Invite link${copied ? ' (copied to clipboard)' : ''}**\n\n\`${link}\`\n\n`
          + 'Anyone who opens this joins the project — the link IS the key, so treat it '
          + 'like a password. The room id and key sit in the URL fragment, which browsers '
          + 'never send to a server.\n\n'
          + '**You must be online and co-authoring when they open it** — they start from '
          + 'nothing, and every byte comes from you.',
        );
      } catch (err) {
        results.appendError(`Could not build an invite link: ${err.message}`);
      }
    },
  });

  // The affirmative off switch. `stopCoauthoring()` leaves the CURRENT room, which is
  // "not right now" — the room is derived from the manifest, so every co-holder can
  // still walk back in, and so can you on the next open. This records a decision on the
  // log instead, where it merges and travels.
  /** Remembered WebDAV locations, from the one project list there is. */
  const savedWebDav = async () => {
    try {
      // The rows carry their registry `entry`, which is what a caller reconnecting a
      // location actually needs; the row itself is the list's shape, not the registry's.
      return (await projects.listProjects())
        .filter((r) => r.kind === 'webdav' && r.entry)
        .map((r) => r.entry);
    } catch {
      return [];
    }
  };

  // The project manager (#173): one modal, one item per VERB. Every location lives in
  // its rail, so adding a backend costs no menu entries at all — where before it cost two.
  menus.register({
    id: 'core:proj-recents',
    path: ['File'],
    label: 'Recent projects',
    order: 2,
    command: () => void openManager('recents'),
  });
  menus.register({
    id: 'core:proj-open',
    path: ['File'],
    label: 'Open…',
    order: 3,
    command: () => void openManager('open'),
  });
  menus.register({
    id: 'core:proj-store',
    path: ['File'],
    label: 'Store in…',
    order: 4,
    command: () => void openManager('store'),
  });
  menus.register({
    id: 'core:proj-manage',
    path: ['File'],
    label: 'Manage projects…',
    order: 5,
    command: () => void openManager('manage'),
  });


  // Open a project from Dropbox (#143). The session lives for as long as the tab does;
  // the driver asks it for a token per request, so a renewal mid-save is invisible.
  /** The tab's Dropbox session, minted on first use and reused after. Signing in twice
   * in one sitting because two menu items each built their own would be the app's
   * fault, not the user's. */
  let dropbox = null;
  const dropboxFor = async (cfg) => {
    if (dropbox?.signedIn && dropbox.appKey === cfg.appKey) return dropbox;
    const session = new DropboxSession({ appKey: cfg.appKey });
    // Say that we are waiting. A cancelled sign-in cannot be detected — `win.closed` is
    // unusable under COOP (see oauth-pkce.js) — so without this the app would sit
    // apparently idle for anyone who changed their mind.
    results.appendText('Waiting for Dropbox sign-in in the other window…');
    await session.signIn();
    session.appKey = cfg.appKey;
    dropbox = session;
    engine.dropboxSession = session; // kept alive for the driver's token callback
    return session;
  };


  // The other half: put the OPEN project into Dropbox. Without this, the API drivers are
  // usable only on projects some other route put there — which is not testable.

  // Same for WebDAV, so the two backends do not drift into "one can move, one cannot" —
  // the asymmetry that made the Dropbox driver untestable in the first place.

  menus.register({
    id: 'core:sharing',
    path: ['File'],
    label: 'Sharing…',
    order: 13,
    // One dialog rather than a two-branch confirm: stopping sharing and REVOKING the
    // links are separable actions (one reversible, one not) and a confirm can only
    // offer one verb. See core/sharing-settings.js.
    command: () => showSharingSettings({ projects, results: results.api ?? results }),
  });

  // The .crosstab bundle is a LOCATION, not a menu verb (#181): opening one is a row in
  // the manager's Open rail, writing one is a row on its Export tab. Both used to be
  // File items, which is the (verb x location) multiplication #173 removed everywhere
  // else. The bodies are unchanged — only where they are reached from.
  const exportProjectBundleFile = async () => {
      try {
        // Name the bundle after the project; fall back to the active dataset's name (so
        // an unsaved/unnamed project still exports something meaningful) before the
        // generic placeholder. The name rides in the manifest so the recipient agrees.
        const name = projects.activeName || datasets.active?.name || 'crosstab-project';
        // Record the active analysis/plugin set so a recipient restores the same
        // analyses (and is warned about any they don't have — #102).
        const activePlugins = plugins.list().filter((p) => p.activated);
        const collab = projects.collabIdentity?.(); // #148 — bundle carries the room identity
        // The faithful-clone snapshot (raw log + source bytes) — so a hand-off can co-author.
        const snapshot = await projects.exportSnapshot();
        // Carry the project's media with it — a bundle whose `asset:` refs resolve to
        // nothing on the other machine isn't a hand-off (#149 A5).
        const assets = [];
        for (const a of await assetStore.list({ present: true })) {
          const got = await assetStore.get(a.id);
          if (got?.bytes) assets.push({ id: a.id, bytes: got.bytes });
        }
        const blob = await exportProjectBundle({ datasets, bundle: snapshot, projectName: name, plugins: activePlugins, collab, assets });
        downloadBlob(blob, `${slug(name) || 'crosstab-project'}.crosstab`);
        results.api.appendText(`Exported **${name}** as a .crosstab bundle (${(blob.size / 1048576).toFixed(1)} MB).`);
      } catch (err) {
        results.api.appendError(`Export project bundle failed: ${err.message}`);
      }
  };

  const openProjectBundleFile = async () => {
      const file = await pickBundleFile();
      if (!file) return;
      try {
        const { name, bundle, plugins: recorded, assets } = importProjectBundle(new Uint8Array(await file.arrayBuffer()));
        await projects.openBundle({ name, bundle });
        // Land the media into the NEW project's own assets/ dir. After openBundle so the
        // project exists; the `addAsset` ops came in with the log.
        for (const a of assets ?? []) {
          try { await assetStore.put(a.bytes, assetStore.meta(a.id) ?? {}); } catch (e) { console.warn('[assets] import failed', a.id, e); }
        }
        // Warn about analyses/plugins the bundle used but this install doesn't have
        // (#102). Built-ins always present; only non-built-ins (URL/file/authored)
        // can be missing — match by manifest id against what's installed here.
        const have = new Set(plugins.list().map((p) => p.id).filter(Boolean));
        const missing = (recorded || []).filter((p) => !p.builtin && p.id && !have.has(p.id));
        // What ARRIVED, asked of the live collection — not `addDataset` ops counted off
        // the raw log. The log is never compacted (deletion is a `retract`, not a
        // removal), so every dataset the sender ever made is still an `addDataset` in
        // there: a bundle carrying two datasets announced itself as fifteen. Counting
        // add-ops is only ever right for a project that has never deleted anything.
        const dsCount = datasets.list().length;
        results.api.appendText(`Opened project bundle **${name}** — ${dsCount} dataset(s).`);
        if (missing.length) showMissingPluginsDialog(missing);
      } catch (err) {
        results.api.appendError(`Open project bundle failed: ${err.message}`);
      }
  };

  // SPSS (.sav) / Stata (.dta) export is now provided by the ReadStat codec plugin
  // (File ▸ Export data… ▸ SPSS/Stata), streamed through the codec interface (#98 Phase 2).

  // Now that projects exist, let the output-export dialog default its report
  // title to the active project name, and register its File menu item.
  outputExporters.activate(projects);

  /**
   * Reopen a remembered REMOTE location — one click from the Projects list.
   *
   * The address comes from the registry; the credential never does, so each kind asks for
   * exactly the thing it does not keep: Dropbox re-signs in (reusing this tab's session if
   * there is one), WebDAV asks for the app password. That asymmetry is why this is
   * kind-aware rather than a single reopen call.
   */
  /**
   * Reopen a remembered location — one click from the Projects list.
   *
   * The registry stores an address and never a credential, so the only per-kind work left
   * is supplying how to get in. `backendFor` turns the entry into a backend and the one
   * open flow does the rest: no branch here for what to do once it is open, which is the
   * point of #172.
   */
  /**
   * Turn a remembered location into a backend.
   *
   * The registry stores an address and never a credential, so the only per-kind work is
   * supplying how to get in — and even that is a lookup, not a branch. Constructing has no
   * side effects (only `connect()` prompts), so a list can build one merely to ask how it
   * should be drawn.
   */
  const makeBackend = (entry) => backendFor(entry, {
    dropboxSession: (cfg) => dropboxFor({ appKey: cfg.appKey, basePath: cfg.basePath }),
    webdavPassword: (cfg) => promptPassword(
      'Open from WebDAV',
      `${cfg.username ? `${cfg.username} at ` : ''}${cfg.url}`,
    ),
  });

  /** Open one. No branch on kind after this point — that is the whole of #172. */
  const openBackend = (backend) => projects.openLocation(backend);

  /**
   * The manager's left rail: one entry per place a project can live.
   *
   * `chooseExisting` finds a project that is already somewhere; `chooseDestination`
   * nominates somewhere to put the open one. They differ for local storage — you pick an
   * existing local project from the list rather than "choosing" local — and are the same
   * gesture everywhere else.
   *
   * Adding Graph or Drive means one more entry here. That is the entire UI cost, which is
   * what #172 and #173 were both for.
   */
  const providers = [
    {
      kind: 'opfs',
      glyph: '💻',
      label: 'This browser',
      newLabel: null,
      chooseExisting: null, // local projects are listed, not chosen
      chooseDestination: async () => new OpfsBackend(null), // a move back from the cloud
    },
    {
      kind: 'folder',
      glyph: '📁',
      label: 'Folder',
      newLabel: 'Choose a folder…',
      chooseExisting: async () => {
        const handle = await FolderBackend.pick();
        return handle ? new FolderBackend(handle) : null;
      },
      chooseDestination: async () => {
        const handle = await FolderBackend.pick();
        return handle ? new FolderBackend(handle) : null;
      },
    },
    {
      kind: 'dropbox',
      glyph: '📦',
      label: 'Dropbox',
      newLabel: 'Another Dropbox folder…',
      chooseExisting: async () => dropboxBackendFromDialog(false),
      chooseDestination: async () => dropboxBackendFromDialog(true),
    },
    {
      kind: 'webdav',
      glyph: '🌐',
      label: 'WebDAV',
      newLabel: 'Another WebDAV location…',
      chooseExisting: async () => webdavBackendFromDialog(false),
      chooseDestination: async () => webdavBackendFromDialog(true),
    },
    {
      // A bundle is a place a project can come FROM, so it belongs in the Open rail —
      // but not a place one can live, so it declares no `chooseDestination` and
      // `providersFor` keeps it off the Store rail. It also cannot be enumerated: there
      // is no index of .crosstab files on a disk, only a file you browse to, which is
      // why it opens directly rather than returning a backend to reconnect.
      kind: 'bundle',
      glyph: '🗄️',
      label: 'Project bundle',
      newLabel: 'Choose a .crosstab file…',
      hint: 'A .crosstab bundle is a complete copy of a project in a single file — '
        + 'someone else’s hand-off, or your own backup. Opening one makes it a project here.',
      enumerable: false,
      openDirect: () => openProjectBundleFile(),
      chooseExisting: null,
      chooseDestination: null,
    },
  ];

  const dropboxBackendFromDialog = async (move) => {
    const cfg = await promptDropbox(loadDbxConfig(), { move });
    if (!cfg) return null;
    saveDbxConfig(cfg);
    return new DropboxBackend(cfg, () => dropboxFor(cfg));
  };

  const webdavBackendFromDialog = async (move) => {
    const chosen = await promptWebDav(await savedWebDav(), { move });
    if (!chosen) return null;
    return new WebDavBackend({ url: chosen.url, username: chosen.username }, async () => chosen.password);
  };

  // Held for the life of the page, so `navigator.locks.query()` can count open sessions.
  // That count is the whole safety argument for deleting a lost file: one holder means
  // this tab is alone, and the browser drops the lock when a tab dies — which is the very
  // event that strands the files.
  holdSessionLock();

  /** The one entry point to the project manager. */
  const openManager = (tab) => openProjectManager({
    scanLost,
    deleteLost,
    tab,
    projects,
    makeBackend,
    providers,
    results,
    exporters: [
      // `reopens` splits the tab's two groups: a bundle can be opened back into
      // CrossTab, the others carry data to another program and cannot.
      { label: 'Project bundle (.crosstab)…', reopens: true, run: () => exportProjectBundleFile() },
      { label: 'Export data…', run: () => exporters.openPicker?.() },
      { label: 'Export output…', run: () => outputExporters.open?.() },
    ].filter((x) => x.run),
  });

  // Help (#182). Registered here because it needs `datasets` and `plugins` for the bug
  // report's diagnostics, and both exist by now. `plugins` is read through a getter
  // rather than captured: the PluginManager is constructed BELOW this point, so passing
  // the value would pass `undefined` and the report would list no plugins.
  /**
   * The how-to library (#192).
   *
   * `catalogue` is the plugin catalogue with ONE synthesised row prepended for the host
   * itself. That row is the only place core is special, and it is special for a boring
   * reason: the host has no manifest file to declare itself in. Everything downstream
   * — ordering, search, resolution, rendering — treats it as one entry among the rest,
   * so a third-party topic and a core topic are indistinguishable to every rule that
   * decides what the reader sees.
   */
  const howtoLibrary = createHowtoLibrary({
    catalogue: () => [CORE_HOWTO, ...(plugins ? plugins.list() : [])],
    readFile: async (pluginId, path) => {
      // The host's own files are same-origin siblings of the app — which is exactly what
      // `resolveAsset` falls back to for a URL-loaded plugin, so this is the same path,
      // not a privileged one.
      if (pluginId === CORE_HOWTO.id) {
        const res = await fetch(new URL(path, document.baseURI), { cache: 'no-cache' });
        if (!res.ok) throw new Error(`${res.status}`);
        return { kind: 'text', value: await res.text() };
      }
      // An ACTIVATED plugin can serve from its own bundle.
      try {
        const hit = await loader.resolveAsset(pluginId, path);
        if (hit) return hit;
      } catch { /* fall through to the sibling fetch */ }
      // A catalogued-but-not-activated plugin still has documentation, which is the
      // point: the guide has to be able to teach you about something BEFORE you enable
      // it. For a URL-loaded plugin its files sit beside its entry.
      const row = (plugins?.list() ?? []).find((e) => e.id === pluginId);
      if (!row?.url) throw new Error('no readable source');
      const res = await fetch(new URL(path, new URL(row.url, document.baseURI)), { cache: 'no-cache' });
      if (!res.ok) throw new Error(`${res.status}`);
      const text = await res.text();
      return { kind: 'text', value: text };
    },
    enable: async (ids) => {
      // `setManyEnabled` speaks in catalogue KEYS; a topic's `needs` speaks in plugin ids.
      const rows = plugins?.list() ?? [];
      const keys = (Array.isArray(ids) ? ids : [ids])
        .map((id) => rows.find((e) => e.id === id)?.key)
        .filter(Boolean);
      if (keys.length) await plugins.setManyEnabled(keys, true);
    },
  });
  services.howto = { open: (topicId) => openHowto({ library: howtoLibrary, topicId }) };
  /** Open the guide at a PLUGIN's page — what the ⓘ beside it does (#192). Resolving the
   * page id lazily matters: `pluginPage` reads the live catalogue, so a plugin installed
   * after boot still has a destination. */
  /** The page a plugin's ⓘ leads to — shared by the picker rows and the analysis dialogs
   * so the two cannot point at different pages for the same plugin. */
  services.howto.pageFor = (pluginId) => howtoLibrary.pluginPage(pluginId);
  services.howto.openPlugin = (pluginId) => openHowto({
    library: howtoLibrary,
    topicId: howtoLibrary.pluginPage(pluginId) ?? undefined,
  });

  /**
   * Everything a plugin PICKER needs that is the same wherever it is shown — defined
   * once, spread at every site (#192).
   *
   * The plugin manager and the launcher have shared a picker component since #177, and
   * that sharing worked: deleting the About dialog fixed both at once. What they did NOT
   * share was their WIRING, so each new ambient dependency had to be remembered twice,
   * and `onHowto` reached the manager and missed the launcher. The number of places to
   * remember is now independent of the number of dependencies.
   *
   * A thunk because it names `plugins`, which is constructed below it.
   */
  const pluginPickerHost = () => ({
    plugins,
    onHowto: (pluginId) => services.howto.openPlugin(pluginId),
  });
  // A changed plugin set invalidates the cached sidecars — a plugin may have gone, or
  // arrived with different docs. It does NOT reset where the reader is: pressing the
  // guide's own "Enable" button fires this, and throwing them off the page they were
  // reading as a reward for following its advice is precisely backwards. A topic that no
  // longer exists is handled where it is opened, which is the honest place for it.
  bus.on(CoreEvents.PLUGINS_CHANGED, () => howtoLibrary.dispose());

  registerHelpMenu({
    menus,
    datasets,
    loader, // the authority on what is actually wired — see collectDiagnostics
    // Narrowed on purpose, and lazily: `plugins` is not constructed yet at this point in
    // boot, and Help needs exactly two things from it — what is wired (diagnostics) and
    // what R packages that implies (the version list, #234).
    plugins: {
      list: () => (plugins ? plugins.list() : []),
      requiredRPackages: () => (plugins ? plugins.requiredRPackages() : []),
    },
    openSyntaxGuide: () => openSyntaxGuide({ library: howtoLibrary }),
    pluginActions,
    openHowto: () => services.howto.open(),
    webr,
    // A thunk because the offline manager is built further down this function; the menu
    // command only ever runs long after boot.
    getOffline: () => engine.offline,
  });

  // The second route out of a full disk (2026-10-21). Set here rather than passed in:
  // `openManager` closes over `projects`, so it does not exist when ProjectSync is
  // constructed. The room is usually in projects you have finished with, and deleting
  // one costs nothing in the project you are working in — which is why this is offered
  // beside compaction rather than instead of it.
  projects.onNeedSpace = () => void openManager('manage');

  // The Settings screen's routed "Plugins you added or created" row. Lazy on purpose:
  // `plugins` is assigned further down in boot, and the arrow is only ever called from an
  // open dialog, long after.
  projects.onOpenPlugins = () => plugins?.openDialog();

  // The Settings screen's Dropbox row. Saving writes through the module's own writer, so
  // the declaration stays a describer; Forget stores an empty config rather than removing
  // the key, which is the same end state by the same path everything else uses.
  // The Settings screen's read-only "This install" section, and the full details behind
  // it. Wired here because the diagnostics read the LOADER (the authority on what is
  // actually wired) and the plugin manager, neither of which project-sync holds.
  projects.onEnvironment = () => environmentRows({
    datasets,
    loader,
    plugins,
    offline,
    // For the Versions row's button (#234) — read only if R is already running.
    webr,
    // The cache STATUS belongs on a screen that answers "what is this app doing here".
    // The control does not: "Make available offline" pre-caches the packages for the
    // plugins currently TICKED in the launcher's picker, so it is meaningless on a screen
    // with no picker — it would have to invent a selection, which makes it a different
    // operation with the same name. So the row hands you to the screen that has both.
    onOpenLauncher: () => void launcher.open({ reopen: true }),
  });
  projects.onShowDetails = () => void showBugReport({ datasets, loader, plugins });

  projects.onOpenDropbox = async () => {
    const res = await promptDropbox(loadDbxConfig(), { settings: true });
    if (!res) return;
    saveDbxConfig(res.forget ? {} : res);
  };

  // The sidebar project manager: the open project and its datasets, plus the other
  // projects. Created here, after the services it drives exist.
  new ProjectSidebar(mounts.sidebar, {
    datasets, projects, bus,
    workspaceStore, itemStore, assetStore, sweepAssets, memoStore, orphanedMemos, selection,
    pluginList: () => (plugins ? plugins.list() : []),
    makeBackend, openBackend,
    openManager: () => openManager('manage'),
  });

  // --- warm the runtimes ------------------------------------------------------
  // WebR warms in the background. DuckDB cold-starts when the launcher loads the
  // chosen data source — we no longer auto-seed a demo here; the launcher (below)
  // gates the session, picking the data source and which plugins are active.
  mounts.status.textContent = 'Starting…';
  webr.preload().catch((err) => console.warn('WebR preload failed', err));

  // The plugin manager owns the catalog + the enabled/disabled set (persisted)
  // and exposes Edit ▸ Plugins…; the launcher drives activation through it.
  plugins = new PluginManager({
    loader,
    projectLog, // activation DECISIONS are ops on the project's log (#157)
    urls: BUILTIN_PLUGINS,
    sitePlugins,
    menus,
    results: results.api,
    actions: pluginActions,
    bus,
    projectReferences: () => projects.referencedPlugins(),
    // Detect/purge a deactivated plugin's saved project data, and keep or drop it
    // from the open project's plugin set on deactivation (#118).
    workspaceStore,
    project: projects,
    // Durable store for added multi-file `.ctplugin` packages — their bundled assets
    // are too big/binary for localStorage (#119).
    packageStore: new PluginPackageStore(),
    pickerHost: pluginPickerHost,
  });
  plugins.activate();

  // Workspace-state read from a plugin's compute frame (#139) — so an exporter (e.g.
  // caqdas's REFI-QDA export) can reach codings the sandbox otherwise walls off. The
  // read is keyed by the caller's OWN owner (#145): it addresses the plugin's own
  // space, which it must declare. This is not a confidentiality barrier (activation
  // is full trust; a blob is no more secret than the dataset) — it's the addressing
  // default; cross-space read would just pass a different owner, and isn't built yet.
  services.workspaceRead = (pluginId, wsId, slotId) => {
    const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
    if (!p) { debug('app', 'workspaceRead: plugin not found:', pluginId); return null; }
    const wsDef = (p.workspaces || []).find((w) => w.id === wsId);
    if (!wsDef) { debug('app', 'workspaceRead: wsDef not found:', wsId); return null; }
    const scope = wsDef.scope || 'dataset';
    const dsId = scope === 'project' ? null : datasets.activeId;
    const result = workspaceStore.get(ownerToken(p), wsId, slotId || '_default', dsId);
    debug('app', `workspaceRead ${wsId} slot=${slotId} scope=${scope} dsId=${dsId} →`, result != null ? 'HAS DATA' : 'null');
    return result;
  };
  services.workspaceWrite = (pluginId, wsId, value, dsId, slotId) => {
    const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
    if (!p) return;
    const wsDef = (p.workspaces || []).find((w) => w.id === wsId);
    if (!wsDef) return;
    const scope = wsDef.scope || 'dataset';
    const effectiveDsId = scope === 'project' ? null : (dsId ?? datasets.activeId);
    debug('app', `workspaceWrite ${wsId} slot=${slotId} scope=${scope} dsId=${effectiveDsId}`);
    workspaceStore.set(ownerToken(p), wsId, slotId || '_default', effectiveDsId, value);
  };

  // Item read/write from a plugin's COMPUTE frame (#152) — the sibling of
  // workspaceRead/Write above, for the same reason: an exporter (caqdas's REFI-QDA
  // export) runs outside the workspace mount, where the per-mount `items` service does
  // not exist, yet it needs the codings. Owner is resolved from the calling plugin
  // exactly as the workspace path does, so a plugin still only ever reaches its own
  // records — the context changes, the authority rule does not.
  services.itemsRead = (pluginId, collection) => {
    const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
    if (!p || !collection) return [];
    return itemStore.list(ownerToken(p), String(collection))
      .map((r) => ({ id: r.id, fields: r.fields, author: r.author ?? null }));
  };
  services.itemsWrite = (pluginId, collection, id, fields) => {
    const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
    if (!p || !collection) return null;
    const itemId = id || newItemId();
    // Scope, exactly as the workspace bridge enforces it. This used to pass none at
    // all, which item-store reads as null-dsId — i.e. visible from EVERY dataset. Right
    // by luck for a project-scoped collection, silently wrong for a dataset-scoped one:
    // an importer's records would have leaked across every dataset in the project.
    // A compute-frame verb has no workspace binding, so "inherit" means the active
    // dataset, which is the one the user is looking at when they run an import.
    const decl = declaredCollections([p], () => ownerToken(p)).find((d) => d.id === String(collection));
    const dsId = decl?.scope === 'project' ? null : datasets.activeId;
    itemStore.put(ownerToken(p), String(collection), itemId, fields ?? {}, { scope: { dsId } });
    return itemId;
  };
  // Cross-plugin READS of a collection its owner declared `read: 'public'` (#196).
  //
  // The one place the policy is decided. Both item surfaces — the workspace mount and the
  // compute frame — call this rather than carrying a copy, because two copies of a
  // permission check is two chances to disagree about who may read a participant's words.
  //
  // Asymmetric on purpose: there is no `itemsWriteTo`. A public collection has exactly one
  // author and any number of readers, which keeps `reads[]` causal edges and
  // `onConcurrentEdit` meaningful — both assume a record has one writer.
  services.itemsReadFrom = (pluginId, owner, collection) => {
    const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
    if (!p || !owner || !collection) return [];
    // The policy is `canPluginRead` in core/collections.js, not a condition written out
    // here: this module cannot be imported outside a browser, so a check inline here is a
    // check no test can run. Undeclared and owner-only give the same answer there.
    const allowed = canPluginRead(
      [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)],
      String(owner), String(collection),
    );
    if (!allowed) return [];
    // Reading your OWN collection goes through `itemsRead`, which needs no declaration
    // and no opt-in. Routed here anyway so a plugin can use one call for both.
    return itemStore.list(String(owner), String(collection))
      // `dsId` is in the shape here and not in `itemsRead`'s, because a foreign reader
      // cannot resolve the TARGET's scope declaration for itself: without it, codings
      // from every dataset arrive in one undifferentiated list and the reader has no way
      // to tell which belong to the dataset it is analysing.
      .map((r) => ({ id: r.id, fields: r.fields, author: r.author ?? null, dsId: r.scope?.dsId ?? null }));
  };
  // What is readable, so a consumer does not have to hard-code an owner token (#196).
  services.itemsPublic = () => publicCollections(
    [...CORE_COLLECTIONS, ...declaredCollections(plugins?.list() ?? [], ownerToken)],
  );
  services.itemsRemove = (pluginId, collection, id) => {
    const p = plugins ? plugins.list().find((x) => x.id === pluginId) : null;
    if (!p || !collection || !id) return;
    itemStore.remove(ownerToken(p), String(collection), String(id));
  };

  // Cross-plugin discovery (#147): plugins call `app.plugins.list()` to see what
  // analyses are available. Returns only activated plugins with their menu items.
  services.plugins = {
    list: () => pluginActions.listRunnable(),
  };
  // Notify all loaded plugin iframes when the set of active plugins changes, so
  // workspace plugins that registered `app.plugins.onChange(cb)` can re-query.
  bus.on(CoreEvents.PLUGINS_CHANGED, () => loader.broadcastPluginsChanged());

  // Plugin workspaces (#93): mount/unmount workspace TABS to match the active
  // plugin set. Rides PLUGINS_CHANGED (same signal as menu wiring) + one initial
  // pass for any workspace plugin already active at boot. Only when the tabbed
  // workspace exists (it won't in a headless/embedded mount).
  let workspaceManager = null;
  if (workspaceTabs) {
    workspaceManager = new WorkspaceManager({
      tabs: workspaceTabs,
      store: workspaceStore,
      items: itemStore,
      epoch: currentEpoch,
      services,
      activeDatasetId: () => datasets.activeId, // coding state is per-dataset (#139)
    });
    const reconcileWorkspaces = () => void workspaceManager.reconcile(plugins.list());
    bus.on(CoreEvents.PLUGINS_CHANGED, reconcileWorkspaces);
    reconcileWorkspaces();
    // A workspace reads the active dataset's columns at mount (e.g. the CAQDAS coding
    // tab's document-column picker), so it must re-mount when the ACTIVE dataset
    // changes — otherwise it's frozen on whatever booted and can't see a
    // newly-imported dataset's columns. Gate on the active id actually changing so
    // renames / row edits (which also emit DATASETS_CHANGED / DATA_CHANGED) don't churn
    // it. The codebook + segments persist in the workspace store, so a re-mount is
    // lossless.
    let lastActiveId = datasets.activeId;
    bus.on(DATASETS_CHANGED, () => {
      if (datasets.activeId === lastActiveId) return;
      debug('app', 'dataset switched:', lastActiveId, '→', datasets.activeId);
      lastActiveId = datasets.activeId;
      // Try the lifecycle hook first — if all mounted workspaces handle
      // onDatasetChanged, they re-render in place (faster, preserves DOM state).
      // Fall back to full remount if any workspace lacks the hook.
      void workspaceManager.notifyDatasetChanged(plugins.list()).then((handled) => {
        debug('app', 'notifyDatasetChanged resolved — handled:', handled, handled ? '' : '→ remounting');
        if (!handled) void workspaceManager.remountActive(plugins.list());
      });
    });
    bus.on('workspace:refresh', () => {
      void workspaceManager.notifyWorkspaceRefresh().then((handled) => {
        if (!handled) void workspaceManager.remountActive(plugins.list());
      });
    });
    // A workspace may depend on the CONTENT of the data, not just on which dataset is
    // active — a CAQDAS coding quotes a cell, so editing that cell changes where every
    // coding in it lands (#166). The switch gate above deliberately ignores row edits,
    // which was right when nothing read the text; it left the coding tab showing the old
    // transcript until the user restarted the plugin (found in real use). Debounced,
    // because a replay or a bulk transform emits a burst of these and one refresh at the
    // end is what a workspace actually needs.
    let dataRefreshTimer = null;
    bus.on(CoreEvents.DATA_CHANGED, () => {
      clearTimeout(dataRefreshTimer);
      dataRefreshTimer = setTimeout(() => {
        void workspaceManager.notifyWorkspaceRefresh().then((handled) => {
          if (!handled) void workspaceManager.remountActive(plugins.list());
        });
      }, 150);
    });
  }
  // In-app plugin creator (Edit ▸ Create plugin…, and the manager's "Create new…"):
  // authors a plugin from a template and loads it through the same sandbox.
  const pluginCreator = new PluginCreator({ manager: plugins });
  plugins.attachCreator(pluginCreator);
  menus.register({
    id: 'core:create-plugin',
    path: ['Edit'],
    label: 'Create plugin…',
    order: 41,
    command: () => pluginCreator.open(null),
  });
  // Small-screen mode (owner, 2026-10-07): the user owns the layout. Same checkbox idiom as
  // the debug toggle below — the glyph is the CURRENT state, clicking flips it — and the same
  // re-register trick, because a label is not reactive.
  const registerScreenToggle = () => {
    menus.register({
      id: 'core:screen-mode',
      path: ['Edit'],
      label: (currentScreenMode() === 'small' ? '☑' : '☐') + ' Small screen mode',
      order: 45,
      command: () => toggleScreenMode(),
    });
  };
  registerScreenToggle();
  // One subscription for every consequence of a mode change, so no caller has to remember
  // them: the ☑/☐ label is not reactive, the menubar is a different shape in each mode, and
  // the surfaces that measure themselves have to re-measure.
  onScreenModeChange(() => {
    registerScreenToggle();
    menus.render();
    bus.emit(CoreEvents.SCREEN_MODE_CHANGED);
  });
  // Say so when the VIEWPORT turned it on, because a first-time visitor does not know the
  // mode exists, that it was chosen for them, or where to undo it.
  if (screen.auto) {
    showAutoNote(document.querySelector('header'));
  }

  const registerDebugToggle = () => {
    menus.register({
      id: 'core:debug-toggle',
      path: ['Edit', 'Debugging'],
      // Checkbox idiom: the glyph reflects the CURRENT state (☑ on / ☐ off) and
      // clicking toggles it — so it's unambiguously a stateful toggle, not an action.
      label: (isDebug() ? '☑' : '☐') + ' Debug logging',
      order: 10,
      command: () => { setDebug(!isDebug()); registerDebugToggle(); },
    });
  };
  registerDebugToggle();
  menus.register({
    id: 'core:debug-save',
    path: ['Edit', 'Debugging'],
    label: 'Save debug log…',
    order: 20,
    command: () => saveLog(),
  });
  menus.register({
    id: 'core:debug-storage-probe',
    path: ['Edit', 'Debugging'],
    label: 'Storage diagnostics…',
    order: 30,
    // Answers whether an `opfs://` database actually lands on disk, which decides the
    // shape of the spill fix. Deliberate rather than automatic: it stands up a second
    // duckdb instance for the duration. Writes only its own crosstab-probe-* files.
    command: async () => {
      const { probeStorage } = await import('./storage-probe.js');
      if (!isDebug()) {
        results.api.appendText('Turn on Edit ▸ Debugging ▸ Debug logging first — the probe reports through the log.');
        return;
      }
      results.api.appendText('Running storage diagnostics… this takes a few seconds and builds a second DuckDB.');
      try {
        const report = await probeStorage();
        results.api.appendText(`Storage diagnostics: ${report.verdict ?? 'see the debug log'}. Save the debug log to send the detail.`);
      } catch (err) {
        results.api.appendError(`Storage diagnostics failed: ${err.message}`);
      }
    },
  });

  // `dataStore` kept as an alias to the manager (it delegates to the active
  // dataset) so console pokes / older references keep working. Exposed before the
  // launcher so the launcher (and dev tooling) can use the engine.
  const engine = { bus, datasets, itemStore, memoStore, assetRefSources, sweepAssets, dataStore: datasets, duckdb, webr, results, menus, importers, exporters, projects, assetStore, loader, plugins, pluginCreator, services, workspaceStore, workspaceManager, codecs, analysisLog, pluginActions, undoCoordinator, projectLog };
  /**
   * Console debugging: dump the FULL one true log — every op across all tiers
   * (collection, data, analysis), including the `retract`/`reorder` tombstones and
   * undone ops that the folded History view hides. `crosstab.dumpLog()` for
   * everything; `crosstab.dumpLog('ds:5')` (or any substring) to filter by target —
   * built for tracing merge issues (#148 Layer 5). Returns the rows too, so it's
   * useful even when console.table is truncated.
   */
  engine.dumpLog = (targetFilter) => {
    const rows = projectLog.dump().filter((r) => !targetFilter || r.target.includes(targetFilter));
    try { console.table(rows); } catch { /* console.table unavailable */ }
    const active = rows.filter((r) => r.state === 'active').length;
    console.log(`[crosstab] ${rows.length} ops — ${active} active, ${rows.length - active} undone${targetFilter ? ` (filter: ${targetFilter})` : ''}`);
    return rows;
  };
  // eslint-disable-next-line no-undef
  globalThis.crosstab = engine;

  // --- launcher: the front door (data source + active plugins) ----------------
  // A `?launch=<preset>` URL flag bypasses the screen (presets: start-blank,
  // demo-quant, demo-qual) — handy for a fast dev loop and power users.
  // "Make available offline" (installed-PWA offline caching) — drives the service
  // worker to cache the app shell + runtimes; surfaced in the launcher About panel.
  const offline = new OfflineManager({ webr, duckdb, plugins });
  engine.offline = offline;
  // If this deployment mirrors the runtimes on its own host (#185 `runtimeHosts`), tell the
  // service worker, or it would cache the CDN's payloads and not the ones actually being
  // served. The page owns this list — the worker cannot read `deploy.json` — so it STATES it
  // every boot, empty included: announcing nothing is what makes a mirror that has since been
  // removed stop being cached. The worker persists it, which covers the cold offline start
  // where no page has run yet; the re-announce on `controllerchange` covers the first-ever
  // load, where the worker was still registering when boot began.
  offline.setRuntimeHosts(deploy.runtimeHosts);
  navigator.serviceWorker?.addEventListener?.('controllerchange', () =>
    offline.setRuntimeHosts(deploy.runtimeHosts));
  // Connectivity indicator in the status bar — most useful on a field device, where
  // it tells the user why an online importer is quiet and confirms "you're cached."
  if (mounts.status) wireConnectivityIndicator(mounts.status, offline);
  if (mounts.status) wireWeightIndicator(mounts.status, datasets, bus);
  // Deployment problems are read from deployConfig() by whoever needs them — not passed
  // around, because two copies of one list is how they got reported twice (#185).
  const launcher = new Launcher({
    plugins, datasets, bus, projects, offline, workspaceStore, itemStore, assetStore, makeBackend, openBackend,
    // The SAME closure the File menu uses, so "Manage projects…" on the launcher is that
    // dialog rather than a launcher-shaped copy of it (#167). Defined above, well before
    // this line, so there is nothing to defer.
    openManager,
    // The same bundle the plugin manager gets. Not a second copy of its contents — that
    // is what drifted.
    pickerHost: pluginPickerHost,
  });
  engine.launcher = launcher;
  const launchFlag = new URLSearchParams(location.search).get('launch');
  let bypassed = false;

  // An invite link (#156) short-circuits the launcher entirely: the recipient has no
  // data and no choices to make, so showing them a "pick a data source" screen would be
  // asking a question with one answer. Join the room and let the project arrive.
  const invite = parseInviteLink(location.href);
  if (invite) {
    try {
      await projects.joinByInvite(invite);
      // Clear the credential out of the address bar once used. It stays in history, so
      // this is tidiness rather than security — but a shared screen showing the key in
      // the URL for the rest of the session is a needless leak.
      history.replaceState(null, '', location.href.split('#')[0]);
      bypassed = true;
      results.appendText(
        '**Joining a shared project…**\n\nWaiting for the person who sent the link. '
        + 'Everything — the data, and any media or map layers — arrives from them, so '
        + 'they need to be online with the project open and co-authoring turned on.',
      );
      // The live UI is wired further down, so the actual join happens there. Flagging
      // it rather than reaching forward keeps one owner for presence/session lifecycle.
      engine.pendingInviteJoin = true;
    } catch (err) {
      results.appendError(`That invite link didn't work: ${err.message}`);
    }
  }

  if (!bypassed && launchFlag === 'open-folder') {
    // The double-click shortcuts we drop into a folder project (#143) deep-link
    // here: show a focused "Open shared folder" landing instead of the full picker.
    try { await launcher.openFolderLanding(); bypassed = true; } catch (err) { console.warn('Open-folder landing failed', err); }
  } else if (!bypassed && launchFlag) {
    try {
      // `?launch=` accepts a preset (start-blank/demo-quant/demo-qual) or, failing
      // that, a saved project name — opening it (data + its plugins) headless.
      bypassed = await launcher.applyPreset(launchFlag);
      if (!bypassed) bypassed = await launcher.openProjectByName(launchFlag);
    } catch (err) {
      console.warn('Launch preset failed', err);
    }
  }
  // Hand the worker the list of same-origin files this launch actually needed, so it can
  // cache the ones it never saw — on a first visit the document and app.js's own imports
  // are fetched before any worker controls the page, which is exactly the slice a boot
  // cannot do without. See OfflineManager.announceShell.
  //
  // Scheduled HERE, before the launcher gate, and not after it: `launcher.open()` resolves
  // when the user picks a source and clicks Start, so anything below it waits on a human.
  // The boot graph is fully loaded the moment the launcher paints, so this is the earliest
  // point the list is complete — and it means a launch where someone opens the app, looks
  // at it and closes it still teaches the worker what a boot needs.
  //
  // Deferred twice over all the same, because the top-up costs requests and a launch is the
  // worst moment to spend them: once past `load`, then again to an idle callback. If the
  // browser never goes idle, it simply does not run this time.
  const scheduleShellAnnounce = () => {
    const go = () => offline.announceShell();
    if (typeof requestIdleCallback === 'function') requestIdleCallback(go, { timeout: 10000 });
    else setTimeout(go, 3000);
  };
  if (document.readyState === 'complete') scheduleShellAnnounce();
  else window.addEventListener('load', scheduleShellAnnounce, { once: true });

  if (!bypassed) await launcher.open();

  // Click the "CrossTab" brand to reopen the launcher (also the plugin picker).
  const brand = document.querySelector('header .brand');
  if (brand) {
    // A real <button> in the markup (cursor, focus ring and Enter/Space come free) —
    // it used to be a <span>, which meant the launcher could not be reopened by
    // keyboard at all, and this handler is still its only entry point.
    brand.title = 'Open the launcher / plugin picker';
    brand.addEventListener('click', () => void launcher.open({ reopen: true }));
  }

  // Your identity self-chip in the top bar (#148) — shows your initials, click to edit.
  installIdentityChip(document.querySelector('header'));

  // Live presence (#148 step 5): a "Go live" toggle (only for shareable/folder projects)
  // + peer chips showing who else is in the room. Explicit opt-in — joining the public
  // broker is a deliberate act. Presence carries only the identity beacon, never data.
  const headerEl = document.querySelector('header');
  if (headerEl) {
    const peersEl = document.createElement('div');
    peersEl.className = 'ct-peers';
    const goLiveBtn = document.createElement('button');
    goLiveBtn.type = 'button';
    goLiveBtn.className = 'ct-golive';
    goLiveBtn.hidden = true;
    // "Co-author with X" offer (#148 step 6): appears when a peer is present but we're
    // not yet live-syncing data. One click elevates presence → live co-authoring.
    const offerBtn = document.createElement('button');
    offerBtn.type = 'button';
    offerBtn.className = 'ct-golive ct-coauthor';
    offerBtn.hidden = true;
    headerEl.append(peersEl, offerBtn, goLiveBtn);

    let roster = []; // last presence roster (others)
    const render = () => {
      // peer chips
      peersEl.replaceChildren();
      for (const p of roster) {
        const chip = document.createElement('span');
        chip.className = 'ct-peerchip';
        chip.textContent = p.initials || '·';
        chip.style.background = p.color || '#687381';
        chip.title = p.name || p.initials || 'Someone editing';
        peersEl.append(chip);
      }
      // Go-live toggle (presence)
      goLiveBtn.hidden = !projects.collabReady && !presence.live;
      goLiveBtn.textContent = presence.live ? '● Live' : 'Go live';
      goLiveBtn.classList.toggle('is-live', presence.live);
      goLiveBtn.title = presence.live
        ? 'You’re sharing presence in this project’s room — click to stop'
        : 'Show who else is editing (joins this project’s live room)';
      // Co-author offer / status
      const co = projects.coauthoring;
      const canOffer = roster.length > 0 && presence.live && !co;
      offerBtn.hidden = !canOffer && !co;
      if (co) {
        // Co-authoring is opt-in per peer, not a request/approve handshake: clicking
        // starts OUR side. Show "waiting" until a peer actually joins the doc, so it
        // doesn't imply the other person is synced before they've clicked.
        const joined = projects.coauthorPeerCount > 0;
        offerBtn.textContent = joined ? '● Co-authoring' : 'Waiting for collaborator…';
        offerBtn.classList.toggle('is-live', joined);
        offerBtn.title = joined
          ? 'Live co-authoring — edits sync in real time. Click to stop.'
          : 'You’re ready to co-author; waiting for someone else to start too. Click to stop.';
      } else if (canOffer) {
        const who = roster.map((p) => p.name || p.initials).filter(Boolean).join(', ') || 'collaborator';
        offerBtn.textContent = `Co-author with ${who}`;
        offerBtn.classList.remove('is-live');
        offerBtn.title = 'Start live co-authoring — your edits and theirs sync in real time.';
      }
      debug('live', 'render', { roster: roster.length, live: presence.live, co: projects.coauthoring, offerHidden: offerBtn.hidden });
    };
    // Defensive: never show yourself as a peer (drop any roster entry with your own
    // authorId — a self-echo from the relay). Real peers have distinct authorIds.
    const presence = new LivePresence({ onRoster: (r) => { const me = getIdentity().authorId; roster = (r || []).filter((p) => p.authorId !== me); render(); } });
    engine.presence = presence;

    // Join the current project's room, broadcasting this user's identity beacon.
    const startLive = async () => {
      // The one thing Work offline (#239) cannot refuse in the service worker: a
      // WebSocket does not pass through a fetch handler, and neither does WebRTC. So
      // the rendezvous is stopped here, where it is started. Thrown rather than
      // returned false, because false already means "not saved yet" and saying that
      // to someone who turned the network off would send them to fix the wrong thing.
      if (isWorkOffline()) {
        throw new Error('Work offline is on. Turn it off in Edit ▸ Settings to collaborate.');
      }
      const room = await projects.activeRoom();
      debug('live', 'startLive', { hasRoom: !!room, collabReady: projects.collabReady });
      if (!room) return false; // not saved yet → no room
      const id = getIdentity();
      await presence.start({
        roomId: room.roomId,
        secret: room.secret,
        self: { authorId: id.authorId, initials: id.initials, name: id.name, color: id.color, since: Date.now() },
      });
      return true;
    };
    // Fully leave: stop data co-authoring first, then presence.
    const stopLive = async () => { projects.stopCoauthoring(); await presence.stop(); };

    // Auto-join when the user opted in ("auto-check for live collaborators"), the project
    // is shareable, and we're online. The setting IS the air-gap/privacy control; being
    // offline just skips it silently (the broker is unreachable anyway).
    let autoStarting = false;
    const maybeAutoLive = async () => {
      if (!getIdentity().autoLive || presence.live || autoStarting || !projects.collabReady || offlineNow()) return;
      autoStarting = true;
      try { await startLive(); } catch { /* offline / broker unreachable — stay silent */ } finally { autoStarting = false; render(); }
    };

    goLiveBtn.addEventListener('click', async () => {
      debug('live', 'goLive CLICK', { live: presence.live });
      goLiveBtn.disabled = true;
      try {
        if (presence.live) await stopLive();
        else if (!(await startLive())) engine.results?.appendError?.('This project isn’t shareable yet — save it first.');
      } catch (err) {
        engine.results?.appendError?.(`Live presence failed: ${err.message}`);
      } finally {
        goLiveBtn.disabled = false;
        render();
      }
    });

    offerBtn.addEventListener('click', async () => {
      debug('live', 'offer CLICK', { co: projects.coauthoring, live: presence.live, hasSession: !!presence.session, roster: roster.length });
      offerBtn.disabled = true;
      try {
        if (projects.coauthoring) projects.stopCoauthoring();
        else if (presence.session) await projects.startCoauthoring(presence.session);
      } catch (err) {
        engine.results?.appendError?.(`Live co-authoring failed: ${err.message}`);
      } finally {
        offerBtn.disabled = false;
        render();
      }
    });

    // PROJECT_CHANGED fires on EVERY project emit (save status, co-author start/stop),
    // not just a real switch — so only tear down presence when the project actually
    // CHANGED (compare projectKey). Otherwise startCoauthoring's own emit would trip
    // the handler and immediately stop itself (the "co-author button bounces" storm).
    let lastProjectKey = projects.projectKey;
    bus.on(PROJECT_CHANGED, async () => {
      const key = projects.projectKey;
      if (key !== lastProjectKey) {
        lastProjectKey = key;
        if (presence.live) await stopLive(); // left/switched project → leave its room
        roster = [];
        render();
        void maybeAutoLive(); // auto-join the newly-opened project if opted in
      } else {
        // A refusal can arrive from a peer as easily as from this window, and it has to
        // bite in both cases — a "stop sharing" that left the current session running
        // would be the same empty gesture stopCoauthoring() already was.
        if (presence.live && projects.sharingDisabled) await stopLive();
        render(); // same project, just a status/co-author re-emit → refresh UI only
      }
    });
    // Toggling "auto-check" on goes live for the current project right away.
    onIdentityChange(() => { render(); void maybeAutoLive(); });
    render();
    void maybeAutoLive(); // the project open at boot

    // An invite joiner (#156) goes live unconditionally — the auto-live SETTING is about
    // volunteering your presence in your own projects, and someone who just followed an
    // invite has already opted in by clicking it. They also elevate straight to
    // co-authoring: with nothing local, presence alone would leave them watching an
    // empty project while the data sat one step away.
    if (engine.pendingInviteJoin) {
      engine.pendingInviteJoin = false;
      void (async () => {
        try {
          if (!(await startLive())) {
            engine.results?.appendError?.('Could not open the invite room.');
            return;
          }
          if (presence.session) await projects.startCoauthoring(presence.session);
          render();
        } catch (err) {
          engine.results?.appendError?.(`Could not join the shared project: ${err.message}`);
        }
      })();
    }
  }

  // Boot done: from the next change on, an unsaved session auto-starts an
  // autosaving "Untitled project" (so the launcher's data load doesn't spawn one).
  projects.arm();

  // If a prior "Make available offline" reloaded once to gain service-worker
  // control, finish caching the app + runtimes now (no-op otherwise).
  void offline.resumeIfPending((t) => console.info('[offline]', t));

  // Running as an installed (Home Screen) app? Tell the worker, so it serves the
  // shell cache-first — a field iPad on a dead connection still launches instantly.
  const standalone =
    window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  if (standalone) {
    offline.setStandalone(true);
    // Re-announce if SW control arrives slightly after boot.
    navigator.serviceWorker?.addEventListener?.('controllerchange', () => offline.setStandalone(true));
  }

  // Opportunistic update check when online: refresh the SW registration so a newer
  // version is fetched. Combined with the standalone stale-while-revalidate serving,
  // the app self-updates on the next launch (the SW skipWaiting()s + claims).
  //
  // Not on a pinned snapshot (#233) — the whole point of a dated build is that it does
  // not move under a class mid-term. sw.js's page-side registration refuses the reload
  // and the polling for the same reason; this is the third place that would otherwise
  // reach for a newer worker.
  if (!offlineNow() && !pinnedLabel()) {
    navigator.serviceWorker?.getRegistration?.().then((reg) => reg?.update?.()).catch(() => {});
  }

  return engine;
}

/**
 * Keep a small status line in sync with WebR readiness and job activity, so the
 * user has feedback during the (potentially slow) first R load.
 *
 * @param {EventBus} bus
 * @param {HTMLElement} el
 * @param {WebRManager} webr
 */
function wireStatusLine(bus, el, webr) {
  const set = (text) => {
    el.textContent = text;
  };
  set('R runtime: not yet loaded');
  bus.on(CoreEvents.WEBR_READY, () => set('R runtime: ready'));
  bus.on(CoreEvents.WEBR_JOB, ({ status, kind }) => {
    if (status === 'started') set(`R runtime: running ${kind}…`);
    else if (status === 'finished') set('R runtime: ready');
    else if (status === 'failed') set(`R runtime: ${kind} failed`);
  });
  if (webr.isReady) set('R runtime: ready');
}

/**
 * A small status-bar connectivity indicator. Quiet when online and not cached;
 * confirms "offline-ready" when online + cached; and clearly flags offline use —
 * calmly if cached ("working offline"), as a warning if not. Most valuable on a
 * sketchy-connectivity field device.
 *
 * @param {HTMLElement} statusEl - The status line (we append a sibling span).
 * @param {import('./offline.js').OfflineManager} offline
 */
/**
 * Say so, permanently, when a weight is on.
 *
 * SPSS puts "Weight On" in its status bar and that is not decoration: a setting that
 * silently changes the N and the degrees of freedom of every analysis you run is the
 * one piece of state that must never be invisible. The pre-filled picker shows it at
 * the moment of use; this is for the rest of the time, so nobody reads a weighted table
 * as an unweighted one.
 *
 * @param {HTMLElement} statusEl - The status line (we append a sibling span).
 * @param {object} datasets - the dataset manager
 * @param {object} bus
 */
function wireWeightIndicator(statusEl, datasets, bus) {
  const el = document.createElement('span');
  el.id = 'weight-status';
  el.className = 'lib-status';
  (statusEl.parentElement || statusEl).append(el);
  const paint = () => {
    const w = datasets.active?.weightVar ?? null;
    el.hidden = !w;
    el.textContent = w ? `⚖ Weighted by ${w}` : '';
    el.title = w
      ? `Every analysis that takes a weight opens with ${w} selected. Transform ▸ Weight cases… to change it.`
      : '';
  };
  // DATA_CHANGED covers all of it: setting the weight is an op, switching datasets
  // re-renders, and dropping the column the weight names un-sets it in the fold.
  bus.on(CoreEvents.DATA_CHANGED, paint);
  paint();
}

function wireConnectivityIndicator(statusEl, offline) {
  const el = document.createElement('span');
  el.id = 'net-status';
  el.className = 'lib-status';
  (statusEl.parentElement || statusEl).append(el);
  const paint = async () => {
    let enabled = false;
    let runtimeCached = false;
    try {
      const st = await offline.status();
      enabled = st.enabled;
      runtimeCached = st.runtimeCached;
    } catch {
      /* ignore */
    }
    // The app shell is cached automatically (#92), and the R engine + packages cache
    // as they're used — so "offline-capable" means the engine is cached (whether via
    // the opt-in pre-cache or just from normal use). Offline without it = the app
    // still runs, but R analyses needing uncached packages won't.
    const offlineCapable = enabled || runtimeCached;
    if (!offlineNow()) {
      el.hidden = !offlineCapable;
      el.textContent = offlineCapable ? '✓ Offline-ready' : '';
      el.style.color = '#646e77';
    } else {
      el.hidden = false;
      el.textContent = offlineCapable ? '✈ Working offline' : '✈ Offline — app only (R engine not cached yet)';
      el.style.color = offlineCapable ? '#646e77' : '#b26a00';
    }
  };
  window.addEventListener('online', paint);
  window.addEventListener('offline', paint);
  void paint();
}

/**
 * Drive the non-blocking "working" indicator from WebR job activity — the slow
 * path (package installs, file reads, analyses). It deliberately does NOT track
 * plugin RPCs or dialogs: while a plugin is awaiting `app.ui` input (e.g. the
 * variable picker) the engine is idle, waiting on the user, not busy.
 *
 * @param {EventBus} bus
 * @param {HTMLElement} el - The `.busy` overlay (contains a `.busy__text`).
 */
function wireBusyIndicator(bus, el) {
  const text = el.querySelector('.busy__text');
  // WebR runs jobs serially, so consecutive jobs (e.g. an import's install →
  // mount → read sequence) would flicker the badge off/on between them. Track a
  // count and hide on a short delay so it stays up across a burst.
  let active = 0;
  let importing = false;
  let hideTimer = null;
  const labels = {
    installPackages: 'Installing R packages (first run only)…',
    mountFile: 'Loading file…',
    readFile: 'Transferring data…',
    writeFile: 'Transferring data…',
    run: 'Running…',
  };
  const show = (msg) => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (text) text.textContent = msg;
    el.hidden = false;
  };
  const scheduleHide = () => {
    if (hideTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (active === 0 && !importing) el.hidden = true;
    }, 250);
  };
  bus.on(CoreEvents.WEBR_JOB, ({ status, kind }) => {
    if (status === 'started') {
      active += 1;
      show(labels[kind] ?? 'Working…');
    } else {
      active = Math.max(0, active - 1);
      if (active === 0) scheduleHide();
    }
  });
  // Imports run on our own ReadStat worker (not WebR), so drive the badge directly
  // and surface a live "rows read" count — the import is the slowest thing the user
  // waits on, and we own the parser so the number is free.
  bus.on('import:started', () => {
    importing = true;
    show('Reading file…');
  });
  bus.on('import:progress', ({ done, total }) => {
    if (!importing) return;
    const d = (done ?? 0).toLocaleString();
    show(total >= 0 ? `Reading data… ${d} / ${total.toLocaleString()} rows` : `Reading data… ${d} rows`);
  });
  bus.on('import:ended', () => {
    importing = false;
    if (active === 0) scheduleHide();
  });
}

/**
 * Wire the tabbed workspace (Data / Variables / History / Output). Switching to a
 * tab renders that view; the data/variable/history views also refresh on dataset
 * change while visible. Analyses jump focus to Output; a finished import jumps to
 * Data so you see what came in.
 *
 * @param {EventBus} bus
 * @param {Object} mounts - Must include `tabs`, `viewData`, `viewVars`, `results`;
 *   `viewHistory` is optional.
 * @param {{dataView: DataView, variableView: VariableView, historyView: ?HistoryView, results: HTMLElement}} views
 */
/**
 * Move the sidebar between its two homes as the layout mode changes (#small-screen).
 *
 * **Full:** the sidebar sits beside the workspace, 240px of it, as it always has.
 * **Small:** 240px of a 414px screen is most of the screen, so it becomes a **Project tab**
 * in the strip that already exists. The owner's call, and the reason is that it needs no new
 * concepts: no drawer, no scrim, no focus trap, and it is keyboard-reachable for free because
 * the tab strip already is.
 *
 * The sidebar ELEMENT is the same one in both arrangements — it is only re-parented, so
 * `ProjectSidebar` keeps its host, its listeners and its rendered content, and nothing has to
 * know the layout changed. It travels inside a wrapper rather than being the tab's pane
 * directly, because `removeTab` destroys the pane it is given and this one has to survive
 * going back to the full layout.
 *
 * @param {'small'|'full'} mode
 * @param {{sidebar: HTMLElement, main: HTMLElement, tabs: {addTab: Function, removeTab: Function, show: Function, activeView: Function}}} deps
 */
function arrangeShell(mode, { sidebar, main, tabs }) {
  if (!sidebar || !main || !tabs) return;
  const inTab = sidebar.parentElement?.classList?.contains('shell__projectpane');
  if (mode === 'small' && !inTab) {
    const pane = document.createElement('div');
    pane.className = 'shell__projectpane';
    pane.append(sidebar);
    tabs.addTab({ view: 'project', title: 'Project', pane, atStart: true });
    return;
  }
  if (mode === 'full' && inTab) {
    // Rescue the sidebar before removeTab deletes the pane around it, and put it back where
    // the full layout expects it: first child of <main>, ahead of the workspace.
    main.insertBefore(sidebar, main.firstChild);
    tabs.removeTab('project');
  }
}

function wireWorkspaceTabs(bus, mounts, { dataView, variableView, results, rConsole, resultsPane }) {
  // Built-in panes by view name; workspace plugins add/remove entries at runtime.
  const panels = new Map([
    ['data', mounts.viewData],
    ['vars', mounts.viewVars],
    ['output', results],
    ['console', mounts.viewConsole],
  ]);
  // Per-view "on show" hook (built-ins refresh their content; workspaces register
  // their own when they add a tab).
  const onShow = {
    data: () => dataView.refresh(),
    vars: () => variableView.render(),
    console: () => rConsole?.onShow(),
  };
  const clearBtn = document.getElementById('clear-output');
  let current = 'output';

  // The clear button is contextual: hidden in Data/Variables (nothing to clear),
  // "Clear output" in Output, "Clear console" in R Console.
  //
  // This button's tooltip used to read "reset the R session", which it does not do and
  // never did: `reset()` runs `rm(list = ls())` against the CONSOLE's own environment
  // (#160) and wipes the transcript. Attached packages, the search path and globalenv
  // all survive — reported by the owner, who cleared the console and watched stargazer
  // stay in the Libraries row. The genuine session reset is Restart R, in the console
  // beside the libraries it is the only way to clear.
  const CLEAR = {
    // Emit 'output:cleared' so the project persists the now-empty output (a user
    // clear is real work — without this, reopening the project brings the old output
    // back). Distinct from the clear() that runs inside restoreModel on project LOAD,
    // which must NOT trigger a save mid-load.
    output: { label: 'Clear output', title: 'Clear all output', run: () => { resultsPane?.clear(); bus.emit('output:cleared'); } },
    console: {
      label: 'Clear console',
      title: 'Clear the transcript and the variables you defined here. Loaded libraries stay — use Restart R for those.',
      run: () => rConsole?.reset(),
    },
  };
  const syncClearBtn = (name) => {
    if (!clearBtn) return;
    const cfg = CLEAR[name];
    clearBtn.hidden = !cfg;
    if (cfg) {
      clearBtn.textContent = cfg.label;
      clearBtn.title = cfg.title;
    }
  };
  if (clearBtn) clearBtn.addEventListener('click', () => CLEAR[current]?.run());

  const show = (name) => {
    if (!panels.has(name)) return;
    current = name;
    for (const b of mounts.tabs.querySelectorAll('.tab')) {
      const selected = b.dataset.view === name;
      b.setAttribute('aria-selected', String(selected));
      // Bring it into view when the strip is scrolled. Opening a workspace appends a
      // tab at the END, so on a narrow screen the tab you just activated is exactly the
      // one off the right edge — selected, underlined, and half visible.
      // `inline: 'nearest'` scrolls the strip only when it has to, so switching between
      // two already-visible tabs does not jump the row around.
      if (selected) b.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    }
    for (const [key, panel] of panels) if (panel) panel.hidden = key !== name;
    syncClearBtn(name);
    onShow[name]?.();
  };

  syncClearBtn(current); // initial state (Output is the default view)
  // Event delegation so tabs added at runtime (plugin workspaces) work too.
  mounts.tabs.addEventListener('click', (e) => {
    const b = e.target.closest?.('.tab');
    if (b && b.dataset.view) show(b.dataset.view);
  });
  bus.on(CoreEvents.DATA_CHANGED, () => {
    if (current === 'data') dataView.refresh();
    else if (current === 'vars') variableView.render();
    else if (current === 'console') rConsole?.refresh();
  });
  // Focus the relevant view for the action in progress.
  bus.on('analysis:started', () => show('output'));
  bus.on('import:finished', () => show('data'));
  // An error (incl. ones outside an analysis) should pull the user to Output, and
  // scroll to it so the message isn't missed below the fold.
  bus.on('output:error', () => { show('output'); resultsPane?.scrollToLatest(); });
  // Output appended outside the menu-analysis path (e.g. a workspace plugin's
  // own buttons) should also surface Output — otherwise the action looks dead —
  // and snap to the start of the new output (not on 'analysis:started', which
  // fires before anything is appended).
  bus.on('output:written', () => { show('output'); resultsPane?.scrollToLatest(); });

  // Registry surface for plugin workspaces (#93): add/remove a runtime tab.
  const workspaceSection = results.parentElement; // the .workspace <section>
  return {
    show,
    /** The currently-shown view key — so a workspace re-mount can restore it instead
     * of stranding the user on Output. */
    activeView: () => current,
    /** Add a runtime tab. `view` = unique data-view key; `pane` = the view element
     * (the workspace manager mounts the plugin iframe into it). */
    addTab({ view, title, pane, onShow: hook, atStart = false }) {
      if (panels.has(view)) return;
      pane.classList.add('view');
      pane.hidden = true;
      workspaceSection.append(pane);
      panels.set(view, pane);
      if (hook) onShow[view] = hook;
      const btn = document.createElement('button');
      btn.className = 'tab';
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.dataset.view = view;
      btn.textContent = title;
      // `atStart` keeps a tab where its full-layout counterpart sits: the Project tab is the
      // sidebar, which lives at the LEFT edge in the full arrangement, so putting it last
      // here would move the furniture rather than reposition it.
      mounts.tabs.insertBefore(btn, atStart ? mounts.tabs.firstChild : (clearBtn || null));
    },
    removeTab(view) {
      mounts.tabs.querySelector(`.tab[data-view="${CSS.escape(view)}"]`)?.remove();
      const pane = panels.get(view);
      panels.delete(view);
      delete onShow[view];
      pane?.remove();
      if (current === view) show('output');
    },
  };
}

/**
 * The left sidebar: the **project navigator**. Shows the project name and the
 * datasets in the current project — click to switch active, ✕ to remove,
 * double-click a name to rename, and ＋ to add a dataset. (Variable selection
 * lives in the grid column headers now, not here.)
 */
/** Human byte size for the inventory line — one decimal, no dependency. */
function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = b / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

class ProjectSidebar {
  /** @type {{count:number,bytes:number}|null} */
  #assets = null;
  /** asset id → byte size, so a reclaim can report how much it frees. @type {Map<string,number>} */
  #assetBytes = new Map();
  #token = 0;

  /**
   * @param {HTMLElement} host
   * @param {Object} deps
   * @param {import('./dataset-manager.js').DatasetManager} deps.datasets
   * @param {import('./project-sync.js').ProjectSync} deps.projects
   * @param {EventBus} deps.bus
   */
  constructor(host, { datasets, projects, bus, workspaceStore, itemStore, assetStore, sweepAssets, memoStore, orphanedMemos, selection, pluginList, makeBackend, openBackend, openManager }) {
    this.host = host;
    this.datasets = datasets;
    this.projects = projects;
    this.wsStore = workspaceStore ?? null;
    this.itemStore = itemStore ?? null;
    this.assetStore = assetStore ?? null;
    this.sweepAssets = sweepAssets ?? null;
    this.memoStore = memoStore ?? null;
    this.orphanedMemos = orphanedMemos ?? null;
    this.selection = selection ?? null;
    /** Asset tally for the inventory line, refreshed each render (async, so it is read
     * from a field rather than awaited mid-DOM-build). @type {{count:number,bytes:number}|null} */
    this.#assets = null;
    this.pluginList = pluginList ?? (() => []);
    this.makeBackend = makeBackend ?? null;
    this.openBackend = openBackend ?? (async () => {});
    this.openManager = openManager ?? null;
    this.projectName = null;
    bus.on(DATASETS_CHANGED, () => this.render());
    bus.on(CoreEvents.ITEMS_CHANGED, () => this.render()); // the inventory covers items too (#152)
    bus.on(SELECTION_CHANGED, () => this.render()); // …and which of them is selected (#153)
    bus.on(ASSETS_CHANGED, () => this.render()); // …and stored files, however they change
    bus.on(CoreEvents.DATA_CHANGED, () => this.render());
    bus.on(CoreEvents.WORKSPACE_CHANGED, () => this.render());
    bus.on(PROJECT_CHANGED, ({ name } = {}) => {
      this.projectName = name;
      this.render();
    });
    this.render();
  }

  async render() {
    // Reads the project + block catalogs (async); keep only the latest render.
    const token = ++this.#token;
    let recents = [];
    try {
      // One index, most-recently-opened first, the open one already excluded.
      recents = (await this.projects.listRecentProjects?.(SIDEBAR_RECENTS)) ?? [];
    } catch {
      /* no index — the rest of the sidebar still renders */
    }
    // What the project is carrying, for the inventory line. Read here (async) so the
    // DOM build below stays synchronous.
    try {
      const assets = (await this.assetStore?.list()) ?? [];
      this.#assetBytes = new Map(assets.map((a) => [a.id, Number(a.size) || 0]));
      this.#assets = assets.length
        ? { count: assets.length, bytes: assets.reduce((t, a) => t + (Number(a.size) || 0), 0) }
        : null;
    } catch {
      this.#assets = null; // never let an asset read break the sidebar
    }
    // The bin is a projection over the project's own log — no store to read, no scope
    // to reconcile, and it follows the project everywhere the project goes (#149 A8).
    const binned = this.datasets.binnedList();
    if (token !== this.#token) return; // superseded by a newer render

    this.host.replaceChildren();
    this.host.append(this.#projectZone());
    const binnedItems = this.itemStore?.binned() ?? [];
    if (binned.length || binnedItems.length) this.host.append(this.#recycleZone(binned, binnedItems));
    this.host.append(this.#projectsZone(recents));
  }

  // --- zone 1: active project + its datasets ---------------------------------

  #projectZone() {
    const frag = document.createDocumentFragment();
    // With no project open (#158) the zone is a prompt, not a project with a blank name:
    // no rename, no delete, no "+ Add dataset" for a project that doesn't exist.
    if (this.projects && !this.projects.hasProject) {
      const empty = el('div', { class: 'proj__empty' });
      empty.append(el('div', { text: 'No project open', class: 'proj__name' }));
      const hint = el('div', { text: 'Open one from the list below, or start a new one from the CrossTab menu.', class: 'proj__hint' });
      hint.style.cssText = 'font-size:12px; color:#6b7378; margin-top:4px;';
      empty.append(hint);
      const frag0 = document.createDocumentFragment();
      frag0.append(empty);
      return frag0;
    }
    const head = document.createElement('div');
    head.className = 'proj__head';
    const name = el('span', { text: this.projectName || 'Unsaved project', class: 'proj__name' });
    // Rename inline (like a dataset), always — double-click the name or click ✎.
    // A never-saved project names+saves itself on commit (renameActive), so this
    // is never the Save modal; it matches every other ✎ in the sidebar.
    const renameInline = () =>
      this.#inlineRename(head, name, this.projectName ?? '', (v) => this.projects.renameActive(v));
    name.title = 'Double-click to rename';
    name.style.cursor = 'text';
    name.addEventListener('dblclick', renameInline);
    const editBtn = iconBtn('✎', 'Rename project', renameInline);
    const delBtn = iconBtn('✕', 'Delete project', () => {
      if (this.projects.activeId) void this.projects.deleteProject(this.projects.activeId);
      else void this.projects.newProject();
    });
    head.append(name, editBtn);
    if (this.memoStore) head.append(this.#memoButton(head, { kind: 'project', target: 'project/name' }));
    head.append(delBtn);
    frag.append(head);

    frag.append(el('div', { text: 'Datasets', class: 'proj__sub' }));

    const list = document.createElement('ul');
    list.className = 'proj__datasets';
    const hidden = this.#hiddenWsIds();
    const items = this.datasets.list();
    for (const it of items) list.append(this.#datasetRow(it, items.length, hidden));
    frag.append(list);

    // Project-scoped content — item collections first, then workspace blobs. Both get a
    // section because the sidebar is the project's INVENTORY: the objection to plugin
    // data was never convenience, it was losing sight of the fact that this project HAS
    // data here. Headings come from each collection's declaration, so no plugin is
    // special-cased (the old hardcoded "Map layers" section was exactly that).
    for (const decl of this.#collectionDecls()) {
      const section = this.#collectionSection(decl, null);
      if (!section) continue;
      frag.append(el('div', { text: decl.label, class: 'proj__sub' }));
      frag.append(section);
    }
    if (this.wsStore) {
      const projectBlobs = this.wsStore.listForDataset(null).filter((b) => !hidden.has(b.wsId));
      if (projectBlobs.length) {
        frag.append(el('div', { text: 'Plugin data', class: 'proj__sub' }));
        const blobList = document.createElement('ul');
        blobList.className = 'proj__datasets';
        const wsTitles = this.#wsIdTitles();
        for (const b of projectBlobs) blobList.append(this.#blobRow(b, null, wsTitles));
        frag.append(blobList);
      }
    }
    const orphans = this.orphanedMemos?.() ?? [];
    if (orphans.length) {
      frag.append(el('div', { text: 'Notes with no home', class: 'proj__sub' }));
      const ul = document.createElement('ul');
      ul.className = 'proj__datasets';
      for (const m of orphans) {
        const li = document.createElement('li');
        li.className = 'proj__blob';
        const txt = m.text.length > 40 ? `${m.text.slice(0, 39)}…` : m.text;
        const name = el('span', { text: txt, class: 'proj__blob-name' });
        name.title = `The ${m.anchor?.kind ?? 'thing'} this note was written about is gone. `
          + 'Kept because the note is often the only record of why.';
        name.style.opacity = '0.75';
        li.append(name);
        li.append(iconBtn('✕', 'Delete this note', (e) => {
          e.stopPropagation();
          this.memoStore.remove(m.id);
        }, 'proj__ds-x'));
        ul.append(li);
      }
      frag.append(ul);
    }

    const assetSection = this.#assetsSection(this.#assets);
    if (assetSection) frag.append(assetSection);

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'proj__add';
    add.textContent = '＋ Add dataset';
    add.title = 'Add an empty dataset (then import or derive into it)';
    add.addEventListener('click', () =>
      this.datasets.add(`Dataset ${this.datasets.list().length + 1}`, { activate: true }),
    );
    frag.append(add);
    return frag;
  }

  /**
   * Every collection the host may show, core's own plus each plugin's (#152).
   * Rebuilt per render so activating a plugin surfaces its data immediately.
   */
  #collectionDecls() {
    let declared = [];
    try {
      declared = declaredCollections(this.pluginList() ?? [], ownerToken);
    } catch {
      /* a broken plugin list must not take out the sidebar */
    }
    return sidebarCollections([...CORE_COLLECTIONS, ...declared]);
  }

  /**
   * Which installed plugin DECLARED this collection — the load key when we can see it, else
   * the manifest id, both of which the project's plugin tier resolves (#157).
   *
   * Needed because the owner token cannot answer it: `ownerToken` returns `builtin` for
   * every built-in, so a copied codebook carrying only its owner would not say which plugin
   * the destination has to switch on. The collection id does say, via the declaration.
   */
  #pluginKeyFor(decl) {
    if (!decl?.pluginId) return null;
    const match = (this.pluginList() ?? []).find((p) => p.id === decl.pluginId);
    return match?.key ?? decl.pluginId;
  }

  /**
   * One collection's section: a row per record (`sidebar: 'list'`) or a single summary
   * line (`'count'`). The count mode exists because CAQDAS segments run to thousands and
   * would drown the sidebar — the point is visibility that "this project has data here",
   * which a count delivers just as well as a list.
   *
   * @param {object} decl
   * @param {string|number|null} dsId  null ⇒ the project-scoped section
   */
  #collectionSection(decl, dsId) {
    if (!this.itemStore) return null;
    let all = [];
    try {
      all = this.itemStore.list(decl.owner, decl.id);
    } catch {
      return null;
    }
    // Scope is filtered HERE rather than via list({dsId}), which deliberately includes
    // project-scoped records for every dataset — right for a plugin reading its own
    // state, wrong for an inventory that must show each record exactly once.
    let recs = all.filter((r) => (dsId == null
      ? r.scope?.dsId == null
      : String(r.scope?.dsId) === String(dsId)));
    // Orphaned memos get their own section, so keep them out of this one — the same note
    // listed twice reads as two notes.
    if (decl.owner === 'core' && decl.id === 'memos' && this.orphanedMemos) {
      const orphaned = new Set(this.orphanedMemos().map((m) => m.id));
      recs = recs.filter((r) => !orphaned.has(r.id));
    }
    if (!recs.length) return null;

    const frag = document.createDocumentFragment();
    if (decl.sidebar === 'count') {
      const line = el('li', { text: `${decl.label} · ${recs.length}`, class: 'proj__blob' });
      line.title = `${recs.length} ${decl.label.toLowerCase()} in this project`;
      const ul = document.createElement('ul');
      ul.className = 'proj__datasets';
      ul.append(line);
      frag.append(ul);
      return frag;
    }
    const ul = document.createElement('ul');
    ul.className = 'proj__datasets';
    // Indent only when the record genuinely belongs to the dataset above it. A
    // project-scoped record (a map layer) is a PEER of the datasets, and indenting it was
    // drawing it as the child of nothing.
    for (const rec of recs) ul.append(this.#recordRow(decl, rec, dsId != null));
    frag.append(ul);
    return frag;
  }

  /** One item record: its label, inline rename (when a labelField is declared), delete. */
  #recordRow(decl, rec, nested = false) {
    // Rename needs a field to write into. `labelField` when declared, else `name` if the
    // record happens to carry one — which covers most real collections without the host
    // inventing a field. When there is genuinely nothing to write, rename is absent, and
    // that absence is intrinsic rather than a second-class-citizen decision.
    const field = decl.labelField ?? (typeof rec.fields?.name === 'string' ? 'name' : null);
    const summary = decl.summaryField ? rec.fields?.[decl.summaryField] : null;
    return this.#contentRow({
      name: recordLabel(decl, rec),
      title: [decl.label, field ? 'Double-click to rename' : null].filter(Boolean).join(' — '),
      nested,
      // Clicking a record selects it FOR ITS KIND, which is what clicking a dataset has
      // always meant. Selections coexist rather than displace each other (#153 D2), so
      // picking a map layer does not deselect the dataset you are analysing.
      active: !!this.selection?.isActive(decl.owner, decl.id, rec.id),
      onOpen: this.selection ? () => this.selection.set(decl.owner, decl.id, rec.id) : null,
      summary: summary == null ? null : String(summary),
      onRename: field ? (v) => { if (v) this.itemStore.put(decl.owner, decl.id, rec.id, { [field]: v }); } : null,
      onDelete: () => this.itemStore.remove(decl.owner, decl.id, rec.id),
      deleteTitle: 'Remove from project',
      // Copy is offered exactly where the collection DECLARED it may leave the project —
      // the same `portable` opt-in that used to gate dragging it to the library. The
      // plugin that owns the collection is passed along, so the destination knows what it
      // needs in order to read what it just received.
      onCopy: decl.portable
        ? () => void this.projects.copyPrompt?.({
          kind: 'record',
          owner: decl.owner,
          collection: decl.id,
          id: rec.id,
          name: recordLabel(decl, rec),
          pluginKey: this.#pluginKeyFor(decl),
        })
        : null,
      copyTitle: `Copy this ${decl.label ?? 'item'} to another project`,
      // Records are annotatable for the same reason datasets are: they have a target.
      // Withholding it was an oversight, not a decision (#153). The exception is memos
      // themselves — #148 settled that memos are FLAT rather than threaded, so offering
      // to annotate an annotation would quietly reintroduce the nesting that decision
      // rejected.
      memoAnchor: decl.owner === 'core' && decl.id === 'memos'
        ? null
        : { kind: 'item', target: itemTarget(decl.owner, decl.id, rec.id) },
    });
  }

  /**
   * The project's stored bytes. Worth a line of its own because it answers "what is this
   * project actually carrying?" — and, now that references can be counted (#150), it can
   * also surface bytes nothing points at, which was unanswerable before.
   */
  #assetsSection(assets) {
    if (!assets || !assets.count) return null;
    const frag = document.createDocumentFragment();
    frag.append(el('div', { text: 'Stored files', class: 'proj__sub' }));
    const ul = document.createElement('ul');
    ul.className = 'proj__datasets';
    const li = el('li', { text: `${assets.count} file${assets.count === 1 ? '' : 's'} · ${fmtBytes(assets.bytes)}`, class: 'proj__blob' });
    li.title = 'Media, geometry and other bytes stored inside this project';
    ul.append(li);
    frag.append(ul);
    if (this.sweepAssets) frag.append(this.#reclaimButton());
    return frag;
  }

  /**
   * Reclaim stored files nothing references any more.
   *
   * Why this is a button and not automatic: assets are content-addressed and SHARED, so
   * removing the last boundary set that used one does not mean the bytes are dead — the
   * same file may back another set, or a dataset column. Deleting on clear would have to
   * guess; refcounting can only answer the question by scanning every dataset, which is
   * far too expensive to run on each sidebar render. So it is an explicit act, like
   * emptying a bin — which is also how the user reached for it ("are they in the bin?").
   *
   * Deliberately unavailable when the sweep abstains: that state is reported, never
   * silently rendered as "nothing to reclaim" (see core/asset-refs.js).
   */
  #reclaimButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'proj__add';
    btn.textContent = 'Reclaim unused files';
    btn.title = 'Delete stored files that nothing in this project points at any more';
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const check = await this.sweepAssets({ dryRun: true });
        if (check.abstained) {
          alert(
            'Cannot reclaim safely right now — some references could not be read, '
            + 'so a file that is still in use might look unused:\n\n'
            + check.incomplete.map((i) => `• ${i.name}: ${i.error}`).join('\n'),
          );
          return;
        }
        if (!check.swept.length) {
          alert('Nothing to reclaim — every stored file is still referenced.');
          return;
        }
        const freed = check.swept.reduce((t, id) => t + (this.#assetBytes?.get(id) ?? 0), 0);
        const n = check.swept.length;
        if (!confirm(`Delete ${n} unused file${n === 1 ? '' : 's'}${freed ? ` (${fmtBytes(freed)})` : ''}? This can't be undone.`)) return;
        await this.sweepAssets();
        await this.render();
      } catch (e) {
        console.error('[assets] reclaim failed', e);
        alert(`Reclaim failed: ${e.message}`);
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  }

  /**
   * ONE row for every piece of project content — a dataset, a plugin record, a building
   * block (#153).
   *
   * Before this, records were drawn by a separate builder that gave them a smaller font,
   * grey text and a 24px indent. That styling encoded "subordinate to the dataset above",
   * which was true when all plugin data was a dataset side-car and is false now: a map
   * layer is project-scoped and a peer of the datasets, not a child of one. The visual
   * difference was carrying a claim about ownership that had stopped being true.
   *
   * Sharing the builder also makes the user's actual requirement structural rather than
   * maintained by hand — *however items in a project are displayed should match how items
   * anywhere else are displayed* (the owner, when the library was still the other place they
   * appeared) — and turns flat-vs-grouped into one switch applied to both, instead of a
   * commitment.
   *
   * Genuine subordination still exists (CAQDAS coding really does belong to its dataset),
   * so `nested` indents the row while keeping its treatment identical.
   */
  #contentRow({
    name, title, nested = false, active = false, summary = null,
    onOpen = null, onRename = null, onDelete = null, deleteTitle = 'Remove',
    onCopy = null, copyTitle = 'Copy',
    memoAnchor = null,
  }) {
    const li = document.createElement('li');
    li.className = 'proj__ds'
      + (active ? ' proj__ds--active' : '')
      + (nested ? ' proj__ds--nested' : '');
    if (onOpen) li.addEventListener('click', onOpen);
    else li.style.cursor = 'default';

    const shown = name.length > 44 ? `${name.slice(0, 43).trimEnd()}…` : name;
    // A real button when the row does something, so switching the active dataset is
    // reachable without a mouse — there is no menu item that does it, so a keyboard
    // user was stuck on whichever dataset happened to be active. The <li> keeps its
    // own click for the mouse (the whole row stays a target), and this stops
    // propagation so the action does not fire twice.
    const nameEl = onOpen
      ? el('button', { text: shown, class: 'proj__ds-name' })
      : el('span', { text: shown, class: 'proj__ds-name' });
    if (onOpen) {
      nameEl.type = 'button';
      nameEl.addEventListener('click', (e) => { e.stopPropagation(); onOpen(); });
      if (active) nameEl.setAttribute('aria-current', 'true');
    }
    if (title || shown !== name) nameEl.title = [shown === name ? null : name, title].filter(Boolean).join(' — ');
    if (onRename) {
      nameEl.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.#inlineRename(li, nameEl, name, onRename);
      });
    }
    li.append(nameEl);

    if (summary != null && summary !== '') li.append(el('span', { text: String(summary), class: 'proj__ds-rows' }));

    if (onRename) {
      li.append(iconBtn('✎', 'Rename', (e) => {
        e.stopPropagation();
        this.#inlineRename(li, nameEl, name, onRename);
      }, 'proj__ds-x'));
    }
    // Copy sits BEFORE delete: it is the constructive verb, and the two should not be
    // adjacent-and-identical at the end of the row where a mis-aim is destructive.
    if (onCopy) {
      li.append(iconBtn('⧉', copyTitle, (e) => { e.stopPropagation(); onCopy(); }, 'proj__ds-x'));
    }
    if (onDelete) {
      li.append(iconBtn('✕', deleteTitle, (e) => { e.stopPropagation(); onDelete(); }, 'proj__ds-x'));
    }
    if (memoAnchor && this.memoStore) li.append(this.#memoButton(li, memoAnchor));
    return li;
  }

  #datasetRow(it, count, hidden) {
    const li = this.#contentRow({
      name: it.name,
      title: 'Double-click to rename',
      active: it.active,
      summary: it.rowCount.toLocaleString(),
      onOpen: () => { if (!it.active) this.datasets.setActive(it.id); },
      onRename: (v) => this.datasets.rename(it.id, v),
      onDelete: () => void this.#deleteDataset(it),
      deleteTitle: count <= 1 ? 'Remove — resets to a fresh empty dataset' : 'Remove from project',
      onCopy: () => void this.projects.copyPrompt?.({ kind: 'dataset', id: it.id }),
      copyTitle: 'Copy to another project — the source plus the steps that cleaned it',
      memoAnchor: { kind: 'dataset', target: `ds:${it.id}` },
    });

    const frag = document.createDocumentFragment();
    frag.append(li);
    // Dataset-scoped content nests under its dataset, exactly as workspace blobs already
    // do — item collections join them rather than getting a separate arrangement (#152).
    for (const decl of this.#collectionDecls()) {
      const section = this.#collectionSection(decl, it.id);
      if (section) frag.append(section);
    }
    if (this.wsStore) {
      const blobs = this.wsStore.listForDataset(it.id).filter((b) => !hidden?.has(b.wsId));
      if (blobs.length) {
        const wsTitles = this.#wsIdTitles();
        for (const b of blobs) {
          frag.append(this.#blobRow(b, it.id, wsTitles));
        }
      }
    }
    return frag;
  }

  #hiddenWsIds() {
    const set = new Set();
    for (const p of this.pluginList()) {
      if (!Array.isArray(p.workspaces)) continue;
      for (const ws of p.workspaces) {
        if (ws?.id && !ws.tab) set.add(ws.id);
      }
    }
    return set;
  }

  #wsIdTitles() {
    const map = new Map();
    for (const p of this.pluginList()) {
      if (!Array.isArray(p.workspaces)) continue;
      for (const ws of p.workspaces) {
        if (ws?.id && ws.title) map.set(ws.id, ws.title);
      }
    }
    return map;
  }

  /**
   * A workspace BLOB line. Deliberately still the subdued `.proj__blob` style rather than
   * the shared content row (#153).
   *
   * This is not the old second-class treatment surviving by accident — the audit changed
   * what these rows contain. Before #152 a blob WAS the coding, which is why it was
   * listed; now the coding is item records and the blob holds only config (which column
   * holds the documents, a per-dataset layer linkage). Config is not content: you do not
   * name it, reuse it, annotate it, or hand it to anyone. Giving it a row
   * equal to a dataset would overstate it.
   *
   * OPEN (#153): whether these should appear at all now. The visibility they used to
   * provide — "this dataset has plugin data" — is now carried by the item counts
   * ("Codes · 23"), so they may be pure noise. Left visible until that is confirmed.
   */
  #blobRow(blob, dsId, wsTitles) {
    const li = document.createElement('li');
    li.className = 'proj__blob';
    const wsTitle = wsTitles.get(blob.wsId) || blob.wsId;
    const label = blob.label || '';
    const slotSuffix = blob.slotId && blob.slotId !== '_default' ? blob.slotId : '';
    const text = label ? `${wsTitle}: ${label}`
      : slotSuffix ? `${wsTitle}: ${slotSuffix}`
      : wsTitle;
    const name = el('span', { text: text, class: 'proj__blob-name' });
    name.title = 'Double-click to rename';
    const renameAction = (v) => {
      this.wsStore.setLabel(blob.owner, blob.wsId, blob.slotId, dsId, v || null);
    };
    name.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      this.#inlineRename(li, name, label || slotSuffix, renameAction, 'proj__blob-name');
    });
    li.append(name);
    const edit = iconBtn('✎', 'Rename', (e) => {
      e.stopPropagation();
      this.#inlineRename(li, name, label || slotSuffix, renameAction, 'proj__blob-name');
    }, 'proj__ds-x');
    const x = iconBtn('✕', 'Delete', (e) => {
      e.stopPropagation();
      this.wsStore.set(blob.owner, blob.wsId, blob.slotId, dsId, null);
    }, 'proj__ds-x');
    li.append(edit, x);
    return li;
  }

  // --- recycle bin (#115, re-based on the one true log in #149 A8) ------------
  // Deleting is a status change, not a copy: the dataset's ops and Parquet sidecars stay
  // in the project and a `removeDataset` op records it. So the bin travels with the
  // project, merges, survives a reload, and costs nothing to enter or leave.

  /** Move a dataset to the bin. Its workspace blobs (CAQDAS coding, …) are deliberately
   * left in place — deletion is recoverable and the restore re-attaches to them; they're
   * tombstoned only on a permanent purge. */
  async #deleteDataset(it) {
    await this.datasets.remove(it.id);
    await this.#capRecycle();
  }

  /** Keep at most `cap` binned datasets; purge the oldest beyond it so the bin (and the
   * project's retained bytes) can't grow without bound. */
  async #capRecycle(cap = 20) {
    try {
      const mine = this.datasets.binnedList().sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
      for (const e of mine.slice(cap)) await this.#purgeEntry(e);
    } catch {
      /* best effort */
    }
  }

  /** Restore a binned dataset — an appended op and a Map move; no bytes are touched. It
   * returns under its original id, so its workspace/coding state re-attaches by itself. */
  async #restoreDataset(e) {
    try {
      await this.datasets.restoreDeleted({ id: e.id, activate: true });
      this.render();
    } catch (err) {
      console.error('[recycle] restore failed', err);
      alert('Could not restore that dataset.');
    }
  }

  /** The point of no return: drop the data and tombstone the dataset's workspace blobs.
   * Shared by the explicit purge and the bin cap. */
  async #purgeEntry(e) {
    if (!this.datasets.get(e.id)) {
      this.wsStore?.dropDataset(e.id);
      this.itemStore?.dropDataset(e.id); // #152: the dataset's item records go too
    }
    await this.datasets.purge(e.id);
  }

  /** Permanently remove a binned dataset (after confirmation). */
  async #purgeRecycle(e) {
    if (!confirm(`Permanently delete "${e.name}"? This can't be undone.`)) return;
    try {
      await this.#purgeEntry(e);
    } catch (err) {
      console.error('[recycle] purge failed', err);
    }
    this.render();
  }

  /**
   * One binned item record: restore, or purge permanently.
   *
   * Records share the dataset bin rather than getting their own zone, because they are the
   * same KIND of thing — the user-meaningful object, as opposed to the bytes behind it. A
   * dataset keeps its Parquet sidecars while binned; a record keeps its assets, and only a
   * purge releases either. Without this the asymmetry the user spotted was real: datasets
   * were recoverable and a plugin's map layer simply vanished.
   */
  #binnedItemRow(rec, decl) {
    const li = document.createElement('li');
    li.className = 'proj__blob';
    const label = decl ? recordLabel(decl, rec) : rec.id;
    const name = el('span', { text: label, class: 'proj__blob-name' });
    name.title = `${decl?.label ?? rec.collection} — deleted, still recoverable`;
    li.append(name);
    li.append(iconBtn('⤺', 'Restore', (e) => {
      e.stopPropagation();
      this.itemStore.restore(rec.owner, rec.collection, rec.id);
    }, 'proj__ds-x'));
    li.append(iconBtn('✕', 'Delete permanently', (e) => {
      e.stopPropagation();
      if (!confirm(`Permanently delete "${label}"? This can't be undone, and any stored files only it used become reclaimable.`)) return;
      this.itemStore.purge(rec.owner, rec.collection, rec.id);
    }, 'proj__ds-x'));
    return li;
  }

  /**
   * Write a memo against an anchor, inline. Deliberately the same gesture as an inline
   * rename rather than a modal: a memo is a passing thought about the thing you are
   * looking at, and a dialog is enough friction to stop people writing them — which
   * defeats memoing as a practice (the audit trail is only useful if it is kept).
   *
   * @param {HTMLElement} row      the row to compose under
   * @param {{kind: string, target: string, ref?: string}} anchor
   */
  #memoThread(row, anchor) {
    if (!this.memoStore) return;
    // Toggle: a second click on the same 💬 closes the thread rather than stacking another.
    const open = row.nextElementSibling;
    if (open?.classList.contains('proj__memos')) { open.remove(); return; }

    const holder = document.createElement('li');
    holder.className = 'proj__memos';
    for (const m of this.memoStore.list(anchor)) {
      const line = document.createElement('div');
      line.className = 'proj__memo';
      const who = m.author?.initials ? `${m.author.initials}: ` : '';
      line.append(el('span', { text: `${who}${m.text}`, class: 'proj__memo-text' }));
      const del = iconBtn('✕', 'Delete this memo', (e) => {
        e.stopPropagation();
        this.memoStore.remove(m.id);
        this.render();
      });
      // Keep focus in the composer: it commits on blur, and the re-render that commit
      // triggers would take this button out of the DOM before its click ever landed.
      del.addEventListener('mousedown', (e) => e.preventDefault());
      line.append(del);
      holder.append(line);
    }

    const input = document.createElement('input');
    input.className = 'proj__ds-edit';
    input.placeholder = 'Memo — why, caveats, what you noticed…';
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (commit && v) this.memoStore.add(anchor, v);
      this.render();
    };
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { finish(false); }
    });
    // Tabbing to a ✕ inside this same thread is not leaving the composer.
    input.addEventListener('blur', (e) => { if (!holder.contains(e.relatedTarget)) finish(true); });
    holder.append(input);
    row.insertAdjacentElement('afterend', holder);
    input.focus();
  }

  /** The 💬 button that opens {@link #memoThread}, plus a count when notes exist. */
  #memoButton(row, anchor) {
    const n = this.memoStore?.countFor(anchor) ?? 0;
    return iconBtn(
      n ? `💬${n}` : '💬',
      n ? `${n} memo${n === 1 ? '' : 's'} — click to read or add` : 'Add a memo',
      (e) => { e.stopPropagation(); this.#memoThread(row, anchor); },
      'proj__ds-x',
    );
  }

  #recycleZone(binned, binnedItems = []) {
    const frag = document.createDocumentFragment();
    frag.append(el('div', { text: 'Recently deleted', class: 'proj__sub proj__sub--zone' }));
    const list = document.createElement('ul');
    list.className = 'proj__datasets';
    if (binnedItems.length) {
      // Fall back through the declaration map so a record whose collection is declared
      // `sidebar: none` still gets a human label once it is in the bin.
      const byKey = new Map(this.#collectionDecls().map((d) => [`${d.owner}/${d.id}`, d]));
      for (const rec of binnedItems) list.append(this.#binnedItemRow(rec, byKey.get(`${rec.owner}/${rec.collection}`)));
    }
    for (const e of binned) {
      const li = document.createElement('li');
      li.className = 'proj__ds proj__ds--trash';
      const name = el('span', { text: e.name, class: 'proj__ds-name' });
      name.title = `Deleted ${new Date(e.deletedAt).toLocaleString()} · ${(e.rowCount || 0).toLocaleString()} rows`;
      name.style.color = '#687381';
      li.append(name);
      li.append(el('span', { text: (e.rowCount || 0).toLocaleString(), class: 'proj__ds-rows' }));
      const restore = iconBtn('↩', 'Restore this dataset', (ev) => {
        ev.stopPropagation();
        void this.#restoreDataset(e);
      }, 'proj__ds-x');
      const purge = iconBtn('✕', 'Delete permanently', (ev) => {
        ev.stopPropagation();
        void this.#purgeRecycle(e);
      }, 'proj__ds-x');
      li.append(restore, purge);
      list.append(li);
    }
    frag.append(list);
    return frag;
  }

  // --- zone 2: other saved projects ------------------------------------------

  /**
   * Reopen a remembered location.
   *
   * Kind-aware because reconnecting differs by kind and cannot be papered over: a folder
   * needs a write-permission re-grant (a user gesture, which this click is), while a
   * remote needs a credential this app deliberately never stored. Both end in the same
   * place, which is the point of one list.
   */
  /**
   * Open a row from the merged index, whatever kind it is.
   *
   * The row knows which project it is; this knows how to get there. A local project is
   * opened by id, a remembered location by rebuilding its backend — and after that they
   * are the same call, which is the point of #172 arriving in the UI.
   */
  async #openProjectRow(p) {
    if (p.kind === 'opfs') { await this.projects.openProject(p.projectId); return; }
    await this.#openLocation(p.entry);
  }

  async #openLocation(entry) {
    const backend = this.makeBackend?.(entry);
    if (!backend) {
      this.results?.appendError?.('That entry is missing what it needs to reconnect — open it once from the File menu.');
      return;
    }
    try {
      await this.openBackend(backend);
    } catch (err) {
      this.results?.appendError?.(`Could not reopen that location: ${err.message}`);
    }
  }

  /**
   * The Projects zone — ONE list, whatever the location (#171).
   *
   * It used to render two: local projects, then remembered locations, each with its own
   * row shape and its own verbs. That is why a project moved to Dropbox appeared nowhere
   * while a folder one appeared here, and why two copies of one project showed as two
   * identical names. Location is an attribute of a row now, not a section heading.
   *
   * Capped, because this is a CONTENTS panel that happens to offer navigation — the full
   * list belongs in the project manager (#173), and a sidebar that grows without limit
   * pushes the open project's own datasets off the screen.
   */
  #projectsZone(recents) {
    const frag = document.createDocumentFragment();
    frag.append(el('div', { text: 'Recent projects', class: 'proj__sub proj__sub--zone' }));
    // One renderer, shared with the launcher's rail — see project-list.js for why the row
    // is lifted out and what deliberately is not shared (what a click means, chiefly).
    frag.append(renderProjectList(recents, {
      makeBackend: this.makeBackend,
      onPick: (p) => void this.#openProjectRow(p),
      // Renaming in place still works for a local project, where the catalog owns the name.
      // The launcher passes no rename: it belongs to the project you are IN, not to a list
      // of ones you might open (settled 2026-10-01).
      onRename: (p, li, nameEl) =>
        this.#inlineRename(li, nameEl, p.name, (v) => this.projects.renameProject(p.projectId, v)),
      emptyText: 'No other saved projects.',
    }));

    // Destructive verbs are deliberately NOT in the rows above. Delete and forget used to
    // sit one hover away from the row that opens the thing, which is a poor place for
    // "this is gone" — they belong in the manager, where consequences can be stated (#173).
    // Rendered only once there is a manager to open: a button that does nothing is worse
    // than an absent one.
    //
    // This was dropped by accident in a33f537, when #projectsZone was rewritten to use the
    // shared row renderer — the button sat between the list and the return, and the whole
    // span was replaced. It is the only thing that cut lost, and it was invisible because
    // nothing renders a button that is not there (owner, on a phone, 2026-10-11).
    if (this.openManager) {
      const more = el('button', { text: 'Manage projects…', class: 'proj__add' });
      more.type = 'button';
      more.addEventListener('click', () => void this.openManager());
      frag.append(more);
    }
    return frag;
  }

  // --- inline-rename helper --------------------------------------------------

  /** Swap a name element for an input; commit on Enter/blur, cancel on Esc. */
  #inlineRename(parent, nameEl, current, onCommit, beforeClass) {
    const input = document.createElement('input');
    input.className = 'proj__ds-edit';
    input.value = current;
    let done = false;
    const commit = () => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (v && v !== current) onCommit(v);
      else this.render();
    };
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        done = true;
        this.render();
      }
    });
    input.addEventListener('blur', commit);
    parent.replaceChild(input, nameEl);
    input.focus();
    input.select();
    void beforeClass;
  }
}

/** A small icon button. */
function iconBtn(glyph, title, onClick, className = 'proj__ds-x') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = glyph;
  b.title = title;
  // The glyph is decorative; `title` alone is a weak accessible name (VoiceOver
  // ignores it in several contexts, and most of these buttons are destructive).
  b.setAttribute('aria-label', title);
  b.addEventListener('click', onClick);
  return b;
}
