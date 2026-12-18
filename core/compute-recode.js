/**
 * @file compute-recode.js
 * Host UI for the Phase-2 data transforms: **Transform ▸ Compute variable…** and
 * **Recode into new variable…**. Both create a new, *derived* variable through the
 * engine's logged transforms ({@link DataStore#computeVariable} /
 * {@link DataStore#recodeVariable}) — so they are non-destructive (sources stay
 * immutable), undoable, shown in the History panel, and exported to syntax.
 *
 * Host-owned (it draws host dialogs and drives engine transform methods), the same
 * line as the data grid and the Variable-View editor — not a sandboxed plugin.
 */
import { makeVarToolbar, filterVars } from './var-toolbar.js';
import { loadVarOrder, saveVarOrder, sortVars } from './var-order.js';
import { varNameError } from './data-store.js';
import { el, escapeHtml } from './plugin-stdlib.js';
import { seriesExpr, seriesSummary } from './series-ops.js';

export class ComputeRecode {
  #data;
  #menus;
  #results;
  #ui;

  /**
   * @param {Object} deps
   * @param {import('./dataset-manager.js').DatasetManager} deps.data
   * @param {import('./menu-shell.js').MenuShell} deps.menus
   * @param {{appendText: Function, appendError: Function}} deps.results - ResultsPane#api.
   * @param {import('./ui-service.js').UiService} [deps.ui] - Shared variable picker,
   *   so Recode's source uses the same searchable list as the plugins.
   */
  constructor({ data, menus, results, ui }) {
    this.#data = data;
    this.#menus = menus;
    this.#results = results;
    this.#ui = ui ?? null;
  }

  activate() {
    this.#menus.register({
      id: 'core:compute',
      path: ['Transform'],
      label: 'Compute variable…',
      order: 10,
      command: () => this.#openCompute(),
    });
    this.#menus.register({
      id: 'core:recode',
      path: ['Transform'],
      label: 'Recode into new variable…',
      order: 20,
      command: () => this.#openRecode(),
    });
    this.#menus.register({
      id: 'core:count-values',
      path: ['Transform'],
      label: 'Count values within cases…',
      order: 25,
      command: () => this.#openCount(),
    });
    // The three series transforms. Window functions have always worked in Compute
    // variable, but for PANEL data the hand-written form is a trap: omit PARTITION BY and
    // the last row of one unit silently becomes the first row of the next — wrong numbers,
    // no error, nothing on screen to suggest it. These dialogs make "within each unit" a
    // checkbox, which is the difference between a feature and a hazard.
    this.#menus.register({
      id: 'core:lag',
      path: ['Transform'],
      label: 'Lag / lead…',
      order: 26,
      command: () => this.#openSeries('lag'),
    });
    this.#menus.register({
      id: 'core:difference',
      path: ['Transform'],
      label: 'Difference…',
      order: 27,
      command: () => this.#openSeries('diff'),
    });
    this.#menus.register({
      id: 'core:trend',
      path: ['Transform'],
      label: 'Time trend…',
      order: 28,
      command: () => this.#openSeries('trend'),
    });
    this.#menus.register({
      id: 'core:select-cases',
      path: ['Transform'],
      label: 'Select cases…',
      order: 30,
      command: () => this.#openFilter(),
    });
  }

  // --- Series transforms (lag / lead / difference / trend) -------------------

  /** What each series dialog says and builds. One dialog, three shapes. */
  static SERIES = {
    lag: {
      title: 'Lag / lead',
      hint: 'Take a value from an earlier or a later period — the raw material for any dynamic model.',
      needsSource: true,
      needsDirection: true,
      suffix: (n, k, dir) => `${n}_${dir === 'lead' ? 'lead' : 'lag'}${k}`,
    },
    diff: {
      title: 'Difference',
      hint: 'The change from one period to the next, or the growth rate. Differencing is the standard cure for a non-stationary series.',
      needsSource: true,
      needsKindChoice: true,
      suffix: (n, k, _d, mode) => `${n}_${mode === 'pct' ? 'growth' : 'diff'}${k}`,
    },
    trend: {
      title: 'Time trend',
      hint: 'A counter — 1, 2, 3, … — in time order. The variable a "controlling for trend" regression needs.',
      needsSource: false,
      suffix: () => 'trend',
    },
  };

  /**
   * A variable-choosing button wired to the shared picker, with its own current value.
   *
   * Three of these per series dialog, which is why it is a helper rather than three
   * copies. It is the same control Recode's source uses, for the reason recorded there:
   * a plain `<select>` of every variable does not scale to a GSS extract's ~900, and its
   * longest option blows out the row. The picker is searchable, sortable and seeded from
   * the grid selection; a dropdown is none of those.
   */
  #varPicker(dialog, { name, title, hint, types, initial }) {
    const btn = dialog.querySelector(`button[name="${name}"]`);
    const label = btn.querySelector('.ct-cr__picklabel');
    const metaByName = new Map(this.#vars().map((m) => [m.name, m]));
    const state = { value: initial || '', onChange: null };
    const render = () => {
      const m = metaByName.get(state.value);
      label.textContent = m ? (m.label ? `${m.label} (${m.name})` : m.name) : 'Choose a variable…';
    };
    render();
    btn.addEventListener('click', async () => {
      if (!this.#ui) return;
      const picked = await this.#ui.selectVariables({
        title,
        hint,
        multiple: false,
        types,
        preselect: state.value ? [state.value] : undefined,
      });
      if (picked && picked[0]) {
        state.value = picked[0];
        render();
        state.onChange?.();
      }
    });
    return state;
  }

  #openSeries(kind) {
    if (!this.#guardData()) return;
    const spec = ComputeRecode.SERIES[kind];
    const vars = this.#vars();
    const pickBtn = (name) => `
      <button type="button" class="ct-cr__pick" name="${name}">
        <span class="ct-cr__picklabel"></span><span class="ct-cr__pickcaret" aria-hidden="true">▾</span>
      </button>`;
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog ct-dialog--wide';
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-cr">
        <h2 class="ct-dialog__title">${escapeHtml(spec.title)}</h2>
        <p class="ct-dialog__hint">${escapeHtml(spec.hint)}</p>
        ${spec.needsSource ? `
        <div class="ct-field">Variable${pickBtn('sourcebtn')}</div>` : ''}
        <div class="ct-field">Order by${pickBtn('orderbybtn')}</div>
        <p class="ct-hint">The variable that puts the rows in time order, such as year.</p>
        <label class="ct-check">
          <input type="checkbox" name="bygroup"> Within each unit of
        </label>
        ${pickBtn('groupbtn')}
        <p class="ct-hint">Tick this for <strong>panel</strong> data — several units each
          followed over time. Without it the series runs straight through from one unit into
          the next, which silently produces wrong values at every boundary.</p>
        ${spec.needsDirection ? `
        <label class="ct-field">Direction
          <select name="direction">
            <option value="lag" selected>Lag — an earlier period</option>
            <option value="lead">Lead — a later period</option>
          </select>
        </label>` : ''}
        ${spec.needsKindChoice ? `
        <label class="ct-field">Measure
          <select name="mode">
            <option value="abs" selected>Change — this period minus last</option>
            <option value="pct">Growth rate — the change as a proportion</option>
          </select>
        </label>` : ''}
        ${kind === 'trend' ? '' : `
        <label class="ct-field">Periods
          <input name="periods" type="number" min="1" step="1" value="1">
        </label>`}
        <label class="ct-field">New variable name
          <input name="name" type="text" autocomplete="off">
        </label>
        <div class="ct-cr__preview" aria-live="polite"></div>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Create</button>
        </menu>
      </form>`;

    const q = (sel) => dialog.querySelector(sel);

    // Seeded from the GRID SELECTION only, never from "the first variable in the file".
    // A pre-filled guess the user does not notice is worse than an empty control: the old
    // dropdown defaulted Order by to whatever came first, which on this very dataset was
    // a country name — a lag ordered by country, computed without complaint. An unchosen
    // picker says "Choose a variable…" and the preview names what is still missing.
    const known = new Set(vars.map((m) => m.name));
    const selected = (this.#data.getSelectedVariables?.() || []).filter((n) => known.has(n));
    const numericNames = new Set(vars.filter((m) => m.type === 'numeric').map((m) => m.name));
    const seedSource = selected.find((n) => numericNames.has(n)) || '';

    // The source is restricted to numeric because the op writes a numeric variable: a
    // lagged string would be TRY_CAST to DOUBLE and arrive as a column of nulls, which
    // is a worse answer than not offering it.
    const srcPick = spec.needsSource
      ? this.#varPicker(dialog, {
        name: 'sourcebtn',
        title: `${spec.title} — variable`,
        hint: 'The measure to take from another period. Numeric, because the new variable is numeric.',
        types: ['numeric'],
        initial: seedSource,
      })
      : { value: null };
    // Order and unit are deliberately unrestricted: a time index may be a year, a date or
    // a label, and a unit id is as often a name as a number.
    const orderPick = this.#varPicker(dialog, {
      name: 'orderbybtn',
      title: `${spec.title} — order by`,
      hint: 'The variable that puts the rows in time order, such as year.',
      initial: '',
    });
    const groupPick = this.#varPicker(dialog, {
      name: 'groupbtn',
      title: `${spec.title} — within each unit of`,
      hint: 'The variable identifying each unit followed over time, such as country or person.',
      initial: '',
    });

    const byGroup = q('input[name="bygroup"]');
    const groupBtn = q('button[name="groupbtn"]');
    groupBtn.disabled = true;
    byGroup.addEventListener('change', () => { groupBtn.disabled = !byGroup.checked; refresh(); });

    const nameInput = q('input[name="name"]');
    let nameTouched = false;
    nameInput.addEventListener('input', () => { nameTouched = true; });

    const build = () => {
      const source = spec.needsSource ? srcPick.value : null;
      const orderBy = orderPick.value;
      // Ticked but not yet chosen is NOT "no grouping": emitting PARTITION BY "" would be
      // a DuckDB error, and silently dropping the clause would quietly give the
      // cross-unit answer the checkbox exists to prevent. Reported as missing instead.
      const group = byGroup.checked ? groupPick.value : null;
      const direction = spec.needsDirection ? q('select[name="direction"]').value : 'lag';
      const mode = spec.needsKindChoice ? q('select[name="mode"]').value : 'abs';
      const periods = kind === 'trend' ? 1 : Math.max(1, Math.round(Number(q('input[name="periods"]').value) || 1));
      // What is still unchosen, named the way the control names it, so the preview can
      // ask for it instead of relaying a binder error about an empty identifier.
      const missing = [];
      if (spec.needsSource && !source) missing.push('a variable');
      if (!orderBy) missing.push('something to order by');
      if (byGroup.checked && !group) missing.push('the unit to work within');
      return {
        kind, source, orderBy, partitionBy: group, direction, mode, periods, missing,
        expr: missing.length
          ? ''
          : seriesExpr({ kind, source, orderBy, partitionBy: group, direction, mode, periods }),
      };
    };

    const previewHost = q('.ct-cr__preview');
    let seq = 0;
    const refresh = async () => {
      const b = build();
      if (!nameTouched && !b.missing.length) {
        nameInput.value = uniqueName(spec.suffix(b.source, b.periods, b.direction, b.mode), new Set(vars.map((m) => m.name)));
      }
      if (b.missing.length) {
        previewHost.replaceChildren(el('span', {
          text: `Still to choose: ${b.missing.join(', ')}.`,
          class: 'ct-hint',
        }));
        return;
      }
      const mine = ++seq;
      const res = await this.#data.previewExpression(b.expr, { limit: 5 });
      if (mine !== seq) return;
      if (res.error) {
        previewHost.replaceChildren(el('span', { text: res.error, class: 'ct-cr__previewerr' }));
        return;
      }
      const list = el('ol', { class: 'ct-cr__previewlist' });
      for (const v of res.values) {
        const li = el('li', {});
        if (v === null) li.append(el('em', { text: 'missing', class: 'ct-cr__previewnull' }));
        else li.append(el('code', { text: previewNumber(v) }));
        list.append(li);
      }
      previewHost.replaceChildren(
        el('div', { text: `First ${res.values.length} of ${res.rows.toLocaleString()} rows`, class: 'ct-hint' }),
        list,
      );
    };
    // The pickers report through their own callback (they are buttons, not inputs, so
    // there is no change event to listen for); the remaining plain controls still do.
    srcPick.onChange = refresh;
    orderPick.onChange = refresh;
    groupPick.onChange = refresh;
    for (const sel of ['select[name="direction"]', 'select[name="mode"]', 'input[name="periods"]']) {
      q(sel)?.addEventListener('change', refresh);
      q(sel)?.addEventListener('input', refresh);
    }

    dialog.addEventListener('close', async () => {
      const ok = dialog.returnValue === 'ok';
      const b = build();
      const name = nameInput.value.trim();
      dialog.remove();
      if (!ok) return;
      if (b.missing.length) {
        this.#results.appendError(`${spec.title}: still to choose — ${b.missing.join(', ')}.`);
        return;
      }
      try {
        // A plain computeVar, with the structured recipe carried alongside it. The fold
        // ignores the extra field and runs the expression; script export reads it and
        // writes `L1.x` / `LAG(x)` instead of untranslatable window SQL. Provenance at
        // write time — the dialog is the only place that knows this was a lag.
        const opId = await this.#data.computeVariable(name, b.expr, 'numeric', {
          series: {
            kind: b.kind,
            source: b.source,
            orderBy: b.orderBy,
            partitionBy: b.partitionBy,
            direction: b.direction,
            mode: b.mode,
            periods: b.periods,
          },
        });
        this.#results.appendText(seriesSummary(b, name), { tag: opId });
      } catch (err) {
        this.#results.appendError(err.message);
      }
    });
    this.#wireNameValidation(dialog);
    document.body.append(dialog);
    dialog.showModal();
    refresh();
  }

  // --- Select cases (row filter) ---------------------------------------------

  #openFilter() {
    if (!this.#guardData()) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog ct-dialog--wide';
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-cr">
        <h2 class="ct-dialog__title">Select cases</h2>
        <p class="ct-dialog__hint">Keep only the rows where a condition is true (e.g.
          <code>"age" &gt;= 18</code>, <code>"grp" = 1</code>, <code>"year" &gt; 2000 AND "region" = 'West'</code>).
          Non-destructive — it filters the working view; undo or History restores all rows.</p>
        <label class="ct-field">Keep cases where
          <textarea name="cond" rows="2" class="ct-cr__expr" placeholder="&quot;age&quot; >= 18 AND &quot;grp&quot; = 1"></textarea>
        </label>
        <div class="ct-cr__palette"></div>
        <p class="ct-hint">Click a variable to insert it — variables appear in <code>"double quotes"</code>
          (how column names are written); put text <em>values</em> in <code>'single quotes'</code>.
          Comparisons: <code>= != &lt; &lt;= &gt; &gt;=</code> · combine with <code>AND OR NOT</code> ·
          <code>IN (…)</code>, <code>IS NULL</code>. Categorical variables are stored as <em>codes</em>
          (the grid shows their labels) — match the code, e.g. <code>"gender" = '1'</code>.</p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Select</button>
        </menu>
      </form>`;

    const cond = dialog.querySelector('textarea[name="cond"]');
    this.#wireVarPalette(dialog.querySelector('.ct-cr__palette'), cond);

    dialog.addEventListener('close', async () => {
      const ok = dialog.returnValue === 'ok';
      const condition = cond.value.trim();
      const vars = this.#vars();
      dialog.remove();
      if (!ok || !condition) return;
      try {
        const before = this.#data.rowCount;
        const opId = await this.#data.filterCases(condition);
        const after = this.#data.rowCount;
        // 0 rows is the classic "filtered a label, but the column stores codes"
        // trap — diagnose it and tell the user the exact code to match.
        const note = after === 0 && before > 0 ? diagnoseZeroRows(condition, vars) : '';
        this.#results.appendText(
          `Selected cases where \`${condition}\` — ${after.toLocaleString()} of ${before.toLocaleString()} rows kept.${note}`,
          { tag: opId },
        );
      } catch (err) {
        this.#results.appendError(err.message);
      }
    });
    this.#wireNameValidation(dialog);
    document.body.append(dialog);
    dialog.showModal();
  }

  #vars() {
    return this.#data.getVariableMeta();
  }

  /**
   * Live-validate a dialog's "new variable name" field against the same rule the store
   * enforces ({@link varNameError}): flag the box red with a message below it as soon as
   * a bad character/name is typed, and disable the primary button until it's valid — so
   * the user learns the rule inline instead of hitting an error only on submit. Shared
   * by every new-variable dialog (Compute, Recode, Count).
   */
  #wireNameValidation(dialog) {
    const input = dialog.querySelector('input[name="name"]');
    if (!input) return;
    const ok = dialog.querySelector('button[value="ok"]');
    const taken = new Set(this.#vars().map((m) => m.name));
    const msg = el('p', { class: 'ct-cr__nameerr' });
    msg.setAttribute('role', 'alert');
    msg.hidden = true;
    (input.closest('.ct-field') || input.parentElement).append(msg);
    const validate = () => {
      const err = varNameError(input.value, taken);
      // Don't shout at an empty field (nothing typed yet); still block submit though.
      const showErr = input.value.trim() !== '' && !!err;
      input.classList.toggle('is-invalid', showErr);
      msg.textContent = showErr ? err : '';
      msg.hidden = !showErr;
      if (ok) ok.disabled = !!err;
    };
    input.addEventListener('input', validate);
    validate();
  }

  /**
   * Fill a variable **chip palette** (click a chip to insert `"name"` into `target`)
   * with the same filter/sort strip the plugin picker and Data grid carry, and float
   * the grid's current selection to the top above a thin separator. The chips stay
   * click-to-insert — this is the Compute/Select-cases expression builder, not a
   * role-picker — but they're now findable in a large dataset. Inserts the toolbar
   * just above `paletteEl` (between the formula box and the chips).
   *
   * @param {HTMLElement} paletteEl - the `.ct-cr__palette` container.
   * @param {HTMLTextAreaElement} target - the expression textarea chips insert into.
   */
  #wireVarPalette(paletteEl, target) {
    const metas = this.#vars();
    const known = new Set(metas.map((m) => m.name));
    // Snapshot the grid selection once (like the picker's "Selected" group): clicking a
    // chip inserts text, it doesn't change the selection, so the top group stays put.
    const selectedNames = new Set((this.#data.getSelectedVariables?.() || []).filter((n) => known.has(n)));
    const selected = metas.filter((m) => selectedNames.has(m.name));
    const rest = metas.filter((m) => !selectedNames.has(m.name));

    let query = '';
    const bar = makeVarToolbar({
      variant: 'dialog',
      order: loadVarOrder(),
      onFilter: (q) => { query = q; render(); },
      onOrder: (v) => { saveVarOrder(v); render(); },
    });
    paletteEl.before(bar.el);
    const orderSel = bar.orderSelect;

    const chip = (m) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ct-cr__chip';
      b.textContent = m.name;
      b.title = codeHint(m) || m.label || m.name;
      b.addEventListener('click', () => insertAtCursor(target, identForExpr(m.name)));
      return b;
    };
    const render = () => {
      paletteEl.replaceChildren();
      const show = (rows) => sortVars(filterVars(rows, query), orderSel.value);
      const top = show(selected);
      const bottom = show(rest);
      for (const m of top) paletteEl.append(chip(m));
      if (top.length && bottom.length) {
        const sep = document.createElement('div');
        sep.className = 'ct-cr__palette-sep';
        paletteEl.append(sep);
      }
      for (const m of bottom) paletteEl.append(chip(m));
      if (!top.length && !bottom.length) paletteEl.append(el('span', { text: 'No variable matches that filter.', class: 'ct-hint' }));
    };
    render();
  }

  #guardData() {
    if (this.#data.rowCount === 0) {
      this.#results.appendError('No data is loaded — import a dataset first.');
      return false;
    }
    return true;
  }

  // --- Compute ---------------------------------------------------------------

  /**
   * The function palette: grouped, click-to-insert, with a one-line explanation each.
   *
   * **Curated, deliberately.** The expression goes straight to DuckDB, so hundreds of
   * functions already work; mirroring that catalogue into the UI would be a second place
   * holding knowledge the engine owns, and it would drift with every version bump of a
   * pinned dependency. So this is the set that matches what people actually compute,
   * and the textarea stays the escape hatch for everything else.
   *
   * `⟨…⟩` marks a slot. Inserting selects the first one, so the next keystroke replaces it
   * — the template is a starting point, not something to clean up afterwards.
   *
   * The **Over time** group is the reason this palette exists at all. Window functions
   * have always worked here and nothing ever said so, which left a whole chapter of
   * time-series work reachable only by someone who already knew DuckDB. `note` flags the
   * ones with a dedicated guided dialog, because for panel data the hand-written form is
   * a trap: omit PARTITION BY and the last row of one unit silently becomes the first
   * row of the next.
   */
  static FUNCTION_GROUPS = [
    {
      label: 'Arithmetic',
      items: [
        { ins: 'abs(⟨x⟩)', desc: 'distance from zero, sign removed' },
        { ins: 'sqrt(⟨x⟩)', desc: 'square root' },
        { ins: 'ln(⟨x⟩)', desc: 'natural log — the usual one in economics' },
        { ins: 'log10(⟨x⟩)', desc: 'log base 10' },
        { ins: 'exp(⟨x⟩)', desc: 'undoes ln' },
        { ins: 'round(⟨x⟩, 2)', desc: 'round to 2 decimal places' },
        { ins: 'floor(⟨x⟩)', desc: 'round down to a whole number' },
        { ins: 'ceil(⟨x⟩)', desc: 'round up to a whole number' },
      ],
    },
    {
      label: 'Conditions',
      items: [
        { ins: 'CASE WHEN ⟨condition⟩ THEN ⟨value⟩ ELSE ⟨other⟩ END', desc: 'one value if a test holds, another if not' },
        { ins: 'CASE WHEN ⟨x⟩ IS NULL THEN ⟨value⟩ ELSE ⟨x⟩ END', desc: 'fill in where a value is missing' },
      ],
    },
    {
      label: 'Whole column',
      items: [
        { ins: '⟨x⟩ - avg(⟨x⟩) OVER ()', desc: 'centred: each value minus the mean' },
        { ins: '(⟨x⟩ - avg(⟨x⟩) OVER ()) / stddev(⟨x⟩) OVER ()', desc: 'standardised (z-score)' },
        { ins: '⟨x⟩ / max(⟨x⟩) OVER ()', desc: 'as a share of the largest value' },
      ],
    },
    {
      label: 'Over time',
      items: [
        { ins: 'lag(⟨x⟩) OVER (ORDER BY ⟨time⟩)', desc: 'the previous period’s value', note: 'lag' },
        { ins: 'lead(⟨x⟩) OVER (ORDER BY ⟨time⟩)', desc: 'the next period’s value', note: 'lag' },
        { ins: '⟨x⟩ - lag(⟨x⟩) OVER (ORDER BY ⟨time⟩)', desc: 'change since last period', note: 'diff' },
        {
          ins: '(⟨x⟩ - lag(⟨x⟩) OVER (ORDER BY ⟨time⟩)) / lag(⟨x⟩) OVER (ORDER BY ⟨time⟩)',
          desc: 'growth rate since last period',
          note: 'diff',
        },
        { ins: 'sum(⟨x⟩) OVER (ORDER BY ⟨time⟩)', desc: 'running total' },
        { ins: 'row_number() OVER (ORDER BY ⟨time⟩)', desc: 'a time trend: 1, 2, 3, …', note: 'trend' },
        { ins: 'rank() OVER (ORDER BY ⟨x⟩)', desc: 'rank, largest value getting 1' },
      ],
    },
  ];

  /** Slot token used by the templates above. */
  static SLOT = /⟨[^⟩]*⟩/;

  /**
   * Insert a template and put the caret on its first slot. A template with no slot (none
   * today, but the shape allows one) just lands at the caret.
   */
  #insertTemplate(target, text) {
    const start = target.selectionStart ?? target.value.length;
    insertAtCursor(target, text);
    const slot = ComputeRecode.SLOT.exec(text);
    if (slot) {
      target.selectionStart = start + slot.index;
      target.selectionEnd = start + slot.index + slot[0].length;
    }
    target.focus();
  }

  /** Build the grouped function palette into `host`, inserting into `target`. */
  #wireFnPalette(host, target) {
    host.replaceChildren();
    for (const group of ComputeRecode.FUNCTION_GROUPS) {
      const box = el('div', { class: 'ct-cr__fngroup' });
      box.append(el('div', { text: group.label, class: 'ct-cr__fnlabel' }));
      for (const item of group.items) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ct-cr__fn';
        // The template is the label: a reader learns the shape from the button itself,
        // which is the whole point of showing it rather than a bare function name.
        b.append(el('code', { text: item.ins, class: 'ct-cr__fncode' }));
        b.append(el('span', { text: item.desc, class: 'ct-cr__fndesc' }));
        b.addEventListener('click', () => this.#insertTemplate(target, item.ins));
        box.append(b);
      }
      host.append(box);
    }
  }

  /**
   * Live preview of what the expression would produce, debounced.
   *
   * Shows values, not a verdict: a column of nulls is a legitimate and very common first
   * result (a lag with no ORDER BY, a divide by a missing value), and it tells the user
   * far more than "invalid" would. An error is shown verbatim, because DuckDB's messages
   * name the offending token and the user is looking straight at the expression.
   */
  #wirePreview(dialog, exprEl) {
    const host = dialog.querySelector('.ct-cr__preview');
    if (!host) return;
    let timer = null;
    let seq = 0;
    const render = async () => {
      const mine = ++seq;
      const text = exprEl.value.trim();
      if (!text) {
        host.replaceChildren(el('span', { text: 'Type an expression to see what it produces.', class: 'ct-hint' }));
        return;
      }
      const res = await this.#data.previewExpression(text, { limit: 5 });
      // A slower earlier keystroke must not overwrite a faster later one.
      if (mine !== seq) return;
      if (res.error) {
        host.replaceChildren(el('span', { text: res.error, class: 'ct-cr__previewerr' }));
        return;
      }
      if (!res.values.length) {
        host.replaceChildren(el('span', { text: 'No rows to preview.', class: 'ct-hint' }));
        return;
      }
      const list = el('ol', { class: 'ct-cr__previewlist' });
      for (const v of res.values) {
        const li = el('li', {});
        if (v === null) li.append(el('em', { text: 'missing', class: 'ct-cr__previewnull' }));
        else li.append(el('code', { text: previewNumber(v) }));
        list.append(li);
      }
      host.replaceChildren(
        el('div', { text: `First ${res.values.length} of ${res.rows.toLocaleString()} rows`, class: 'ct-hint' }),
        list,
      );
    };
    exprEl.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(render, 250);
    });
    render();
  }

  #openCompute() {
    if (!this.#guardData()) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog ct-dialog--wide';
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-cr">
        <h2 class="ct-dialog__title">Compute variable</h2>
        <p class="ct-dialog__hint">Create a new variable from an expression of existing
          variables (e.g. <code>"income" / 1000</code>, <code>"a" + "b" + "c"</code>,
          <code>sqrt("x")</code>). Variable names go in "double quotes" — that is what
          clicking one below inserts; text values go in 'single quotes'.</p>
        <div class="ct-row">
          <label class="ct-field">New variable name
            <input name="name" type="text" placeholder="e.g. income_k" autocomplete="off">
          </label>
          <label class="ct-field">Type
            <select name="type"><option value="numeric">numeric</option><option value="string">string</option></select>
          </label>
        </div>
        <label class="ct-field">Expression
          <textarea name="expr" rows="3" class="ct-cr__expr" placeholder="&quot;income&quot; / 1000"></textarea>
        </label>
        <div class="ct-cr__preview" aria-live="polite"></div>
        <div class="ct-cr__two">
          <div class="ct-cr__col">
            <div class="ct-cr__collabel">Variables</div>
            <div class="ct-cr__palette"></div>
          </div>
          <div class="ct-cr__col">
            <div class="ct-cr__collabel">Functions</div>
            <div class="ct-cr__fns"></div>
          </div>
        </div>
        <p class="ct-hint">Click a variable or a function to insert it; the
          <code>⟨slots⟩</code> are selected so you can type straight over them. Operators:
          <code>+ - * / ^</code>. Anything DuckDB understands works here, not only what is
          listed. For lags and differences on <strong>panel</strong> data use
          Transform ▸ Lag / lead…, which handles each unit separately.</p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Compute</button>
        </menu>
      </form>`;

    const expr = dialog.querySelector('textarea[name="expr"]');
    this.#wireVarPalette(dialog.querySelector('.ct-cr__palette'), expr);
    this.#wireFnPalette(dialog.querySelector('.ct-cr__fns'), expr);
    this.#wirePreview(dialog, expr);

    dialog.addEventListener('close', async () => {
      const ok = dialog.returnValue === 'ok';
      const name = dialog.querySelector('input[name="name"]').value.trim();
      const type = dialog.querySelector('select[name="type"]').value;
      const expression = expr.value.trim();
      dialog.remove();
      if (!ok) return;
      try {
        const opId = await this.#data.computeVariable(name, expression, type);
        this.#results.appendText(`Computed **${name}** = \`${expression}\`.`, { tag: opId });
      } catch (err) {
        this.#results.appendError(err.message);
      }
    });
    this.#wireNameValidation(dialog);
    document.body.append(dialog);
    dialog.showModal();
  }

  // --- Recode ----------------------------------------------------------------

  #openRecode() {
    if (!this.#guardData()) return;
    const vars = this.#vars();
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog ct-dialog--wide ct-cr-dialog';
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-cr">
        <h2 class="ct-dialog__title">Recode into new variable</h2>
        <p class="ct-dialog__hint">Map the values of a variable into a new one
          (collapse categories, reverse-code, bin a scale).</p>
        <div class="ct-row">
          <div class="ct-field">Recode from
            <button type="button" class="ct-cr__pick" name="sourcebtn">
              <span class="ct-cr__picklabel"></span><span class="ct-cr__pickcaret" aria-hidden="true">▾</span>
            </button>
          </div>
          <label class="ct-field">New variable name
            <input name="name" type="text" placeholder="e.g. agegroup" autocomplete="off">
          </label>
          <label class="ct-field">Variable label
            <input name="varlabel" type="text" placeholder="e.g. Age group" autocomplete="off">
          </label>
        </div>
        <div class="ct-row">
          <label class="ct-field">Type
            <select name="type"><option value="numeric">numeric</option><option value="factor">factor</option><option value="string">string</option></select>
          </label>
          <label class="ct-field">Measure <span class="ct-hint">what the new variable can be used for</span>
            <select name="measure">
              <option value="nominal">nominal (categories)</option>
              <option value="ordinal">ordinal (ranked categories)</option>
              <option value="scale">scale (a quantity)</option>
            </select>
          </label>
        </div>
        <div class="ct-cr__ruleshead"><span>Old value</span><span></span><span></span><span>New value</span><span></span><span>Label for it</span><span></span></div>
        <div class="ct-cr__rules"></div>
        <button type="button" class="ct-cr__addrule">+ Add rule</button>
        <div class="ct-cr__else"></div>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Recode</button>
        </menu>
      </form>`;

    const rulesEl = dialog.querySelector('.ct-cr__rules');
    const rows = [];
    const addRow = () => {
      const r = makeRuleRow(() => {
        const i = rows.indexOf(r);
        if (i >= 0) rows.splice(i, 1);
        r.el.remove();
      });
      rows.push(r);
      rulesEl.append(r.el);
    };
    addRow();
    dialog.querySelector('.ct-cr__addrule').addEventListener('click', addRow);

    // Recode source: the SAME searchable picker the plugins use (ui.selectVariables),
    // pre-seeded from the grid selection. A plain <select> of every variable doesn't
    // scale — a GSS extract has thousands — and its longest option used to blow out the
    // row; a compact button that opens the shared picker fixes both.
    const known = new Set(vars.map((m) => m.name));
    const preselected = (this.#data.getSelectedVariables?.() || []).filter((n) => known.has(n));
    let source = preselected[0] || vars[0]?.name || '';
    const metaByName = new Map(vars.map((m) => [m.name, m]));
    const srcBtn = dialog.querySelector('button[name="sourcebtn"]');
    const srcLabel = srcBtn.querySelector('.ct-cr__picklabel');
    const renderSource = () => {
      const m = metaByName.get(source);
      srcLabel.textContent = m ? (m.label ? `${m.label} (${m.name})` : m.name) : 'Choose a variable…';
    };
    renderSource();
    srcBtn.addEventListener('click', async () => {
      if (!this.#ui) return;
      const picked = await this.#ui.selectVariables({
        title: 'Recode from',
        hint: 'The variable whose values you want to map into a new one.',
        multiple: false,
        preselect: source ? [source] : undefined,
      });
      if (picked && picked[0]) { source = picked[0]; renderSource(); }
    });

    // "All other values →" else row.
    const elseRow = makeToControls();
    elseRow.kind.value = 'copy';
    elseRow.sync();
    const elseWrap = dialog.querySelector('.ct-cr__else');
    elseWrap.append(el('span', { text: 'All other values →', class: 'ct-cr__elselabel' }), elseRow.el);

    // Default the measure from the rules, live: a map onto discrete values is a
    // set of categories; anything that copies the original through is still a
    // quantity. The select stays editable — this only saves the common case from
    // being wrong by default. Once the user touches it, we stop guessing.
    const measureEl = dialog.querySelector('select[name="measure"]');
    let measureTouched = false;
    measureEl.addEventListener('change', () => { measureTouched = true; });
    const inferMeasure = () => {
      if (measureTouched) return;
      const targets = [...rows.map((r) => r.read()).filter(Boolean).map((r) => r.to), elseRow.read()];
      const copies = targets.some((t) => t && t.kind === 'copy');
      measureEl.value = copies ? 'scale' : 'nominal';
    };
    dialog.addEventListener('input', inferMeasure);
    dialog.addEventListener('change', inferMeasure);
    inferMeasure();

    dialog.addEventListener('close', async () => {
      const ok = dialog.returnValue === 'ok';
      const name = dialog.querySelector('input[name="name"]').value.trim();
      const type = dialog.querySelector('select[name="type"]').value;
      const varLabel = dialog.querySelector('input[name="varlabel"]').value.trim();
      const measure = measureEl.value;
      const read = rows.map((r) => r.read());
      const rules = read.filter(Boolean);
      // Value labels the user typed beside each rule's new value, e.g. 1 = Agree.
      // Collecting them here (rather than sending the user to Variable View) is the
      // whole point: the packet names the new variable AND its labels in one breath,
      // eight times in a single lab.
      const valueLabels = {};
      rows.forEach((r, i) => {
        const rule = read[i];
        const text = r.labelText();
        if (!text || !rule || rule.to?.kind !== 'value') return;
        if (rule.to.value !== '') valueLabels[String(rule.to.value)] = text;
      });
      const elseRule = elseRow.read();
      dialog.remove();
      if (!ok) return;
      try {
        // The new variable's metadata (label / value labels / measure) is folded onto
        // the recode op, so the whole thing is ONE step in History and one Undo — it
        // reads as a single action to the user, which is what it is. (The syntax export
        // still writes the metadata as its own lines, so it stays lossless.)
        const opId = await this.#data.recodeVariable(name, source, rules, type, elseRule, {
          label: varLabel || undefined,
          valueLabels: Object.keys(valueLabels).length ? valueLabels : undefined,
          measure,
        });
        const labelled = Object.keys(valueLabels).length;
        this.#results.appendText(
          `Recoded **${source}** → **${name}** (${rules.length} rule${rules.length === 1 ? '' : 's'}` +
            `${labelled ? `, ${labelled} value label${labelled === 1 ? '' : 's'}` : ''}, ${measure}).`,
          { tag: opId }, // undo of the recode drops this line
        );
      } catch (err) {
        this.#results.appendError(err.message);
      }
    });
    this.#wireNameValidation(dialog);
    document.body.append(dialog);
    dialog.showModal();
  }

  // --- Count values within cases (index builder) -----------------------------

  /**
   * SPSS's **Count Values Within Cases** (#174k) — the index builder.
   *
   * Building an index is a standard first-course exercise: take eight
   * dichotomous items, count how many a respondent agreed with, and analyse the
   * count. Compute could already do `a + b + c`, but *counting a specific value*
   * across a variable list meant hand-writing a `CASE WHEN` per variable, eight
   * times, with no way to say "and only score people who answered them all".
   *
   * It emits an ordinary `computeVar` transform rather than a new op type. The
   * expression it writes is exactly what a user could have typed, so the step is
   * undoable, appears in History, and round-trips through the syntax editor as a
   * single `compute` line with nothing lost.
   */
  #openCount() {
    if (!this.#guardData()) return;
    const vars = this.#vars();
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog ct-dialog--wide';
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-cr">
        <h2 class="ct-dialog__title">Count values within cases</h2>
        <p class="ct-dialog__hint">Score each case on how many of the chosen variables
          hold one of the values you name — the usual way to build an index from a
          battery of items.</p>
        <div class="ct-row">
          <label class="ct-field">New variable name
            <input name="name" type="text" placeholder="e.g. immig_index" autocomplete="off">
          </label>
          <label class="ct-field">Variable label
            <input name="varlabel" type="text" placeholder="e.g. Pro-immigration index" autocomplete="off">
          </label>
        </div>
        <p class="ct-cr__counthead">Count across these variables</p>
        <button type="button" class="ct-cr__pick" name="countvarsbtn">
          <span class="ct-cr__picklabel"></span><span class="ct-cr__pickcaret" aria-hidden="true">▾</span>
        </button>
        <p class="ct-cr__counthead">…each time the value is</p>
        <div class="ct-cr__matches"></div>
        <button type="button" class="ct-cr__addrule">+ Add value</button>
        <label class="ct-cr__complete">
          <input type="checkbox" name="complete" checked>
          Leave the score blank for a case that is missing any of these variables
          <span class="ct-hint">(off: missing items just don't count towards the score)</span>
        </label>
        <p class="ct-hint">Categorical variables are stored as <em>codes</em> (the grid shows
          their labels) — count the code, not the label.</p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Count</button>
        </menu>
      </form>`;

    // The variable list uses the SAME searchable multi-picker the plugins use
    // (ui.selectVariables) — filter/sort + pre-checked from the grid selection — rather
    // than an inline tick-list of every variable (which doesn't scale to a GSS extract).
    const known = new Set(vars.map((m) => m.name));
    const metaByName = new Map(vars.map((m) => [m.name, m]));
    let chosen = (this.#data.getSelectedVariables?.() || []).filter((n) => known.has(n));
    const countBtn = dialog.querySelector('button[name="countvarsbtn"]');
    const countLabel = countBtn.querySelector('.ct-cr__picklabel');
    const renderChosen = () => {
      if (!chosen.length) { countLabel.textContent = 'Choose variables…'; return; }
      const names = chosen.map((n) => metaByName.get(n)?.name || n);
      countLabel.textContent = `${chosen.length} variable${chosen.length === 1 ? '' : 's'}: ${names.join(', ')}`;
    };
    renderChosen();
    countBtn.addEventListener('click', async () => {
      if (!this.#ui) return;
      const picked = await this.#ui.selectVariables({
        title: 'Count across these variables',
        hint: 'Pick the battery of items to score each case on.',
        multiple: true,
        preselect: chosen,
      });
      if (picked) { chosen = picked; renderChosen(); }
    });

    const matchesEl = dialog.querySelector('.ct-cr__matches');
    const matches = [];
    const addMatch = () => {
      const r = makeMatchRow(() => {
        const i = matches.indexOf(r);
        if (i >= 0) matches.splice(i, 1);
        r.el.remove();
      });
      matches.push(r);
      matchesEl.append(r.el);
    };
    addMatch();
    dialog.querySelector('.ct-cr__addrule').addEventListener('click', addMatch);

    dialog.addEventListener('close', async () => {
      const ok = dialog.returnValue === 'ok';
      const name = dialog.querySelector('input[name="name"]').value.trim();
      const varLabel = dialog.querySelector('input[name="varlabel"]').value.trim();
      const complete = dialog.querySelector('input[name="complete"]').checked;
      const tests = matches.map((r) => r.read()).filter(Boolean);
      dialog.remove();
      if (!ok) return;
      try {
        if (!chosen.length) throw new Error('Count: choose at least one variable to count across.');
        if (!tests.length) throw new Error('Count: name at least one value to count.');
        const opId = await this.#data.computeVariable(name, countExpr(chosen, tests, complete, metaByName), 'numeric');
        // A count is a quantity, and it is the thing the next analysis means to
        // average — so it is declared scale, not left to be guessed at.
        const patch = { measurementLevel: 'scale' };
        if (varLabel) patch.label = varLabel;
        await this.#data.updateVariable(name, patch);
        this.#results.appendText(
          `Counted **${name}** across ${chosen.length} variable${chosen.length === 1 ? '' : 's'}` +
            `${complete ? ', blank unless all were answered' : ''}.`,
          { tag: opId },
        );
      } catch (err) {
        this.#results.appendError(err.message);
      }
    });
    this.#wireNameValidation(dialog);
    document.body.append(dialog);
    dialog.showModal();
  }
}

// --- recode rule row ---------------------------------------------------------

/** One recode rule: a "from" matcher and a "to" target. Returns `{el, read()}`
 * where read() yields `{from, value?|lo,hi, to}` or null if incomplete. */
function makeRuleRow(onRemove) {
  const wrap = el('div', { class: 'ct-cr__rule' });

  const matcher = makeFromControls();
  const from = matcher.kind;
  const fromInputs = matcher.el;

  const arrow = el('span', { text: '→', class: 'ct-cr__arrow' });
  const to = makeToControls();

  // The value label for this rule's new value ("1 = Agree"), typed here rather
  // than on a second trip through Variable View (#174j). Only meaningful when the
  // target IS a value, so it hides with the value input.
  const lbl = inputEl('label (optional)', 'ct-cr__tolabel', 'Label for the new value');
  // The input sits in its own cell so hiding it doesn't collapse the grid column
  // and slide the remove button under the reader's cursor.
  const lblCell = el('span', { class: 'ct-cr__tolabelcell' });
  lblCell.append(lbl);
  const syncLabel = () => { lbl.hidden = to.kind.value !== 'value'; };
  to.kind.addEventListener('change', syncLabel);
  syncLabel();

  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'ct-cr__rm';
  rm.textContent = '✕';
  rm.title = 'Remove rule';
  rm.addEventListener('click', onRemove);

  // The new-value KIND select and its VALUE input go in as SEPARATE grid cells (not
  // wrapped together), so the value input gets its own full column instead of sharing
  // one with the select.
  wrap.append(from, fromInputs, arrow, to.kind, to.value, lblCell, rm);

  const read = () => {
    const match = matcher.read();
    return match ? { ...match, to: to.read() } : null;
  };
  return { el: wrap, read, labelText: () => (lbl.hidden ? '' : lbl.value.trim()) };
}

/**
 * The "old value" half of a rule: a value / range / missing selector and its
 * inputs. Shared by the Recode rule rows and the Count dialog's value list, which
 * ask the same question — *which values of this variable do you mean?* — and
 * should therefore not answer it with two different sets of controls.
 *
 * Returns `{kind, el, read()}`: `kind` is the selector (its own grid cell),
 * `el` the inputs, and `read()` yields `{from:'value',value} |
 * {from:'range',lo,hi} | {from:'missing'}`, or null when incomplete.
 */
function makeFromControls() {
  const kind = document.createElement('select');
  kind.className = 'ct-cr__from';
  kind.setAttribute('aria-label', 'Match by');
  kind.innerHTML =
    '<option value="value">value</option><option value="range">range</option><option value="missing">missing</option>';

  const val = inputEl('value', 'ct-cr__val', 'Old value');
  const lo = inputEl('low', 'ct-cr__lo', 'Range low');
  const hi = inputEl('high', 'ct-cr__hi', 'Range high');
  const wrap = el('span', { class: 'ct-cr__frominputs' });
  const dash = el('span', { text: '–', class: 'ct-cr__dash' });
  wrap.append(val, lo, dash, hi);

  const sync = () => {
    val.hidden = kind.value !== 'value';
    lo.hidden = hi.hidden = dash.hidden = kind.value !== 'range';
  };
  kind.addEventListener('change', sync);
  sync();

  const read = () => {
    if (kind.value === 'value') {
      return val.value.trim() === '' ? null : { from: 'value', value: val.value.trim() };
    }
    if (kind.value === 'range') {
      if (lo.value.trim() === '' || hi.value.trim() === '') return null;
      return { from: 'range', lo: Number(lo.value), hi: Number(hi.value) };
    }
    return { from: 'missing' };
  };
  return { kind, el: wrap, read };
}

/** The "to" half of a rule (or the else row): a kind select + value input.
 * Returns `{el, kind, sync, read()}`. */
function makeToControls() {
  const wrap = el('span', { class: 'ct-cr__to' });
  const kind = document.createElement('select');
  kind.className = 'ct-cr__tokind';
  kind.setAttribute('aria-label', 'Replace with');
  kind.innerHTML =
    '<option value="value">value</option><option value="copy">copy original</option><option value="sysmis">system-missing</option>';
  const value = inputEl('new value', 'ct-cr__toval', 'New value');
  const sync = () => {
    value.hidden = kind.value !== 'value';
  };
  kind.addEventListener('change', sync);
  sync();
  wrap.append(kind, value);
  const read = () => (kind.value === 'value' ? { kind: 'value', value: value.value.trim() } : { kind: kind.value });
  // `value` is exposed so the recode rule row can place it as its own grid cell (the
  // else row/count still use `el`, the kind+value pair wrapped together).
  return { el: wrap, kind, value, sync, read };
}

/** One value-matcher row for the Count dialog: the "from" half of a recode rule
 * plus a remove button. Returns `{el, read()}`. */
function makeMatchRow(onRemove) {
  const wrap = el('div', { class: 'ct-cr__match' });
  const from = makeFromControls();
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'ct-cr__rm';
  rm.textContent = '✕';
  rm.title = 'Remove value';
  rm.addEventListener('click', onRemove);
  wrap.append(from.kind, from.el, rm);
  return { el: wrap, read: from.read };
}

/**
 * Build the `compute` expression for Count values within cases.
 *
 * One `CASE WHEN … THEN 1 ELSE 0 END` per variable, summed. With `complete`, the
 * whole sum is NULL for a case missing any item — the rule a methods lab states
 * as "only complete responders", and the difference between an index of 3 that
 * means "agreed with three" and one that means "answered three".
 *
 * `metaByName` is needed for exactly that guard. A blank cell is only half of
 * what "missing" means here: survey data says so with *codes* — GSS's 8 and 9
 * for Don't know / No answer, or a declared `(LO THRU 0)` span — and those are
 * ordinary numbers in the column. Testing `IS NULL` alone scored a respondent who
 * refused every item as a complete responder with an index of 0.
 */
function countExpr(names, tests, complete, metaByName) {
  const per = names
    .map((n) => {
      const q = identForExpr(n);
      const conds = tests.map((t) => matchSql(q, t, metaByName.get(n))).join(' OR ');
      return `CASE WHEN ${conds} THEN 1 ELSE 0 END`;
    })
    .join(' + ');
  if (!complete) return per;
  const anyMissing = names.map((n) => missingSql(identForExpr(n), metaByName.get(n))).join(' OR ');
  return `CASE WHEN ${anyMissing} THEN NULL ELSE (${per}) END`;
}

/**
 * "This cell is missing": blank, or one of the variable's designated codes or
 * ranges. Compared through `TRY_CAST` so a text column simply never matches a
 * numeric code rather than erroring — the same shape `DataStore#missingWrap`
 * uses at analysis injection, written out here because a computed variable is
 * built in SQL against the raw column.
 */
function missingSql(q, meta) {
  const tests = [`${q} IS NULL`];
  const codes = (meta?.missingValues ?? []).map(Number).filter(Number.isFinite);
  if (codes.length) tests.push(`TRY_CAST(${q} AS DOUBLE) IN (${codes.join(', ')})`);
  for (const r of meta?.missingRanges ?? []) {
    const lo = Number(Array.isArray(r) ? r[0] : r?.lo);
    const hi = Number(Array.isArray(r) ? r[1] : r?.hi);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      tests.push(`TRY_CAST(${q} AS DOUBLE) BETWEEN ${lo} AND ${hi}`);
    }
  }
  return tests.length === 1 ? tests[0] : `(${tests.join(' OR ')})`;
}

/**
 * SQL for one value matcher.
 *
 * A value that reads as a number is compared numerically, not as text: a code
 * stored as a DOUBLE renders as `1.0` when cast to VARCHAR, so a text comparison
 * against the `1` the user typed would silently never match and the index would
 * come out zero for everyone.
 */
function matchSql(q, t, meta) {
  if (t.from === 'missing') return missingSql(q, meta);
  if (t.from === 'range') return `TRY_CAST(${q} AS DOUBLE) BETWEEN ${t.lo} AND ${t.hi}`;
  const raw = String(t.value ?? '').trim();
  const n = Number(raw);
  if (raw !== '' && Number.isFinite(n)) return `TRY_CAST(${q} AS DOUBLE) = ${n}`;
  return `CAST(${q} AS VARCHAR) = '${raw.replace(/'/g, "''")}'`;
}

function inputEl(placeholder, className, label) {
  const i = document.createElement('input');
  i.type = 'text';
  i.autocomplete = 'off';
  i.placeholder = placeholder;
  i.className = className;
  // A placeholder is not an accessible name: it is announced inconsistently and
  // vanishes on first keystroke. These rows repeat, so the name has to carry which
  // field it is — see the rule-index pass in makeRuleRow.
  i.setAttribute('aria-label', label || placeholder);
  return i;
}

function insertAtCursor(ta, text) {
  const s = ta.selectionStart ?? ta.value.length;
  const e = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  ta.selectionStart = ta.selectionEnd = s + text.length;
  ta.focus();
}

/** `gdp_lag1`, then `gdp_lag1_2`… — a default name that does not collide. */
function uniqueName(base, taken) {
  const root = String(base || 'series').replace(/[^\w]/g, '_');
  if (!taken.has(root)) return root;
  for (let i = 2; i < 500; i++) if (!taken.has(`${root}_${i}`)) return `${root}_${i}`;
  return root;
}

/**
 * A previewed value, short enough to read.
 *
 * A z-score comes back as `0.30906300235475126`, and five of those in a small box is a
 * wall rather than a check. Six significant figures answers the question a preview is
 * asked — does this look like what I meant — and the committed column still holds the
 * full value. NOT hidden behind a tooltip: hover-only information is not information
 * (see CLAUDE.md), so this is a display rounding that the box is honest about rather
 * than a detail tucked out of reach.
 *
 * Anything that is not a plain number is passed through untouched — dates, text and
 * booleans all read fine as they are, and reformatting them would be the bug.
 */
function previewNumber(v) {
  const s = String(v);
  // Only plain decimal notation, and only when the DECIMAL PART is the problem. Magnitude
  // is not: `toPrecision` on 123456789.123 returns "1.23457e+8", which is less readable
  // than what it replaced, and on 1e-9 it pads to "1.00000e-9". Both were in the first
  // draft of this function, and both are worse than doing nothing.
  const m = /^(-?\d+)\.(\d{7,})$/.exec(s);
  if (!m) return s;
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  const fixed = n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  // A value small enough to round away entirely keeps its full text: "0" would be a lie
  // about a number that is merely tiny.
  return Number(fixed) === 0 && n !== 0 ? s : fixed;
}

/** Reference a variable in a DuckDB expression: double-quote it (handles spaces). */
function identForExpr(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** A SQL literal for a value-label code: bare for numeric-coded, else quoted. */
function valueLiteral(m, code) {
  if (m?.type === 'numeric' && /^-?\d+(\.\d+)?$/.test(String(code))) return String(code);
  return `'${String(code).replace(/'/g, "''")}'`;
}

/** Tooltip for a labelled categorical: its code→label map, so the user matches
 * the stored code (the grid shows the label). Empty for unlabelled variables. */
function codeHint(m) {
  const labels = m?.valueLabels && Object.keys(m.valueLabels).length ? m.valueLabels : null;
  if (!labels) return '';
  const pairs = Object.entries(labels)
    .slice(0, 12)
    .map(([c, l]) => `  ${c} = ${l}`)
    .join('\n');
  return `${m.label ? m.label + '\n' : ''}Stored as codes — match the code, not the label:\n${pairs}`;
}

/** Explain a 0-row filter. If a quoted text value in the condition is actually a
 * value *label* of some categorical, point to the code to use instead — the most
 * common cause (the grid shows labels; the column stores codes). */
function diagnoseZeroRows(condition, vars) {
  const literals = [...String(condition).matchAll(/'([^']*)'/g)].map((m) => m[1]);
  for (const lit of literals) {
    for (const v of vars || []) {
      const labels = v.valueLabels || {};
      const hit = Object.entries(labels).find(([, lab]) => String(lab).toLowerCase() === lit.toLowerCase());
      if (hit) {
        return (
          `\n\n⚠ 0 rows matched. **'${lit}'** is a value *label* for **${v.name}**, but the column stores ` +
          `codes (the grid shows labels). Match the code instead, e.g. \`${identForExpr(v.name)} = ${valueLiteral(v, hit[0])}\`.`
        );
      }
    }
  }
  return (
    '\n\n⚠ 0 rows matched. If you filtered a categorical by the label shown in the grid, those variables are ' +
    'stored as codes — open Variables to see the code↔label map and match the code, or double-check the value’s type.'
  );
}
