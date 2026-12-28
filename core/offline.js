/**
 * @file offline.js
 * The page side of "Make available offline" — the installed-PWA path to working
 * with no network (e.g. on a flight). The {@link ./sw.js} service worker does the
 * caching; this drives it: turn caching on, then *warm the runtimes* so their
 * assets flow through the worker and get cached, and report status. Distinct from
 * the air-gapped build ({@link ./assets.js} local mode + docs/OFFLINE.md), which
 * vendors assets at deploy time; this is a one-click runtime opt-in for a normal
 * CDN-hosted install.
 *
 * State lives in the Cache itself (a marker entry) and is read directly from the
 * page via the Cache API — so status never depends on the service worker being
 * reachable. The SW only needs to (a) hydrate "on" from the marker at activation
 * and (b) cache responses while on.
 *
 * Control caveat: a freshly-installed SW is `active` but doesn't control the page
 * that registered it until one reload — and on hosts that already send the
 * isolation headers, the COI shim's reload is skipped, so `clients.claim()` is the
 * only thing that would grab control, and it's unreliable for the current load. So
 * the *first* enable does one reload to gain control, then resumes automatically.
 *
 * Phase 1 (this): app shell + the WASM runtimes (WebR, DuckDB) + the data bridge
 * (nanoparquet); other R packages cache as you use them. Phase 2 will add a
 * guaranteed R-package closure prefetch + richer progress UI.
 */

import { debug } from './debug.js';

const SW_URL = 'sw.js';
// The service worker owns the versioned cache name (`sw.js` CACHE, e.g.
// `crosstab-offline-v3`) and keeps exactly ONE `crosstab-offline-*` cache — older
// versions are purged on its `activate`. The page must NOT hardcode the version:
// doing so skewed badly (the page was pinned to `v1` while the SW had moved to `v3`),
// so `status()` read an empty cache, `disable()` deleted the wrong one, and the
// marker was written where the SW never looks — the whole "offline caching does
// nothing" symptom, even though the SW was caching ~200 entries correctly. Resolve
// the live cache(s) by prefix instead, so a future SW cache-name bump can't desync us.
const CACHE_PREFIX = 'crosstab-offline-';
// Must match sw.js. The worker keeps a small family of synthetic keys under one prefix (the
// offline opt-in marker, the deployment's runtime hosts), so anything that COUNTS cache
// entries has to skip the prefix rather than the one URL it knew about.
const MARKER_PREFIX = 'https://crosstab.local/__';
const MARKER = `${MARKER_PREFIX}offline_enabled__`;

/**
 * File kinds that belong to the app shell.
 *
 * An allow-list rather than "everything same-origin", because `performance` records every
 * byte the page pulled — including a plugin's own `app.web` fetches and any data file a
 * user imported over HTTP. Those are the user's *content*, not the app, and silently
 * copying them into a durable cache is both a privacy surprise and a way to fill a disk.
 */
const SHELL_EXTENSIONS = ['.js', '.mjs', '.css', '.html', '.json', '.svg', '.png', '.ico', '.woff2'];

/**
 * Biggest single file worth topping up (2 MB).
 *
 * This is what keeps a **vendored air-gapped build** from announcing its runtimes: there
 * `vendor/` holds tens of megabytes of WebR/DuckDB `.wasm` and `.data`, same-origin, which
 * would make a background top-up re-download the entire runtime on what might be a metered
 * connection. They are already cached as they are used, which is the right mechanism for
 * payloads that big — this list is for the small files that make up the boot graph.
 *
 * The size comes from the resource timing entry, so it is what the browser actually
 * measured rather than a guess from the extension.
 */
const SHELL_MAX_BYTES = 2 * 1024 * 1024;

/** No message should ever be unbounded; a boot graph is ~130 files, not 2000. */
const SHELL_MAX_URLS = 600;

/**
 * The same-origin shell files this page load actually used, as absolute URLs.
 *
 * Deliberately excludes anything with a query string: the cache keys on the full URL, so a
 * cache-busted or parameterised URL would be stored under a key nothing ever asks for again
 * — pure waste that still counts against the user's quota.
 */
export function collectShellUrls(perf = globalThis.performance, origin = globalThis.location?.origin) {
  const out = [];
  const seen = new Set();
  let entries = [];
  try {
    entries = perf?.getEntriesByType?.('resource') ?? [];
  } catch {
    return [];
  }
  for (const e of entries) {
    const name = String(e?.name || '');
    if (!origin || !name.startsWith(`${origin}/`)) continue;
    let url;
    try {
      url = new URL(name);
    } catch {
      continue;
    }
    if (url.search || url.hash) continue;
    const path = url.pathname.toLowerCase();
    if (!SHELL_EXTENSIONS.some((ext) => path.endsWith(ext))) continue;
    // `transferSize` is 0 for anything already served from a cache, so prefer the
    // decoded/encoded body size and only fall back to what crossed the wire.
    const size = e.encodedBodySize || e.decodedBodySize || e.transferSize || 0;
    if (size > SHELL_MAX_BYTES) continue;
    const clean = url.origin + url.pathname;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= SHELL_MAX_URLS) break;
  }
  return out;
}

/** Live SW offline cache name(s), by prefix (normally exactly one). */
async function offlineCacheNames() {
  try {
    return (await caches.keys()).filter((k) => k.startsWith(CACHE_PREFIX));
  } catch {
    return [];
  }
}
// Survives the one control-gaining reload, so we resume the warm afterwards.
const RESUME_KEY = 'crosstab.offline.resume';
// The WebR binary package repo (CDN mode). The R-minor dir must match the WebR
// build — keep in sync with scripts/vendor-assets.mjs R_VERSION_DIR.
const PKG_REPO = 'https://repo.r-wasm.org/bin/emscripten/contrib/4.6';

/**
 * Transcription-model prefetch (#201). Imported lazily inside the step rather than at
 * module scope: `core/transcribe.js` is a large module that most sessions never touch,
 * and the offline manager is constructed during boot.
 */
const loadTranscribe = () => import('./transcribe.js');

export class OfflineManager {
  #webr;
  #duckdb;
  #plugins;

  /**
   * @param {object} deps
   * @param {import('./webr-manager.js').WebRManager} deps.webr
   * @param {import('./duckdb-manager.js').DuckDBManager} deps.duckdb
   * @param {import('./plugin-manager.js').PluginManager} [deps.plugins] - To learn
   *   which R packages the enabled plugins need (for the offline closure prefetch).
   */
  constructor({ webr, duckdb, plugins }) {
    this.#webr = webr;
    this.#duckdb = duckdb;
    this.#plugins = plugins ?? null;
  }

  /** Whether the browser can do this at all (SW + Cache API). */
  get supported() {
    return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'caches' in self;
  }

  /** Read state straight from the Cache API (no SW round-trip needed):
   * `{ supported, controlled, enabled, runtimeCached, count, bytes }`. `enabled` is
   * the opt-in marker (the full-toolkit pre-cache was run); `runtimeCached` means the
   * R engine is in the cache (possibly just from normal use — #92 cache-as-used), so
   * analyses can run offline even without opting in. */
  async status() {
    if (!this.supported) return { supported: false, controlled: false, enabled: false, runtimeCached: false, count: 0, bytes: 0 };
    let enabled = false;
    let runtimeCached = false;
    let count = 0;
    let bytes = 0;
    try {
      for (const name of await offlineCacheNames()) {
        const c = await caches.open(name);
        for (const req of await c.keys()) {
          if (req.url === MARKER) {
            enabled = true;
            continue;
          }
          if (req.url.startsWith(MARKER_PREFIX)) continue; // the worker's own bookkeeping
          count++;
          // The WebR engine being cached (CDN host or vendored same-origin) is what
          // lets analyses run offline.
          if (/webr\.r-wasm\.org|\/vendor\/webr\//.test(req.url)) runtimeCached = true;
          // Headers only (no body reads) so status stays fast with ~100 MB cached.
          const r = await c.match(req);
          const len = Number(r?.headers.get('content-length') || 0);
          if (len) bytes += len;
        }
      }
    } catch {
      /* Cache API unavailable */
    }
    return { supported: true, controlled: !!navigator.serviceWorker.controller, enabled, runtimeCached, count, bytes };
  }

  /** True once a previous enable() reloaded to gain control — boot calls
   * resumeIfPending() to finish the warm. */
  get hasPendingResume() {
    try {
      return !!sessionStorage.getItem(RESUME_KEY);
    } catch {
      return false;
    }
  }

  /** Tell the service worker whether we're running as a standalone (Home Screen)
   * app, so it serves the app shell cache-first / stale-while-revalidate (instant,
   * flaky-network-proof) instead of network-first. */
  setStandalone(value) {
    if (!navigator.serviceWorker?.controller) return;
    this.#message('set-standalone', { value: !!value }).catch(() => {
      /* not critical */
    });
  }

  /**
   * Tell the worker every same-origin file this launch actually needed, so it can cache
   * the ones it never got to see.
   *
   * **The gap this closes.** The shell caches as it is served — but on a FIRST visit the
   * document is fetched before any worker controls the page, and the modules
   * `core/app.js` imports *directly* start loading in that same window. They go straight
   * to the network, the worker never sees them, and so the most boot-critical slice of
   * the graph is the one slice cache-on-use misses. Measured on a cold profile: 36 of
   * `core/` cached after one launch, 128 after three. They do get picked up on the second
   * launch, so this only ever bit an install-then-immediately-offline sequence — but
   * "install it, then get on the plane" is exactly the sequence an installed app is for.
   *
   * **Why the page is the one that knows.** `performance.getEntriesByType('resource')` is
   * a precise record of what this launch actually loaded, including the files fetched
   * before the worker existed. The worker cannot reconstruct that: it only knows what
   * passed through it. The alternative was hand-listing the boot graph in
   * `SHELL_PRECACHE`, which is a list that rots silently every time an import changes —
   * and a shell list that is quietly wrong is worse than none, because it looks complete.
   *
   * So this follows the same shape as {@link setRuntimeHosts}: the page, which has the
   * answer, hands it over; the worker sanitises, persists and acts on it.
   *
   * **Announced after boot, never during it.** The worker tops up by fetching, and a
   * launch is the worst possible moment to add requests — contention during boot is half
   * of what made the 2026-11-10 hang a hang. Called once the launcher is up and the page
   * is idle, so the top-up only ever runs on a connection that has just demonstrably
   * worked.
   */
  announceShell() {
    if (!navigator.serviceWorker) return;
    const send = () => {
      if (!navigator.serviceWorker.controller) return false;
      const urls = collectShellUrls();
      if (urls.length) {
        this.#message('announce-shell', { urls }).catch(() => {
          /* not critical: the shell still caches as it is served, just a launch later */
        });
      }
      return true;
    };
    if (send()) return;
    // No controller yet — and this is not an edge case to shrug at, it is THE case. A
    // first visit registers the worker during the load it cannot control, which is
    // exactly why the early modules went uncached and why this method exists. Guarding on
    // `controller` and giving up would have skipped the one launch worth announcing.
    navigator.serviceWorker.addEventListener('controllerchange', () => void send(), { once: true });
  }

  /**
   * Tell the service worker which EXTRA hosts this deployment serves its runtimes from
   * (#185 `runtimeHosts`), so their payloads are cached like the built-in CDN's.
   *
   * The worker cannot read `deploy.json` itself — it cannot import `core/`, so it would
   * need a second copy of the tolerant parser and the hostname check, and two copies of one
   * rule is how three separate bugs got shipped in one week. So the page, which has already
   * parsed the file properly, hands over the answer. The worker persists it, meaning the
   * announcement only has to reach it once per deployment, not once per fetch.
   *
   * Announcing an empty list is meaningful: it clears a mirror that has been removed. The
   * built-in hosts are never affected either way.
   *
   * @param {string[]} hosts bare hostnames from the deployment config
   */
  setRuntimeHosts(hosts) {
    if (!navigator.serviceWorker?.controller) return;
    this.#message('set-runtime-hosts', { hosts: Array.isArray(hosts) ? hosts : [] }).catch(() => {
      /* not critical: the built-in runtime hosts are cached regardless */
    });
  }

  /**
   * Turn on offline caching and cache the app + runtimes + the chosen R packages.
   * May reload once the very first time (to put the page under SW control); the
   * warm then resumes on boot with the same package list.
   * @param {(text: string) => void} [onProgress]
   * @param {object} [opts]
   * @param {boolean} [opts.allPlugins] cache every plugin's packages (plan-ahead).
   * @param {string[]} [opts.packages] explicit R-package list (e.g. the launcher's
   *   *selected* plugins, which aren't loaded yet). Takes precedence over allPlugins.
   */
  async enable(onProgress = () => {}, { allPlugins = false, packages = null } = {}) {
    if (!this.supported) throw new Error('This browser can’t cache for offline use.');
    try {
      await navigator.storage?.persist?.();
    } catch {
      /* best effort */
    }
    const wanted = this.#resolveWanted({ allPlugins, packages });
    // Persist "on" now, so it survives a control-gaining reload and the SW hydrates
    // on at its next activation.
    await this.#setMarker();

    if (!navigator.serviceWorker.controller) {
      onProgress('Activating offline support — reloading once…');
      try {
        // Carry the exact package list across the reload (a launcher selection
        // would otherwise be gone after the page reboots).
        sessionStorage.setItem(RESUME_KEY, JSON.stringify({ packages: wanted }));
      } catch {
        /* no sessionStorage — the post-reload resume just won't auto-fire */
      }
      try {
        await navigator.serviceWorker.register(SW_URL);
        await navigator.serviceWorker.ready;
      } catch {
        /* may already be registered */
      }
      location.reload();
      return; // page navigates away
    }

    await this.#runWarm(onProgress, wanted);
  }

  /** Resolve the R-package set to cache: an explicit list wins, else every plugin
   * (allPlugins) or the loaded set; nanoparquet (the host bridge) is always added. */
  #resolveWanted({ allPlugins = false, packages = null } = {}) {
    const set = new Set(['nanoparquet']);
    let pkgs = packages;
    if (!pkgs) {
      try {
        pkgs = allPlugins ? this.#plugins?.allRPackages?.() : this.#plugins?.requiredRPackages?.();
      } catch {
        pkgs = [];
      }
    }
    for (const p of pkgs || []) set.add(p);
    return [...set];
  }

  /** If a prior enable() reloaded to gain control, finish caching now (boot calls
   * this). No-op otherwise. */
  async resumeIfPending(onProgress = () => {}) {
    let payload = null;
    try {
      payload = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null');
    } catch {
      /* ignore */
    }
    if (!payload || !Array.isArray(payload.packages)) return;
    // Keep the flag until we actually have control + finish, so a reload that
    // didn't immediately yield control retries on the next load rather than
    // silently dropping the request.
    if (!navigator.serviceWorker.controller) return;
    try {
      await this.#runWarm(onProgress, payload.packages);
      sessionStorage.removeItem(RESUME_KEY);
    } catch (err) {
      console.warn('[offline] resume warm failed', err);
    }
  }

  /** Turn it off and drop the cache. */
  async disable() {
    try {
      for (const name of await offlineCacheNames()) await caches.delete(name);
    } catch {
      /* ignore */
    }
    if (navigator.serviceWorker?.controller) {
      try {
        await this.#message('offline-disable');
      } catch {
        /* live flag clears on next load anyway */
      }
    }
  }

  // --- internals -------------------------------------------------------------

  /** Cache + warm everything once the page is under SW control.
   * @param {string[]} wantedPackages the resolved R-package set to pre-fetch
   *   (already includes nanoparquet; see #resolveWanted). */
  async #runWarm(onProgress, wantedPackages = []) {
    // Flip the live SW flag (the marker handles persistence across reloads, but the
    // already-running worker needs to be told to start caching this session).
    try {
      await this.#message('offline-enable');
    } catch {
      /* the marker is set; the SW will cache after its next activation regardless */
    }

    // 1) App shell — re-fetch the same-origin files this page loaded (now through
    // the controlling SW). Enumerated from resource timing, so no hardcoded list.
    // PHASE MARKERS. `onProgress` already tells the UI, but a progress string is gone the
    // moment the dialog closes — and this sequence is long, network-bound, and the kind
    // that half-completes: the shell, then a WebR restart to re-fetch the runtime, then a
    // package closure fetched one at a time. "Offline mode says it is on but R does not
    // work" needs to know which of those finished.
    const t0 = Date.now();
    debug('offline', 'warm: caching the app shell', { packages: wantedPackages.length });
    onProgress('Caching the app…');
    await this.#cacheShell();
    debug('offline', 'warm: app shell cached', { ms: Date.now() - t0 });

    // 2) WebR runtime (the big one). It already initialised this session, so a
    // plain preload() wouldn't re-fetch. Restart so its worker re-loads the runtime
    // through the SW. Clears installed R packages (re-installable) but keeps
    // datasets, projects and output — same as the out-of-memory restart.
    onProgress('Caching the R runtime (largest step)…');
    try {
      await this.#webr.restart();
    } catch {
      /* not started yet — fine */
    }
    await this.#webr.preload();

    // 3) Data engine.
    onProgress('Caching the data engine…');
    await this.#duckdb.preload();

    // 4) R packages: pre-fetch the dependency closure of the chosen packages (the
    // selected/enabled plugins, or every plugin) so those analyses run offline
    // without having to have been run online first. We cache the package .tgz files
    // directly (not install them) — so caching many plugins' packages can't OOM the
    // single WebR session.
    await this.#cachePackages(wantedPackages, onProgress);

    // 5) The transcription model (#201). Last because it is optional and the largest
    // single file after the R runtime: if it fails, everything above is already cached
    // and the user has a working offline app minus transcription, which is strictly
    // better than an all-or-nothing warm.
    await this.#cacheTranscriptionModel(onProgress);

    onProgress('Offline ready.');
  }

  /**
   * Pre-fetch the Whisper weights so transcription works offline (#201).
   *
   * **Why this was missing and why it mattered.** `core/offline.js` knew nothing about
   * transcription, so the weights were the one runtime payload outside both this cache and
   * the air-gap vendoring step — while the R packages were inside both. A user ticking
   * "available offline" got their analyses and not their transcription, and found out at
   * the point of use. For the field worker this feature was built for, that is the worst
   * possible moment.
   *
   * **Which model.** The DEFAULT only (`base`, ~73 MB). Caching both would add ~238 MB
   * for a choice most users never change, and caching neither was the bug. A user who
   * switches to `small` gets it cached opportunistically on first use, which is now
   * possible at all because `huggingface.co` became a runtime host in `sw.js` — that was
   * the actual blocker, and it means the weaker guarantee is "run it once online", the
   * same one the R packages had before closures were pre-fetched.
   *
   * **Not fatal.** A failure here is reported and swallowed: the app shell, both runtimes
   * and the R packages are already cached by this point, and taking the whole warm down
   * over an optional model would be a worse answer than an offline app that cannot
   * transcribe.
   *
   * The speaker-diarisation embedder is deliberately NOT pre-fetched — it is only
   * downloaded when someone asks for speakers, and now caches on first use like `small`.
   */
  async #cacheTranscriptionModel(onProgress) {
    onProgress('Caching the transcription model…');
    try {
      const { preloadModel } = await loadTranscribe();
      await preloadModel({ size: 'base', onProgress });
    } catch (err) {
      // Named, not silent: "offline ready" must not claim something this did not do.
      console.warn('[offline] transcription model not cached', err);
      onProgress('Transcription model not cached — transcription will need a connection.');
    }
  }

  /**
   * Fetch the dependency closure of `wanted` R packages so the first analysis that
   * needs one does not stall on a download (#232).
   *
   * Public and separate from {@link enable} on purpose: this is the *launcher's*
   * prefetch, which runs quietly while someone is still choosing plugins, and it must
   * not set the offline marker or touch the app shell. "I warmed some packages" and
   * "this device is prepared to go offline" are different claims and only the second
   * one is a promise.
   *
   * **Already-cached packages are skipped without a request.** The page can read the
   * worker's cache directly, so a returning device does no network work at all and the
   * status can say so immediately rather than after a pointless pass. That matters:
   * the common case is a user who has opened CrossTab before.
   *
   * `signal` supersedes an in-flight warm when the selection changes again — picking
   * plugins is a rapid series of clicks and each one must not start its own download.
   *
   * @param {string[]} wanted package names (not the closure — that is computed here)
   * @param {{onProgress?: (msg: string, done?: number, total?: number) => void,
   *          signal?: AbortSignal}} [opts]
   * @returns {Promise<{fetched: number, skipped: number, failed: number, ok: boolean}>}
   */
  async warmPackages(wanted, { onProgress = () => {}, signal } = {}) {
    const stop = () => signal?.aborted;
    const res = { fetched: 0, skipped: 0, failed: 0, ok: false };
    if (!wanted?.length || stop()) return res;
    const list = await this.#resolveClosure(wanted, onProgress);
    if (!list || stop()) return res;

    // What is already held? One cache open, then a membership test per URL — far
    // cheaper than a fetch each, and it makes "nothing to do" instant.
    let cache = null;
    try { cache = await caches.open(await this.#cacheName()); } catch { /* no cache API */ }
    const missing = [];
    for (const { name, version } of list) {
      const url = `${PKG_REPO}/${name}_${version}.tgz`;
      if (cache && (await cache.match(url))) { res.skipped += 1; continue; }
      missing.push(url);
    }
    if (!missing.length) { res.ok = true; onProgress('ready', 0, 0); return res; }

    let done = 0;
    const POOL = 6;
    const queue = missing.slice();
    const worker = async () => {
      while (queue.length && !stop()) {
        const url = queue.shift();
        try { await fetch(url, { mode: 'cors' }); res.fetched += 1; } catch { res.failed += 1; }
        onProgress('fetching', ++done, missing.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(POOL, missing.length) }, worker));
    res.ok = !stop() && res.failed === 0;
    return res;
  }

  /** The cache this manager writes to — the same one the worker serves from. */
  /**
   * What version the package repo offers for each of `names`, read from the index and
   * **installing nothing** (#234).
   *
   * The version list needs an answer for a package no analysis has pulled yet — "lme4
   * 2.0-6 is what you would get" — and the index is the only place that answer exists
   * before an install. It is also the only way to tell a stale install from a current
   * one, which is the question behind every "my numbers changed" report.
   *
   * Returns the whole dependency closure, not just `names`: a session's R is full of
   * packages nobody declared, and a list that hid them would understate what is
   * actually installed. The caller separates declared from pulled-in.
   *
   * @param {string[]} names
   * @returns {Promise<?Array<{name: string, version: string}>>} null if the repo is
   *   unreachable — which is not an error here, just an unanswerable question.
   */
  async indexVersions(names) {
    if (!names?.length) return [];
    return this.#resolveClosure(names, () => {});
  }

  async #cacheName() {
    const names = await caches.keys();
    return names.find((n) => n.startsWith(CACHE_PREFIX)) || `${CACHE_PREFIX}v4`;
  }

  /**
   * The index, and the dependency closure of `wanted` within it.
   *
   * One implementation for the launcher prefetch and the offline warm, because they
   * had already started to differ: a second copy of the closure walk is a second place
   * for "base packages are not in the repo" to be got wrong.
   */
  async #resolveClosure(wanted, onProgress) {
    onProgress('Resolving R packages…');
    let index;
    try {
      // Plain `fetch` — no `cache: 'reload'`. That directive bypasses the HTTP cache
      // and NOT the service worker, so it used to serve the stale index back to this
      // very function (#231). The worker now treats the index as the one mutable
      // runtime asset and goes to the network for it, which is what makes a refresh
      // actually refresh.
      const txt = await (await fetch(`${PKG_REPO}/PACKAGES`)).text();
      index = parsePackages(txt);
    } catch {
      onProgress('Couldn’t reach the R package repo — packages will cache on first use.');
      return null;
    }
    const closure = new Set();
    const visit = (name) => {
      if (closure.has(name) || !index[name]) return;
      closure.add(name);
      for (const dep of index[name].deps) visit(dep);
    };
    for (const w of wanted) visit(w);
    return [...closure].map((name) => ({ name, version: index[name].Version }));
  }

  /** Cache the dependency closure of `wanted` R packages from the WebR binary repo,
   * so an offline `installPackages` is served from cache. Downloads the .tgz files
   * (and the PACKAGES index WebR resolves against) — never installs them. */
  async #cachePackages(wanted, onProgress) {
    debug('offline', 'warm: caching R packages', { wanted: wanted.length });
    if (!wanted.length) return;
    const list = await this.#resolveClosure(wanted, onProgress);
    if (!list?.length) return;

    // Every index variant R might read, so an offline install resolves whichever one
    // available.packages() reaches for first. Verified 2026-12-27 that plain PACKAGES
    // alone is sufficient — but holding all three costs a few MB and removes the
    // question entirely, and this is the path that promises to work with no network.
    await Promise.all(
      ['PACKAGES', 'PACKAGES.gz', 'PACKAGES.rds'].map((f) => fetch(`${PKG_REPO}/${f}`).catch(() => {})),
    );

    // One shared fetch loop with the launcher prefetch (#232) would be a refactor too
    // far: that one skips what is cached and reports counts, this one must touch every
    // file so the promise "works offline" covers the whole closure.
    let done = 0;
    const POOL = 6;
    const queue = list.slice();
    const worker = async () => {
      while (queue.length) {
        const { name, version } = queue.shift();
        await fetch(`${PKG_REPO}/${name}_${version}.tgz`).catch(() => {});
        onProgress(`Caching R packages… ${++done}/${list.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(POOL, list.length) }, worker));
  }

  /** Re-fetch the same-origin app shell so the SW caches it. The set is read from
   * resource timing (what this page actually loaded) plus the entry points, so it
   * tracks the real module graph without a maintained manifest. */
  async #cacheShell() {
    const urls = new Set();
    try {
      for (const e of performance.getEntriesByType('resource')) {
        if (e.name.startsWith(location.origin) && /\.(m?js|css|json|html|png|svg|woff2?)(\?|$)/.test(e.name)) {
          urls.add(e.name);
        }
      }
    } catch {
      /* performance API unavailable */
    }
    for (const u of ['index.html', 'manifest.json', 'sw.js']) urls.add(new URL(u, location.href).href);
    urls.add(location.href);
    // `cache: 'reload'` bypasses the HTTP cache so a real response flows through the
    // SW (and into the offline cache), not a 304.
    await Promise.all([...urls].map((u) => fetch(u, { cache: 'reload' }).catch(() => {})));
  }

  /** Write the "offline on" marker into the live SW cache (page-side), so the SW
   * hydrates "enabled" from it on activate. If no SW cache exists yet (SW not
   * installed), skip — the SW's `offline-enable` message writes the marker into its
   * own cache once the page is under control (see {@link #runWarm}). */
  async #setMarker() {
    // The last step, and the one that decides whether the app BELIEVES it is offline-ready
    // on the next load. A log that ends before this line means the marker was never set.
    debug('offline', 'warm: setting the ready marker');
    try {
      const [name] = await offlineCacheNames();
      if (!name) return;
      const c = await caches.open(name);
      await c.put(MARKER, new Response('1'));
    } catch {
      /* ignore */
    }
  }

  /** Round-trip a message to the controlling SW via a MessageChannel. */
  #message(type, data = {}) {
    return new Promise((resolve, reject) => {
      const ctrl = navigator.serviceWorker.controller;
      if (!ctrl) return reject(new Error('no service worker controller'));
      const ch = new MessageChannel();
      const timer = setTimeout(() => reject(new Error('offline worker timed out')), 10000);
      ch.port1.onmessage = (e) => {
        clearTimeout(timer);
        resolve(e.data);
      };
      ctrl.postMessage({ type, ...data }, [ch.port2]);
    });
  }
}

/** Parse a CRAN-style PACKAGES file into `{ name: { Version, deps:Set } }`. Mirrors
 * the resolver in scripts/vendor-assets.mjs (kept in step), so the offline cache
 * and the air-gap vendor script compute the same dependency closure. */
function parsePackages(text) {
  const out = {};
  for (const block of text.split(/\n\s*\n/)) {
    const fields = {};
    let key = null;
    for (const line of block.split('\n')) {
      const m = line.match(/^(\S[^:]*):\s?(.*)$/);
      if (m) {
        key = m[1];
        fields[key] = m[2];
      } else if (key && /^\s/.test(line)) {
        fields[key] += ' ' + line.trim();
      }
    }
    if (!fields.Package) continue;
    const deps = new Set();
    for (const f of ['Depends', 'Imports', 'LinkingTo']) {
      if (!fields[f]) continue;
      for (const d of fields[f].split(',')) {
        const name = d.trim().replace(/\s*\(.*\)\s*$/, '');
        if (name && name !== 'R') deps.add(name);
      }
    }
    out[fields.Package] = { Version: fields.Version, deps };
  }
  return out;
}
