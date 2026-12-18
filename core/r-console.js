/**
 * @file r-console.js
 * The **R Console** workspace tab — a live REPL against the persistent WebR
 * session, for power users and for plugin authors who want to poke at R one line
 * at a time before wiring it into a plugin.
 *
 * It mirrors the plugin data contract on purpose: the variables you check are
 * bound in R as `vars` — a **data.frame** when several are checked, a plain
 * **vector** when one is (exactly what a plugin's multi- vs. single-variable
 * input receives) — so code you get working here copy/pastes straight into a
 * plugin's `run`. State persists across lines (`x <- 5` then `mean(x)`).
 *
 * Host feature, not a plugin: a sandboxed plugin can't draw an interactive
 * terminal. Output is R-generated text, inserted as text nodes (no HTML).
 */

import { el } from './plugin-stdlib.js';

/**
 * What the divider says when the project changes under the console.
 *
 * Three states, because two of them were conflated in the first draft and the browser
 * caught it: a project whose NAME has not bound yet is not a closed project, and
 * "project closed" printed over a freshly opened one is simply false. `hasProject` is
 * the authority on open-vs-closed; the name is read when the divider is drawn and the
 * binding settles slightly after the event that triggers it, so an unnamed-but-open
 * project gets an honest fallback rather than a timing bug dressed up as a closure.
 *
 * Exported and pure so the wording can be tested without a DOM.
 *
 * @param {{name?: string|null, hasProject?: boolean}} [state]
 */
export function projectChangeNote({ name = null, hasProject = true } = {}) {
  const what = hasProject
    ? (name ? `now in project “${name}”` : 'now in a different project')
    : 'project closed';
  return `${what} — the console above is still the same R session`;
}

export class RConsole {
  #host;
  #webr;
  #store;

  /** Checked variable names (local to the console — independent of the analysis
   * selection, so poking here doesn't change what pickers pre-select). */
  #checked = new Set();
  /** Bind raw codes instead of NA-folded values (#159). Off = the plugin default. */
  #keepMissing = false;
  #keepMissingCb;
  /** What the last bind put in `vars`: `{na, cells}` from consoleBind, `{}` if unknown. */
  #bound = {};
  /** Whether this binding has already explained its NA (see {@link #noteMissing}). */
  #naExplained = false;
  /** Submitted command history for ↑/↓ recall. */
  #history = [];
  #histIdx = -1;
  #booted = false;

  /** Variable-list filter text (matches name or label). */
  #filter = '';

  // elements
  #varsBox;
  #filterInput;
  #varsInfo;
  #libsInfo;
  #term;
  #prompt;
  #input;

  /**
   * @param {HTMLElement} host - The tab panel element.
   * @param {{ webr: import('./webr-manager.js').WebRManager, store: object }} deps
   *   `store` is the DatasetManager#api (getVariableMeta).
   */
  constructor(host, { webr, store }) {
    this.#host = host;
    this.#webr = webr;
    this.#store = store;
    this.#build();
  }

  #build() {
    this.#host.classList.add('rconsole');
    this.#host.innerHTML = `
      <div class="rc-scope">
        <strong>A scratchpad, not part of any project.</strong>
        Objects you define and libraries you load stay for the whole browser session —
        across project switches — and <strong>nothing here is saved with a project</strong>.
        Work you want to keep belongs in Transform ▸ Run R script…, which is recorded.
      </div>
      <div class="rc-varsbar">
        <input class="rc-filter" type="search" placeholder="Filter…" aria-label="Filter variables" autocomplete="off">
        <label class="rc-keepmissing" title="Off (the default) matches what a plugin receives: each variable's designated missing codes are already NA. On gives you the raw codes — what an analysis that reports its own valid/missing breakdown needs.">
          <input class="rc-keepmissing__cb" type="checkbox"> include missing values
        </label>
        <div class="rc-vars" role="group" aria-label="Variables to expose in R"></div>
      </div>
      <div class="rc-info">
        <div class="rc-info__line"><span class="rc-info__k">In R you have:</span> <span class="rc-vars-info">nothing checked</span></div>
        <div class="rc-info__line">
          <span class="rc-info__k">Libraries:</span>
          <input class="rc-lib-add" type="text" placeholder="+ load library…" autocomplete="off" spellcheck="false">
          <span class="rc-libs-info">…</span>
          <button type="button" class="rc-restart" title="Restart the R runtime: the only reliable way to unload libraries. Keeps your data, projects and output.">Restart R</button>
        </div>
      </div>
      <div class="rc-term" aria-live="polite">
        <div class="rc-prompt"><span class="rc-caret">&gt;</span><textarea class="rc-input" rows="1" spellcheck="false" autocomplete="off" aria-label="R input"></textarea></div>
      </div>`;

    this.#varsBox = this.#host.querySelector('.rc-vars');
    this.#filterInput = this.#host.querySelector('.rc-filter');
    this.#filterInput.addEventListener('input', () => {
      this.#filter = this.#filterInput.value;
      this.#renderVars();
    });
    this.#varsInfo = this.#host.querySelector('.rc-vars-info');
    this.#keepMissingCb = this.#host.querySelector('.rc-keepmissing__cb');
    this.#keepMissingCb?.addEventListener('change', () => {
      this.#keepMissing = !!this.#keepMissingCb.checked;
      void this.#rebind(); // the binding IS the setting — re-read `vars` immediately
    });
    this.#libsInfo = this.#host.querySelector('.rc-libs-info');
    this.#term = this.#host.querySelector('.rc-term');
    this.#prompt = this.#host.querySelector('.rc-prompt');
    this.#input = this.#host.querySelector('.rc-input');

    this.#input.addEventListener('keydown', (e) => this.#onKey(e));
    this.#input.addEventListener('input', () => this.#grow());
    // Clicking empty terminal space focuses the input (but let text be selected).
    this.#term.addEventListener('click', (e) => {
      if (e.target === this.#term || e.target === this.#prompt) this.#input.focus();
    });

    const libAdd = this.#host.querySelector('.rc-lib-add');
    libAdd.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const name = libAdd.value.trim();
        libAdd.value = '';
        if (name) void this.#loadLibrary(name);
      }
    });

    // Sits on the Libraries row because that is where the question gets asked. R's own
    // unload verbs do not reliably give a package back — `detach(unload = TRUE)` released
    // no shared object in testing and `unloadNamespace()` released some and not others —
    // so restarting the runtime is the honest answer rather than an Unload button that
    // would fail silently most of the time.
    this.#host.querySelector('.rc-restart')?.addEventListener('click', () => void this.#restart());

    this.#renderVars();
  }

  /**
   * Restart the R runtime: the one reliable way to unload libraries.
   *
   * Confirmed first, because it throws away more than the console's own state — every
   * installed package goes, and the next analysis that needs one re-fetches it. Data,
   * projects and output are untouched, which is what makes this gentler than reloading.
   */
  async #restart() {
    const d = document.createElement('dialog');
    d.className = 'ct-dialog';
    d.innerHTML = `
      <form method="dialog" class="ct-dialog__form">
        <h2 class="ct-dialog__title">Restart R?</h2>
        <p class="ct-dialog__hint">This clears <strong>every loaded library</strong> and everything
          defined in R — the console's variables and any Run R script results. It is the only
          reliable way to unload a library: R's own unload commands frequently cannot.</p>
        <p class="ct-dialog__hint"><strong>Your data, projects and output are kept.</strong>
          Packages reinstall on demand, so the next analysis that needs one will fetch it again.</p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="restart" type="submit" class="ct-dialog__primary">Restart R</button>
        </menu>
      </form>`;
    d.addEventListener('close', async () => {
      const go = d.returnValue === 'restart';
      d.remove();
      if (!go) return;
      this.#append('# restarting R…', 'rc-note');
      try {
        await this.#webr.restart();
      } catch (err) {
        this.#append(`Could not restart R: ${err.message}`, 'rc-err');
        return;
      }
      // The old session's objects are gone with it, so the transcript and the local
      // bookkeeping have to go too rather than describing a session that no longer exists.
      this.#history = [];
      this.#histIdx = -1;
      for (const node of [...this.#term.childNodes]) if (node !== this.#prompt) node.remove();
      this.#append('R restarted — all libraries unloaded and every R object cleared. Your data, projects and output are intact.', 'rc-note');
      await this.#rebind();
      await this.#refreshLibs(); // the Libraries row must show the restart, not the old list
      this.#input.focus();
    });
    document.body.append(d);
    d.showModal();
  }

  /** Called when the tab becomes visible: refresh the variable list and, on first
   * view, boot the session line + library list (which warms up WebR). */
  async onShow() {
    this.#renderVars();
    this.#input.focus();
    if (this.#booted) return;
    this.#booted = true;
    try {
      const v = await this.#webr.run('paste0(R.version$major, ".", R.version$minor)');
      const ver = String(Array.isArray(v.result?.values) ? v.result.values[0] : v.result || '');
      this.#append(`R ${ver || ''} ready — type R and press Enter. Checked variables are in \`vars\`.`, 'rc-note');
    } catch {
      this.#append('R ready.', 'rc-note');
    }
    void this.#refreshLibs();
  }

  /** Re-render the variable checkboxes (on dataset change), keeping the checked
   * set intersected with what still exists, and re-bind if it changed. */
  refresh() {
    this.#renderVars();
  }

  /**
   * Mark in the transcript that the project changed under the session.
   *
   * The console deliberately survives a project switch: it is one REPL against one
   * persistent R session, which is what makes `x <- 5` on line one still mean something
   * on line ten, and tearing it down would also unload packages that take real time to
   * fetch. But the scrollback then shows the previous project's work with nothing to say
   * so, which reads as though it belongs to the project now open — the owner reported
   * exactly that confusion.
   *
   * So the boundary is drawn rather than the history destroyed. Clearing the transcript
   * instead would answer the same complaint by throwing away work that, because none of
   * this is saved, the user cannot get back.
   */
  noteProjectChange(state) {
    // Nothing to mark before the user has used the console at all: a divider above an
    // empty terminal is noise, and on a fresh load it would be the first thing shown.
    if (!this.#booted) return;
    const line = el('div', { class: 'rc-switch' });
    line.append(el('span', { text: projectChangeNote(state) }));
    this.#term.insertBefore(line, this.#prompt);
    this.#term.scrollTop = this.#term.scrollHeight;
  }

  /** Clear the console and start over: wipe the visible transcript and the R
   * workspace (so objects you defined are gone), then re-expose the still-checked
   * variables as `vars`. Command history is cleared too. */
  async reset() {
    this.#history = [];
    this.#histIdx = -1;
    this.#input.value = '';
    this.#grow();
    try {
      // Clears the CONSOLE's own environment only (#160). It used to be
      // `rm(list = ls())` in globalenv, which also wiped whatever a recorded Run R
      // script step had produced — the scratchpad pulling the rug out from under the
      // logged lane, which is exactly the coupling the separate env exists to end.
      await this.#webr.evalConsole('rm(list = ls())', { scope: 'console' });
    } catch {
      /* best effort — clearing the screen still succeeds */
    }
    await this.#rebind(); // restore `vars` for the variables still checked
    // Clear the transcript *last*, after the async R work: a command still
    // running when reset was clicked resolves first (the WebR queue is serial), so
    // wiping the screen here also removes its late output.
    for (const node of [...this.#term.childNodes]) {
      if (node !== this.#prompt) node.remove();
    }
    // Says what survived, not just what went. "Workspace is reset" reads as though the
    // packages went too, and they did not — the owner cleared the console and watched
    // stargazer stay in the Libraries row directly above this line.
    this.#append(
      'Console cleared — the variables you defined here are gone. Loaded libraries and any '
      + 'Run R script results are untouched; use Restart R to clear libraries.',
      'rc-note',
    );
    this.#input.focus();
  }

  // --- variables -------------------------------------------------------------

  #renderVars() {
    const meta = this.#store.getVariableMeta?.() ?? [];
    const names = new Set(meta.map((m) => m.name));
    // Drop checked vars that no longer exist.
    let changed = false;
    for (const n of [...this.#checked]) if (!names.has(n)) { this.#checked.delete(n); changed = true; }

    this.#varsBox.replaceChildren();
    const q = this.#filter.trim().toLowerCase();
    const shown = q
      ? meta.filter((m) => m.name.toLowerCase().includes(q) || (m.label || '').toLowerCase().includes(q))
      : meta;
    if (!meta.length) {
      this.#varsBox.append(el('span', { text: 'No data loaded.', class: 'rc-vars__empty' }));
    } else if (!shown.length) {
      this.#varsBox.append(el('span', { text: 'No variables match the filter.', class: 'rc-vars__empty' }));
    } else {
      for (const m of shown) {
        const label = el('label', { class: 'rc-var' });
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = m.name;
        cb.checked = this.#checked.has(m.name);
        cb.addEventListener('change', () => {
          if (cb.checked) this.#checked.add(m.name);
          else this.#checked.delete(m.name);
          this.#rebind();
        });
        label.append(cb, el('span', { text: m.label || m.name }));
        label.title = m.label ? `${m.label} (${m.name})` : m.name;
        this.#varsBox.append(label);
      }
    }
    if (changed) this.#rebind();
  }

  /** Bind the checked variables into R as `vars` and update the info line. */
  async #rebind() {
    const cols = [...this.#checked];
    const multiple = cols.length > 1;
    try {
      // The binding changed, so any earlier explanation of its NA is spent.
      this.#bound = {};
      this.#naExplained = false;
      const res = await this.#webr.consoleBind(cols, multiple, { keepMissing: this.#keepMissing });
      this.#bound = { na: res?.na, cells: res?.cells };
    } catch (err) {
      this.#append(`Could not expose variables: ${err.message}`, 'rc-err');
      return;
    }
    if (!cols.length) {
      this.#varsInfo.textContent = 'nothing checked';
    } else {
      // Say WHICH data is bound. "vars — a data.frame (age, income)" gave no clue
      // whether -99 was still in there, which is the whole question this setting answers.
      // The NA count rides along for the same reason: the quietest place to disclose it
      // is the line that already describes the binding.
      const n = this.#bound.na;
      const missing = this.#keepMissing
        ? 'raw codes'
        : `missing → NA${Number.isFinite(n) ? ` (${n} NA)` : ''}`;
      const shape = multiple ? `a data.frame (${cols.join(', ')})` : `a vector (${cols[0]})`;
      this.#varsInfo.textContent = `vars — ${shape} · ${missing}`;
    }
  }

  /**
   * Explain an NA in the output in terms of the data we handed R — once per binding.
   *
   * This is deliberately a *diagnosis and nothing else*: it states how many NA are in
   * `vars`, and where they came from if that is something the host did (folding each
   * variable's designated missing codes, which the student never asked for and cannot
   * see in the Data grid). It does not name `na.rm`, suggest dropping the NA, or
   * otherwise imply that any particular handling is the right one — what to do about
   * missing data is the analyst's call, and in a teaching setting it is the
   * instructor's to teach. The tool's job stops at "here is why R said NA".
   */
  #noteMissing(output) {
    if (this.#naExplained || !this.#checked.size) return;
    const { na, cells } = this.#bound;
    if (!Number.isFinite(na) || na <= 0) return;
    if (!RConsole.#showsNA(output)) return;

    const of = Number.isFinite(cells) ? ` of ${cells}` : '';
    // Only credit the fold when a checked variable actually declares missing codes;
    // otherwise these NA are empty cells in the source and claiming otherwise would
    // teach the student something false about their own data.
    // No `{variables}` filter here: the console's store is the DatasetManager api, whose
    // getVariableMeta takes no options and would hand back every variable in the project
    // — so a declaration on some unchecked variable would answer for the checked ones.
    const meta = this.#store.getVariableMeta?.() ?? [];
    const declared = meta.some(
      (m) => this.#checked.has(m.name) && (m.missingValues?.length || m.missingRanges?.length),
    );
    const why = !this.#keepMissing && declared
      ? "this binding folds each variable's designated missing codes to NA, as a plugin's inputs are"
      : 'these values are empty in the data';
    this.#append(
      `# vars holds ${na} NA${of} — ${why}. R carries NA through most computations.`,
      'rc-note',
    );
    this.#naExplained = true;
  }

  /** Does R's printed output contain the NA/NaN token? */
  static #showsNA(output) {
    if (!output) return false;
    // Character values and labels can legitimately read "NA" (a country code, a level
    // name), so drop quoted runs before looking for the bare token.
    const bare = String(output)
      .replace(/"(?:[^"\\]|\\.)*"/g, '')
      .replace(/'(?:[^'\\]|\\.)*'/g, '');
    return /\bNA\b|\bNaN\b/.test(bare);
  }

  // --- libraries -------------------------------------------------------------

  async #refreshLibs() {
    try {
      const r = await this.#webr.run('paste(rev(.packages()), collapse = ", ")');
      const s = String(Array.isArray(r.result?.values) ? r.result.values[0] : r.result || '');
      this.#libsInfo.textContent = s || '(none)';
    } catch {
      this.#libsInfo.textContent = '(unavailable)';
    }
  }

  async #loadLibrary(name) {
    if (!/^[A-Za-z][A-Za-z0-9.]*$/.test(name)) {
      this.#append(`Not a valid package name: ${name}`, 'rc-err');
      return;
    }
    this.#append(`# loading library ${name}…`, 'rc-note');
    try {
      await this.#webr.installPackages([name]);
    } catch {
      /* may already be installed, or not in the WebR repo — library() reports it */
    }
    const res = await this.#webr.evalConsole(`suppressPackageStartupMessages(library(${name}))`);
    if (res.error) this.#append(res.output || `could not load ${name}`, 'rc-err');
    else this.#append(`${name} loaded.`, 'rc-note');
    void this.#refreshLibs();
  }

  // --- REPL ------------------------------------------------------------------

  #onKey(e) {
    // Enter runs; Shift+Enter inserts a newline (multi-line input).
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const code = this.#input.value;
      if (code.trim()) void this.#submit(code);
      return;
    }
    // ↑/↓ recall history only at the first/last line, so they still move the
    // caret within a multi-line entry.
    if (e.key === 'ArrowUp' && this.#caretInFirstLine()) {
      e.preventDefault();
      this.#recall(-1);
    } else if (e.key === 'ArrowDown' && this.#caretInLastLine()) {
      e.preventDefault();
      this.#recall(1);
    }
  }

  #caretInFirstLine() {
    return !this.#input.value.slice(0, this.#input.selectionStart).includes('\n');
  }

  #caretInLastLine() {
    return !this.#input.value.slice(this.#input.selectionEnd).includes('\n');
  }

  /** Auto-size the input to its content (1 line up to a cap, then it scrolls). */
  #grow() {
    this.#input.style.height = 'auto';
    this.#input.style.height = `${Math.min(this.#input.scrollHeight, 160)}px`;
  }

  #recall(dir) {
    if (!this.#history.length) return;
    if (this.#histIdx === -1) this.#histIdx = this.#history.length;
    this.#histIdx = Math.max(0, Math.min(this.#history.length, this.#histIdx + dir));
    this.#input.value = this.#history[this.#histIdx] ?? '';
    // caret to end
    const v = this.#input.value;
    this.#input.value = '';
    this.#input.value = v;
    this.#grow();
  }

  async #submit(code) {
    this.#history.push(code);
    this.#histIdx = -1;
    this.#append(code, 'rc-cmd');
    this.#input.value = '';
    this.#grow();
    this.#input.disabled = true;
    try {
      const res = await this.#webr.evalConsole(code);
      if (res.output) this.#append(res.output, res.error ? 'rc-err' : 'rc-result');
      for (const img of res.images || []) this.#appendPlot(img);
      if (!res.error) this.#noteMissing(res.output);
    } catch (err) {
      this.#append(String(err?.message ?? err), 'rc-err');
    } finally {
      this.#input.disabled = false;
      this.#input.focus();
    }
  }

  /** Append a text block just above the prompt (so the prompt stays inline, right
   * after the latest output) and scroll to it. */
  #append(text, cls) {
    const div = el('div', { text: text, class: cls });
    if (cls === 'rc-cmd') div.textContent = `> ${text}`;
    this.#term.insertBefore(div, this.#prompt);
    this.#term.scrollTop = this.#term.scrollHeight;
  }

  /** Render a captured plot (ImageBitmap) inline, above the prompt. */
  #appendPlot(img) {
    const canvas = document.createElement('canvas');
    canvas.className = 'rc-plot';
    canvas.width = img.width;
    canvas.height = img.height;
    canvas.getContext('2d').drawImage(img, 0, 0);
    this.#term.insertBefore(canvas, this.#prompt);
    this.#term.scrollTop = this.#term.scrollHeight;
  }
}
