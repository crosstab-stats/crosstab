/**
 * @file launcher.js
 * The first-load **launcher** — CrossTab's front door. Three surfaces in one:
 *  - a loading screen (it primes the plugin catalog as plugins' manifests load),
 *  - a plugin **activation** manager (choose which analyses populate the menus),
 *  - onboarding (pick a data source, read the About pitch, "How to use").
 *
 * It's also re-openable mid-session (click the "CrossTab" brand), and bypassable
 * via a `?launch=` URL flag (preset or saved project) for power users and a fast
 * dev loop. Activation rides the existing PluginManager enabled/disabled model;
 * the picker pins the plugins relevant to a chosen discipline (self-declared on
 * each manifest) to the top.
 *
 * Host-owned (drives the loader/manager); not a plugin.
 */

import { makeDemoDataset, makeQualDemoDataset, makeSpatialDemoDataset } from './demo-data.js';
import { renderProjectList, markPickedProject } from './project-list.js';
import { newItemId } from './item-store.js';
// The build stamp moved to its own module when the Help menu's bug report needed the
// same answer (#175) — two readers, one definition of "which build is running".
import { formatBuildTime, runningBuildStamp } from './build-stamp.js';
// The caveats dialog moved to help.js so the Help menu and this footer open the SAME
// one (#182) — it used to be unreachable the moment a project opened.
import { showCaveats, showGettingAround } from './help.js';
// The plugin screen is not the launcher's own: it is the SAME component Edit ▸ Plugins mounts
// (owner, 2026-10-01). Two renderings of one catalogue is where #177's missing tooltip came
// from, and where five capabilities ended up on exactly one surface each.
import { PluginPicker } from './plugin-picker.js';
import { HOST_R_PACKAGES } from './webr-manager.js';
import { deployConfig } from './deploy-config.js';
import { onShellUpdate, pinnedLabel, readShell, updateSummary } from './update-state.js';
import { el } from './plugin-stdlib.js';
import { defineSetting } from './settings.js';
import { isWorkOffline, offlineNow } from './work-offline.js';

/** Curated-core analysis plugins, pre-selected on a fresh "Start blank". */
const CORE_IDS = new Set([
  'builtin-frequencies', 'builtin-descriptives', 'builtin-crosstabs',
  'builtin-correlation', 'builtin-regression', 'builtin-plots',
  // Supplies every chart TYPE. Not optional in practice: without it any analysis that
  // draws a figure produces one that cannot be edited, and reopened projects show their
  // saved figures rather than live charts. It is in the curated core for the same reason
  // the importers are default-on — the out-of-the-box path must simply work.
  'builtin-charts',
]);
/** File-I/O categories that are **default-on in a fresh launch** (so import/export
 * works out of the box) — but NOT forced: nothing re-enables them behind the user's
 * back, so disabling a codec (or opening a project that doesn't include one) sticks.
 * 'Import'/'Export' = legacy one-shot importers/exporters; 'Data' = streaming format
 * codecs (#98: CSV, Parquet, NDJSON, SPSS/Stata/SAS). */
const DEFAULT_ON_CATEGORIES = new Set(['Import', 'Export', 'Data']);

/** Launch presets: data source + the extra (non-infra) plugin ids to activate.
 * Used by both the Library buttons and the `?launch=` URL bypass. */
const PRESETS = {
  'start-blank': { source: 'blank', label: 'Blank', plugins: [...CORE_IDS] },
  'demo-quant': { source: 'demo-quant', label: 'Demo (quantitative)', plugins: [...CORE_IDS] },
  'demo-qual': { source: 'demo-qual', label: 'Demo (qualitative)', plugins: [...CORE_IDS, 'builtin-textanalytics', 'builtin-caqdas'] },
  'demo-spatial': { source: 'demo-spatial', label: 'Demo (spatial)', plugins: [...CORE_IDS, 'builtin-spatial'] },
};

const LS_SEEN = 'crosstab.launcher.seen';

/**
 * Has this device been through the launcher before — and so, what the plugin picker is
 * pre-ticked from.
 *
 * `core/settings.js` excluded this as "first-run flags — lifecycle, not preference", which
 * was the fourth exclusion in that list written as a *category* rather than about the
 * member. Two things undo it:
 *
 *  - **The registry already contains a seen-flag.** `screen.autoNoteSeen` is exactly "have
 *    you been shown this once", declared, and deliberately given no `label` so it stays
 *    off the screen. So the rule the code actually follows is not "lifecycle flags are not
 *    settings"; it is "declare it, and show it only if a person could act on it".
 *  - **Someone other than the intended user can set it.** Raised by the owner: an IT
 *    technician sets up the shortcut, launches it once to check it works, and the flag is
 *    now set on a device whose real user has never seen it. There was no way back.
 *
 * So this one is shown, and the label says what it actually does today rather than what a
 * flag called "seen" sounds like it should do. Its ONLY effect is which set the launcher's
 * plugin picker starts pre-ticked from: the plugins you last had enabled, or the curated
 * set a new install gets. There is no separate welcome screen to re-show — the launcher
 * *is* the onboarding, and it opens on every launch. If that ever changes, this row widens
 * honestly; promising "show the welcome again" today would be describing a feature that
 * does not exist.
 *
 * The empty string is a real stored value meaning "treat the next launch as a first one",
 * and it reads false through {@link markSeen}'s own gate — so the row's two options and
 * the screen's Default button both land on the same behaviour by different routes.
 */
const seenSetting = defineSetting({
  id: 'launcher.seen',
  key: LS_SEEN,
  values: ['1', ''],
  fallback: '',
  label: 'Plugin selection on next launch',
  group: 'Advanced',
  options: [
    ['1', 'Start from the plugins I had enabled'],
    ['', 'Start from the curated set, as on a new install'],
  ],
  hint: 'Once you have used the launcher it pre-ticks the plugins from your last session. '
    + 'Choose the curated set if someone else set this device up for you. It applies to '
    + 'your next launch only — after that the launcher remembers your selection again, and '
    + 'nothing you have enabled is turned off either way.',
});

export class Launcher {
  /** @type {() => object} the ambient deps a plugin picker needs (#192). A thunk because
   * the bundle names services created after this screen is constructed. */
  #pickerHost = () => ({});

  #plugins; #datasets; #bus; #projects; #offline; #workspaceStore; #itemStore; #assetStore;
  /** In-flight launcher package prefetch (#232) — superseded on every selection edit. */
  #warmAbort = null; #warmTimer = null;
  /**
   * Everything the one updatedness line is computed from (#235).
   *
   * Held as FACTS rather than as a rendered string, so the shell comparison and the
   * package warm — which finish at unrelated times — can each write only what they
   * learnt and let `updateSummary` decide what that adds up to. The previous two
   * lines each owned their own wording and could contradict each other: the header
   * said "up to date" while the picker said it was still downloading.
   */
  #updateFacts = { pinned: null, online: true, running: null, cached: null, latest: null, checking: true, shellUpdated: false, packages: { phase: 'idle' } };
  #root = null;
  /** Selected plugin keys (the checked set). @type {Set<string>} */
  /** The plugin picker mounted in the centre column — the authority on what Start applies. */
  #picker = null;
  #pendingSource = null; // source key chosen this session, applied on Start
  #pendingProject = null; // { id } when a saved project is chosen instead of a source
  /**
   * A backend awaiting the Start click.
   *
   * Only ever one that declares `needsGesture` — a picked folder, whose write-permission
   * re-grant the browser refuses outside a user gesture, and refuses SILENTLY. Everything
   * else opens on click, because deferring it would buy nothing.
   */
  #pendingBackend = null;
  /** Builds a backend from a remembered location, and opens one. Supplied by the app,
   * because reconnecting needs credential dialogs the launcher has no business owning. */
  #makeBackend = null;
  #openBackend = null;
  /** Open the project manager. Supplied by app.js, which hands over the SAME closure the
   * File menu uses — so managing projects with none open is that dialog, not a copy. */
  #openManager = null;
  #resolve = null;
  #onKey = null; // Escape-to-dismiss handler, active only while reopened over a session

  /**
   * @param {object} deps
   * @param {import('./plugin-manager.js').PluginManager} deps.plugins
   * @param {import('./dataset-manager.js').DatasetManager} deps.datasets
   * @param {import('./event-bus.js').EventBus} [deps.bus]
   * @param {import('./project-sync.js').ProjectSync} [deps.projects] - Enables the
   *   saved-projects rail + the `?launch=<projectName>` bypass.
   * @param {import('./offline.js').OfflineManager} [deps.offline] - Enables the
   *   "Make available offline" control in the About panel.
   * @param {import('./workspace-store.js').WorkspaceStore} [deps.workspaceStore] -
   *   Pre-seeds workspace state for demo sources (e.g. a boundary set's dataset linkage).
   * @param {import('./item-store.js').ItemStore} [deps.itemStore] - Pre-seeds item
   *   records for demo sources (#152).
   * @param {import('./asset-store.js').AssetStore} [deps.assetStore] - Stores demo
   *   geometry as asset bytes, the same way a loaded file is stored.
   */
  constructor({ plugins, datasets, bus, projects, offline, workspaceStore, itemStore, assetStore, makeBackend, openBackend, openManager, pickerHost }) {
    this.#plugins = plugins;
    if (pickerHost) this.#pickerHost = pickerHost;
    this.#datasets = datasets;
    this.#bus = bus;
    this.#projects = projects ?? null;
    this.#offline = offline ?? null;
    this.#makeBackend = makeBackend ?? null;
    this.#openBackend = openBackend ?? null;
    this.#openManager = openManager ?? null;
    this.#workspaceStore = workspaceStore ?? null;
    this.#itemStore = itemStore ?? null;
    this.#assetStore = assetStore ?? null;
  }

  /** Load a data source by key (also used by the URL bypass) and name the active
   * dataset to match — setDataset swaps the data but not the name, so without this
   * a "Start blank" session inherits the boot seed's name. */
  async #loadSource(key) {
    // Picking a source is the moment a project BEGINS (#158). Until now the engine had
    // no way to say "nothing is open", so a project existed from boot and this method
    // merely filled it; the launcher's own screen was therefore sitting on top of a real
    // (if empty) project the user had not asked for. Declaring it here is what lets the
    // launcher — and a peer-join — hold nothing until there is something to hold.
    this.#projects?.beginProject?.();
    let dataset, name;
    if (key === 'demo-quant') { dataset = makeDemoDataset(); name = 'Demo data'; }
    else if (key === 'demo-qual') { dataset = makeQualDemoDataset(); name = 'Qualitative demo'; }
    else if (key === 'demo-spatial') { dataset = makeSpatialDemoDataset(); name = 'Sacramento County survey'; }
    else {
      // 'blank' / default / unknown → a truly-empty project: one dataset with NO
      // sources, so no DuckDB table is created and there are 0 variables (matches
      // File ▸ New project). setDataset with empty columns can't be used — DuckDB
      // rejects a 0-column table — which is why the old path seeded a phantom `v1`.
      await this.#datasets.loadBundle({ log: [] }); // empty log ⇒ one fresh blank dataset
      return;
    }
    await this.#datasets.setDataset(dataset);
    try {
      if (this.#datasets.activeId != null) this.#datasets.rename(this.#datasets.activeId, name);
    } catch {
      /* naming is best-effort */
    }
    // Seed demo boundaries through EXACTLY the path a loaded file takes (#152 Layer 5):
    // geometry into the asset store, a boundarySets item record holding the ref. Writing
    // the old `spatial-map` blob here was the last unmigrated producer of that shape —
    // it left demo projects showing a stale "Plugin data" section alongside the real
    // "Map layers" one, which is precisely the old-beside-new state this migration is
    // meant to eliminate.
    //
    // This used to bring a project into being — assets need somewhere to live, so the
    // `put` below reached for `ensureProject()`, which walked straight past the fact that
    // `loadingSeed` had disarmed auto-create. Picking the spatial demo and reloading left
    // an "Untitled project" behind, where quant and qual (no assets) correctly left you
    // at the launcher. It does not any more: with no project, `ensureProject` returns
    // null and the asset store HOLDS the bytes until your first real edit creates one
    // (AssetStore#flushStaged). The demo still travels the same path a loaded file takes.
    if (dataset.boundaries?.length && this.#itemStore && this.#assetStore) {
      const dsId = this.#datasets.activeId;
      for (const b of dataset.boundaries) {
        try {
          const bytes = new TextEncoder().encode(JSON.stringify({ type: 'FeatureCollection', features: b.features }));
          const info = await this.#assetStore.put(bytes, { name: b.fileName, type: 'application/geo+json' });
          const setId = newItemId();
          this.#itemStore.put('builtin', 'boundarySets', setId, {
            fileName: b.fileName,
            keyProp: b.keyProp,
            assetId: `asset:${info.id}`,
            featureCount: b.features.length, // the sidebar summary (#153)
          }, { scope: { wsId: 'spatial-map', dsId: null } });
          if (b.dataColumn && dsId != null && this.#workspaceStore) {
            this.#workspaceStore.set('builtin', 'spatial-link', setId, dsId, {
              dataColumn: b.dataColumn,
              shadeColumn: null,
              selected: [],
            });
          }
        } catch (e) {
          console.warn('[launcher] boundary seed failed', b.fileName, e);
        }
      }
    }
  }

  /** Apply a preset directly (data + plugins), no UI — the `?launch=` path.
   * @param {string} name preset key (start-blank/demo-quant/demo-qual)
   * @returns {Promise<boolean>} whether the preset was recognised */
  async applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return false;
    // Resolving a preset (ids) and the infra categories needs the catalog
    // (id/category per plugin). The UI path primes it; this bypass must too, or a
    // freshly-cleared catalog (first run / CATALOG_VERSION bump) resolves to
    // nothing. primeCatalog only probes uncataloged entries, so it's ~instant once
    // cached.
    await this.#plugins.primeCatalog();
    // A fresh launch gets the default-on set (core stats + file codecs) plus the
    // preset's extras. Codecs are a DEFAULT here, not forced — the user can disable
    // any of them afterwards and it sticks (nothing re-adds them).
    const want = this.#defaultSelection(this.#plugins.list());
    for (const id of preset.plugins) want.add(id);
    await this.#applySelection(want);
    await this.#loadSource(preset.source);
    markSeen();
    return true;
  }

  /** Compute the default selection (keys) for a fresh launch: curated core +
   * infrastructure categories. */
  #defaultSelection(list) {
    const keys = new Set();
    for (const p of list) {
      if (CORE_IDS.has(p.id) || DEFAULT_ON_CATEGORIES.has(p.category)) keys.add(p.key);
      // A deployment's own plugin, marked `"default": true` in its index (#185). The marker
      // lives next to the plugin so one directory can serve several groups with only part of
      // it on — and it only seeds a FRESH launch, exactly like the curated core: a later
      // deselect still sticks.
      if (p.siteDefault) keys.add(p.key);
    }
    return keys;
  }

  /**
   * A focused "open the shared folder" landing (#143) — the destination of the
   * `?launch=open-folder` deep link baked into the double-click shortcuts we drop
   * into folder projects. A first-time recipient lands here on a single button
   * instead of the full launcher; clicking it fires the directory picker (the user
   * gesture the browser demands) → passphrase → project. Resolves once they're in
   * (or they pick "blank" instead). We can't skip the folder pick — the browser
   * won't let a web page open a folder without an explicit click.
   * @returns {Promise<void>}
   */
  async openFolderLanding() {
    if (this.#root) return;
    injectStyles();
    const overlay = document.createElement('dialog');
    overlay.className = 'ctl';
    this.#root = overlay;
    overlay.innerHTML = `
      <div class="ctl__card ctl__card--landing">
        <div class="ctl__header">
          <div class="ctl__brand">CrossTab</div>
          <div class="ctl__tagline">Open a shared project</div>
        </div>
        <div class="ctl__landingbody">
          <p class="ctl__landinglead">You've opened a shared CrossTab folder. Click below, then choose <strong>this same folder</strong> when your browser asks — you'll enter its passphrase next.</p>
          <button type="button" class="ctl__start ctl__openfolder">📂 Open shared folder</button>
          <button type="button" class="ctl__link ctl__blank">Start a blank project instead</button>
          <p class="ctl__landingfine">Your browser requires you to pick the folder yourself — for your security, a web page can't open one without your click.</p>
        </div>
      </div>`;
    document.body.append(overlay);
    overlay.showModal(); // focus trap + restore + Escape, from the platform
    overlay.addEventListener('close', () => this.#close());
    overlay.querySelector('.ctl__openfolder').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await this.#projects.openFromFolder(); // gesture → picker → (passphrase) → folder mode
        if (this.#projects.folderBacked) { this.#close(); return; } // in — done
      } catch { /* fall through so they can retry */ }
      btn.disabled = false; // picker cancelled or open failed — stay on the landing
    });
    overlay.querySelector('.ctl__blank').addEventListener('click', async () => {
      this.#close();
      try { await this.#projects.newProject(); } catch { /* best-effort */ }
    });
    return new Promise((resolve) => { this.#resolve = resolve; });
  }

  /**
   * Show the launcher and resolve once the user enters the app.
   * @param {{reopen?: boolean}} [opts]
   * @returns {Promise<void>}
   */
  async open({ reopen = false } = {}) {
    if (this.#root) return; // already open
    const overlay = document.createElement('dialog');
    overlay.className = 'ctl';
    this.#root = overlay;
    injectStyles();
    overlay.innerHTML = SHELL_HTML(reopen);
    document.body.append(overlay);
    overlay.showModal(); // focus trap + restore + Escape, from the platform
    overlay.addEventListener('close', () => this.#close());
    // Escape is only a way OUT when there is a session behind the launcher. On
    // first load it is the whole app, so refuse the cancel rather than drop the
    // user into a projectless shell they did not ask for.
    if (!reopen) overlay.addEventListener('cancel', (e) => e.preventDefault());
    void this.#initUpdateArea(overlay);

    const indicator = overlay.querySelector('.ctl__indicator');

    // Nothing in the footer can work yet: the picker does not exist, and the click
    // listeners are attached at the bottom of this function — after the await below.
    // So the buttons used to sit there looking live and swallow clicks for as long as
    // cataloguing took, which on 67 plugins is long enough to read as a hang. Owner:
    // "it doesn't respond to clicks during that time and it can take long enough to
    // catalog 67 plugins now that the delay can be confusing."
    //
    // Disabled rather than hidden, and pointed at the progress line so the reason is
    // one tab-stop away rather than something you have to spot in another column. The
    // indicator is `role="status" aria-live="polite"`, so the count is announced as it
    // climbs instead of being a silent wait for a screen reader.
    const footerBtns = [...overlay.querySelectorAll('.ctl__footer button')];
    for (const b of footerBtns) {
      b.disabled = true;
      b.setAttribute('aria-describedby', 'ctl-progress');
    }

    // Prime the catalog (probe any uncataloged manifests), showing progress —
    // this is the "loading screen builds the plugin list as they load" bit.
    indicator.textContent = 'Cataloguing plugins…';
    try {
      await this.#plugins.primeCatalog((done, total) => {
        indicator.textContent = `Cataloguing plugins… ${done}/${total}`;
      });
    } finally {
      // `finally`, not after: a catalogue that throws must not leave the launcher with a
      // dead Start button and no way out. A partial catalogue is still startable — the
      // picker renders what was found — and that is a better answer than a frozen screen.
      for (const b of footerBtns) {
        b.disabled = false;
        b.removeAttribute('aria-describedby');
      }
    }
    indicator.textContent = 'Ready';

    const list = this.#plugins.list();
    // Seed the selection: remembered (enabled) once seen; curated core on first run.
    // Through the accessor, so "seen" is decided in one place: the stored value may now
    // be an explicit empty string (the Settings row's "start from the curated set"), and
    // a bare `getItem` would read that as truthy and defeat the choice.
    const seed = seenSetting.get() === '1'
      ? new Set(list.filter((p) => p.enabled).map((p) => p.key))
      : this.#defaultSelection(list);

    // `select` mode: nothing is running yet, so a tick edits a DESIRED set that Start (or
    // "Apply changes", reopened over a session) commits. The loading indicator is handed over
    // as the picker's lead control, which is exactly where it used to sit.
    // The ambient bundle spread whole, then this screen's own settings. Listing an
    // ambient dep by name here is what left the launcher's ⓘ inert while the plugin
    // manager's worked: the two screens share a picker, and used to not share its wiring.
    this.#picker = new PluginPicker({
      ...this.#pickerHost(),
      mode: 'select',
      selected: seed,
      headLead: indicator,
      // Every tick re-aims the background prefetch (#232). Choosing plugins is a rapid
      // series of clicks, so this debounces and supersedes rather than starting a
      // download per click.
      onChange: (sel) => this.#warmSelectedPackages(sel),
    });
    this.#picker.mount(overlay.querySelector('.ctl__picker'));
    // And once for the seed, so the common case — open the launcher, press Start — has
    // already fetched what the default selection needs while the user was reading.
    this.#warmSelectedPackages(seed);

    // Library sources.
    overlay.querySelectorAll('[data-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.#pendingSource = btn.dataset.source;
        // Selecting a data source clears any saved-project/folder pick — the choices are
        // mutually exclusive, so highlight only this one across ALL source rows.
        this.#pendingProject = null;
        this.#pendingBackend = null;
        overlay.querySelectorAll('.ctl__source').forEach((b) => b.classList.toggle('is-active', b === btn));
        // The project rows are not `.ctl__source` buttons any more, so the toggle above no
        // longer reaches them — and a cleared pick that still LOOKS picked is the worst of
        // both: Start would open the demo while the screen says otherwise.
        markPickedProject(overlay.querySelector('.ctl__projects'), null);
        // A demo/blank choice seeds its preset's plugin selection (user can tweak).
        const preset = Object.values(PRESETS).find((p) => p.source === btn.dataset.source);
        if (preset) {
          const want = this.#defaultSelection(list);
          preset.plugins.forEach((id) => { const m = list.find((p) => p.id === id); if (m) want.add(m.key); });
          this.#picker.setSelected(want);
        }
      });
    });
    // On first open, default the source to Blank so Start always works.
    if (!reopen) overlay.querySelector('[data-source="blank"]')?.classList.add('is-active');

    // Saved projects in the rail — the SAME rows, through the SAME renderer the sidebar
    // uses (project-list.js).
    //
    // This was two hand-rolled loops over two different list calls, so the first screen of
    // the app showed one list that was secretly two: local projects as a bare name,
    // remembered folders as a glyph plus a name, in one undifferentiated column, with no
    // date and no size while the data carried both. The data layer was unified in August
    // (#171); this rail was the last surface left on the old shape, and the code below
    // is it migrated. Past tense throughout: nothing here is still outstanding.
    //
    // What stays launcher-shaped is what a click MEANS: here it stages a pick that Start
    // commits, rather than opening at once. That difference was challenged and kept, on
    // evidence — see project-list.js.
    if (this.#projects) {
      let rows = [];
      try { rows = await this.#projects.listProjects(); } catch { rows = []; }
      const projBox = overlay.querySelector('.ctl__projects');
      if (projBox) {
        const head = overlay.querySelector('.ctl__railhead--projects');
        if (rows.length || this.#openManager) head?.removeAttribute('hidden');
        projBox.append(renderProjectList(rows, {
          makeBackend: this.#makeBackend,
          onPick: (row) => {
            // One pick at a time, across the data sources too: they are mutually exclusive
            // choices about what Start is going to do.
            overlay.querySelectorAll('.ctl__source').forEach((b) => b.classList.remove('is-active'));
            markPickedProject(projBox, row.key);
            this.#pendingSource = null;

            if (row.kind === 'opfs') {
              this.#pendingProject = { id: row.projectId };
              this.#pendingBackend = null;
            } else {
              // A location reopens through its backend. Constructing one has no side
              // effects — only connect() prompts — so this is safe while merely picking,
              // and it is what keeps the launcher from naming a storage kind at all.
              const backend = this.#makeBackend?.(row.entry);
              if (!backend) return; // an entry this build cannot reconstruct
              this.#pendingProject = null;
              // Deferred to Start whether or not this backend demands a gesture. A folder's
              // write-permission re-grant must happen inside one and fails SILENTLY without
              // it (storage-backend.js); Start is that gesture. One path, so there is no
              // second one to get subtly wrong.
              this.#pendingBackend = backend;
            }

            // Seed the picker from what this project had active, so the selection is
            // visible and adjustable before Start.
            //
            // A location cannot say — its plugin set lives in the project inside it, which
            // a list cannot read — and `activePlugins` is null rather than empty there, so
            // this correctly leaves the current selection alone instead of clearing it.
            if (Array.isArray(row.activePlugins)) {
              // The project's saved set is authoritative about the plugins it MENTIONS —
              // including the user having turned a codec off. It says nothing at all about
              // a plugin that did not exist when it was written, and treating that silence
              // as "off" is the inference #157 removed everywhere else: a built-in shipped
              // after this project was last saved would arrive invisible, with no way for
              // the user to know it was there to look for.
              const mentioned = new Set(row.activePlugins);
              const speaksFor = (x) => mentioned.has(x.key) || (x.id && mentioned.has(x.id));
              this.#picker.setSelected(
                list.filter((x) => (speaksFor(x) ? true : x.activated)).map((x) => x.key),
              );
            }
          },
        }));

        // Managing projects should not require opening one first (#167): "having to start a
        // project to delete or rename a saved project seems odd". It is the same dialog the
        // File menu opens, with the same verbs — `projectActions` keys off `row.isOpen`,
        // which is simply false for every row when nothing is open, so each one correctly
        // offers Open / Rename / Delete.
        if (this.#openManager) {
          const manage = document.createElement('button');
          manage.type = 'button';
          manage.className = 'ctl__manage';
          manage.textContent = 'Manage projects…';
          manage.addEventListener('click', () => { void this.#openManager('recents'); });
          projBox.append(manage);
        }
      }
    }

    overlay.querySelector('.ctl__aboutbtn')?.addEventListener('click', () => this.#openAbout(overlay));
    overlay.querySelector('.ctl__howto').addEventListener('click', () => showGettingAround());
    overlay.querySelector('.ctl__caveats').addEventListener('click', () => showCaveats());
    this.#renderHosted(overlay);
    this.#renderOffline(overlay);
    this.#renderInstallHint(overlay);
    overlay.querySelector('.ctl__start').addEventListener('click', () => this.#start(reopen));

    // Reopened over a live session: allow dismissing without choosing/reloading a
    // source — Cancel button + Escape just close the overlay and return to the current
    // project unchanged. (On first load there's nothing to go back to, so no Cancel.)
    if (reopen) {
      overlay.querySelector('.ctl__cancel')?.addEventListener('click', () => this.#close());
      this.#onKey = (e) => { if (e.key === 'Escape') this.#close(); };
      document.addEventListener('keydown', this.#onKey);
    }

    return new Promise((resolve) => { this.#resolve = resolve; });
  }

  /** What the picker currently has ticked — empty before it is mounted, which is the only
   * state where the launcher has no screen to be authoritative about. */
  #chosenKeys() {
    return this.#picker ? this.#picker.selected : new Set();
  }

  /** Diff the desired selection against current load state and apply live — the
   * picker is authoritative (importers/exporters default ON via #defaultSelection,
   * but a deselect sticks). Delegates to the shared PluginManager primitive that
   * per-project plugin restore also uses; accepts keys (UI) or ids (presets). */
  async #applySelection(desiredKeysOrIds) {
    await this.#plugins.applyActivatedSet(desiredKeysOrIds);
  }

  /** Open a saved project by name (case-insensitive) — the `?launch=<name>` bypass.
   * Restores the project's data *and* its saved plugin set.
   * @param {string} name
   * @returns {Promise<boolean>} whether a matching project was found & opened. */
  async openProjectByName(name) {
    if (!this.#projects) return false;
    let saved = [];
    try {
      saved = await this.#projects.listProjects();
    } catch {
      return false;
    }
    const want = String(name).trim().toLowerCase();
    // Local projects only: this opens by id, and a remembered location has none — it is
    // reached through its backend. A `?launch=<name>` that matched a folder project would
    // otherwise find it and then fail to open it.
    const match = saved.find(
      (p) => p.kind === 'opfs' && String(p.name).trim().toLowerCase() === want,
    );
    if (!match) return false;
    await this.#projects.openProject(match.projectId); // full restore (data + its plugins)
    markSeen();
    return true;
  }

  async #start(reopen) {
    const startBtn = this.#root.querySelector('.ctl__start');
    startBtn.disabled = true;
    startBtn.textContent = 'Starting…';
    try {
      if (this.#pendingBackend) {
        // A backend that needed a gesture — this Start click IS the gesture, which is the
        // only reason it waited. Opening restores the project and its own plugin set, so
        // the picker's plugin selection is deliberately not applied over it.
        await this.#openBackend?.(this.#pendingBackend);
      } else if (this.#pendingProject && this.#projects) {
        // Open the chosen project's data + workspace state FIRST, *then* apply the
        // picker's selection. Order matters: applying the selection mounts workspace
        // tabs, and a workspace plugin reads its state on mount — so the workspace
        // store must already be hydrated, or it mounts empty and its first autosave
        // clobbers the restored blob (the CAQDAS codebook-loss bug). The picker's
        // plugin set is still authoritative (applied last); the project's own plugin
        // restore is skipped.
        await this.#projects.openProject(this.#pendingProject.id, { applyPlugins: false });
        await this.#applySelection(this.#chosenKeys());
      } else {
        if (this.#pendingSource || !reopen) {
          // Load data + seed workspace state BEFORE activating plugins, so a
          // workspace plugin's mount() finds pre-seeded state (same ordering
          // guarantee as the project-open path above).
          const doLoad = async () => {
            if (reopen) await this.#projects?.newProject?.();
            await this.#loadSource(this.#pendingSource || 'blank');
          };
          if (this.#projects?.loadingSeed) await this.#projects.loadingSeed(doLoad);
          else await doLoad();
        }
        await this.#applySelection(this.#chosenKeys());
      }
      markSeen();
    } catch (err) {
      console.error('Launcher start failed', err);
      // Never close into a broken/half-loaded state: drop to a clean project so
      // the app is usable. (openProject already self-recovers on a damaged
      // project; this is the backstop for any other start failure.)
      try {
        await this.#projects?.newProject?.();
      } catch {
        /* best-effort */
      }
    }
    this.#close();
  }

  #close() {
    // Null the root FIRST: `dialog.close()` fires a `close` event wired back to this
    // method, so without that the teardown would re-enter and double-resolve.
    const root = this.#root;
    this.#root = null;
    if (!root) return;
    if (this.#onKey) { document.removeEventListener('keydown', this.#onKey); this.#onKey = null; }
    if (root.open) root.close();
    root.remove();
    this.#pendingSource = null;
    this.#pendingProject = null;
    this.#pendingBackend = null;
    this.#picker = null; // a reopen builds a fresh one from the catalogue as it is then
    const r = this.#resolve; this.#resolve = null;
    r?.();
  }

  /**
   * "Hosted by …" — shown **only when this deployment's settings file actually applied**.
   *
   * Two audiences, one line (owner, 2026-09-27). For whoever set the deployment up it is the
   * only feedback that `deploy.json` was found and read: a console warning is not feedback,
   * because the person who edited the file is not watching a console. For everyone else it
   * answers "am I on my university's install or the public one?" — and the stock build showing
   * nothing is the honest answer for the stock build.
   *
   * Deliberately not a binary. A file can apply and still have had fields thrown out, and
   * saying "hosted by X" while silently ignoring half their settings would be the worse lie of
   * the two, so a dropped field gets its own line, tappable for the details. (Tappable, not a
   * tooltip — see the hover lesson from #177.)
   */
  /**
   * The About rail as a modal — the small-screen arrangement of the third column.
   *
   * The owner's order for the stacked launcher is *header, about, projects (with demos),
   * plugins*, with About as a **button that opens a modal** rather than a block in the
   * stack: it holds the pitch, How-to, Caveats, the hosted-by line, the offline pre-cache
   * controls and the install hint, and all of that between the header and the projects
   * would push Start two screens down.
   *
   * The rail ELEMENT is moved, not copied. `#renderOffline` and friends closed over their
   * boxes when the launcher opened, so a moved node keeps its progress bars and its live
   * controls — and there is no second copy of the About content to drift from the first.
   * It goes back where it came from on close, so toggling the mode mid-session is safe.
   *
   * The dialog lives INSIDE the launcher overlay, which keeps it in the same top-layer
   * stack and keeps `overlay.querySelector('.ctl__offline')` true for anything that looks
   * later.
   */
  #openAbout(overlay) {
    const rail = overlay.querySelector('.ctl__about');
    if (!rail) return;
    const home = rail.parentElement;
    const next = rail.nextSibling;
    const dialog = document.createElement('dialog');
    dialog.className = 'ctl__aboutmodal';
    const head = el('div', { class: 'ctl__aboutmodalbar' });
    head.append(el('span', { text: 'About CrossTab', class: 'ctl__aboutmodaltitle' }));
    const close = el('button', { text: 'Done', class: 'ctl__start ctl__aboutdone' });
    close.type = 'button';
    head.append(close);
    dialog.append(head, rail);
    // Put the rail back before the dialog goes, so the full layout always has its column.
    // Idempotent, and driven from BOTH the button and the close event, because losing the
    // event would otherwise lose the About column for the rest of the session — and a
    // `close` event is exactly the thing that goes missing (a backgrounded tab swallows it;
    // the Escape key, a form submit and a script `close()` are three different paths into it).
    const restore = () => {
      if (rail.parentElement === dialog) home.insertBefore(rail, next);
      dialog.remove();
    };
    dialog.addEventListener('close', restore);
    close.addEventListener('click', () => { dialog.close(); restore(); });
    overlay.append(dialog);
    dialog.showModal();
  }

  #renderHosted(overlay) {
    const box = overlay.querySelector('.ctl__hosted');
    if (!box) return;
    const cfg = deployConfig();
    // ONE source. This line used to merge the config's list with a copy the caller had
    // composed from the same place, so every settings problem was reported twice (owner,
    // 2026-09-27, with one bad field showing as “two settings ignored”).
    const issues = cfg.issues || [];
    // No settings file: no claim. Absence is what tells you this is the stock build.
    if (!cfg.applied && !issues.length) return;

    box.replaceChildren();
    box.hidden = false;
    box.append(el('div', { text: 'This install', class: 'ctl__railhead' }));

    const who = cfg.siteName || hostLabel();
    const line = el('p');
    line.append(document.createTextNode('Hosted by '));
    line.append(el('span', { text: who, class: 'ctl__hostedwho' }));
    box.append(line);

    if (issues.length) {
      const warn = el('button', { text: `⚠ ${issues.length} deployment setting${issues.length === 1 ? ' was' : 's were'} ignored — see why`, class: 'ctl__hostedwarn' });
      warn.type = 'button';
      warn.addEventListener('click', () => showDeployIssues(issues));
      box.append(warn);
    }
  }

  /**
   * Fetch the R packages the CURRENT selection needs, in the background (#232).
   *
   * The annoyance this removes, in the owner's words: the first click of a menu item
   * stalls while its R packages download. Everything needed already existed —
   * `rPackagesForKeys` turns selected plugins into package names and `OfflineManager`
   * knows how to walk a dependency closure — it just only ever ran behind the
   * "Make available offline" button. Here it runs while the launcher is still open,
   * which is time the user was going to spend reading the start screen anyway.
   *
   * **Follows the selection, not the catalogue.** The curated default needs 11 packages
   * (~25 MB, most of it stringi); every plugin at once would be 181 and far more. One
   * is a reasonable thing to do quietly in the background and the other is not, so the
   * prefetch is scoped to what the user has actually ticked.
   *
   * Three properties that keep it unobtrusive:
   *
   *  - **Superseded, not queued.** Each tick aborts the previous warm. Without that,
   *    ticking six plugins starts six overlapping closure walks.
   *  - **Debounced**, because a tick is a click and clicks come in bursts.
   *  - **Silent when there is nothing to do.** Already-cached packages are skipped
   *    without a request, so a returning device says "ready" immediately rather than
   *    after a pointless pass over 11 URLs.
   *
   * Failure is not reported as failure. A device with no network is not broken, it is
   * a device whose packages will download when first used — which is the behaviour
   * that existed before this.
   */
  #warmSelectedPackages(selected) {
    if (!this.#offline?.warmPackages || !this.#plugins?.rPackagesForKeys) return;
    this.#warmAbort?.abort();
    clearTimeout(this.#warmTimer);
    const ctrl = new AbortController();
    this.#warmAbort = ctrl;
    /** Report into the one indicator (#235) unless this warm has been superseded. */
    const phase = (p, done = 0, total = 0) => {
      if (ctrl.signal.aborted) return;
      this.#updateFacts.packages = { phase: p, done, total };
      this.#renderUpdate();
    };

    this.#warmTimer = setTimeout(async () => {
      let wanted = [];
      try {
        // The selection's packages PLUS the host's own. nanoparquet is installed by
        // the parquet bridge rather than declared by any plugin, so it is invisible to
        // rPackagesForKeys — and it was the one package guaranteed to stall, because
        // the app reaches for it the first time a dataset crosses into R.
        wanted = [...new Set([
          ...this.#plugins.rPackagesForKeys([...(selected || [])]),
          ...HOST_R_PACKAGES,
        ])];
      } catch { return; }
      // Nothing selected needs R. That is not 'ready' — nothing was checked, and
      // 'ready' is what lets the indicator claim "fully updated".
      if (!wanted.length) { phase('idle'); return; }
      phase('resolving');
      try {
        const r = await this.#offline.warmPackages(wanted, {
          signal: ctrl.signal,
          onProgress: (kind, done, total) => {
            if (kind === 'fetching' && total) phase('fetching', done, total);
          },
        });
        // "Ready" is only claimed when nothing failed, because the indicator turns it
        // into "fully updated". A partial warm reverts to saying nothing about R
        // rather than promising something it did not do.
        phase(r.ok ? 'ready' : 'idle');
      } catch {
        phase('idle');
      }
    }, 400);
  }

  /**
   * Paint the one updatedness line from {@link #updateFacts}.
   *
   * Everything about WHAT to say lives in `updateSummary`, which is pure and tested;
   * this only puts the result on screen. The split exists because the precedence
   * between "an update is available" and "R packages are downloading" is a judgement
   * that wants a test, and a judgement buried in a DOM-writing method does not get one.
   */
  #renderUpdate() {
    const root = this.#root;
    if (!root) return;
    const btn = root.querySelector('.ctl__update');
    const line = root.querySelector('.ctl__updatestatus');
    const header = root.querySelector('.ctl__header');
    if (!btn) return;
    const s = updateSummary(this.#updateFacts);
    if (header) header.dataset.update = s.state;
    if (line) line.textContent = s.text;
    // `hidden` and not a class: a pinned build has no button at all, and a disabled
    // one still reads as "there is an update control here, it is just broken".
    btn.hidden = !s.button;
    if (s.button) btn.textContent = s.button;
    btn.disabled = s.action === null;
    btn.classList.toggle('is-update', s.state === 'behind' || s.state === 'restart');
    btn.dataset.action = s.action || '';
  }

  /**
   * Wire the launcher's update strip: the running build's date, and the one indicator.
   *
   * What it is allowed to claim is the whole point — see `update-state.js`. This method
   * only gathers: the pinned flag, the three build stamps, and (later, from the package
   * warm) whether the R index was re-read.
   */
  async #initUpdateArea(overlay) {
    const elBuild = overlay.querySelector('.ctl__build');
    const btn = overlay.querySelector('.ctl__update');
    if (!btn) return;
    btn.addEventListener('click', () => {
      // One button, three jobs, decided by the state that drew it. 'reload' is the
      // cheap one: the new code is already on the device, so there is nothing to fetch.
      if (btn.dataset.action === 'reload') { window.location.reload(); return; }
      void checkForUpdates(btn, elBuild);
    });

    this.#updateFacts.pinned = pinnedLabel();
    this.#updateFacts.checking = true;
    this.#renderUpdate();

    // The worker can tell us a newer build landed at any point, including while this
    // screen is open — a revalidate started during boot and finishes when it finishes.
    // Without this the launcher would hold whatever it concluded at open time, which on
    // an installed app is the one case that needs correcting.
    onShellUpdate(() => {
      this.#updateFacts.shellUpdated = true;
      this.#renderUpdate();
    });

    const running = await runningBuildStamp();
    if (elBuild) {
      const f = formatBuildTime(running);
      elBuild.textContent = f ? `This version: ${f}` : 'This version: (unknown)';
    }
    // A pinned build does not phone home to ask whether it is old. It knows.
    if (this.#updateFacts.pinned) { this.#updateFacts.checking = false; this.#renderUpdate(); return; }

    const shell = await readShell();
    Object.assign(this.#updateFacts, shell, { checking: false });
    this.#renderUpdate();
  }

  /** Render the "Make available offline" control (installed-PWA offline caching).
   * Stays hidden when unsupported (no service worker / Cache API). */
  async #renderOffline(overlay) {
    const box = overlay.querySelector('.ctl__offline');
    if (!box || !this.#offline?.supported) return;

    const draw = (status) => {
      box.replaceChildren();
      box.append(el('div', { text: 'Offline', class: 'ctl__railhead' }));
      // Everything caches as you use it (#92): the app shell and each analysis's R
      // engine/packages are kept the first time they're fetched — no opt-in. So the
      // control below is only about PRE-caching the toolkit ahead of time (for stuff
      // you haven't run yet — a flight, an air-gapped machine).
      box.append(el('div', { text: '✓ Works offline automatically', class: 'ctl__offlineok' }));
      box.append(el('p', { text: 'CrossTab and every analysis you run are cached as you use them — so whatever you’ve used already works with no connection. Pre-cache the rest (analyses you haven’t opened yet) for a flight or an air-gapped machine:', class: 'ctl__offlinehint' }));
      const prog = el('div', { class: 'ctl__offlineprog' });

      // Run enable() for the chosen scope; disable the buttons + stream progress.
      const run = async (opts, btns) => {
        btns.forEach((b) => (b.disabled = true));
        try {
          await this.#offline.enable((t) => { prog.textContent = t; }, opts);
          draw(await this.#offline.status());
        } catch (err) {
          prog.textContent = `Couldn’t enable: ${err.message}`;
          btns.forEach((b) => (b.disabled = false));
        }
      };
      // Packages for the *selected* (ticked) plugins — they aren't loaded until
      // Start, so we resolve them by key here.
      const selectedPackages = () => this.#plugins.rPackagesForKeys([...this.#chosenKeys()]);

      if (status.enabled) {
        const size = status.bytes ? ` · ~${(status.bytes / 1048576).toFixed(0)} MB` : '';
        const files = status.count ? ` (${status.count} files${size})` : '';
        box.append(el('div', { text: `✓ Full toolkit pre-cached for offline${files}`, class: 'ctl__offlineok' }));
        // Smart caching: the worker keeps caching new packages/assets as you use
        // features. Offer the plan-ahead "cache the whole toolkit" top-up too.
        box.append(el('p', { text: 'More gets cached automatically as you use features. Or top up the full toolkit now:', class: 'ctl__offlinehint' }));
        const allBtn = el('button', { text: '⬇ Cache all plugins', class: 'ctl__offlinebtn' });
        allBtn.type = 'button';
        const rm = el('button', { text: 'Remove offline data', class: 'ctl__offlinealt' });
        rm.type = 'button';
        allBtn.addEventListener('click', () => run({ allPlugins: true }, [allBtn, rm]));
        rm.addEventListener('click', async () => {
          rm.disabled = true;
          try { await this.#offline.disable(); } catch { /* ignore */ }
          draw(await this.#offline.status());
        });
        box.append(allBtn, prog, rm);
      } else {
        // Primary action caches the plugins you've selected (the set you'll actually
        // load); the subordinate link extends that to every plugin in the catalogue.
        const btn = el('button', { text: '⬇ Pre-cache selected plugins', class: 'ctl__offlinebtn' });
        btn.type = 'button';
        btn.title = 'Download the selected plugins and their R packages now, so they work with no connection.';
        const allBtn = el('button', { text: 'Or pre-cache all plugins (larger download)', class: 'ctl__offlinealt' });
        allBtn.type = 'button';
        allBtn.title = 'Also cache plugins you haven’t selected — a bigger download.';
        btn.addEventListener('click', () => run({ packages: selectedPackages() }, [btn, allBtn]));
        allBtn.addEventListener('click', () => run({ allPlugins: true }, [btn, allBtn]));
        box.append(btn, allBtn, prog);
      }
    };

    try {
      draw(await this.#offline.status());
      box.hidden = false;
    } catch {
      box.hidden = true;
    }
  }

  /** Recommend installing on the platforms where "Add to Home Screen" is the idiom
   * AND it materially helps — iOS/iPadOS (Safari's ~7-day tab-eviction of stored
   * data, incl. OPFS projects) and Android/ChromeOS. Deliberately keyed off the
   * platform (UA), NOT a generic touch heuristic: a desktop with a touchscreen has
   * a mouse as its primary pointer and shouldn't be nagged. Hidden when already
   * running standalone. */
  #renderInstallHint(overlay) {
    const box = overlay.querySelector('.ctl__install');
    if (!box) return;
    const standalone =
      window.navigator.standalone === true ||
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    const ua = navigator.userAgent || '';
    const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/.test(ua);
    const isCrOS = /CrOS/.test(ua);
    if (standalone || !(isIOS || isAndroid || isCrOS)) return;

    const head = isCrOS ? 'install CrossTab as an app' : 'add CrossTab to your Home Screen';
    // The ~7-day eviction is iOS/Safari-specific; elsewhere it's about convenience
    // + more durable storage, so the reason is platform-accurate.
    const why = isIOS
      ? 'In a browser tab, mobile Safari can erase a site’s stored data — your <strong>saved projects and datasets</strong>, plus any offline cache — after about a week without opening it. Installed, your work stays put, it launches full-screen, and it’s ready offline in the field.'
      : 'Installing keeps CrossTab one tap away, launches it full-screen, and makes its offline storage more durable — so your <strong>saved projects</strong> and cache stick around.';
    const how = isIOS
      ? 'Tap the Share button, then “Add to Home Screen.”'
      : 'Open your browser’s menu, then “Install app” / “Add to Home screen.”';
    box.innerHTML = `
      <div class="ctl__installhead">📲 For best results, ${head}.</div>
      <details class="ctl__installwhy">
        <summary>Why?</summary>
        <p>${why}</p>
        <p class="ctl__installhow">${how}</p>
      </details>`;
    box.hidden = false;
  }

}

// --- helpers ----------------------------------------------------------------

function markSeen() {
  seenSetting.set('1'); // its own try/catch — storage off just means it is not remembered
}

/** Post a one-shot message to the active service worker and await its reply (or null
 * on no controller / timeout). Drives the SW's `refresh-shell`. */
function swMessage(type, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const ctrl = navigator.serviceWorker?.controller;
    if (!ctrl) { resolve(null); return; }
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => finish(e.data);
    setTimeout(() => finish(null), timeoutMs);
    try { ctrl.postMessage({ type }, [ch.port2]); } catch { finish(null); }
  });
}

/** Manual "Check for updates" for installed (Home Screen) PWAs, which have no browser
 * refresh button. No cleverness, no build-number comparison: when the user asks to
 * check, we actually go fetch the files and reload into them. Specifically:
 *  1. `reg.update()` — pick up a changed service worker if there is one.
 *  2. `refresh-shell` — tell the SW to RE-FETCH every cached same-origin app file from
 *     the network (cache:'reload'), replacing the cached copies. This is what makes an
 *     app-code deploy (which doesn't touch sw.js, so no new worker) actually arrive.
 *  3. Drop the persisted plugin catalog so the next boot RE-PROBES every plugin from
 *     its (now-refreshed) file — not from the cached index. So new/changed plugins
 *     show up without needing a catalog-version bump.
 *  4. Always reload. The user asked to check; they get fresh code, every time.
 * Only network state gates it (offline → can't fetch). */
async function checkForUpdates(btn, elBuild) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Checking…';
  const restore = (msg) => {
    btn.textContent = msg;
    setTimeout(() => { btn.textContent = original; btn.disabled = false; }, 2600);
  };
  if (offlineNow()) { restore(isWorkOffline() ? 'Working offline — not checking' : 'Offline — connect to check'); return; }
  try {
    const reg = await navigator.serviceWorker?.getRegistration?.();
    await reg?.update?.().catch(() => {});
    btn.textContent = 'Fetching latest…';
    await swMessage('refresh-shell'); // re-fetch all cached same-origin files from network
    // Force a full plugin re-probe on the next boot (read the files, not the cached
    // catalog index) — keep in sync with plugin-manager.js LS_CATALOG.
    try { localStorage.removeItem('crosstab.plugins.catalog'); } catch { /* ignore */ }
    btn.textContent = 'Reloading…';
    // Strip the one-shot `?launch=` deep link before reloading: it's a bypass that
    // auto-applies a preset (e.g. demo-qual) and skips the launcher, so keeping it in the
    // URL would re-fire on the update reload and dump the user back into the demo instead
    // of the launcher they just used. replace() so the cleaned URL doesn't add history.
    const u = new URL(window.location.href);
    u.searchParams.delete('launch');
    setTimeout(() => window.location.replace(u.toString()), 350);
  } catch {
    restore('Check failed — try again');
  }
}

function SHELL_HTML(reopen) {
  return `
    <div class="ctl__card">
      <div class="ctl__header">
        <div class="ctl__brand">CrossTab</div>
        <div class="ctl__tagline">Statistics for everyone, every device, everywhere</div>
        <div class="ctl__prerelease" role="note">⚠ Pre-release software — updates may break your saved projects. Keep your own copies of anything that matters.</div>
        <div class="ctl__build" title="The build your device is running right now (the loaded files' last-modified time).">This version: …</div>
        <div class="ctl__updatestatus" role="status" aria-live="polite"></div>
        <button type="button" class="ctl__update" title="Re-fetch the latest files from the server and reload into them. Useful as an installed app (Home Screen), where there's no browser refresh button.">Check for updates</button>
      </div>
      <div class="ctl__body">
        <button type="button" class="ctl__aboutbtn">About CrossTab, offline use &amp; how to →</button>
        <aside class="ctl__library">
          <div class="ctl__railhead">Start from</div>
          <button type="button" class="ctl__source" data-source="blank">Start blank</button>
          <button type="button" class="ctl__source" data-source="demo-quant">Demo · quantitative</button>
          <button type="button" class="ctl__source" data-source="demo-qual">Demo · qualitative</button>
          <button type="button" class="ctl__source" data-source="demo-spatial">Demo · spatial</button>
          <div class="ctl__railnote">Or import your own data once you're in.</div>
          <div class="ctl__railhead ctl__railhead--projects" hidden>Projects</div>
          <div class="ctl__projects"></div>
        </aside>
        <section class="ctl__center">
          <span class="ctl__indicator" id="ctl-progress" role="status" aria-live="polite">Loading…</span>
          <div class="ctl__picker"></div>
        </section>
        <aside class="ctl__about">
          <div class="ctl__railhead">About</div>
          <p>CrossTab is free, open-source software. Your <strong>data never leaves your device</strong> — every analysis runs locally in your browser.</p>
          <p>All plugin code is inspectable, and <strong>all plugins are equal</strong> — you're encouraged to write your own.</p>
          <button type="button" class="ctl__howto">How to use →</button>
          <button type="button" class="ctl__howto ctl__caveats">Caveats &amp; limits →</button>
          <div class="ctl__hosted" hidden></div>
          <div class="ctl__offline" hidden></div>
          <div class="ctl__install" hidden></div>
        </aside>
      </div>
      <div class="ctl__footer">
        ${reopen ? '<button type="button" class="ctl__cancel">← Back to project</button>' : ''}
        <button type="button" class="ctl__start">${reopen ? 'Apply changes' : 'Start CrossTab'}</button>
      </div>
    </div>`;
}

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const s = document.createElement('style');
  s.textContent = `
    /* A <dialog>: the UA supplies the top layer and the scrim, so this only sizes
       the box. The display property MUST stay off the base rule — a dialog is
       display:none until open, and an author display here would pin it open forever
       (same trap as an author display on a hidden-toggled element). */
    .ctl { position: fixed; inset: 0; z-index: 2000; padding: 16px;
      width: 100%; height: 100%; max-width: 100%; max-height: 100%;
      border: 0; background: transparent; overflow: hidden; }
    .ctl[open] { display: flex; align-items: center; justify-content: center; }
    .ctl::backdrop { background: rgba(20,28,38,.55); }
    /* Wide enough that the plugin picker in the middle gets as much room as it does in
       Edit ▸ Plugins, where it has no rails to pay for. The card spends 440px on the two
       rails plus 54px of padding and borders, so matching that surface's 838px grid takes
       1332px and clearing the longest name in the catalogue takes 1400px — measured, with
       35 of 71 names clipped at the old 1040px. Narrower windows are handled by the
       picker itself, which drops to one column on its own width (plugin-picker.js). */
    .ctl__card { background: var(--bg, #f7f8fa); width: min(1400px, 96vw); max-height: 94vh;
      border-radius: 14px; box-shadow: 0 24px 70px rgba(0,0,0,.4); display: flex; flex-direction: column; overflow: hidden; }
    .ctl__header { background: var(--bar, #2c3e50); color: var(--bar-fg, #ecf0f1); padding: 18px 24px; text-align: center; }
    .ctl__brand { font-size: 26px; font-weight: 800; letter-spacing: .04em; }
    .ctl__tagline { font-size: 13px; opacity: .85; margin-top: 2px; }
    /* Louder than the tagline, quieter than a modal: the header is the one place every
       user passes through, and "your data might not survive an update" is a thing they
       should learn BEFORE committing a term's work, not after. Amber on the dark header
       rather than red — nothing is broken, it is a statement about the road ahead.
       #ffd48a on the #2c3e50 header (--bar) measures 7.86:1. */
    .ctl__prerelease {
      font-size: 12px; line-height: 1.4; margin-top: 8px; color: #ffd48a;
      max-width: 62ch; margin-left: auto; margin-right: auto;
    }
    .ctl__build { font-size: 11px; opacity: .55; margin-top: 4px; font-variant-numeric: tabular-nums; }
    .ctl__update { font: inherit; font-size: 11px; margin-top: 6px; padding: 4px 10px; cursor: pointer;
      /* Sits on the dark bar (#2c3e50): the accent has to LIGHTEN here to reach 4.5:1,
         which is why a global darken made this one worse rather than better. */
      color: #66aedd; background: transparent; border: 1px solid var(--line, #d8dde2);
      border-radius: 6px; min-height: 30px; }
    .ctl__update:hover { background: #eef5fb; }
    .ctl__update:disabled { opacity: .6; cursor: default; }
    /* Update status line: colour tracks the state set on the header (data-update).
       Greens/ambers are chosen to read on the dark #2c3e50 bar. */
    .ctl__updatestatus { font-size: 12px; font-weight: 600; margin-top: 6px; min-height: 15px; }
    .ctl__header[data-update="current"] .ctl__updatestatus { color: #7ddca4; }
    .ctl__header[data-update="behind"]  .ctl__updatestatus { color: #ffd48a; }
    /* Restart wears the same colour as "update available" because it is the same news
       one step further along, and both want the eye. Pinned is deliberately quiet —
       it is a standing fact about this build, not something to act on. */
    .ctl__header[data-update="restart"] .ctl__updatestatus { color: #ffd48a; }
    .ctl__header[data-update="pinned"]  .ctl__updatestatus { color: #cfd8e3; opacity: .85; }
    .ctl__header[data-update="packages"] .ctl__updatestatus { opacity: .7; }
    .ctl__header[data-update="checking"] .ctl__updatestatus,
    .ctl__header[data-update="offline"] .ctl__updatestatus { opacity: .6; }
    /* "Get updates" (behind) is the one time this button is an action to take, so fill
       it; every other state keeps the quiet outline (an available escape hatch). */
    .ctl__update.is-update { color: #fff; background: #2f6f9f; border-color: #2f6f9f; }
    .ctl__update.is-update:hover { background: #357cb0; }
    .ctl__body { display: flex; min-height: 0; flex: 1; }
    .ctl__library, .ctl__about { flex: 0 0 200px; padding: 16px; overflow-y: auto; }
    /* The projects rail is wider than the About rail, and matches the workspace
       sidebar (240px) exactly — because since 2026-10-10 it is the SAME component.
       At 200px it had 152px of usable width and the project line wrapped to two,
       making every row three lines tall; 240px gives 208px, which the longest
       realistic line (202px) clears. Measured, not guessed. */
    .ctl__library { flex-basis: 240px; }
    .ctl__about { border-left: 1px solid var(--line, #d8dde2); font-size: 13px; color: #41505e; }
    .ctl__about p { margin: 0 0 10px; }
    .ctl__library { border-right: 1px solid var(--line, #d8dde2); }
    .ctl__railhead { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #646e77; margin: 0 0 8px; }
    .ctl__railnote { font-size: 12px; color: #687381; margin-top: 12px; }
    .ctl__railhead--projects { margin-top: 16px; }
    .ctl__source--project { font-size: 13px; }
    .ctl__projects:empty { display: none; }
    /* The rail borrows the shared project row (project-list.js), which is styled globally
       in index.html as .proj__ds* rules. Only the picked state is launcher-specific: this
       STAGES a choice that Start commits, which the sidebar's does not, so it needs the
       same "this is what Start will do" emphasis the source buttons carry. */
    .ctl__projects .proj__ds { border: 1px solid transparent; }
    .ctl__projects .proj__ds.is-picked {
      border-color: var(--accent, #2572a5); background: #e6f0fa;
    }
    .ctl__projects .proj__ds.is-picked .proj__ds-name { font-weight: 700; }
    .ctl__manage {
      display: block; width: 100%; text-align: left; font: inherit; font-size: 13px;
      margin-top: 6px; padding: 8px 10px; border: 1px dashed var(--line, #d8dde2);
      border-radius: 8px; background: none; color: #41505e; cursor: pointer;
    }
    .ctl__manage:hover { background: #eef5fb; color: #1a1a1a; }
    .ctl__source { display: block; width: 100%; text-align: left; font: inherit; font-size: 14px;
      padding: 10px 12px; margin: 0 0 6px; border: 1px solid var(--line, #d8dde2); border-radius: 8px; background: #fff; cursor: pointer; }
    .ctl__source:hover { background: #eef5fb; }
    .ctl__source.is-active { border-color: var(--accent, #2572a5); background: #e6f0fa; font-weight: 600; }
    .ctl__center { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 16px; }
    .ctl__indicator { font-size: 12px; color: #646e77; flex: none; min-width: 92px; }
    /* The plugin picker styles itself (core/plugin-picker.js) — the launcher only gives it
       the column. The rules that used to live here were the launcher-side half of one
       screen built twice. */
    .ctl__picker { flex: 1; min-height: 0; display: flex; flex-direction: column; }
    /* Reserves its line whether or not it has text, so the picker does not jump when
       the prefetch starts or finishes. Dimmed by colour and size, never by opacity. */
    .ctl__about .ctl__howto { display: block; font: inherit; font-size: 13px; color: var(--accent, #2572a5); background: none; border: 0; cursor: pointer; padding: 0; }
    .ctl__about .ctl__howto:hover { text-decoration: underline; }
    .ctl__about .ctl__caveats { margin-top: 6px; }
    /* "Hosted by …" — shown only when this deployment's settings file actually applied, so
       its presence is the signal (#185). */
    .ctl__hosted { margin-top: 14px; padding-top: 10px; border-top: 1px solid var(--line, #d8dde2); font-size: 12px; color: #41505e; }
    .ctl__hostedwho { font-weight: 600; }
    .ctl__hostedwarn { display: block; margin-top: 6px; font: inherit; font-size: 12px; text-align: left;
      color: #8a5a00; background: #fdf3e0; border: 1px solid #f0d9ad; border-radius: 6px; padding: 5px 7px; cursor: pointer; }
    .ctl__hostedwarn:hover, .ctl__hostedwarn:focus-visible { background: #f9e9cf; }
    .ctl__issuewhere { color: #6c7882; }
    .ctl__offline { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--line, #d8dde2); }
    .ctl__offlinehint { font-size: 12px; color: #687381; margin: 0 0 8px; }
    .ctl__offlinebtn { font: inherit; font-size: 13px; padding: 7px 10px; width: 100%; cursor: pointer;
      border: 1px solid var(--accent, #2572a5); border-radius: 8px; background: #fff; color: var(--accent, #2572a5); }
    .ctl__offlinebtn:hover { background: #eef5fb; }
    .ctl__offlinebtn:disabled { opacity: .6; cursor: default; }
    .ctl__offlinealt { display: block; width: 100%; margin-top: 6px; font: inherit; font-size: 12px;
      color: var(--accent, #2572a5); background: none; border: 0; cursor: pointer; padding: 2px 0; text-align: center; }
    .ctl__offlinealt:hover { text-decoration: underline; }
    .ctl__offlinealt:disabled { opacity: .6; cursor: default; text-decoration: none; }
    .ctl__offlineprog { font-size: 12px; color: #646e77; margin-top: 6px; min-height: 1em; }
    .ctl__offlineok { font-size: 13px; color: #2e7d32; margin: 0 0 6px; font-weight: 600; }
    .ctl__install { margin-top: 12px; padding: 10px 12px; border: 1px solid var(--accent, #2572a5);
      border-radius: 8px; background: #eef5fb; }
    .ctl__installhead { font-size: 12.5px; color: #1f4e6b; line-height: 1.4; }
    .ctl__installwhy { margin-top: 4px; font-size: 12px; color: #41505e; }
    .ctl__installwhy summary { cursor: pointer; color: var(--accent, #2572a5); width: max-content; }
    .ctl__installwhy p { margin: 6px 0 0; line-height: 1.45; }
    .ctl__installhow { color: #5a6570; }
    .ctl__footer { padding: 12px 24px; border-top: 1px solid var(--line, #d8dde2); display: flex; justify-content: flex-end; gap: 10px; background: #fff; }
    .ctl__cancel { margin-right: auto; font: inherit; font-size: 14px; padding: 10px 18px; cursor: pointer;
      background: #fff; border: 1px solid var(--line, #d8dde2); border-radius: 8px; color: #41505e; }
    .ctl__cancel:hover { background: #eef2f6; }
    .ctl__start { font: inherit; font-size: 15px; font-weight: 600; padding: 10px 28px; border: 0;
      border-radius: 8px; background: var(--accent, #2572a5); color: #fff; cursor: pointer; }
    .ctl__start:not(:disabled):hover { background: #1f6391; }
    /* Dimmed with COLOUR, not opacity — the project rule, and here is what it costs to
       ignore it: at opacity .6 the white label over the accent fill composited to
       1.78:1 against its own button. Unreadable, during the one window where the reader
       is staring at this button wondering why nothing is happening. A disabled control
       is exempt from the contrast rules; the primary action of the loading screen should
       not take the exemption. #3a444e on #c7d0d8 measures 6.35:1, and the grey reads as
       "not yet" at a glance beside the live accent blue.
       The :not(:disabled) on the hover rule above rather than trusting source order: a
       disabled button still MATCHES :hover, it just cannot be clicked.
       (No backticks in here. This sheet IS a template literal, and the first draft of
       this very comment quoted two property names and took the boot down with it.) */
    .ctl__start:disabled { background: #c7d0d8; color: #3a444e; cursor: default; }
    .ctl__howto-body p { margin: 0 0 10px; line-height: 1.5; }
    .ctl__card--landing { width: min(560px, 96vw); }
    .ctl__landingbody { padding: 28px 30px 30px; display: flex; flex-direction: column; align-items: center;
      text-align: center; gap: 16px; background: var(--bg, #f7f8fa); }
    .ctl__landinglead { margin: 0; font-size: 15px; line-height: 1.5; color: #34414e; }
    .ctl__landingfine { margin: 0; font-size: 12px; color: #687381; line-height: 1.45; }
    .ctl__openfolder { font-size: 16px; padding: 12px 32px; }
    .ctl__link { font: inherit; font-size: 13px; background: none; border: 0; color: var(--accent, #2572a5); cursor: pointer; padding: 2px 4px; }
    .ctl__link:hover { text-decoration: underline; }
    /* --- small-screen arrangement (core/screen-mode.js) ---------------------------
       The three columns stack in the owner's order: header, About (a button, opening the
       rail as a modal), Projects-with-demos, then the plugin picker. The BODY scrolls
       rather than the card, which is what keeps Start visible without a sticky rule —
       the footer is outside the scroller. */
    .ctl__aboutbtn { display: none; }
    [data-screen="small"] .ctl__card {
      width: 100%; max-width: 100%; border-radius: 0; /* height comes from the overlay below */
    }
    [data-screen="small"] .ctl__header { padding: 12px 14px; }
    [data-screen="small"] .ctl__brand { font-size: 21px; }
    [data-screen="small"] .ctl__body { flex-direction: column; overflow-y: auto; }
    [data-screen="small"] .ctl__library,
    [data-screen="small"] .ctl__center { flex: none; padding: 12px 14px; }
    [data-screen="small"] .ctl__library { border-right: 0; border-bottom: 1px solid var(--line, #d8dde2); }
    /* The rail moves into the modal when it is opened; hidden here so it is not ALSO a
       block in the stack. Nothing is lost: the button is the way in. */
    [data-screen="small"] .ctl__about { display: none; }
    [data-screen="small"] .ctl__aboutbtn {
      display: block; width: 100%; text-align: left; font: inherit; font-size: 13.5px;
      padding: 11px 14px; border: 0; border-bottom: 1px solid var(--line, #d8dde2);
      background: #eef4fa; color: var(--accent, #2572a5); cursor: pointer;
    }
    /* The picker stops being its own scroll container on a small screen: ONE scroller rather
       than a list that traps a touch drag inside itself, which is the mobile behaviour this
       feature exists to avoid. That rule now lives with the picker (core/plugin-picker.js),
       because it is the picker's behaviour and not the launcher's — it was written here and
       applied everywhere, which is how Edit ▸ Plugins ended up with a list that scrolled
       nowhere and painted its rows over the Done button. What stays here is the launcher's
       half of the bargain: the body is the scrollport the list gives up. */
    [data-screen="small"] .ctl__picker { min-height: 0; }
    /* iOS, measured on the owner's iPhone (2026-10-07): the header sat too high and Start
       too low, which is ONE cause. The launcher is a <dialog> at inset:0, so it escapes the
       safe-area padding <body> already carries, and 100vh on iOS is the LARGE viewport — the
       height with the toolbars retracted. The card was therefore taller than the visible
       area and hung off both ends. Sizing to dvh and padding by the insets makes the card
       exactly the region you can actually see and touch. */
    [data-screen="small"] .ctl {
      height: 100vh; height: 100dvh;
      padding: env(safe-area-inset-top) env(safe-area-inset-right)
               env(safe-area-inset-bottom) env(safe-area-inset-left);
    }
    [data-screen="small"] .ctl__card { max-height: 100%; }
    /* The header is the first thing between you and the app, and on a phone it was most of
       the screen. Same content, tighter — the version line and the update button are the
       parts that can afford to be small. */
    [data-screen="small"] .ctl__tagline,
    [data-screen="small"] .ctl__prerelease { font-size: 12px; }
    [data-screen="small"] .ctl__build,
    [data-screen="small"] .ctl__updatestatus { font-size: 11px; }
    [data-screen="small"] .ctl__update { padding: 5px 10px; font-size: 12px; }
    /* iOS zooms the page when a focused control's text is under 16px, and there is no API to
       zoom back out. The usual trick is maximum-scale=1 in the viewport meta, which kills
       pinch-zoom for everyone and fails WCAG 1.4.4 — so prevent the trigger instead. */
    [data-screen="small"] input,
    [data-screen="small"] select,
    [data-screen="small"] textarea { font-size: 16px; }
    [data-screen="small"] .ctl__footer { padding: 10px 14px; }
    [data-screen="small"] .ctl__start { width: 100%; }
    /* The About rail, as a modal. */
    .ctl__aboutmodal {
      border: 0; border-radius: 12px; padding: 0; width: min(560px, 94vw);
      max-height: 88vh; overflow: auto; background: var(--bg, #f7f8fa);
      box-shadow: 0 24px 70px rgba(0,0,0,.4);
    }
    .ctl__aboutmodal::backdrop { background: rgba(20,28,38,.55); }
    .ctl__aboutmodalbar {
      display: flex; align-items: center; gap: 12px; padding: 10px 14px;
      background: var(--bar, #2c3e50); color: var(--bar-fg, #ecf0f1);
      position: sticky; top: 0; z-index: 1;
    }
    .ctl__aboutmodaltitle { font-weight: 700; flex: 1; }
    .ctl__aboutdone { padding: 7px 14px; font-size: 14px; }
    .ctl__aboutmodal .ctl__about { display: block; border-left: 0; padding: 14px; }`;
  document.head.append(s);
}

/**
 * A one-field modal prompt, in the app's dialog idiom rather than `window.prompt` — which is
 * unstyled, untranslatable, and blocked outright in some embedded contexts.
 *
 * @param {{title: string, label: string, hint?: string, value?: string, confirm?: string}} opts
 * @returns {Promise<string|null>} the trimmed text, or null if cancelled
 */
/** Where this copy is served from, when the deployment did not name itself. */
function hostLabel() {
  try {
    return location.host || 'this site';
  } catch {
    return 'this site';
  }
}

/**
 * The detail behind "N settings were ignored": which field, and why. Every line here is a
 * thing the deployment asked for and did not get, so it names the field exactly as written in
 * the file rather than paraphrasing it.
 */
function showDeployIssues(issues) {
  const d = document.createElement('dialog');
  d.className = 'ct-dialog';
  const form = el('form', { class: 'ct-dialog__form' });
  form.method = 'dialog';
  form.append(el('h2', { text: 'Deployment settings that were ignored', class: 'ct-dialog__title' }));
  form.append(el('p', { text: 'CrossTab read this install’s settings but could not use these. Everything else '
    + 'applied, and anything ignored fell back to the built-in default.', class: 'ct-dialog__hint' }));
  const ul = el('ul', { class: 'ctl__issuelist' });
  ul.style.cssText = 'margin:0 0 14px; padding-left:20px; line-height:1.6; font-size:13px;';
  for (const i of issues) {
    const li = el('li');
    li.append(el('code', { text: i.field }));
    li.append(document.createTextNode(` — ${i.why}`));
    // Where to go and change it. Without this the user is hunting a key by eye through a file
    // full of commented-out examples of the same key (owner, 2026-09-27).
    const at = i.line ? `${i.file || 'deploy.json'} line ${i.line}` : i.file || 'deploy.json';
    li.append(el('span', { text: ` (${at})`, class: 'ctl__issuewhere' }));
    ul.append(li);
  }
  form.append(ul);
  form.append(el('p', { text: 'Fix those lines and reload. docs/DEPLOY.md lists every field and what it '
    + 'accepts.', class: 'ct-dialog__hint' }));
  const menu = el('menu', { class: 'ct-dialog__buttons' });
  const close = el('button', { text: 'Close', class: 'ct-dialog__primary' });
  close.value = 'cancel';
  close.type = 'submit';
  menu.append(close);
  form.append(menu);
  d.append(form);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}
