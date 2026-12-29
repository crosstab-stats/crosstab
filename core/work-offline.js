/**
 * @file core/work-offline.js
 * "Work offline" — a switch that makes this device stop talking to anyone else (#239).
 *
 * ## What it is, and what it is not
 *
 * Not the same thing as any of the three offline mechanisms that already existed, all of
 * which are about whether CrossTab *can* run without a network:
 *
 *  - the service worker's automatic shell cache (always on),
 *  - **Make available offline** in the launcher, which pre-caches the runtimes and the R
 *    package closure,
 *  - the air-gapped vendored build (`core/assets.js` local mode, `docs/OFFLINE.md`).
 *
 * This is the opposite question: the network is *there* and you would rather it were
 * not. Three reasons people want that, and the first two are the common ones — a metered
 * or roaming connection where a surprise R-package pull costs real money; a session with
 * sensitive data where "nothing left the device" should be a fact rather than a reading
 * of the source; and verifying an air-gapped deployment really is air-gapped, which until
 * now meant DevTools ▸ Network ▸ Offline and a steady hand.
 *
 * ## Enforced, not advised
 *
 * The promise is kept in `sw.js`, not by asking each module to behave. Every `fetch` from
 * a controlled page goes through the worker's fetch handler — same-origin and
 * cross-origin alike — so one branch there covers the runtimes, the R packages, the
 * package index, update checks, Dropbox and WebDAV, remote plugin sources and the
 * transcription model downloads, including the ones nobody remembers to list. A
 * preference that each caller had to consult would be a promise with as many holes as
 * there are callers, and the label would still say "offline".
 *
 * ## The two honest gaps, both named in the UI
 *
 * **Loopback is not the network, and is deliberately allowed.** A request to `localhost`
 * never leaves the machine, and blocking it would break the deployment that wants this
 * switch most — a locally served air-gapped build, where the app's own files and its
 * vendored runtimes are the things being fetched. The owner asked for exactly this
 * carve-out. See {@link isLoopback} for the rule.
 *
 * **WebSocket and WebRTC do not pass through a service worker**, so live collaboration
 * could not be stopped there however the worker answered. It is refused on the page side
 * instead, and the switch says so rather than implying a guarantee it cannot make.
 *
 * ## Where the value lives
 *
 * The setting is the single writer; the worker keeps a copy in its own cache because a
 * worker is killed and respawned freely and must not forget mid-session. The page
 * re-announces the value on every launch ({@link announceWorkOffline}), so the two cannot
 * drift — the same arrangement `set-standalone` already uses.
 */

import { defineSetting } from './settings.js';

const ON = 'on';
const OFF = 'off';

const setting = defineSetting({
  id: 'network.workOffline',
  key: 'crosstab.network.offline',
  values: [ON, OFF],
  fallback: OFF,
  label: 'Work offline',
  group: 'Privacy',
  hint: 'Refuse every network request, as though the cable were pulled. What is already '
    + 'cached keeps working; anything else waits. Requests to localhost still go through, '
    + 'because they never leave this machine. Live collaboration is refused outright — a '
    + 'service worker cannot intercept a WebSocket, so it is stopped here instead.',
  options: [[OFF, 'Use the network'], [ON, 'Work offline']],
  // The registry has already stored the choice; this is the half that takes effect.
  apply: (v) => { void announce(v === ON); },
  // The Settings screen's "This install" rows are read once per opening, because they
  // cost a build-stamp read and nothing in there normally moves them. This one moves
  // the Connection row directly, and a row still reading "Online" under a switch that
  // has just refused the network would be the contradiction this whole change started
  // from. See `refreshEnvironment` in settings-screen.js.
  affectsEnvironment: true,
});

/** Is the switch on? */
export function isWorkOffline() {
  return setting.get() === ON;
}

/**
 * Is CrossTab off the network right now, for whatever reason?
 *
 * The question nearly every caller actually has. `navigator.onLine` alone was the test in
 * five places, and each one would have happily tried the network with the switch on —
 * the worker would refuse them, but a doomed request that reports its own failure as a
 * surprise is worse UX than one that was never attempted.
 */
export function offlineNow() {
  return isWorkOffline() || !globalThis.navigator?.onLine;
}

/** Turn it on or off and tell the worker. */
export async function setWorkOffline(on) {
  setting.set(on ? ON : OFF);
  return announce(!!on);
}

/**
 * Tell the worker what the stored setting says.
 *
 * Called once at boot. The worker persists the value itself, so this is not what makes it
 * survive a restart — it is what keeps the worker's copy honest if the setting was
 * changed while no worker was running, or the cache was cleared under it.
 */
export function announceWorkOffline() {
  return announce(isWorkOffline());
}

/**
 * Loopback — a destination that cannot leave this machine.
 *
 * RFC 6761 only: `localhost` and anything under `.localhost` are guaranteed loopback, and
 * the whole of `127.0.0.0/8` plus `::1` are reserved for it. Deliberately NOT `.test`
 * (reserved, but nothing promises it resolves locally) and NOT private IPv4 ranges — a
 * request to `192.168.1.5` is a packet on a wire, and a switch that says zero network
 * activity must not quietly mean "zero activity except the bits I decided were fine".
 *
 * Exported for `sw.js`'s test seam: the worker cannot import this module (it is a classic
 * worker script), so the rule is written there too and
 * `test/work-offline.test.mjs` holds the two copies to the same cases.
 *
 * @param {string} url
 * @returns {boolean}
 */
export function isLoopback(url) {
  let h;
  try {
    h = new URL(url, globalThis.location?.href).hostname;
  } catch {
    return false;
  }
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '[::1]') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** Post the value to the service worker, if there is one listening. */
async function announce(on) {
  const sw = globalThis.navigator?.serviceWorker;
  if (!sw) return false;
  try {
    // `ready` rather than `controller`: on the launch that installs the worker there is
    // no controller yet, and that is exactly the launch where a switch left over from
    // last session has to reach it.
    const reg = await sw.ready;
    const target = sw.controller || reg?.active;
    if (!target) return false;
    target.postMessage({ type: 'work-offline', value: !!on });
    return true;
  } catch {
    return false; // no worker — see `enforceable()`
  }
}

/**
 * Can the promise actually be kept on this device?
 *
 * Without a controlling service worker nothing intercepts a fetch, so the switch would be
 * a label over nothing. Reported rather than hidden: a user who turned it on for the
 * privacy reason deserves to know it is not in force, and one who turned it on for the
 * metered-connection reason deserves to know their data is still going out.
 */
export function enforceable() {
  return !!globalThis.navigator?.serviceWorker?.controller;
}
