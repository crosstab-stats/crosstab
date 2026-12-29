/**
 * @file update-state.js
 * #235 — ONE answer to "is this copy up to date?", on the start screen.
 *
 * ## Why a module, for one status line
 *
 * The line it replaces made a claim it had not checked. "✓ Up to date" was computed by
 * comparing one file's `Last-Modified` against the server's, which is a real check of
 * the app shell and says nothing at all about the R packages — the part of CrossTab
 * that actually moves between sessions, because the repo publishes new versions and R
 * installs whatever the index offers on the day. A user reading "up to date" and then
 * getting different numbers from the same analysis was not misreading the screen.
 *
 * So the rule here, which is the whole design: **every state corresponds to something
 * this code actually read.** "Fully updated" is claimed only when the shell comparison
 * came back current AND the package warm completed — and the warm begins by fetching
 * `PACKAGES`, which the worker now treats as the one mutable runtime asset (#231), so
 * completing it means the index really was re-read. When only the shell was checked the
 * line says "Up to date — R packages not checked", which names the gap rather than the
 * half that passed.
 *
 * ## Eight states, and what each one is read from
 *
 * | State | Line | Read from |
 * |---|---|---|
 * | `pinned` | ⛭ <label> — updates off | `deployConfig().pinned` / `CROSSTAB_PINNED` (#233) |
 * | `restart` | ↻ Restart to finish updating | the CACHED shell is newer than the RUNNING one |
 * | `behind` | ● Update available | the SERVER's shell is newer than the running one |
 * | `offline` | Offline — can't check for updates | `navigator.onLine` |
 * | `checking` | Checking for updates… | a comparison is in flight |
 * | `packages` | Fetching R packages in the background… n/m | the launcher's live warm (#232) |
 * | `unknown` | *(nothing)* | the comparison could not be made |
 * | `current` | ✓ Fully updated | shell current **and** the warm finished |
 * | `current` | ✓ Up to date — R packages not checked | shell current, warm did not finish |
 *
 * The last two share a state because they share a button and a colour; only the claim
 * differs. The narrow one names the GAP rather than the half that passed — see the
 * comment at the bottom of {@link updateSummary} for why that matters more than it
 * looks like it should.
 *
 * "Restart to finish updating" is not a waiting service worker. The worker
 * `skipWaiting()`s and the page reloads itself on activation, so that state barely
 * exists; what does happen is the standalone stale-while-revalidate path writing newer
 * app code into the cache while the old code keeps running (#231). The honest check for
 * that is cache-vs-running, which is what {@link cachedBuildTime} reads.
 *
 * `updateSummary` is pure so the precedence can be tested without a browser; `readShell`
 * does the I/O. Precedence is itself a decision worth pinning: an available update
 * outranks a package fetch, because one needs the user and the other does not.
 */
import { deployConfig } from './deploy-config.js';
import { latestBuildTime, runningBuildStamp, stampMs } from './build-stamp.js';
import { offlineNow } from './work-offline.js';

/**
 * The `Last-Modified` of the app code sitting in the offline cache *right now*.
 *
 * Distinct from both of `build-stamp.js`'s reads, and the distinction is the feature.
 * `runningBuildStamp` is memoised at boot and is the code executing; `latestBuildTime`
 * is a HEAD to the server. This is the third thing: what the service worker has already
 * downloaded and will serve on the next launch. When it is ahead of the running stamp,
 * the update is on the device and a reload is the whole of the remaining work — which
 * is a different sentence from "an update is available", and a much cheaper one.
 *
 * @returns {Promise<?string>} null when there is no Cache API, no cached copy, or the
 *   response carries no such header.
 */
export async function cachedBuildTime() {
  try {
    if (typeof caches === 'undefined') return null;
    const url = new URL('core/app.js', document.baseURI).href;
    const hit = await caches.match(url);
    return hit?.headers?.get('last-modified') || null;
  } catch {
    return null;
  }
}

/**
 * Has the service worker told us a newer build landed in the cache since this page
 * booted? (#235 bug.)
 *
 * Module-level and set once, because it is a fact about THIS page's lifetime: once a
 * newer build is on the device, nothing the user does short of reloading changes it.
 * The listener is attached on import so the message cannot arrive before anyone is
 * listening — the revalidate starts during boot.
 */
let shellUpdated = false;
/** @type {Set<Function>} */
const shellListeners = new Set();

try {
  navigator.serviceWorker?.addEventListener?.('message', (e) => {
    if (e?.data?.type !== 'shell-updated' || shellUpdated) return;
    shellUpdated = true;
    for (const fn of shellListeners) { try { fn(); } catch { /* a bad listener is not our problem */ } }
  });
} catch {
  /* no service worker in this context */
}

/** Whether a newer build is already on the device, waiting for a reload. */
export function shellUpdatePending() {
  return shellUpdated;
}

/** Run `fn` when that becomes true (immediately if it already is). Returns an
 *  unsubscribe. */
export function onShellUpdate(fn) {
  if (shellUpdated) { fn(); return () => {}; }
  shellListeners.add(fn);
  return () => shellListeners.delete(fn);
}

/**
 * Read everything the summary needs about the app shell.
 *
 * Never throws and never blocks on the network when offline: `latestBuildTime` is only
 * attempted when the browser says there is a connection, because a HEAD into a dead
 * radio is the slowest possible way to learn what `navigator.onLine` already said.
 *
 * @returns {Promise<{online: boolean, running: ?number, cached: ?number, latest: ?number}>}
 */
export async function readShell() {
  // Work offline (#239) reads as offline here, and that is the honest answer rather than
  // a convenience: an update check IS a network request, the worker would refuse it, and
  // reporting "up to date" from a check that never happened is the exact claim this
  // module exists to prevent.
  const online = !offlineNow();
  const running = stampMs(await runningBuildStamp().catch(() => null));
  const cached = stampMs(await cachedBuildTime());
  const latest = online ? stampMs(await latestBuildTime()) : null;
  return { online, running, cached, latest, shellUpdated };
}

/**
 * The one status line, from facts somebody has actually read.
 *
 * @param {object} facts
 * @param {?string} [facts.pinned] - a pinned build's label, or null
 * @param {boolean} [facts.online]
 * @param {?number} [facts.running] - epoch ms of the running build
 * @param {?number} [facts.cached] - epoch ms of the cached build
 * @param {?number} [facts.latest] - epoch ms of the server's build, null if not read
 * @param {boolean} [facts.checking] - a shell comparison is still in flight
 * @param {{phase?: string, done?: number, total?: number}} [facts.packages]
 * @returns {{state: string, text: string, button: ?string, action: ?string}}
 *   `action` is what the button DOES: 'check', 'get', 'reload', or null for no button.
 */
export function updateSummary(facts = {}) {
  const { pinned = null, online = true, running = null, cached = null, latest = null,
    checking = false, packages = {}, shellUpdated: landed = false } = facts;

  // A pinned build answers first and stops. Everything below it is a question about
  // whether to move, and a pinned build has already answered that — offering "Get
  // updates" on a snapshot handed out for a course is offering to break the course.
  if (pinned) {
    return { state: 'pinned', text: `⛭ ${pinned} — updates off`, button: null, action: null };
  }

  // Already downloaded, not yet running. Cheaper and more certain than "available",
  // so it outranks it: there is nothing left to fetch and nothing that can fail.
  //
  // `landed` is the worker's own report and is the ONLY reliable half on an installed
  // app. The stamp comparison beside it compares two reads that both go through the
  // cache, so on a PWA they agree even when the running code is a deploy behind — the
  // bug that shipped: "✓ Fully updated", on a device running the previous build, with
  // the previous build's plugin catalog still in place. The comparison is kept because
  // it covers the case where no message was in flight (a page opened after the
  // revalidate, in a tab that was never standalone).
  if (landed || (running != null && cached != null && cached > running)) {
    return { state: 'restart', text: '↻ Restart to finish updating', button: 'Restart now', action: 'reload' };
  }

  if (latest != null && running != null && latest > running) {
    return { state: 'behind', text: '● Update available', button: '⬇ Get updates', action: 'get' };
  }

  if (!online) {
    return { state: 'offline', text: 'Offline — can’t check for updates', button: 'Check for updates', action: 'check' };
  }

  if (checking) {
    return { state: 'checking', text: 'Checking for updates…', button: 'Checking…', action: null };
  }

  const phase = packages.phase || 'idle';
  if (phase === 'resolving' || phase === 'fetching') {
    const n = packages.total ? ` ${packages.done || 0}/${packages.total}` : '';
    return {
      state: 'packages',
      text: `Fetching R packages in the background…${n}`,
      button: 'Check for updates',
      action: 'check',
    };
  }

  // Could not compare the shell at all — say nothing rather than guess. Offering the
  // manual check is the useful move; claiming a state is not.
  if (latest == null || running == null) {
    return { state: 'unknown', text: '', button: 'Check for updates', action: 'check' };
  }

  // Both halves checked, or only one. The wording is the difference, and it is the
  // point of the whole file: "fully updated" covers the R packages and is therefore
  // only available once the warm — which re-reads the package index — has finished.
  //
  // The narrow case says what was NOT checked, rather than naming what was. "App up to
  // date" was the first attempt and reads as a statement about the whole app, which is
  // precisely the overclaim this file exists to stop — the R packages are part of the
  // app by any reading a user would give the word. Naming the gap is the only phrasing
  // that cannot be read as the broad claim.
  if (phase === 'ready') {
    return { state: 'current', text: '✓ Fully updated', button: 'Check for updates', action: 'check' };
  }
  return {
    state: 'current',
    text: '✓ Up to date — R packages not checked',
    button: 'Check for updates',
    action: 'check',
  };
}

/**
 * This deployment's pinned label, or null.
 *
 * A one-line wrapper so every consumer asks the same question of the same field, and so
 * #233's "a pinned build must resist updates" has exactly one predicate to be wrong in.
 */
export function pinnedLabel() {
  // Two sources, and they are two CLOCKS rather than two truths. `deploy.json` is the
  // configurable one and is what a hand-pinned deployment sets, but it is fetched, so
  // nothing that runs at script load can see it — and sw.js's registration, which is
  // where the self-update reload lives, runs at script load. So a snapshot built by
  // `scripts/make-snapshot.mjs` also writes `window.CROSSTAB_PINNED` into its own
  // index.html, where it is a property of the build and cannot arrive late.
  //
  // deploy.json wins when both are set: it is the one a person can edit.
  const cfg = deployConfig().pinned;
  if (cfg) return cfg;
  const flag = globalThis.CROSSTAB_PINNED;
  if (typeof flag === 'string' && flag.trim()) return flag.trim().slice(0, 80);
  return flag === true ? 'Pinned build' : null;
}
