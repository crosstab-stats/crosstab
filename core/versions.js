/**
 * @file versions.js
 * #234 — the one screen that answers "what is this copy of CrossTab made of?", and the
 * one that can be pasted into a support request.
 *
 * ## Why this is a feature and not a nicety
 *
 * CrossTab assembles itself at load time out of five independently-versioned runtimes
 * and up to a hundred R packages that install themselves on first use. Nothing about
 * that is visible. When a number changes between two sessions — and it does, because
 * the R repo moves and the default stance is latest-on-load (#233) — the only honest
 * first question is "which versions were each of those runs?", and until now nobody,
 * including its author, could answer it without reading source.
 *
 * Two confidently wrong conclusions in one week came from answering it by inference: a
 * package version read off a contrib path that turned out not to be the one loaded, and
 * a platform difference blamed on WebR that was actually a version difference. Both
 * would have taken seconds to settle against a list the app printed itself.
 *
 * ## What it is allowed to claim
 *
 * Only what it has actually read. Every row is one of:
 *  - a constant this build loads from (`VERSIONS` in assets.js — the URLs are built
 *    from it, so it cannot describe a different build than the one running),
 *  - something the running runtime reported when asked (R's own `R.version.string`,
 *    `installed.packages()`), or
 *  - the package index, fetched now.
 *
 * Anything else says so. "Not started yet" is a real answer and appears often —
 * the R engine does not load until an analysis needs it, and inventing a version for a
 * runtime that is not running is the exact mistake this file exists to stop.
 *
 * ## Shape
 *
 * `collectVersions()` gathers; `versionsText()` renders the same report as plain text;
 * `showVersions()` is the dialog. The split is deliberate — the text is not a
 * transcription of the DOM, both come from one structure, so Copy cannot drift from
 * what is on screen (the bug-report dialog has that split for the same reason).
 */
import { VERSIONS, getAssets } from './assets.js';
import { HOST_R_PACKAGES } from './webr-manager.js';
import { formatBuildTime, runningBuildStamp } from './build-stamp.js';
import { deployConfig } from './deploy-config.js';
import { el } from './plugin-stdlib.js';
import { debug } from './debug.js';
import { mlBackendLines, mlBackends } from './ml-backends.js';

/**
 * Every pinned runtime, in reading order, as `[VERSIONS key, display name]`.
 *
 * The names say what the thing DOES, because "arrow 17.0.0" means nothing to the person
 * most likely to be reading this and "Apache Arrow" alone barely more. A support list
 * nobody can read is a list nobody pastes.
 */
const RUNTIME_LABELS = [
  ['webr', 'WebR (R engine)'],
  ['duckdb', 'DuckDB-WASM (data store)'],
  ['arrow', 'Apache Arrow'],
  ['hyparquetWriter', 'hyparquet-writer (Parquet out)'],
  ['hyparquet', 'hyparquet (Parquet in)'],
  ['xlsx', 'SheetJS (Excel)'],
  ['transformers', 'transformers.js (transcription)'],
  ['trystero', 'trystero (live collaboration)'],
];

/**
 * Ask the running R what it is and what is installed in it.
 *
 * **Only if it is already running.** `WebRManager#run` starts the runtime on demand, so
 * calling it from a version list would make opening a read-only screen download tens of
 * megabytes — and would then report versions that exist because the screen was opened,
 * which is a different fact from the one being asked for.
 *
 * @param {object} webr - WebRManager
 * @returns {Promise<{engine: ?string, installed: Map<string, string>}>}
 */
async function readRState(webr) {
  const out = { engine: null, installed: new Map() };
  if (!webr?.isReady) return out;
  // Tab-separated and tagged per line: the output is parsed, and an R version string
  // contains spaces and parentheses ("R version 4.6.0 (2026-04-10)").
  // `Priority == 'base'` is dropped: those fifteen (base, stats, utils, grDevices…) are
  // R itself, they all carry R's own version number, and listing them turned the
  // dependency section into sixteen lines of "4.6.0" with one real fact buried in it.
  // Recommended packages (MASS, Matrix) are NOT dropped — those do have versions of
  // their own and a model's result can turn on them.
  const code = [
    "cat('R\\t', R.version.string, '\\n', sep = '')",
    'ip <- installed.packages()',
    "ip <- ip[is.na(ip[, 'Priority']) | ip[, 'Priority'] != 'base', , drop = FALSE]",
    "if (nrow(ip)) cat(paste0('P\\t', rownames(ip), '\\t', ip[, 'Version'], collapse = '\\n'), '\\n', sep = '')",
  ].join('\n');
  try {
    const res = await webr.run(code);
    for (const line of String(res?.output || '').split('\n')) {
      const [tag, a, b] = line.split('\t');
      if (tag === 'R' && a) out.engine = a.trim();
      else if (tag === 'P' && a && b) out.installed.set(a.trim(), b.trim());
    }
  } catch (e) {
    debug('versions', 'could not read R state', { error: String(e) });
  }
  return out;
}

/**
 * The whole report.
 *
 * Every dependency is optional and each one that is missing costs exactly its own
 * section — a version list that throws because no project is open would be useless in
 * the situation it is most wanted.
 *
 * @param {object} deps
 * @param {object} [deps.webr] - WebRManager, read only if already started
 * @param {object} [deps.offline] - OfflineManager, for the package index
 * @param {object} [deps.plugins] - PluginManager, for which R packages are wanted
 * @returns {Promise<object>} see {@link versionsText} for the fields
 */
export async function collectVersions({ webr = null, offline = null, plugins = null } = {}) {
  const assets = getAssets();
  const cfg = deployConfig();
  const report = {
    build: formatBuildTime(await runningBuildStamp().catch(() => null)) || 'unknown',
    install: cfg.applied ? (cfg.siteName || 'self-hosted') : '',
    assetMode: assets.mode === 'local' ? 'Local files (vendored — no CDN)' : 'CDN (jsDelivr + r-wasm.org)',
    runtimes: RUNTIME_LABELS.map(([key, label]) => ({
      label,
      // The reader is pinned to a major range rather than a version. Saying "1.x"
      // rather than "1" is the difference between a fact and a typo.
      version: key === 'hyparquet' ? `${VERSIONS[key]}.x` : VERSIONS[key],
    })),
    rEngine: null,
    rNote: '',
    packages: [],
    dependencies: [],
    // What ML hardware this browser offers (#234). Here rather than in a separate
    // screen because it answers the same question as the rest of the list -- what is
    // this copy actually made of, on this device -- and because the answer differs per
    // device in ways no user agent string reveals. Probed, never inferred.
    ml: [],
    // Three states, not two. `false` means the repo was asked and did not answer, which
    // is worth printing; `null` means it was never asked (nothing is declared, or there
    // is no offline manager in this context) and printing "could not be reached" there
    // would invent a network failure that did not happen.
    indexRead: null,
  };

  try {
    report.ml = mlBackendLines(await mlBackends());
  } catch (e) {
    debug('versions', 'could not probe ML backends', { error: String(e) });
  }

  const { engine, installed } = await readRState(webr);
  report.rEngine = engine;
  if (!engine) {
    report.rNote = webr
      ? 'The R engine has not started yet — it loads when an analysis first needs it. '
        + 'Run anything and reopen this to see the exact R and package versions in use.'
      : 'No R engine in this context.';
  }

  // What the enabled analyses declare, plus what the host installs for itself. The host's
  // own (nanoparquet, the dataset bridge) is invisible to every plugin scan and is
  // therefore exactly the package a version list would otherwise omit.
  const declared = new Set([...(plugins?.requiredRPackages?.() || []), ...HOST_R_PACKAGES]);

  /** @type {?Map<string, string>} index version by package, or null if unreachable */
  let index = null;
  if (declared.size && offline?.indexVersions) {
    report.indexRead = false;
    try {
      const list = await offline.indexVersions([...declared]);
      if (list) {
        index = new Map(list.map(({ name, version }) => [name, version]));
        report.indexRead = true;
      }
    } catch (e) {
      debug('versions', 'could not read the package index', { error: String(e) });
    }
  }

  const row = (name) => ({
    name,
    installed: installed.get(name) || null,
    available: index?.get(name) || null,
    declared: declared.has(name),
  });
  report.packages = [...declared].sort((a, b) => a.localeCompare(b)).map(row);
  // Everything else R is carrying. Installed but undeclared means a dependency — of a
  // declared package, or of one declared by a plugin that has since been switched off.
  report.dependencies = [...installed.keys()]
    .filter((n) => !declared.has(n))
    .sort((a, b) => a.localeCompare(b))
    .map(row);

  return report;
}

/**
 * One package, as a sentence.
 *
 * The case that matters is the third one. An installed version that no longer matches
 * the index is why two runs of the same analysis gave different numbers, and it is
 * invisible everywhere else in the app — R installs once per session and never mentions
 * that the repo has moved underneath it.
 */
export function packageLine({ installed, available }) {
  if (installed && available && installed !== available) {
    return `${installed} (the repo now offers ${available} — a new session will install that)`;
  }
  if (installed) return installed;
  if (available) return `not installed yet — ${available} is what you would get`;
  return 'not installed yet';
}

/**
 * The report as plain text, which is the point of the feature.
 *
 * "Paste your versions" is the single most useful thing a user can do for a support
 * request, and it has to survive a paste into an issue form, an email and a chat — so
 * no tables, no alignment, one fact per line.
 *
 * @param {object} r - from {@link collectVersions}
 * @returns {string}
 */
export function versionsText(r) {
  const lines = ['CrossTab versions', ''];
  lines.push(`App build: ${r.build}`);
  if (r.install) lines.push(`Install: ${r.install}`);
  lines.push(`Runtime files: ${r.assetMode}`);
  lines.push('');
  for (const { label, version } of r.runtimes) lines.push(`${label}: ${version}`);
  if (r.ml?.length) {
    lines.push('');
    lines.push('Machine learning backends:');
    for (const l of r.ml) lines.push(`  ${l}`);
  }
  lines.push('');
  lines.push(`R: ${r.rEngine || 'not started'}`);
  if (r.rNote) lines.push(`  (${r.rNote})`);
  lines.push('');
  lines.push('R packages (declared by the analyses switched on):');
  if (!r.packages.length) lines.push('  (none)');
  for (const p of r.packages) lines.push(`  ${p.name}: ${packageLine(p)}`);
  if (r.dependencies.length) {
    lines.push('');
    lines.push('Also installed (dependencies):');
    for (const p of r.dependencies) lines.push(`  ${p.name}: ${packageLine(p)}`);
  }
  if (r.indexRead === false) {
    lines.push('');
    lines.push('The R package repo could not be reached, so "what you would get" is unknown '
      + 'for packages not yet installed.');
  }
  return lines.join('\n');
}

let styled = false;
/** Its own sheet rather than help.js's `.help__diag`: that one is module-private, and
 *  exporting it would make help.js and this file import each other. */
function injectStyles() {
  if (styled) return;
  styled = true;
  const s = document.createElement('style');
  s.textContent = '.ctv__pre { background: #f6f8fa; border: 1px solid #e2e7ec; border-radius: 6px;'
    + ' padding: 10px 12px; font-size: 12px; line-height: 1.5; max-height: 55vh;'
    + ' overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0 0 10px; }';
  document.head.append(s);
}

/**
 * The dialog.
 *
 * Built as one `<pre>` of the same text the Copy button writes, with a heading above it.
 * Rejected: a formatted table. Two renderings of one list is two things to keep in step,
 * and the thing being rendered IS a block of text destined for a paste — a table that
 * copies as a worse version of itself is the usual outcome, and this screen's whole job
 * is the paste.
 */
export async function showVersions(deps = {}) {
  injectStyles();
  const d = document.createElement('dialog');
  d.className = 'ct-dialog ct-dialog--wide';
  const form = el('div', { class: 'ct-dialog__form' });
  form.append(el('h2', { class: 'ct-dialog__title', text: 'Versions' }));
  form.append(el('p', {
    class: 'ct-dialog__hint',
    text: 'Everything this copy of CrossTab is built from. If you are asking for help, '
      + 'paste this in — it answers most of the first questions.',
  }));

  const pre = el('pre', { class: 'ctv__pre', text: 'Reading…' });
  form.append(pre);

  const buttons = el('menu', { class: 'ct-dialog__buttons' });
  const copy = el('button', { text: 'Copy' });
  copy.type = 'button';
  copy.disabled = true;
  const close = el('button', { class: 'ct-dialog__primary', text: 'Close' });
  close.type = 'button';
  close.addEventListener('click', () => d.close());
  buttons.append(copy, close);
  form.append(buttons);

  d.append(form);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();

  let text = '';
  try {
    text = versionsText(await collectVersions(deps));
  } catch (e) {
    debug('versions', 'report failed', { error: String(e) });
    text = 'These details could not be read.';
  }
  pre.textContent = text;
  copy.disabled = false;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'Copied';
    } catch {
      // No clipboard permission, or not a secure context. Selecting the text is the
      // fallback that always works, and saying which keystroke finishes the job is the
      // difference between a dead button and a two-step one.
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      copy.textContent = 'Selected — press Ctrl/⌘+C';
    }
  });
  return d;
}
