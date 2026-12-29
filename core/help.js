/**
 * @file help.js
 * The **Help** menu, and the server-free bug report behind it (#175, #182).
 *
 * ## Why a bug report needs no server
 *
 * The app builds a pre-filled report and hands it to the user; the USER submits it.
 * Nothing is transmitted by CrossTab, which is what makes the privacy claim true rather
 * than a promise: "diagnostics, never data" is enforced by the reporter reading the text
 * before they press Submit, not by our good behaviour. It also means no backend, no form
 * host, no account of ours in the path — the deep link is just a URL that any public
 * GitHub repo with Issues enabled will honour.
 *
 * What goes in: build stamp, browser/OS string, whether the page is cross-origin
 * isolated (the single most common cause of "R won't start"), the SHAPE of the active
 * dataset — variable and row COUNTS — the enabled plugins, and the last uncaught error.
 * What never goes in: cell values, variable names, labels, file names, project names. A
 * GitHub issue is world-readable, so the line is drawn at counts.
 *
 * ## The URL budget is a real constraint, not a detail
 *
 * `issues/new?body=…` is a GET. Browsers and proxies cap URL length (commonly around
 * 8 KB, sometimes less), and a silently truncated URL loses the END of the body — which
 * is where a stack trace would be. So the body is assembled shortest-first-most-useful,
 * measured, and clipped with a visible marker: a report that says it was trimmed is
 * honest, one that just stops is not.
 */

import { lastError } from './debug.js';
import { formatBuildTime, runningBuildStamp } from './build-stamp.js';

/**
 * The public repo the deep links point at **by default**. A deployment overrides it (and can
 * point somewhere other than GitHub entirely, or take mail instead) in `deploy.json` — #185,
 * which is where #175's "later we can build support for someone else hosting this to have an
 * email" landed. Re-exported here because this is where callers have always looked for it.
 */
import { deployConfig, supportLinks } from './deploy-config.js';

export { DEFAULT_REPO as REPO } from './deploy-config.js';
import { el } from './plugin-stdlib.js';
import { showVersions } from './versions.js';
import { VERSIONS } from './assets.js';
import { enforceable, isWorkOffline } from './work-offline.js';

/** Ceiling for the assembled URL. Under the ~8 KB most browsers and proxies allow, with
 * room for the origin and the query scaffolding. */
const URL_BUDGET = 6000;

/**
 * Sanitised diagnostics for a bug report — **shapes, never data**.
 *
 * Every field here is either about the app or a COUNT. The dataset contributes its
 * variable and row totals and nothing else: not a variable name, not a value, not the
 * file it came from. That rule is what lets the report be pasted into a world-readable
 * issue without a judgement call each time.
 *
 * @param {object} deps
 * @param {{all?: Function, active?: object}} [deps.datasets]
 * @param {{list?: Function}} [deps.loader] - PluginLoader: the AUTHORITY on what is
 *   actually wired. Preferred over the plugin manager's view — see below.
 * @param {{list?: Function}} [deps.plugins] - PluginManager, used only as a fallback.
 * @returns {Promise<object>} plain fields, ready to render
 */
export async function collectDiagnostics({ datasets, loader, plugins } = {}) {
  const out = {
    build: formatBuildTime(await runningBuildStamp().catch(() => null)) || 'unknown',
    browser: (navigator.userAgent || 'unknown').slice(0, 300),
    platform: navigator.platform || '',
    isolated: typeof crossOriginIsolated === 'boolean' ? String(crossOriginIsolated) : 'unknown',
    online: String(!!navigator.onLine),
    datasets: '0',
    shape: 'none open',
    plugins: '',
    // Which install this came from (#185). A report from a department's own deployment that
    // does not say so sends us hunting for a bug in a build we did not ship — and a site
    // plugin in the list below is otherwise unexplained.
    install: installLabel(),
    error: '',
  };
  try {
    const all = datasets?.all?.() ?? [];
    out.datasets = String(all.length);
    const active = datasets?.active;
    if (active) {
      // Counts only. `getVariableMeta` returns names and labels; we take its LENGTH.
      const vars = active.getVariableMeta?.()?.length ?? null;
      const rows = active.rowCount ?? null;
      out.shape = `${vars ?? '?'} variables × ${rows ?? '?'} rows`;
      // A blank project is one EMPTY dataset, so a real session legitimately reports
      // 0 × 0 — which reads like a failed measurement rather than a fact. It fooled its
      // own author on the first report off a device, so it says which it is: a triager
      // seeing this should be asking about a blank start, not about broken diagnostics.
      if (vars === 0 && rows === 0) out.shape += ' (blank project — nothing imported yet)';
    }
  } catch {
    out.shape = 'unreadable';
  }
  try {
    // Plugin IDs are public identifiers of shipped code, not user content.
    //
    // Read from the LOADER, not the plugin manager. `PluginManager#list()` reports
    // `activated` by joining the loaded set against the persisted CATALOG, so an entry
    // the catalog has not probed yet comes back `activated: false` even while its code
    // is loaded and its menus are on screen. A CATALOG_VERSION bump clears that catalog,
    // which is exactly when someone has just installed a new build — i.e. exactly when
    // they are most likely to be filing a bug. First real report off the iPhone PWA said
    // "Plugins enabled: (none)" for a session with every core plugin running.
    //
    // `loader.list()` is the loaded manifests themselves: no catalog, no join, no lag.
    const ids = (loader?.list?.() ?? []).map((m) => m?.id).filter(Boolean);
    out.plugins = ids.length
      ? ids.join(', ')
      : (plugins?.list?.() ?? []).filter((p) => p.activated).map((p) => p.id || p.key).join(', ');
  } catch {
    out.plugins = 'unreadable';
  }
  const err = lastError();
  if (err) out.error = `${err.time} ${err.where ? `(${err.where}) ` : ''}${err.message}\n${err.stack}`.trim();
  return out;
}

/**
 * The environment facts, for the Settings screen's read-only "This install" section.
 *
 * These are not settings in the sense the registry means — nobody can change them from a
 * screen, and none of them is stored under a key. They are settings in the other sense the
 * owner named: **details that change how the thing works.** Whether the fast multi-threaded
 * R path is available, which deployment this is, and what build is actually running are
 * the first three questions of nearly every "why is my app not working", and until now the
 * only way to see them was to start filing a bug report — which someone only does once they
 * have already decided something is broken.
 *
 * Phrased as consequences rather than as the flags behind them. "Cross-origin isolation:
 * false" is a fact about a header; "R runs single-threaded here" is what it costs you, and
 * is the thing a person can act on or report.
 *
 * Lives HERE rather than in `settings-screen.js` for the reason that file already learnt
 * once with the weight descriptor: a generic screen that knows what any particular row
 * MEANS has domain knowledge leaking into it. The screen renders `{label, value, hint}`
 * and knows nothing about isolation or deployments.
 *
 * @param {object} deps same shape {@link collectDiagnostics} takes, plus `offline` (an
 *   {@link module:core/offline~OfflineManager}, for the cache-state row) and
 *   `onOpenLauncher` (what its button does — the control itself stays in the launcher).
 * @returns {Promise<Array<{label: string, value: string, hint?: string,
 *   action?: {label: string, onClick: () => void}|null}>>}
 */
export async function environmentRows({ offline = null, onOpenLauncher = null, webr = null, ...deps } = {}) {
  const diag = await collectDiagnostics(deps);
  const rows = [
    {
      label: 'App build',
      value: diag.build,
      hint: 'The version actually running on this device. The update strip in the launcher '
        + 'is what moves it, and it is the first thing to check after an update.',
    },
    {
      label: 'Install',
      // '' is the stock build: `installLabel` only answers when a deploy.json was applied.
      // Saying so beats an empty row, and "which build is this" is exactly the question a
      // support person is asking when a department ships its own.
      value: diag.install || 'Stock build (no deployment settings)',
      hint: 'Which deployment this copy came from. An institution that hosts its own can '
        + 'add site plugins and point support at its own help desk.',
    },
    // #234 — the two numbers people quote, with the full list behind the button. The
    // runtimes are pinned constants and can be named here; the R packages cannot, because
    // they install themselves on first use, so the only honest source for those is the
    // running session — which is what the dialog reads.
    {
      label: 'Versions',
      value: `WebR ${VERSIONS.webr}, DuckDB ${VERSIONS.duckdb}`,
      hint: 'The engines this build loads. R packages install on first use, so their '
        + 'versions come from the running session — the full list is behind the button, '
        + 'ready to paste into a support request.',
      action: { label: 'All versions…', onClick: () => void showVersions({ webr, offline, plugins: deps.plugins }) },
    },
    {
      label: 'Fast R path',
      value: diag.isolated === 'true'
        ? 'Available — R can use all cores'
        : 'Unavailable — R runs single-threaded',
      hint: 'Needs cross-origin isolation, which the service worker supplies. When it is '
        + 'missing everything still works, just more slowly on large jobs.',
    },
    // The hint has to follow the VALUE. It used to read "Offline, CrossTab serves
    // itself and any cached R packages from this device" under a row that said
    // **Online** — a sentence about a state you are not in, which is how the owner read
    // it ("it says online but then has descriptive text for offline").
    //
    // And the value says what it is measuring. `navigator.onLine` is false only when the
    // browser believes there is no network interface at all; it says nothing about
    // whether anything out there answers, so a captive portal or a dead uplink both read
    // as "Online" here. Naming the source is cheaper than being quietly wrong.
    connectionRow(diag.online === 'true'),
  ];

  // Offline readiness: a STATUS here, and the control stays in the launcher.
  //
  // The owner's reasoning, which the code bears out: "Make available offline" is an action
  // over *the plugins currently ticked* — `#renderOffline` resolves its package list from
  // `#chosenKeys()`, the picker's live tick state. A screen that deliberately shows no
  // plugin selection, and offers no way to change one, has nothing for that button to act
  // on. Putting it here would not merely be confusing; it would have to invent a selection
  // (everything? the enabled set?) and would therefore be a DIFFERENT operation wearing the
  // same label. So the row reports where this device stands and hands you to the screen
  // that has both the list and the button.
  if (offline?.supported) {
    let s = null;
    try {
      s = await offline.status();
    } catch {
      /* a status that cannot be read is not worth a broken row */
    }
    rows.push({
      label: 'Offline use',
      value: offlineSummary(s),
      hint: 'CrossTab and every analysis you have run are cached as you use them, so what '
        + 'you have used already works with no connection. To pre-cache analyses you have '
        + 'not opened yet, open the launcher — you can tick the plugins you will need and '
        + 'start the caching from there.',
      action: onOpenLauncher ? { label: 'Open the launcher…', onClick: onOpenLauncher } : null,
    });
  } else if (offline) {
    rows.push({
      label: 'Offline use',
      value: 'Not available in this browser',
      hint: 'Needs a service worker and the Cache API.',
    });
  }

  return rows;
}

/**
 * The Connection row: what the network is doing, and why.
 *
 * Three states, not two. The switch (#239) is the one the user chose, so it is named
 * first and never hidden behind "Online" — a row that read Online while every request
 * was being refused would be the same class of lie the hint used to tell.
 */
function connectionRow(online) {
  if (isWorkOffline()) {
    return {
      label: 'Connection',
      value: enforceable() ? 'Working offline (you turned this on)' : 'Working offline — NOT in force',
      hint: enforceable()
        ? 'Every request that would leave this machine is refused, so what is already '
          + 'cached keeps working and nothing else is fetched. localhost still works — it '
          + 'never leaves the machine. Live collaboration is refused too. Turn it off '
          + 'under Privacy above.'
        : 'The switch is on but nothing is enforcing it: this page has no service worker '
          + 'controlling it, which is what refuses the requests. Reload, and if it still '
          + 'says this, treat the network as live.',
    };
  }
  return {
    label: 'Connection',
    value: online ? 'Online' : 'No network',
    hint: online
      ? 'The browser reports a network. CrossTab uses it only to fetch its own runtimes '
        + 'and R packages — your data stays on this device either way. It is not a '
        + 'reachability test: a connection that answers nothing still reads as online '
        + 'here. To refuse it deliberately, see Work offline under Privacy above.'
      : 'CrossTab serves itself and any cached R packages from this device, so what you '
        + 'have already used still works. An analysis needing a package you have not run '
        + 'before will have to wait for a connection.',
  };
}

/**
 * One line for the offline cache state.
 *
 * Deliberately never says "not available offline". Everything caches as it is used (#92),
 * so an app that has been run at all already works without a connection — telling someone
 * their offline support is off would be false, and would push them into a large download
 * they may not need.
 */
function offlineSummary(s) {
  if (!s) return 'Unknown';
  if (s.enabled) {
    const mb = s.bytes ? `, ~${(s.bytes / 1048576).toFixed(0)} MB` : '';
    const files = s.count ? ` (${s.count} files${mb})` : '';
    return `Full toolkit pre-cached${files}`;
  }
  if (s.runtimeCached) return 'Ready — the R engine and what you have used are cached';
  return 'Cached as you use it; nothing pre-cached yet';
}

/** Open the bug-report review dialog — the full details, and the only thing that sends
 *  any of them anywhere. Exported so the Settings screen can hand someone the complete
 *  set (browser, platform, dataset shape, loaded plugins, last error) without making
 *  "report a bug" the only route to seeing it. */
export function showBugReport(deps) {
  return openBugReport(deps);
}

/**
 * The issue body, in the order a reader of the issue wants it: what happened first,
 * machine details last.
 *
 * The three prompts are left EMPTY on purpose. A pre-filled "Steps to reproduce: 1.
 * ..." reads as already answered and gets submitted untouched; a blank line under a
 * heading reads as a question.
 *
 * @param {object} diag  from {@link collectDiagnostics}
 * @returns {string}
 */
export function bugReportBody(diag) {
  const block = [
    `- App build: ${diag.build}`,
    diag.install ? `- Install: ${diag.install}` : '',
    `- Browser: ${diag.browser}`,
    diag.platform ? `- Platform: ${diag.platform}` : '',
    `- Cross-origin isolated: ${diag.isolated}`,
    `- Online: ${diag.online}`,
    `- Datasets open: ${diag.datasets}`,
    `- Active dataset size: ${diag.shape}`,
    diag.plugins ? `- Plugins enabled: ${diag.plugins}` : '- Plugins enabled: (none)',
  ].filter(Boolean).join('\n');

  return [
    '### What happened',
    '',
    '',
    '### What you expected instead',
    '',
    '',
    '### Steps to reproduce',
    '',
    '',
    '---',
    '',
    '<details><summary>Diagnostics (filled in automatically — edit or delete anything)</summary>',
    '',
    block,
    '',
    diag.error ? `**Last error**\n\n\`\`\`\n${diag.error}\n\`\`\`\n` : '',
    '</details>',
    '',
    '_No data from your project is included — only the counts above. Please check before '
    + 'submitting: this issue will be public._',
  ].filter((x) => x !== null).join('\n');
}

/**
 * The deep link, clipped to {@link URL_BUDGET}.
 *
 * Clipping drops the diagnostics block's tail rather than the prompts, because the
 * prompts are what the reporter fills in and the tail is the stack trace — useful, but
 * not at the cost of the report arriving mangled. The marker is visible in the issue so
 * nobody wonders why it ends mid-line.
 *
 * @param {object} diag
 * @returns {{url: string, clipped: boolean}}
 */
export function bugReportUrl(diag) {
  const base = supportLinks().issues;
  // GitHub's prefill is a query convention, not a standard. A deployment pointing at its own
  // tracker gets the plain link and the report on the clipboard instead of a guess at how to
  // prefill a form we have never seen.
  if (!isGitHubIssues(base)) return { url: base, clipped: false, prefilled: false };
  const make = (body) => `${base}?labels=bug&title=${encodeURIComponent('')}&body=${encodeURIComponent(body)}`;
  let body = bugReportBody(diag);
  let url = make(body);
  if (url.length <= URL_BUDGET) return { url, clipped: false };
  // Too long: the error text is the only unbounded part, so shed it first.
  body = bugReportBody({ ...diag, error: '' })
    + '\n\n_(The error details were too long for this link and were left out — paste them '
    + 'here if you have them.)_';
  url = make(body);
  if (url.length <= URL_BUDGET) return { url, clipped: true };
  // Still too long (an extraordinary plugin list or UA): clip the whole body bluntly.
  const room = URL_BUDGET - make('').length;
  body = `${body.slice(0, Math.max(0, Math.floor(room / 3)))}\n\n_(Report truncated.)_`;
  return { url: make(body), clipped: true };
}
/**
 * "Caveats & limits" — an honest list of the structural limits of running a whole stats
 * stack in a browser.
 *
 * Lifted out of `launcher.js` (#182) so the Help menu and the launcher footer open the
 * SAME dialog. It was previously reachable only from the launcher, which means it was
 * unreachable from the moment a project opened — the point at which someone actually
 * hits one of these limits and wants to know whether it is a bug.
 */
export function showCaveats() {
  const d = document.createElement('dialog');
  d.className = 'ct-dialog ct-dialog--wide';
  d.innerHTML = `
    <form method="dialog" class="ct-dialog__form">
      <h2 class="ct-dialog__title">Caveats &amp; limits — the honest version</h2>
      <div class="ctl__howto-body">
        <p>CrossTab runs entirely in your browser, on your device. That's what keeps
          your data private and lets it work offline — but it also means a few real
          limits we haven't been able to engineer away. Here's what to expect.</p>
        <p><strong>Scrolling a large dataset can lag.</strong> The data grid streams
          rows from an on-disk store instead of holding the whole table in memory, so
          scrolling through a big dataset may take a second to catch up.
          <em>Your data is complete and correct — the view just paints a beat behind.</em></p>
        <p><strong>R analyses are capped at a few GB.</strong> The in-browser R engine
          is 32-bit, so any single R-based analysis can address only a few gigabytes at
          once. <em>Basic data handling scales further (the out-of-core store does that),
          but a heavy model on a very large dataset can run out of memory — work on a
          subset or a sample if you hit it.</em></p>
        <p><strong>First use needs the internet — once.</strong> The R engine and each
          stats package download the first time they're used (tens of MB).
          <em>After that they're cached; you can also pre-cache everything for offline or
          air-gapped use from the loading screen.</em></p>
        <p><strong>Speed depends on your device.</strong> Every computation runs locally,
          so a phone or tablet is slower than a desktop and a heavy model can take a while.
          <em>Nothing is sent to a server to speed it up — that's the trade-off for full
          privacy.</em></p>
      </div>
      <menu class="ct-dialog__buttons"><button value="ok" type="submit" class="ct-dialog__primary">Got it</button></menu>
    </form>`;
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

/**
 * "Getting around" — the one-screen orientation: what the menubar, sidebar and
 * workspace tabs are, and how to run an analysis.
 *
 * Also lifted out of `launcher.js` (#182), where it was the "How to use →" link and, as
 * with the caveats, stopped being reachable the instant a project opened — so the one
 * moment a newcomer wants it back ("wait, which tab was Output?") was the one moment it
 * was gone.
 *
 * Renamed on the way out. It is NOT the how-to guide (#184): it is four paragraphs of
 * orientation, and calling it "How to use CrossTab" in a Help menu would promise
 * documentation that does not exist yet.
 */
export function showGettingAround() {
  const d = document.createElement('dialog');
  d.className = 'ct-dialog ct-dialog--wide';
  d.innerHTML = `
    <form method="dialog" class="ct-dialog__form">
      <h2 class="ct-dialog__title">Getting around CrossTab</h2>
      <div class="ctl__howto-body">
        <p><strong>Menubar</strong> (top) — File, Edit, and your analysis menus. The analyses you see are the plugins you switched on; add more anytime via <em>Edit ▸ Plugins…</em> or by clicking <strong>CrossTab</strong> in the corner to reopen the start screen.</p>
        <p><strong>Sidebar</strong> (left) — your project and its datasets. Import a file, or pick a demo on the start screen to explore.</p>
        <p><strong>Workspace tabs</strong> — <em>Data</em> (the grid), <em>Variables</em> (rename/recode/label), <em>Output</em> (your results), and an <em>R Console</em>.</p>
        <p><strong>Run an analysis</strong> — pick it from a menu, choose variables in the dialog, and the result appears in Output (export it from <em>File</em>).</p>
      </div>
      <menu class="ct-dialog__buttons"><button value="ok" type="submit" class="ct-dialog__primary">Got it</button></menu>
    </form>`;
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

/**
 * The review step before anything leaves the app.
 *
 * Deliberately a dialog and not a straight `window.open`: the promise of this feature is
 * that the user sees what is being sent, and a link that silently carries a payload to a
 * pre-filled form has already broken it once the form is open. So the diagnostics are
 * shown here, in full, with the option to open the issue WITHOUT them.
 */
async function openBugReport(deps) {
  const diag = await collectDiagnostics(deps);
  const d = document.createElement('dialog');
  d.className = 'ct-dialog ct-dialog--wide';
  const form = el('div', { class: 'ct-dialog__form' });
  form.append(el('h2', { class: 'ct-dialog__title', text: 'Report a bug' }));
  // The hint must name the real destination: telling a department's user their report goes to
  // "the public CrossTab repository" when it goes to their own help desk would be a lie the UI
  // tells on our behalf.
  const route = supportLinks();
  form.append(el('p', { class: 'ct-dialog__hint', text: bugRouteHint(route) }));

  const pre = el('pre', { class: 'help__diag' });
  pre.textContent = [
    `App build: ${diag.build}`,
    diag.install ? `Install: ${diag.install}` : '',
    `Browser: ${diag.browser}`,
    diag.platform ? `Platform: ${diag.platform}` : '',
    `Cross-origin isolated: ${diag.isolated}`,
    `Online: ${diag.online}`,
    `Datasets open: ${diag.datasets}`,
    `Active dataset size: ${diag.shape}`,
    `Plugins enabled: ${diag.plugins || '(none)'}`,
    diag.error ? `\nLast error:\n${diag.error}` : '',
  ].filter(Boolean).join('\n');
  form.append(pre);
  form.append(el('p', { class: 'help__note', text: 'Only the counts above are included — never your variable names, values or file '
    + 'names. The issue will be public, so have a look before you submit.' }));

  // Where this deployment wants reports. The stock build is a prefilled GitHub issue; a
  // department can point at its own tracker or take mail instead (#185, which is where #175's
  // declined email route belongs — for a self-hoster, not for us).
  const links = supportLinks();
  const github = isGitHubIssues(links.issues);
  const who = links.siteName ? `${links.siteName}` : null;

  const buttons = el('menu', { class: 'ct-dialog__buttons' });
  const cancel = el('button', { text: 'Cancel' });
  cancel.type = 'button';
  cancel.addEventListener('click', () => d.close());
  buttons.append(cancel);

  // Copy is always offered: it is the one route that works whatever the destination is, and
  // for a custom tracker it is how the details get there at all (we cannot prefill a form we
  // have never seen).
  const copy = el('button', { text: 'Copy report' });
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    const body = bugReportBody(diag);
    try {
      await navigator.clipboard.writeText(body);
      copy.textContent = 'Copied';
    } catch {
      // No clipboard permission (or no secure context): select the text so Ctrl+C works.
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      copy.textContent = 'Selected — press Ctrl/⌘+C';
    }
  });
  buttons.append(copy);

  if (github) {
    const plain = el('button', { text: 'Open without diagnostics' });
    plain.type = 'button';
    plain.addEventListener('click', () => {
      d.close();
      window.open(links.issues, '_blank', 'noopener');
    });
    buttons.append(plain);
  }

  if (links.email) {
    const mail = el('button', { class: 'ct-dialog__primary', text: 'Email support…' });
    mail.type = 'button';
    mail.addEventListener('click', () => {
      d.close();
      const subject = encodeURIComponent('CrossTab bug report');
      const body = encodeURIComponent(bugReportBody(diag));
      // mailto has no agreed length limit and clients differ, so the body may be truncated by
      // the mail client. Copy report above is the reliable route for a long one.
      window.location.href = `mailto:${links.email}?subject=${subject}&body=${body}`;
    });
    buttons.append(mail);
  }

  const go = el('button', { class: links.email ? null : 'ct-dialog__primary', text: github ? 'Open GitHub issue' : 'Open issue tracker' });
  go.type = 'button';
  go.addEventListener('click', () => {
    d.close();
    window.open(bugReportUrl(diag).url, '_blank', 'noopener');
  });
  buttons.append(go);
  form.append(buttons);

  injectStyles();
  d.append(form);
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
}

/**
 * Register the Help menu.
 *
 * Help earns a top-level menu because six things want to live in it, not because a bug
 * report needed a home: the report, Discussions, Caveats & limits (previously reachable
 * only from the launcher), the syntax guide (previously only from the History panel),
 * the plugin/analysis lookup (#183) and an eventual how-to guide (#184).
 *
 * @param {object} deps
 * @param {{register: Function}} deps.menus
 * @param {object} [deps.datasets]
 * @param {object} [deps.loader]
 * @param {object} [deps.plugins]
 * @param {Function} [deps.openSyntaxGuide]
 * @param {object} [deps.pluginActions]
 */
export function registerHelpMenu({ menus, datasets, loader, plugins, openSyntaxGuide, pluginActions, openHowto, webr, getOffline = () => null }) {
  const link = (url) => window.open(url, '_blank', 'noopener');

  // The guide itself (#192). This item waited until there was something behind it: an
  // item promising documentation and opening a blurb spends the reader's trust once and
  // teaches them the menu lies. "Getting around" stays as orientation, which is what it
  // is named for and what it actually contains.
  if (openHowto) {
    menus.register({
      id: 'core:help-howto',
      path: ['Help'],
      label: 'How to…',
      order: 0,
      command: () => openHowto(),
    });
  }

  menus.register({
    id: 'core:help-around',
    path: ['Help'],
    label: 'Getting around…',
    order: 1,
    command: () => showGettingAround(),
  });
  if (openSyntaxGuide) {
    menus.register({
      id: 'core:help-syntax',
      path: ['Help'],
      label: 'Syntax guide…',
      order: 2,
      command: () => openSyntaxGuide(),
    });
  }
  menus.register({
    id: 'core:help-caveats',
    path: ['Help'],
    label: 'Caveats & limits…',
    order: 3,
    command: () => showCaveats(),
  });
  // Versions (#234). Above "Report a bug" on purpose: it is the thing to look at BEFORE
  // filing one, and half of what would be filed is a version question.
  menus.register({
    id: 'core:help-versions',
    path: ['Help'],
    label: 'Versions…',
    order: 4,
    command: () => void showVersions({ webr, offline: getOffline(), plugins }),
  });
  menus.register({
    id: 'core:help-bug',
    path: ['Help'],
    label: 'Report a bug…',
    order: 5,
    command: () => void openBugReport({ datasets, loader, plugins }),
  });
  menus.register({
    id: 'core:help-discuss',
    path: ['Help'],
    label: 'Ask a question (Discussions)…',
    order: 6,
    command: () => link(supportLinks().discussions),
  });
  // The manual test checklist (#193). Owned by the repo and opened from the app rather
  // than kept anywhere else: a checklist is only useful if it is the newest one, and the
  // testing happens on whichever machine is to hand — so "where is the current list" has
  // to be answerable from inside CrossTab, not from a bookmark on one desktop.
  menus.register({
    id: 'core:help-testing',
    path: ['Help'],
    label: 'Testing checklist…',
    order: 7,
    command: () => link(supportLinks().testing),
  });
  menus.register({
    id: 'core:help-source',
    path: ['Help'],
    label: 'Source code…',
    order: 8,
    command: () => link(supportLinks().repo),
  });
}

let styled = false;
function injectStyles() {
  if (styled) return;
  styled = true;
  const s = document.createElement('style');
  s.textContent = `
    .help__diag { background: #f6f8fa; border: 1px solid #e2e7ec; border-radius: 6px;
      padding: 10px 12px; font-size: 12px; line-height: 1.5; max-height: 40vh;
      overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0 0 10px; }
    .help__note { font-size: .85em; color: #5a6470; margin: 0 0 4px; }
  `;
  document.head.append(s);
}

/** Whether a URL is a GitHub issue form, i.e. whether the prefill convention applies. */
function isGitHubIssues(url) {
  try {
    return new URL(url).hostname === 'github.com';
  } catch {
    return false;
  }
}

/**
 * What to tell the user about where this report goes. Three routes: our public GitHub (the
 * stock build), a deployment's own tracker, or a deployment's support mailbox.
 */
function bugRouteHint(route) {
  const who = route.siteName ? route.siteName : 'this deployment';
  if (route.email) {
    return `The details below go to ${who} at ${route.email}. Nothing is sent from here — your `
      + 'mail app opens with the report ready, and you press Send yourself.';
  }
  if (!isGitHubIssues(route.issues)) {
    return `${who} collects reports at ${route.issues}. Nothing is sent from here — copy the `
      + 'details below, open the tracker, and paste them in.';
  }
  return 'This opens a new issue on the public CrossTab repository with the details below '
    + 'filled in. Nothing is sent from here — you review it on GitHub and press Submit '
    + 'yourself. A GitHub account is needed to post.';
}

/**
 * A one-line description of WHICH CrossTab this is: the stock build says nothing (there is
 * nothing to say), a configured deployment names itself and its plugin namespace.
 */
function installLabel() {
  const cfg = deployConfig();
  if (!cfg.applied) return '';
  const who = cfg.siteName || 'self-hosted';
  return cfg.pluginDir ? `${who} (site plugins: ${cfg.pluginNamespace}-*)` : who;
}
