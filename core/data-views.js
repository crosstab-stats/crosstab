/**
 * @file data-views.js
 * Read-only SPSS-style views of the dataset: a virtualised **Data View** (the
 * cell grid) and a **Variable View** (per-variable metadata). These are core
 * host UI — like the menubar and sidebar — not plugins: a sandboxed plugin can't
 * draw interactive host DOM, and a real grid over hundreds of thousands of rows
 * must virtualise (render only the visible window), which is inherently
 * interactive. They read straight from {@link DataStore}.
 *
 * Editing is intentionally absent: mutating data needs the transform/recode API.
 * This is a viewer — "see the data before deciding how to recode".
 */

import { CoreEvents } from './event-bus.js';
import { serializeProject, parse } from './crosstab-syntax.js';
import { stataToScript } from './stata-import.js';
import { spssToScript } from './spss-import.js';
import { scriptToStata, scriptToSpss, scriptFileName, scriptToR } from './script-export.js';
import { floatSelected, loadVarOrder, saveVarOrder, sortVars, loadVarDisplay, saveVarDisplay, varDisplay,
  onVarViewChange } from './var-order.js';
import { makeVarToolbar, filterVars, getWorkspaceFilter, setWorkspaceFilter } from './var-toolbar.js';
import { labelForValue, summariseMissing } from './var-role.js';
import { columnGeometry, clampWidth, DEFAULT_COL_W, MIN_COL_W } from './column-geometry.js';
import { escapeHtml, stripEllipsis } from './text.js';
import {
  describeStep as describeTransform, buildTimeline, staleAnalyses, analysisOrder, stepsAbove,
} from './timeline.js';
import { el } from './plugin-stdlib.js';
import { addressPart } from './op-log.js';

/** Syntax editor metrics: the textarea uses a FIXED line-height so the step gutter
 * can place each marker at `PAD + lineIndex * LINE_H` (and the textarea is no-wrap,
 * so one logical line is always exactly one visual row — the alignment math holds). */
const SYN_LINE_H = 26; // fallback only — the live value is MEASURED (see HistoryPanel#metrics)
const SYN_PAD = 8;

const ROW_H = 28; // px; must match the CSS cell height for scrollbar accuracy.
// The width a column starts at. It used to be the width a column WAS — horizontal
// virtualisation divided by it — which is why resizing needed `column-geometry.js`
// rather than a CSS change. Kept as the default so an untouched grid is pixel-identical.
const COL_W = DEFAULT_COL_W;
const GUT_W = 56; // px; the sticky row-number gutter.
const ROW_BUF = 8; // rows rendered above/below the viewport.
const COL_BUF = 3; // columns rendered left/right of the viewport.
// Rows fetched above/below the visible block and cached, so vertical scrolling
// within the cache needs NO new DuckDB read. Each windowed read of a wide dataset
// pays a large fixed cost (parsing the Parquet metadata), so the win is issuing far
// fewer of them — not making each faster (#128).
const FETCH_BUF = 120;

/** Op types counted as data transforms (mirrors getTransforms) — used to position
 * analyses in the History timeline by how many transforms preceded them. */
const TRANSFORM_TYPES = new Set(['setVariable', 'setCell', 'computeVar', 'recodeVar', 'filterCases']);

/**
 * Virtualised cell grid (rows = cases, columns = variables), windowed in **both**
 * dimensions: only the rows *and* columns near the viewport are in the DOM, and
 * each scroll fetches just that block from DuckDB via {@link DataStore#getRows}.
 * This keeps a wide dataset (e.g. GSS's ~980 variables) smooth — without column
 * windowing a single screen would be tens of thousands of cells. Factor codes
 * display as their value labels (raw code on hover).
 */
export class DataView {
  /** @param {HTMLElement} host - The view panel. @param {import('./data-store.js').DataStore} store */
  constructor(host, store, opts = {}) {
    this.host = host;
    this.store = store;
    /** Cell annotation (#152). `memos` is the host store; absent ⇒ the grid renders
     * exactly as before, so the data view has no hard dependency on the feature. */
    this.memos = opts.memos ?? null;
    this.metas = [];
    // The query is shared with Variable View (var-toolbar.js): the two tabs are
    // two views of one list of variables, so filtering to "race" in one and
    // meeting all 971 in the other is a tab boundary showing through.
    this.filter = getWorkspaceFilter();
    this.token = 0; // guards against stale async windows
    this.raf = null;
    this.lastKey = null; // `${startRow}:${startCol}:${filter}` of the rendered block
    /**
     * The focused cell, as LOGICAL coordinates — `{row: <0-based>, col: <name>}`.
     *
     * Not a DOM node: `tbody.replaceChildren()` runs on every scroll, so any element
     * reference dies almost immediately. Everything keyboard-related resolves through
     * these coordinates on each render instead.
     */
    this.active = null;
    this.wantFocus = false; // focus the active cell after the next render
    this.rowCache = null; // { start, end, startCol, endCol, filter, rows } — see FETCH_BUF

    // The panel becomes a flex column: a fixed toolbar (column filter + selection
    // count) above a scrolling grid area. The scroll/virtualisation math reads
    // the inner scroller, not the host. Done via a class, not inline
    // `display:flex` — an inline style would beat the `.view[hidden]` display:none
    // rule and leave the grid visible behind the other tabs.
    host.classList.add('ct-gridhost');

    // Filter + order, shared with Variable View (see makeVarToolbar). The order
    // is the app-wide preference in var-order.js: a 900-column grid is exactly as
    // hard to search as a 900-row dialog list, so one setting governs both.
    this.order = loadVarOrder();
    /**
     * Column widths the user has dragged: dataset id → (variable name → px).
     *
     * Keyed by DATASET, not just by name. Two datasets routinely share a column name —
     * `id`, `year`, `age` — and a width dragged to suit one file's values has nothing
     * to say about another's. Flat, the width would follow the name across the switch
     * and the other dataset would open mis-sized for no reason the user could see.
     *
     * For this session: switching datasets and back keeps them, a reload does not.
     * Making them durable wants a home, and the right one is probably the variable
     * itself — SPSS keeps a display width there, which would persist AND round-trip
     * through `.sav` — so it is a change to the variable record rather than to the
     * grid, and is not smuggled in here.
     */
    this.colWidthsByDs = new Map();
    // The other half of the same preference: what a column is CALLED. The header showed
    // `label || name`, so a labelled variable never showed its name anywhere on screen —
    // it was in the `title`, which a phone, a keyboard and a screen reader cannot reach.
    this.display = loadVarDisplay();
    const bar = makeVarToolbar({
      filter: this.filter,
      order: this.order,
      display: this.display,
      onFilter: (q) => { this.filter = q; setWorkspaceFilter(q); this.#applyFilter(); },
      onOrder: (v) => { this.order = v; saveVarOrder(v); this.#applyFilter(); },
      onDisplay: (v) => { this.display = v; saveVarDisplay(v); this.#applyFilter(); },
    });
    this.toolbar = bar.el;
    this.filterInput = bar.filterInput;
    this.orderSelect = bar.orderSelect;
    // Kept so an outside change can correct it too (#210). `makeVarToolbar` has always
    // returned this; nothing had needed it, because until now the only writer was the
    // control itself.
    this.displaySelect = bar.displaySelect;
    // Re-read when the value is changed from somewhere else — the Settings screen (#210),
    // or anything else that writes the setting. The toolbar's own callbacks above already
    // hold the new value, so this is only for writes this view did not make.
    this.offVarView = onVarViewChange(() => this.#syncVarView());
    this.selCount = document.createElement('span');
    this.selCount.className = 'ct-vartools__count';
    this.toolbar.append(this.selCount);

    this.scroller = document.createElement('div');
    this.scroller.className = 'grid-scroll';
    this.table = document.createElement('table');
    this.table.className = 'grid';
    // An interactive grid, not a static table. The counts matter specifically because
    // the grid is VIRTUALISED: only a window of rows and columns is in the DOM, so
    // without these a screen reader announces the window as the whole table — "row 3
    // of 12" on a 50,000-row dataset.
    this.table.setAttribute('role', 'grid');
    this.table.addEventListener('keydown', (e) => this.#onGridKey(e));
    this.thead = document.createElement('thead');
    this.tbody = document.createElement('tbody');
    this.table.append(this.thead, this.tbody);
    this.scroller.append(this.table);

    this.host.replaceChildren(this.toolbar, this.scroller);
    this.scroller.addEventListener('scroll', () => this.#onScroll());
  }

  /** Rebuild from scratch (call on data change or first show). */
  async refresh() {
    this.metas = this.store.getVariableMeta();
    this.#snapshotFloat();
    this.scroller.scrollTop = 0;
    this.scroller.scrollLeft = 0;
    this.lastKey = null;
    this.rowCache = null; // data changed → the cached block is stale
    const order = loadVarOrder();
    if (order !== this.order) { this.order = order; this.orderSelect.value = order; }
    const q = getWorkspaceFilter();
    if (q !== this.filter) { this.filter = q; this.filterInput.value = q; }
    await this.#render(true);
    this.#updateSelCount();
  }

  /**
   * Columns to display: filtered, ordered, and with the SELECTED ones floated to the left
   * (#180) — next to the row-number gutter, where the seven you ticked for the last question
   * are findable without remembering their names.
   *
   * The float reads a SNAPSHOT, never the live selection. Ticking a column must not slide it
   * left from under the cursor while you reach for the next one, and `#render` runs on every
   * scroll, so a live read would reshuffle the grid mid-scroll. The snapshot is retaken on the
   * deliberate re-renders — entering the tab, a data change, a new filter or order — which is
   * also exactly when a user has come back to hunt for their selection again.
   */
  #visibleMetas() {
    const list = sortVars(filterVars(this.metas, this.filter), this.order);
    const { list: floated, floated: n } = floatSelected(list, this.floatSnapshot);
    this.floatBoundary = n ? floated[n]?.name ?? null : null;
    return floated;
  }

  /** Re-read which variables float. See {@link DataGridView#visibleMetas} for why this is a
   * snapshot and when it is allowed to change. */
  #snapshotFloat() {
    this.floatSnapshot = new Set(this.store.getSelectedVariables());
  }

  /** Re-render after the filter changes (column set changed → reset H-scroll). */
  /**
   * Re-read the variable-list settings after something else changed them (#210).
   *
   * Needed because this view caches `order` and `display` in instance state — which is
   * exactly why the Settings screen first showed them read-only. The toolbar's own
   * callbacks do not rely on this: they already hold the new value and have re-filtered.
   *
   * The select elements are corrected too, not just the fields. A control still showing
   * the old choice beside a list that has already changed is worse than either alone.
   */
  #syncVarView() {
    const order = loadVarOrder();
    const display = loadVarDisplay();
    let touched = false;
    if (order !== this.order) {
      this.order = order;
      if (this.orderSelect) this.orderSelect.value = order;
      touched = true;
    }
    if (display !== this.display) {
      this.display = display;
      if (this.displaySelect) this.displaySelect.value = display;
      touched = true;
    }
    // Only when something moved: this fires on every write of either setting, including
    // the one this view just made through its own toolbar.
    if (touched) void this.#applyFilter();
  }

  async #applyFilter() {
    this.#snapshotFloat();
    this.scroller.scrollLeft = 0;
    this.lastKey = null;
    this.rowCache = null; // column set changed → re-fetch
    await this.#render(true);
    this.#updateSelCount();
  }

  #onScroll() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = null;
      this.#render(false);
    });
  }

  /**
   * Read a window of rows, riding out a *transient* "table/view does not exist"
   * that can occur for a beat while a project open/restore rebuilds the active
   * dataset's DuckDB view (a stale view briefly referencing a source being
   * recreated — #114). Retries a few times with a short backoff; returns `null`
   * if it never settles (the caller keeps the current grid and re-renders on the
   * rebuild's DATA_CHANGED). A non-transient error (a real bug) is rethrown.
   * @returns {Promise<Array<object>|null>}
   */
  async #getRowsResilient(opts) {
    for (let i = 0; ; i++) {
      try {
        return await this.store.getRows(opts);
      } catch (err) {
        const transient = /does not exist|not found|Catalog Error/i.test(String(err?.message || err));
        if (!transient || i >= 4) {
          if (transient) return null; // gave up gracefully — no raw error to the user
          throw err;
        }
        await new Promise((r) => setTimeout(r, 80 + i * 80));
      }
    }
  }

  async #render(force) {
    const total = this.store.rowCount;
    const cols = this.#visibleMetas();
    const nCols = cols.length;
    // Size the table to the (filtered) virtual extent so both scrollbars are right.
    // One prefix sum per render, consulted by everything below that used to divide by
    // COL_W: the table's width, which columns are on screen, and both spacers.
    const geo = columnGeometry(cols.map((m) => m.name), this.colWidths);
    this.geo = geo;
    this.table.style.width = nCols === 0 ? 'auto' : `${GUT_W + geo.total}px`;

    if (total === 0 || nCols === 0) {
      this.thead.replaceChildren();
      this.tbody.replaceChildren();
      // Distinguish "no data" from "filter matched nothing".
      if (nCols === 0 && this.metas.length > 0) {
        const td = el('td', { text: 'No columns match the filter.' });
        td.style.cssText = 'width:auto;max-width:none;color:#646e77;';
        this.tbody.append(elWrap('tr', td));
      }
      return;
    }

    const viewH = this.scroller.clientHeight || 400;
    const viewW = this.scroller.clientWidth || 600;
    const startRow = Math.max(0, Math.floor(this.scroller.scrollTop / ROW_H) - ROW_BUF);
    const visRows = Math.ceil(viewH / ROW_H) + ROW_BUF * 2;
    const endRow = Math.min(total, startRow + visRows);
    const startCol = Math.max(0, geo.firstAt(this.scroller.scrollLeft) - COL_BUF);
    const endCol = Math.min(nCols, geo.lastAt(this.scroller.scrollLeft, viewW) + COL_BUF);

    // Skip if the visible block hasn't moved (cheap small scrolls within buffer).
    // The filter is part of the key so a filter change always re-renders.
    const key = `${startRow}:${startCol}:${this.filter}:${this.order}`;
    if (!force && key === this.lastKey) return;
    this.lastKey = key;

    const winMetas = cols.slice(startCol, endCol);

    // Serve the visible rows from the cached block when possible; only hit DuckDB
    // when the viewport leaves the cache, the columns move, or the filter changes
    // (#128 — each wide-file read pays a big fixed metadata cost, so issue far fewer).
    // The cache holds one column window, so a horizontal move re-fetches; vertical
    // scrolls within ±FETCH_BUF rows of the fetched block do not.
    const c = this.rowCache;
    const cacheHit = c && !force && c.filter === this.filter && c.order === this.order
      && c.startCol === startCol && c.endCol === endCol
      && startRow >= c.start && endRow <= c.end;

    let blockRows, blockStart;
    if (cacheHit) {
      blockRows = c.rows;
      blockStart = c.start;
    } else {
      const fetchStart = Math.max(0, startRow - FETCH_BUF);
      const fetchEnd = Math.min(total, endRow + FETCH_BUF);
      const token = ++this.token;
      const fetched = await this.#getRowsResilient({
        offset: fetchStart,
        limit: fetchEnd - fetchStart,
        variables: winMetas.map((m) => m.name),
        includeRowId: true, // needed so a cell edit can target the row by stable id
      });
      if (token !== this.token) return; // a newer scroll superseded this fetch
      // A transient read failure mid-rebuild (a view briefly referencing a source
      // being recreated during a project open/restore — #114). Bail quietly and keep
      // the current grid: the rebuild emits DATA_CHANGED on completion, which fires a
      // fresh refresh that renders correctly. Never surface a raw DuckDB error here.
      if (fetched == null) return;
      this.rowCache = { start: fetchStart, end: fetchEnd, startCol, endCol, filter: this.filter, order: this.order, rows: fetched };
      blockRows = fetched;
      blockStart = fetchStart;
    }
    const rows = blockRows.slice(startRow - blockStart, endRow - blockStart);

    const leftW = geo.offset(startCol);
    const rightW = geo.total - geo.offset(endCol);
    const selected = new Set(this.store.getSelectedVariables());

    // Header: corner + left spacer + visible column headers + right spacer. Each
    // header carries a checkbox tied to the variable selection.
    const htr = document.createElement('tr');
    htr.append(el('th', { class: 'corner' }));
    if (leftW > 0) htr.append(hspacer('th', leftW));
    for (const m of winMetas) htr.append(this.#headerCell(m, selected.has(m.name)));
    if (rightW > 0) htr.append(hspacer('th', rightW));
    this.thead.replaceChildren(htr);

    // Body: top spacer row + visible rows + bottom spacer row.
    const span = winMetas.length + 1 + (leftW > 0 ? 1 : 0) + (rightW > 0 ? 1 : 0);
    const frag = document.createDocumentFragment();
    if (startRow > 0) frag.append(vspacerRow(startRow * ROW_H, span));
    rows.forEach((row, i) => frag.append(this.#rowEl(startRow + i + 1, row, winMetas, leftW, rightW)));
    const tail = total - endRow;
    if (tail > 0) frag.append(vspacerRow(tail * ROW_H, span));
    this.tbody.replaceChildren(frag);

    this.table.setAttribute('aria-rowcount', String(total + 1)); // +1 for the header
    this.table.setAttribute('aria-colcount', String(nCols + 1)); // +1 for the gutter
    this.#applyActiveCell();
  }

  // --- keyboard grid ---------------------------------------------------------

  /** The cell element for logical coordinates, if it is currently rendered. */
  #cellAt(row, col) {
    const scope = row < 0 ? this.thead : this.tbody;
    return scope.querySelector(`[data-row="${row}"][data-col="${CSS.escape(col)}"]`);
  }

  /**
   * Give exactly one cell `tabIndex = 0` so the whole grid is a single tab stop.
   *
   * If the active cell has scrolled out of the rendered window there is nothing to
   * make tabbable, so the active cell follows the viewport to the first rendered
   * cell. That keeps Tab able to enter the grid at all times, which matters more
   * than preserving a position the user can no longer see.
   */
  #applyActiveCell() {
    const cols = this.#visibleMetas();
    if (!cols.length) return;
    if (!this.active || !cols.some((m) => m.name === this.active.col)) {
      this.active = { row: 0, col: cols[0].name };
    }
    let cell = this.#cellAt(this.active.row, this.active.col);
    if (!cell) {
      const first = this.tbody.querySelector('[data-row][data-col]');
      if (!first) return;
      this.active = { row: Number(first.dataset.row), col: first.dataset.col };
      cell = first;
    }
    for (const prev of this.table.querySelectorAll('[data-col][tabindex="0"]')) prev.tabIndex = -1;
    cell.tabIndex = 0;
    if (this.wantFocus) {
      this.wantFocus = false;
      cell.focus({ preventScroll: true });
    }
  }

  /** Move the active cell, scrolling it into view and re-rendering to reach it. */
  async #moveTo(row, col) {
    const cols = this.#visibleMetas();
    const total = this.store.rowCount;
    if (!cols.length || !total) return;
    const clampedRow = Math.max(-1, Math.min(total - 1, row));
    const ci = Math.max(0, Math.min(cols.length - 1, cols.findIndex((m) => m.name === col)));
    this.active = { row: clampedRow, col: cols[ci].name };

    // Scroll so the target is inside the viewport, then render to that position —
    // directly rather than waiting on the scroll event, because requestAnimationFrame
    // does not fire in a backgrounded tab and focus would silently never arrive.
    if (clampedRow >= 0) {
      const top = clampedRow * ROW_H;
      const viewH = this.scroller.clientHeight || 400;
      if (top < this.scroller.scrollTop) this.scroller.scrollTop = top;
      else if (top + ROW_H > this.scroller.scrollTop + viewH) {
        this.scroller.scrollTop = top + ROW_H - viewH;
      }
    }
    const geo = this.geo ?? columnGeometry(cols.map((m) => m.name), this.colWidths);
    const left = geo.offset(ci);
    const w = geo.width(ci) || COL_W;
    const viewW = this.scroller.clientWidth || 600;
    if (left < this.scroller.scrollLeft) this.scroller.scrollLeft = left;
    else if (left + w > this.scroller.scrollLeft + viewW - GUT_W) {
      this.scroller.scrollLeft = left + w - viewW + GUT_W;
    }

    this.wantFocus = true;
    await this.#render(false);
    this.#applyActiveCell(); // no-op if #render already did it (key unchanged)
  }

  /**
   * The grid keyboard model. One tab stop for the whole grid; arrows move within it.
   *
   * Editing is reachable from here (Enter / F2) because the mouse can do it via
   * double-click, and shipping a feature that only works with a mouse is the thing
   * this whole pass exists to remove.
   */
  #onGridKey(e) {
    if (e.target.tagName === 'INPUT') return; // inline editor owns its own keys
    const cell = e.target.closest?.('[data-col]');
    if (!cell) return;
    const row = Number(cell.dataset.row);
    const col = cell.dataset.col;
    const cols = this.#visibleMetas();
    const ci = cols.findIndex((m) => m.name === col);
    const total = this.store.rowCount;
    const page = Math.max(1, Math.floor((this.scroller.clientHeight || 400) / ROW_H) - 1);
    const go = (r, c) => { e.preventDefault(); void this.#moveTo(r, c); };

    // Alt+←/→ resizes the column instead of moving, so the drag handle is not the only
    // way in. Checked BEFORE the switch, because the same keys move the cursor without
    // the modifier and a pointer is not something every device has.
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      const step = e.shiftKey ? 64 : 16; // Shift for a coarse drag, as elsewhere in the app
      // Resizing re-renders, which REPLACES the header the user is standing on — so
      // without this the first Alt+Arrow works and the second lands on a detached node
      // and does nothing. Keep the active cell where it is and ask for focus back.
      this.active = { row, col };
      this.wantFocus = true;
      this.#setWidth(col, this.#widthOf(col) + (e.key === 'ArrowRight' ? step : -step));
      return undefined;
    }

    switch (e.key) {
      case 'ArrowRight': return go(row, cols[Math.min(cols.length - 1, ci + 1)]?.name ?? col);
      case 'ArrowLeft': return go(row, cols[Math.max(0, ci - 1)]?.name ?? col);
      case 'ArrowDown': return go(row + 1, col);
      case 'ArrowUp': return go(row - 1, col); // row 0 -> -1 = the column header
      case 'PageDown': return go(Math.min(total - 1, row + page), col);
      case 'PageUp': return go(Math.max(0, row - page), col);
      case 'Home': return e.ctrlKey ? go(0, cols[0].name) : go(row, cols[0].name);
      case 'End': return e.ctrlKey
        ? go(total - 1, cols[cols.length - 1].name)
        : go(row, cols[cols.length - 1].name);
      default: break;
    }

    if (row < 0) {
      // On a header cell, Space/Enter toggles that column's selection checkbox.
      if (e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        cell.querySelector('input[type="checkbox"]')?.click();
      }
      return;
    }

    const rid = cell.dataset.rid;
    if (rid == null) return; // no stable row id -> not editable or annotatable

    if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      const meta = cols[ci];
      this.#editCell(cell, row, Number(rid), meta, this.#rawOf(cell, meta));
      return;
    }
    // Shift+F10 and the Context-menu key are the keyboard equivalents of right-click,
    // which is how cell memos were reached — and the only way, until now.
    if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
      e.preventDefault();
      if (!this.memos) return;
      const r = cell.getBoundingClientRect();
      this.#cellMenu({ preventDefault() {}, clientX: r.left + 8, clientY: r.bottom },
        cell, this.#cellAnchor(col, Number(rid)), col, Number(rid));
    }
  }

  /** The raw (unlabelled) value behind a rendered cell — what the editor edits. */
  #rawOf(cell, meta) {
    if (cell.classList.contains('na')) return null;
    // A factor cell shows its label and carries the code in `title`.
    if (meta?.type === 'factor' && cell.title) return cell.title;
    return cell.textContent;
  }

  /** A column header with a selection checkbox tied to the variable selection. */
  #headerCell(m, isSelected) {
    const th = document.createElement('th');
    // Without scope a screen reader cannot tie a cell to its column, so every value in
    // the grid is announced bare — the results tables already do this correctly.
    th.scope = 'col';
    // Part of grid navigation: Up from row 1 lands here, and Space toggles the
    // column's selection checkbox. Otherwise selecting columns stays mouse-only.
    th.dataset.col = m.name;
    th.dataset.row = '-1';
    th.tabIndex = -1;
    // The tooltip still carries BOTH, whichever is on screen: the fix is that the name
    // stops being hover-only, not that the label takes its place there.
    th.title = [m.name, m.label, m.type, m.measurementLevel].filter(Boolean).join(' · ');
    // Where the floated (selected) block ends. A grid cannot carry a "Selected" group
    // heading the way the picker does, so the boundary is a rule down the edge instead
    // of a label (#180).
    if (this.floatBoundary && m.name === this.floatBoundary) th.classList.add('is-floatedge');
    const wrap = document.createElement('label');
    wrap.className = 'colhead';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'colhead__check';
    cb.checked = isSelected;
    cb.dataset.var = m.name;
    cb.addEventListener('change', () => this.#toggle(m.name, cb.checked));
    const shown = varDisplay(m, this.display);
    const span = el('span', { text: shown.primary, class: 'colhead__label' });
    // `both` is the variable picker's treatment — label, then the name — but a column is
    // not a dialog row. Measured at the grid's 120px default: side by side, the label was
    // clipped to about 20px while the name held its width, so you could read neither.
    // Stacked, each gets the column's full width and the header grows a line instead.
    if (this.display === 'both' && shown.secondary) {
      const stack = el('span', { class: 'colhead__stack' });
      stack.append(span, el('code', { text: shown.secondary, class: 'colhead__name' }));
      wrap.append(cb, stack);
    } else {
      wrap.append(cb, span);
    }
    th.append(wrap);
    sizeCell(th, this.#widthOf(m.name));
    th.append(this.#resizeHandle(m.name));
    return th;
  }

  /** The width map for the dataset on screen, created on first use. */
  get colWidths() {
    const key = this.store.activeId ?? this.store.id ?? 'default';
    let m = this.colWidthsByDs.get(key);
    if (!m) { m = new Map(); this.colWidthsByDs.set(key, m); }
    return m;
  }

  /** This column's width, resized or default. */
  #widthOf(name) {
    return clampWidth(this.colWidths.get(name), COL_W);
  }

  /**
   * The grab strip on a column's right edge.
   *
   * Spreadsheet convention, and the owner had reached for it several times before
   * asking: *"can the column headers in data grid view get grabby boundaries to drag
   * and change the horizontal size of that column?"*
   *
   * Three ways in, because a drag handle alone is a mouse-only affordance and this
   * project's rule is that a gesture needing hardware the device lacks is not shipped:
   *
   *   drag          the obvious one
   *   double-click  size to the widest value ON SCREEN (see #fitColumn)
   *   keyboard      Alt+←/→ on the focused header, in 16px steps
   *
   * The handle is a child of the `<th>` rather than a pseudo-element so it can own
   * pointer capture; `touch-action: none` stops a drag scrolling the grid instead.
   */
  #resizeHandle(name) {
    const grip = document.createElement('span');
    grip.className = 'colgrip';
    grip.setAttribute('aria-hidden', 'true'); // the keyboard path is on the header itself
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation(); // not a header click, and certainly not a checkbox toggle
      const startX = e.clientX;
      const startW = this.#widthOf(name);
      // The column set cannot change mid-drag, so take it once rather than re-deriving
      // it (a filter + sort + float pass) on every pointermove.
      const names = this.#visibleMetas().map((m) => m.name);
      grip.setPointerCapture(e.pointerId);
      let moved = false;
      const move = (ev) => {
        moved = true;
        this.#liveWidth(name, startW + (ev.clientX - startX), names);
      };
      const up = (ev) => {
        grip.releasePointerCapture?.(ev.pointerId);
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', up);
        grip.removeEventListener('pointercancel', up);
        // Now, and only now, the full render: a drag can push columns on or off screen,
        // which is the one thing #liveWidth deliberately does not keep up with.
        //
        // Only if something MOVED, and that is not an optimisation. A double-click is
        // two press-release pairs on this element; rendering on the first release
        // replaces the header (asynchronously, after a DuckDB read) and the second
        // press can land on a different element, so the `dblclick` never fires and
        // fit-to-width silently does nothing. Caught exactly that way in Chrome.
        if (moved) void this.#render(true);
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', up);
      grip.addEventListener('pointercancel', up);
    });
    // The other spreadsheet gesture: double-click an edge to fit the column to it.
    grip.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.#fitColumn(name);
    });
    return grip;
  }

  /**
   * Resize one column IN PLACE, for a drag in progress.
   *
   * ## Why this is not just `#setWidth`
   *
   * `#setWidth` re-renders, and `#render` does `thead.replaceChildren(...)`. The grip the
   * gesture started on is a child of the `<th>` it rebuilds, so the first pointermove
   * destroyed the element holding the pointer capture and the drag ended there. Measured
   * in Chrome on a 4,407-row dataset: a 300px drag moved the column **30px**, the grip
   * saw exactly **one** pointermove, and the element it was captured to was out of the
   * document by the time the second arrived. Reported as *"it's not letting me adjust
   * them by more than a pixel or two"* — the column resize has never worked past its
   * first frame, and no test could see it because there is no layout and no pointer
   * capture under `node --test`.
   *
   * The second reason is cost: `#render(true)` passes `force`, which skips the row cache,
   * so every pointermove also issued a fresh DuckDB read of the visible block.
   *
   * ## What it updates, and what it deliberately does not
   *
   * Every rendered cell of this column, and the table's total width so the horizontal
   * scroll extent tracks the drag. **Not** the spacers: widening a visible column moves
   * `geo.total` and `geo.offset(endCol)` by the same delta, so the right spacer is
   * unchanged, and the left spacer depends only on columns before the window.
   *
   * It does not re-virtualise — a drag can push a column off the right edge, and that
   * column keeps its stale cells until the pointer comes up. One render on release fixes
   * it, which is cheap once rather than expensive sixty times a second.
   *
   * @param {string} name
   * @param {number} px
   * @param {string[]} names - the visible columns, taken once when the drag began
   */
  #liveWidth(name, px, names) {
    const w = clampWidth(px, COL_W);
    if (this.#widthOf(name) === w) return;
    this.colWidths.set(name, w);
    for (const cell of this.table.querySelectorAll(`[data-col="${CSS.escape(name)}"]`)) {
      sizeCell(cell, w);
    }
    const geo = columnGeometry(names, this.colWidths);
    this.geo = geo;
    this.table.style.width = `${GUT_W + geo.total}px`;
  }

  /** Set a column's width and redraw. Clamped, so a column can never be lost. */
  #setWidth(name, px) {
    const w = clampWidth(px, COL_W);
    if (this.#widthOf(name) === w) return;
    this.colWidths.set(name, w);
    void this.#render(true);
  }

  /**
   * Size a column to its widest RENDERED value.
   *
   * Only what is on screen: the grid is virtualised over datasets of millions of rows,
   * and reading every value to measure it would defeat the point of that. A spreadsheet
   * measures the whole column because it has the whole column in memory; this says so by
   * fitting what you can see, which is also what you are looking at when you ask.
   */
  #fitColumn(name) {
    const cells = [...this.table.querySelectorAll(`[data-col="${CSS.escape(name)}"]`)];
    if (!cells.length) return;
    // NOT `scrollWidth`: a grid cell is `overflow:hidden` with an ellipsis, so the text
    // is clipped to the box and the box reports its own width back — the first version
    // of this "fitted" a 120px column to 121px. The text has to be measured somewhere
    // it is allowed to be as wide as it likes.
    const probe = document.createElement('span');
    const cs = getComputedStyle(cells[0]);
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;top:-9999px;left:-9999px;';
    probe.style.font = cs.font || `${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
    this.scroller.append(probe);
    let widest = 0;
    try {
      for (const cell of cells) {
        // A header's own font differs from a cell's (it is bold), so each is measured
        // under its own — otherwise a long bold header fits into a width it overflows.
        const style = cell.tagName === 'TH' ? getComputedStyle(cell) : cs;
        probe.style.font = style.font || probe.style.font;
        // Each PIECE separately, not the cell's whole textContent: a header in `both`
        // mode stacks the label over the name as two elements, and reading the cell
        // whole concatenates them into one impossible line ("Highest education
        // leveleducation") and fits the column to that.
        for (const text of cellTexts(cell)) {
          probe.textContent = text;
          widest = Math.max(widest, probe.getBoundingClientRect().width);
        }
      }
    } finally {
      probe.remove();
    }
    // Padding (5px 8px) plus the grip's 8px, or a fitted column clips by exactly its
    // own chrome — which looks like the fit not working.
    const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 10;
    if (widest > 0) this.#setWidth(name, Math.ceil(widest + pad));
  }

  /** Add/remove a variable from the shared selection (drives pickers + sidebar). */
  #toggle(name, on) {
    const sel = new Set(this.store.getSelectedVariables());
    if (on) sel.add(name);
    else sel.delete(name);
    this.store.setSelectedVariables([...sel]);
    this.#updateSelCount();
  }

  /**
   * Re-sync rendered header checkboxes + the count to the store's selection.
   * Called when the selection changes elsewhere (e.g. the sidebar). Cheap — only
   * touches the currently-rendered headers, no refetch.
   */
  syncSelection() {
    const sel = new Set(this.store.getSelectedVariables());
    for (const cb of this.thead.querySelectorAll('.colhead__check')) {
      cb.checked = sel.has(cb.dataset.var);
    }
    this.#updateSelCount();
  }

  #updateSelCount() {
    const n = this.store.getSelectedVariables().length;
    const total = (this.metas || []).length;
    const shown = this.#visibleMetas().length;
    // Two facts, one slot. The filter count appears only while a filter is
    // narrowing the grid — and it has to appear, because the query can now
    // arrive from the other tab and "why are most of my columns gone" should be
    // answerable without reading the box.
    const parts = [];
    if (shown < total) parts.push(`${shown.toLocaleString()} of ${total.toLocaleString()} columns`);
    if (n) parts.push(`${n} selected`);
    this.selCount.textContent = parts.join(' · ');
  }

  #rowEl(num, row, winMetas, leftW, rightW) {
    const tr = document.createElement('tr');
    // The row number is the row's HEADER, not data — it is what identifies the case.
    const rowHead = el('th', { text: String(num), class: 'rownum' });
    rowHead.scope = 'row';
    tr.append(rowHead);
    tr.setAttribute('role', 'row');
    tr.setAttribute('aria-rowindex', String(num + 1)); // +1: the header is row 1
    if (leftW > 0) tr.append(hspacer('td', leftW));
    for (const m of winMetas) {
      const v = row[m.name];
      let td;
      const edge = !!this.floatBoundary && m.name === this.floatBoundary;
      if (v === null || v === undefined) {
        td = el('td', { text: '·', class: 'na cell' });
      } else if (labelForValue(m, v) !== null) {
        // A value label is a fact about a CODE, not about the variable's storage, so
        // this no longer gates on `factor` (#188). A weight whose missing codes are
        // labelled now reads properly and stays selectable as a weight.
        td = el('td', { text: labelForValue(m, v), class: 'cell' });
        td.title = String(v); // raw code on hover
      } else {
        td = el('td', { text: String(v), class: m.type === 'numeric' ? 'num cell' : 'cell' });
      }
      // Double-click to edit — stored as a sparse override transform keyed by the
      // row's stable id (`row.__rid`), so the edit survives appends/reordering.
      // Non-destructive, undoable, shows in History. Edits the raw value (a
      // factor's *code*, not its label).
      sizeCell(td, this.#widthOf(m.name));
      td.setAttribute('role', 'gridcell');
      if (edge) td.classList.add('is-floatedge'); // the left edge of the floated block (#180)
      td.setAttribute('aria-colindex', String(this.#visibleMetas().findIndex((x) => x.name === m.name) + 2));
      td.dataset.row = String(num - 1);
      td.dataset.col = m.name;
      td.tabIndex = -1; // roving: exactly one cell is tabbable (see #applyActiveCell)
      if (row.__rid != null) {
        td.dataset.rid = String(row.__rid);
        td.addEventListener('dblclick', () => this.#editCell(td, num - 1, row.__rid, m, v));
        // Right-click to annotate. A separate gesture from double-click-to-edit on
        // purpose: you must be able to note "this value looks wrong" WITHOUT entering
        // edit mode on a value you mean to leave alone.
        if (this.memos) this.#attachCellMemo(td, m.name, row.__rid);
      }
      tr.append(td);
    }
    if (rightW > 0) tr.append(hspacer('td', rightW));
    return tr;
  }

  /** The anchor for one cell — the same target `setCell` writes (see memo-store.js). */
  #cellAnchor(column, rid) {
    return { kind: 'cell', target: `ds:${this.store.activeId ?? this.store.id}/cell:${addressPart(column)}:${rid}` };
  }

  /** Mark a cell that carries notes, and open its thread on right-click. The marker is
   * always visible: a note nobody can see is a note nobody re-reads, which defeats the
   * point of keeping an audit trail at all. */
  #attachCellMemo(td, column, rid) {
    const anchor = this.#cellAnchor(column, rid);
    this.#applyMemoMark(td, anchor);
    td.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.#cellMenu(e, td, anchor, column, rid);
    });
  }

  /** Show (or clear) the corner mark + tooltip for one cell. Updated in PLACE rather
   * than by re-rendering: the grid is windowed and virtualised, so redrawing it to show
   * one triangle would be both wasteful and liable to scroll away from the cell you just
   * annotated. (DataView has no render() at all — the first version of this called one.) */
  #applyMemoMark(td, anchor) {
    const notes = this.memos.list(anchor);
    td.classList.toggle('has-memo', notes.length > 0);
    if (notes.length) {
      td.title = notes.map((m) => `${m.author?.initials ? `${m.author.initials}: ` : ''}${m.text}`).join('\n');
    } else {
      td.removeAttribute('title');
    }
  }

  /** A tiny context menu: existing notes, then add. Closes on any outside click. */
  #cellMenu(e, td, anchor, column, rid) {
    document.querySelector('.cellmenu')?.remove();
    const menu = el('div', { class: 'cellmenu' });
    menu.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;z-index:9999;`
      + 'background:#fff;border:1px solid #c8d0d8;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,.18);'
      + 'font-size:12px;min-width:220px;max-width:340px;padding:4px 0;';
    const close = () => { menu.remove(); document.removeEventListener('mousedown', onDoc, true); };
    const onDoc = (ev) => { if (!menu.contains(ev.target)) close(); };

    const head = el('div', { text: `${column} · row id ${rid}` });
    head.style.cssText = 'padding:4px 10px;color:#687381;border-bottom:1px solid #e4e9ee;';
    menu.append(head);

    for (const m of this.memos.list(anchor)) {
      const line = document.createElement('div');
      line.style.cssText = 'padding:4px 10px;display:flex;gap:6px;align-items:flex-start;';
      const txt = el('span', { text: `${m.author?.initials ? `${m.author.initials}: ` : ''}${m.text}` });
      txt.style.cssText = 'flex:1;color:#33404d;';
      const del = el('button', { text: '✕' });
      del.type = 'button';
      del.title = 'Delete this memo';
      del.className = 'ct-iconbtn ct-iconbtn--inline';
      del.addEventListener('click', () => { this.memos.remove(m.id); close(); this.#applyMemoMark(td, anchor); });
      line.append(txt, del);
      menu.append(line);
    }

    const add = el('button', { text: this.memos.countFor(anchor) ? '＋ Add another memo' : '💬 Add memo…' });
    add.type = 'button';
    add.className = 'cellmenu__add';
    add.addEventListener('click', () => {
      add.replaceWith(this.#memoInput(anchor, close, td));
    });
    menu.append(add);

    document.body.append(menu);
    document.addEventListener('mousedown', onDoc, true);
    // Keep it on screen when right-clicking near the bottom/right edge.
    const r = menu.getBoundingClientRect();
    if (r.bottom > innerHeight) menu.style.top = `${Math.max(4, innerHeight - r.height - 4)}px`;
    if (r.right > innerWidth) menu.style.left = `${Math.max(4, innerWidth - r.width - 4)}px`;
  }

  #memoInput(anchor, close, td) {
    const input = document.createElement('input');
    input.placeholder = 'What did you notice?';
    input.setAttribute('aria-label', 'Memo for this cell');
    input.style.cssText = 'width:calc(100% - 20px);margin:4px 10px;font-size:12px;padding:3px 5px;';
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      if (commit && input.value.trim()) this.memos.add(anchor, input.value);
      close();
      this.#applyMemoMark(td, anchor);
    };
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
      else if (ev.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    queueMicrotask(() => input.focus());
    return input;
  }

  /**
   * Turn a cell into an inline editor. Commit on Enter/blur (writes a sparse
   * override via {@link DataStore#setCell}; the grid then refreshes on
   * DATA_CHANGED), cancel on Escape.
   */
  #editCell(td, displayRow, rid, meta, rawValue) {
    if (td.querySelector('input')) return; // already editing
    const input = document.createElement('input');
    input.className = 'cell-edit';
    // Focused programmatically with no name of any kind, this announced as
    // "edit, blank" — no variable, no row. Say which cell is being edited.
    input.setAttribute('aria-label',
      `Edit ${meta?.label || meta?.name || 'value'}, row ${displayRow + 1}`);
    input.value = rawValue === null || rawValue === undefined ? '' : String(rawValue);
    td.replaceChildren(input);
    input.focus();
    input.select();

    let done = false;
    const commit = async () => {
      if (done) return;
      done = true;
      try {
        await this.store.setCell(rid, meta.name, input.value, displayRow);
        // The grid refreshes on the resulting DATA_CHANGED while visible; if not,
        // refresh defensively so the new value shows.
      } catch (err) {
        console.error('[grid] setCell failed', err);
      }
      await this.refresh();
    };
    const cancel = async () => {
      if (done) return;
      done = true;
      await this.refresh();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void commit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        void cancel();
      }
    });
    input.addEventListener('blur', () => void commit());
  }
}

/**
 * Per-variable metadata table: name, label, type, measure, a summary of value
 * labels, and user-missing codes. Small (one row per variable), so it just
 * renders fully — the consolidated picture most useful before recoding.
 */
export class VariableView {
  /** @param {HTMLElement} host @param {import('./data-store.js').DataStore} store */
  constructor(host, store) {
    this.host = host;
    this.store = store;
    /** The name/label query, shared with the Data grid (var-toolbar.js). */
    this.filter = '';
    /** Flex column so the filter toolbar stays put while the list scrolls (a class,
     * not inline style, so `.view[hidden]` still wins when the tab is inactive). */
    host.classList.add('ct-gridhost');
  }

  render() {
    const metas = this.store.getVariableMeta();
    if (metas.length === 0) {
      this.tbody = null;
      this.host.innerHTML = '<p class="grid-empty">No data loaded. Use File ▸ Import.</p>';
      return;
    }
    this.metas = metas;
    // Which variables float, fixed for this viewing (#180). The workspace re-renders a tab
    // when it is shown, so this is retaken exactly when a user comes back to look — and not
    // while they are working down the list.
    this.floatSnapshot = new Set(this.store.getSelectedVariables());

    // Toolbar: the shared filter + order controls, then this view's own count.
    // With thousands of variables, scanning the list to find one to recode is painful.
    this.order = loadVarOrder();
    this.filter = getWorkspaceFilter();
    const bar = makeVarToolbar({
      filter: this.filter,
      order: this.order,
      onFilter: (q) => { this.filter = q; setWorkspaceFilter(q); this.#applyFilter(); },
      onOrder: (v) => { this.order = v; saveVarOrder(v); this.#applyFilter(); },
    });
    const toolbar = bar.el;
    // Same subscription as DataView — this view caches `order` too.
    this.orderSelect = bar.orderSelect;
    this.offVarView = onVarViewChange(() => this.#syncVarView());
    this.count = document.createElement('span');
    this.count.className = 'ct-vartools__count';
    toolbar.append(this.count);

    const scroller = document.createElement('div');
    scroller.className = 'grid-scroll';
    const table = document.createElement('table');
    table.className = 'vargrid';
    const head = document.createElement('tr');
    // The selection column, first — the same working set the Data grid's column headers
    // tick, from the list that is actually about the variables. Both surfaces already
    // FLOAT the selection to the top (#180); only the grid could set it, so a user
    // scanning 3,986 variables here had to go back to the grid to tick the seven they
    // had just found. The glyph is the whole header: a word would be wider than the
    // column, and `aria-label` is what a screen reader announces anyway.
    const selHead = el('th', { text: '✓', class: 'vargrid__selhead' });
    selHead.setAttribute('aria-label', 'Selected');
    selHead.title = 'Your working set — ticked variables float to the top here, in the Data grid, and in every picker';
    head.append(selHead);
    for (const h of ['Name', 'Label', 'Type', 'Measure', 'Value labels', 'Missing']) {
      head.append(el('th', { text: h }));
    }
    table.append(elWrap('thead', head));
    this.tbody = document.createElement('tbody');
    table.append(this.tbody);
    scroller.append(table);

    this.host.replaceChildren(toolbar, scroller);
    this.#applyFilter();
  }

  /** Rebuild the table body for the current filter (matched on name or label,
   * case-insensitive). Cheap to call on every keystroke since it only rebuilds the
   * — usually much smaller — matched set. */
  /**
   * Re-read the variable-list order after something else changed it (#210).
   *
   * Only `order`: this view shows names and labels in their own columns, so it has no
   * display control and caches no display mode.
   */
  #syncVarView() {
    const order = loadVarOrder();
    if (order === this.order) return;
    this.order = order;
    if (this.orderSelect) this.orderSelect.value = order;
    this.#applyFilter();
  }

  #applyFilter() {
    if (!this.tbody) return;
    const q = this.filter.trim().toLowerCase();
    // Selected variables float to the top here too (#180) — same snapshot rule as the grid:
    // taken when the view is (re)built, so a row cannot jump while the list is being read.
    const ordered = sortVars(filterVars(this.metas, this.filter), this.order);
    const { list: shown, floated } = floatSelected(ordered, this.floatSnapshot);
    this.shownCount = shown.length;
    this.#updateCount();

    // Which column is the frequency weight. The status bar says a weight is ON; this
    // says WHICH, in the one list that is about the variables themselves — so finding it
    // does not mean opening Transform ▸ Weight cases… to be told.
    const weight = this.store.weightVar;
    // Read the live selection ONCE: with thousands of variables a per-row lookup is the
    // difference between a set membership test and a scan of the whole selection per row.
    const selected = new Set(this.store.getSelectedVariables());

    const frag = document.createDocumentFragment();
    shown.forEach((m, i) => {
      const tr = document.createElement('tr');
      tr.className = 'vargrid__row';
      if (m.name === weight) tr.classList.add('is-weight');
      // A rule under the last floated row, where the picker would put its next group
      // heading. Only drawn when there IS a boundary (see floatSelected).
      if (floated && i === floated) tr.classList.add('is-floatedge');
      tr.title = m.name === weight ? 'The frequency weight. Click to edit.' : 'Click to edit';
      tr.append(this.#selectCell(m, selected));
      tr.append(openerCellFor(m, () => this.#openEditor(m), m.name === weight));
      tr.append(el('td', { text: m.label || '' }));
      tr.append(el('td', { text: m.type }));
      tr.append(el('td', { text: m.measurementLevel || '' }));
      tr.append(el('td', { text: summariseLabels(m.valueLabels) }));
      tr.append(el('td', { text: summariseMissing(m.missingValues, m.missingRanges) }));
      tr.addEventListener('click', () => this.#openEditor(m));
      frag.append(tr);
    });
    if (shown.length === 0) {
      const td = el('td', { text: `No variables match “${this.filter.trim()}”.` });
      td.colSpan = 7;
      td.style.cssText = 'color:#646e77;';
      frag.append(elWrap('tr', td));
    }
    this.tbody.replaceChildren(frag);
  }

  /**
   * The row's selection checkbox — the same shared working set the Data grid's column
   * headers tick (`DataStore#setSelectedVariables`), so the two surfaces are two views of
   * one list rather than two lists.
   *
   * Two things have to be stopped from happening on a click here. The row opens the
   * variable editor, so the click must not reach it — ticking seven variables would
   * otherwise mean dismissing seven modals. And the float is a SNAPSHOT (see `render`),
   * so ticking does not re-sort: the row you just ticked stays under the cursor and the
   * list re-floats next time you come back to the tab, exactly as the grid behaves.
   */
  #selectCell(m, selected) {
    const td = el('td', { class: 'vargrid__selcell' });
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'vargrid__check';
    cb.checked = selected.has(m.name);
    cb.dataset.var = m.name;
    cb.title = 'Add to your working set';
    cb.setAttribute('aria-label', `Select ${m.label ? `${m.label} (${m.name})` : m.name}`);
    cb.addEventListener('click', (e) => e.stopPropagation()); // not "open the editor"
    cb.addEventListener('change', () => this.#toggle(m.name, cb.checked));
    td.addEventListener('click', (e) => e.stopPropagation()); // the padding around it, too
    td.append(cb);
    return td;
  }

  /** Add/remove a variable from the shared selection. Mirrors DataGridView#toggle. */
  #toggle(name, on) {
    const sel = new Set(this.store.getSelectedVariables());
    if (on) sel.add(name);
    else sel.delete(name);
    this.store.setSelectedVariables([...sel]);
    this.#updateCount();
  }

  /**
   * Re-sync the rendered checkboxes + the count to the store's selection, for when the
   * selection changed somewhere else (the Data grid, a picker, the sidebar). Cheap:
   * it touches the rendered rows only and never refetches or re-sorts.
   */
  syncSelection() {
    if (!this.tbody) return;
    const sel = new Set(this.store.getSelectedVariables());
    for (const cb of this.tbody.querySelectorAll('.vargrid__check')) {
      cb.checked = sel.has(cb.dataset.var);
    }
    this.#updateCount();
  }

  /**
   * The count after the toolbar controls. Two facts in one slot, same as the grid's:
   * how much of the list the filter left, and how big the working set is. Before the
   * checkboxes existed this view had nothing to say about the selection, so it reported
   * the filter result alone.
   */
  #updateCount() {
    if (!this.count) return;
    const total = this.metas?.length ?? 0;
    const shown = this.shownCount ?? total;
    const n = this.store.getSelectedVariables().length;
    const parts = [];
    if (this.filter.trim()) parts.push(`${shown.toLocaleString()} of ${total.toLocaleString()}`);
    else parts.push(`${total.toLocaleString()} variable${total === 1 ? '' : 's'}`);
    if (n) parts.push(`${n} selected`);
    this.count.textContent = parts.join(' · ');
  }

  /**
   * Modal editor for one variable's metadata. Applies a non-destructive
   * transform via {@link DataStore#updateVariable} on save.
   *
   * @param {import('./data-store.js').VariableMeta} meta
   */
  #openEditor(meta) {
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog';
    const opt = (v, cur) => `<option value="${v}"${v === cur ? ' selected' : ''}>${v || '—'}</option>`;
    const labelLines = Object.entries(meta.valueLabels || {})
      .map(([code, label]) => `${code} = ${label}`)
      .join('\n');
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-edit">
        <h2 class="ct-dialog__title">Edit variable</h2>
        <p class="ct-dialog__hint"><code>${escapeHtml(meta.name)}</code></p>
        <label class="ct-field">Label
          <input name="label" type="text" value="${escapeHtml(meta.label || '')}">
        </label>
        <div class="ct-row">
          <label class="ct-field">Type
            <select name="type">${['numeric', 'string', 'factor'].map((t) => opt(t, meta.type)).join('')}</select>
          </label>
          <label class="ct-field">Measure
            <select name="measure">${['', 'nominal', 'ordinal', 'scale'].map((t) => opt(t, meta.measurementLevel || '')).join('')}</select>
          </label>
        </div>
        <label class="ct-field">Missing values <span class="ct-hint">one per line, or comma-separated; a span is <code>-99 to -90</code></span>
          <textarea name="missing" rows="2">${escapeHtml(formatMissingSpec(meta))}</textarea>
        </label>
        <label class="ct-field">Value labels <span class="ct-hint">one <code>code = label</code> per line</span>
          <textarea name="labels" rows="4">${escapeHtml(labelLines)}</textarea>
        </label>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Save</button>
        </menu>
      </form>`;

    dialog.addEventListener('close', async () => {
      const form = dialog.querySelector('form');
      const ok = dialog.returnValue === 'ok';
      dialog.remove();
      if (!ok) return;
      const patch = {
        label: form.label.value.trim(),
        type: form.type.value,
        measurementLevel: form.measure.value || undefined,
        // BOTH keys, always — including when a list is empty. `applyPatch` deletes a key
        // whose value is an empty array, so sending both is what lets this dialog CLEAR a
        // declared range. Sending only `missingValues` (which is what it used to do) left
        // the range untouched and invisible: you cleared the box, saved, and the variable
        // went on treating a whole span as missing with nothing on screen to say why.
        ...splitMissingSpec(form.missing.value),
        valueLabels: parseLabels(form.labels.value),
      };
      try {
        await this.store.updateVariable(meta.name, patch);
      } catch (err) {
        console.error('[recode] updateVariable failed', err);
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  }
}

/**
 * The **History panel** — the dataset's universal operation log as a linear list
 * of *actions* (loads + transforms), with the current position highlighted. It
 * lives in a floating panel opened from **Edit ▸ History…** (not a workspace tab —
 * Data/Variables/Output are inputs & outputs; History is what you *did*). Each
 * step:
 *  - **click the body** → rewind/fast-forward to that state (live — the grid
 *    behind the panel updates immediately, since the panel doesn't block it);
 *  - **▲ / ▼** → reorder the step (now meaningful: replay is sequential, so moving
 *    an append above a transform makes the transform cover the appended rows);
 *  - **−** → delete the step.
 * Reorder/delete are guarded ({@link DataStore#moveOp}/{@link DataStore#removeOp}):
 * the base import is pinned, and an order that would break a dependency is rejected
 * with a message. Linear by design (not git branching).
 */
export class HistoryView {
  /** The timeline as last drawn — what the arrows and the cursor act on. @type {object[]} */
  #rows = [];

  /** True while a move/rewind is in flight. Every control disables: a second click
   * mid-run would queue an order against a timeline that is about to change. */
  #busy = false;

  /** Parent row ids whose record list the user has expanded. A cell's notes all hang off
   * the import, so a busy dataset would otherwise bury the recipe under its annotations. */
  #expandedRecords = new Set();

  /**
   * @param {HTMLElement} host
   * @param {import('./data-store.js').DataStore} store
   * @param {{onError?: (msg: string) => void, analysisLog?: object}} [opts]
   */
  constructor(host, store, opts = {}) {
    this.host = host;
    this.store = store;
    this.onError = opts.onError ?? (() => {});
    this.analysisLog = opts.analysisLog ?? null;
    this.results = opts.results ?? null; // to drop an analysis's output when its step is deleted
    this.undo = opts.undo ?? null; // undo coordinator — tells us if an analysis is the latest action
    this.itemRecords = opts.itemRecords ?? null; // live annotations, by anchor (#152/#191)
    this.removeRecord = opts.removeRecord ?? null; // deleting one is a tombstone, not a withdrawal
    this.pluginActions = opts.pluginActions ?? null; // to re-run an analysis moved to a new position (#190)
    host.classList.add('ct-historyhost');
  }

  /**
   * Rebuild the panel from the timeline — ONE ordered, numbered list covering the data
   * pipeline and the analyses run against it.
   *
   * The ordering itself lives in {@link module:core/timeline}, which the Syntax view and
   * the script writer read too. This method only draws what that returns, which is the
   * point: the panel used to compute its own interleave on a different transform set from
   * the one that generated the positions, so the list and the semantics could disagree.
   */
  render() {
    const { applied, future } = this.store.getHistory();
    const analyses = this.analysisLog ? this.analysisLog.entries() : [];
    const { rows } = buildTimeline({
      steps: applied,
      future,
      analyses,
      futureAnalyses: this.analysisLog?.withdrawnEntries?.() ?? [],
      records: this.itemRecords ? this.itemRecords() : [],
      order: this.store.getOrder?.() ?? null,
    });
    this.#rows = rows;

    const ol = document.createElement('ol');
    ol.className = 'history';

    // The movable rows, in order. The base import is PINNED: nothing may sit above it and
    // it may not move, because every later step is expressed against the data it brought.
    const movable = rows.filter((r) => r.live && r.kind !== 'start');
    const pinIdx = movable.findIndex((r) => r.kind === 'data' && SOURCE_TYPES.has(r.type));
    // THE CURSOR is the last applied row — not separate state. Clicking a row withdraws
    // everything below it, so "the last applied row" is always where the user left it. It
    // is therefore both "the state you are looking at" and "where the next thing will go",
    // which is how people read this badge (owner, 2026-10-13).
    const cursorId = movable.length ? movable[movable.length - 1].id : null;
    // Results whose data has changed since they ran. Marked, never silently re-run: the
    // numbers were true of the data at the time, which is what a history is for.
    const stale = this.analysisLog?.staleRuns?.() ?? new Set();

    // Records are drawn as a RUN under the row they annotate, so a long one can collapse.
    let run = [];
    const flushRecords = () => {
      if (!run.length) return;
      const parentId = run[0].parentId;
      if (parentId === null) {
        // Nothing on the timeline to hang these off: a project note, a codebook entry.
        // Their own group, and labelled as such rather than implied by position.
        const sub = el('li', { class: 'history__step history__step--sub' });
        sub.append(el('span', { text: 'Not about a step', class: 'history__body' }));
        sub.title = 'Notes about the project rather than about any one step in it';
        ol.append(sub);
      }
      const key = parentId ?? 'loose';
      const expanded = this.#expandedRecords.has(key);
      const shown = expanded ? run : run.slice(0, RECORD_PREVIEW);
      for (const rec of shown) ol.append(this.#recordRow(rec));
      if (run.length > RECORD_PREVIEW) ol.append(this.#recordToggle(key, run.length, expanded));
      run = [];
    };

    for (const row of rows) {
      if (row.kind === 'record') { run.push(row); continue; }
      flushRecords();
      ol.append(this.#timelineRow(row, { movable, pinIdx, cursorId, stale }));
    }
    flushRecords();

    this.host.replaceChildren(ol);
    if (applied.length === 0 && future.length === 0 && !rows.some((r) => r.kind === 'record')) {
      this.host.append(
        el('p', { text: 'No data yet. Importing, then recoding/computing/editing in this dataset appears here as steps you can rewind to, reorder, or remove.', class: 'history-hint' }),
      );
    }
  }

  /** One timeline row: a clickable body that moves the cursor here, plus its controls. */
  #timelineRow(row, { movable, pinIdx, cursorId, stale }) {
    const li = document.createElement('li');
    const isCursor = row.kind === 'start' ? cursorId === null : row.id === cursorId;
    const state = !row.live ? 'future' : isCursor ? 'current' : 'applied';
    li.className = `history__step history__step--${state}`;
    if (row.kind === 'analysis') li.classList.add('history__step--analysis');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history__btn';
    btn.append(el('span', { text: row.kind === 'start' ? '\u25cb' : String(row.n), class: 'history__marker' }));
    const body = el('span', { class: 'history__body' });
    // The glyph says WHAT KIND of step this is without costing the row its number. An
    // analysis used to be marked by replacing the number with a sigma, which is how it
    // ended up unnumbered and — because only numbered rows were clickable — unclickable.
    if (row.kind === 'analysis') body.append(el('span', { text: '\u2211', class: 'history__glyph' }));
    body.append(el('span', { text: row.title, class: 'history__title' }));
    if (row.detail) body.append(el('span', { text: row.detail, class: 'history__detail' }));
    btn.append(body);
    if (isCursor && row.live) btn.append(el('span', { text: 'current', class: 'history__badge' }));
    const isStale = row.kind === 'analysis' && row.live && stale?.has(row.id);
    if (isStale) {
      const mark = el('span', { text: 'stale', class: 'history__badge history__badge--stale' });
      mark.title = 'A variable this used was changed after it ran — its numbers describe'
        + ' data that is no longer there. Re-run it to bring it up to date.';
      btn.append(mark);
    }

    btn.title = isCursor
      ? 'The state you are looking at — the next step goes here'
      : row.live
        ? `Rewind to: ${row.title}`
        : `Fast-forward to: ${row.title}`;
    btn.disabled = this.#busy;
    btn.addEventListener('click', () => void this.#cursorTo(row));
    li.append(btn);

    const ctl = this.#rowControls(row, { movable, pinIdx, isStale });
    if (ctl) li.append(ctl);
    return li;
  }

  /**
   * The per-row controls, and the rule that replaced four special cases.
   *
   * An arrow swaps this row with its NEIGHBOUR — always exactly one row, whatever kind the
   * neighbour is. What that costs is then computed from the result rather than chosen by
   * which button was pressed: see {@link HistoryView#applyOrder}.
   */
  #rowControls(row, { movable, pinIdx, isStale = false }) {
    if (row.kind === 'start' || !row.live) return null;
    const i = movable.findIndex((r) => r.id === row.id);
    if (i < 0) return null;
    const locked = i === pinIdx; // the base import
    const canUp = !locked && i > pinIdx + 1;
    const canDown = !locked && i < movable.length - 1;
    const above = movable[i - 1];
    const below = movable[i + 1];
    const busy = this.#busy;

    const ctl = el('span', { class: 'history__ctl' });
    // Offered only when there IS something to bring up to date. A re-run button on every
    // row would be an action with no occasion; this one appears exactly when the log says
    // the result no longer describes the data (guard-means-missing-state).
    if (isStale) {
      ctl.append(ctlBtn('\u21bb', 'Re-run this against the data as it is now', busy, () => this.#rerun(row)));
    }
    // The R this result came from, if it was recorded. Shown here rather than only in the R
    // export because the point of keeping it is reading a project you did not run: a bundle
    // can arrive with results from a plugin you do not have. Absent — not disabled — when
    // there is nothing to show, since a disabled button would imply the source exists and is
    // merely out of reach (guard-means-missing-state).
    if (row.kind === 'analysis' && Array.isArray(row.entry?.rSource) && row.entry.rSource.length) {
      ctl.append(ctlBtn('R', 'Show the R this analysis ran', busy, () => this.#showAnalysisSource(row.entry)));
    }
    ctl.append(
      ctlBtn('\u25b2', moveTip(row, above, -1), busy || !canUp, () => this.#moveRow(row, -1)),
      ctlBtn('\u25bc', moveTip(row, below, 1), busy || !canDown, () => this.#moveRow(row, 1)),
      ctlBtn('\u2715',
        row.kind === 'analysis' ? 'Remove this analysis from the history' : 'Remove this step',
        busy || locked,
        () => this.#removeRow(row)),
    );
    return ctl;
  }

  /**
   * A record row (a memo, a coding), under the step it is about.
   *
   * Not numbered and not a cursor position: nothing re-runs a memo to reproduce the data.
   * It does get a — because History is the first place a live note is listed at all,
   * and until now deleting one meant hunting for the thing it was written on.
   */
  #recordRow(rec) {
    const li = el('li', { class: 'history__step history__step--applied history__step--record' });
    if (!rec.live) li.classList.add('history__step--future');
    const btn = el('span', { class: 'history__btn' });
    btn.append(el('span', { text: '\u25c6', class: 'history__marker' }));
    const body = el('span', { class: 'history__body' });
    body.append(el('span', { text: rec.title, class: 'history__title' }));
    if (rec.detail) body.append(el('span', { text: rec.detail, class: 'history__detail' }));
    btn.append(body);
    li.append(btn);
    if (this.removeRecord) {
      const ctl = el('span', { class: 'history__ctl' });
      // A DELETION, not a withdrawal. The cursor takes a note down with its step and
      // brings it back; this ends it, and a fast-forward will not resurrect it.
      ctl.append(ctlBtn('\u2715', `Delete this ${(rec.group || 'record').toLowerCase().replace(/s$/, '')}`, false, () => {
        this.removeRecord(rec);
        this.render();
      }));
      li.append(ctl);
    }
    return li;
  }

  /** "+ 4 more" / "show fewer" for a long run of records under one step. */
  #recordToggle(key, total, expanded) {
    const li = el('li', { class: 'history__step history__step--record history__step--more' });
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history__btn';
    btn.append(el('span', { text: '', class: 'history__marker' }));
    btn.append(el('span', {
      text: expanded ? 'Show fewer' : `${total - RECORD_PREVIEW} more`,
      class: 'history__body',
    }));
    btn.addEventListener('click', () => {
      if (expanded) this.#expandedRecords.delete(key);
      else this.#expandedRecords.add(key);
      this.render();
    });
    li.append(btn);
    return li;
  }

  /**
   * Move the cursor to a row: everything below it goes into the future.
   *
   * This is the fix for the inconsistency the owner reported — clicking a data step
   * rewound the data and left the analyses below it standing, so Output went on showing
   * numbers whose input data no longer existed. The timeline is a recipe for the grid AND
   * the outputs, so the cursor has to govern both.
   *
   * Withdrawing an analysis stashes its output rather than deleting it: the blocks were
   * computed from exactly the data state being returned to, so restoring them is both
   * instant and true. Re-running is the fallback for when there is no stash (after a
   * reload), and it re-runs at the analysis's OWN position, not at the cursor's.
   */
  async #cursorTo(row) {
    if (this.#busy) return;
    this.#busy = true;
    this.render();
    try {
      const seq = this.#rows.filter((r) => r.kind !== 'start');
      const cut = row.kind === 'start' ? -1 : seq.findIndex((r) => r.id === row.id);
      // The data tier first, so a replay below lands on the right state.
      await this.store.rewindTo(row.dataCount);
      for (let k = 0; k < seq.length; k += 1) {
        const r = seq[k];
        if (r.kind !== 'analysis') continue;
        const wanted = k <= cut;
        if (wanted && !r.live) {
          this.analysisLog?.admit?.(r.id);
          if (!this.results?.restoreRun?.(r.id)) {
            // eslint-disable-next-line no-await-in-loop -- analyses must come back in order
            await this.pluginActions?.repositionAnalysis?.(r.id, r.at, { prefix: stepsAbove(seq, r.id) });
          }
        } else if (!wanted && r.live) {
          this.results?.withdrawRun?.(r.id);
          this.analysisLog?.withdraw?.(r.id);
        }
      }
      // The timeline is what decides the order, not the order things were restored in.
      // Each stashed block remembers the index it was taken FROM, and those indices shift
      // as earlier runs are removed — so restoring them one by one reproduced the order
      // the analyses were first run in rather than the order the user had put them in.
      // Measured: History read [Descriptives, Frequencies] and Output came back
      // [Frequencies, Descriptives]. One authoritative sort at the end settles it.
      // Every analysis row in timeline order, live or not: `analysisOrder` keeps only the
      // live ones, and the rows being restored are still flagged not-live in this snapshot,
      // so using it here would leave exactly the restored runs unordered. Naming a still-
      // withdrawn run is harmless — it has no blocks in the model to place.
      this.results?.reorderRuns?.(seq.filter((r) => r.kind === 'analysis').map((r) => r.id));
    } catch (err) {
      this.onError(err.message);
    } finally {
      this.#busy = false;
      this.render();
    }
  }

  /** Swap a row with its neighbour, one row per click. */
  async #moveRow(row, dir) {
    if (this.#busy) return;
    const movable = this.#rows.filter((r) => r.live && r.kind !== 'start');
    const i = movable.findIndex((r) => r.id === row.id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= movable.length) return;
    const ids = movable.map((r) => r.id);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await this.#applyOrder(ids);
  }

  /**
   * Record a new timeline order and pay only what it actually costs.
   *
   * The consequences are DERIVED, which is what lets one gesture serve every case:
   *  - the data order changed — the pipeline is validated and re-derived;
   *  - an analysis's derived `at` changed — that analysis, and only that analysis, re-runs
   *    at its new position;
   *  - neither — two analyses swapped at the same data step — nothing recomputes at all.
   *
   * Before this the caller chose: one button swapped siblings and another crossed a data
   * step, so the lower of two siblings had no working arrow and crossing one moved two rows.
   */
  async #applyOrder(ids) {
    this.#busy = true;
    this.render();
    try {
      const { applied } = this.store.getHistory();
      const analyses = this.analysisLog ? this.analysisLog.entries() : [];
      const next = buildTimeline({ steps: applied, analyses, order: ids });
      const dataBefore = applied.map((s) => s.id).join(',');
      const dataAfter = next.rows.filter((r) => r.kind === 'data').map((r) => r.id).join(',');
      await this.store.applyTimelineOrder(ids, { rederive: dataBefore !== dataAfter });
      for (const { runId, to } of staleAnalyses(next.rows)) {
        // eslint-disable-next-line no-await-in-loop -- one at a time, each against its own data
        await this.pluginActions?.repositionAnalysis?.(runId, to, { prefix: stepsAbove(next.rows, runId) });
      }
      this.results?.reorderRuns?.(analysisOrder(next.rows));
    } catch (err) {
      this.onError(err.message);
    } finally {
      this.#busy = false;
      this.render();
    }
  }

  /**
   * Re-run one analysis at its own position, against the data as it is now.
   *
   * The same machinery a move uses — materialise the prefix above it, execute, put the
   * pipeline back — with the position left alone. This is the only thing that clears a
   * `stale` mark, and it is the user's call: re-running automatically would cost a WebR
   * round trip per affected result on every edit, and would quietly overwrite numbers
   * somebody may be in the middle of reading.
   */
  async #rerun(row) {
    if (this.#busy || row.kind !== 'analysis') return;
    this.#busy = true;
    this.render();
    try {
      await this.pluginActions?.repositionAnalysis?.(row.id, row.at, { prefix: stepsAbove(this.#rows, row.id) });
    } catch (err) {
      this.onError(err.message);
    } finally {
      this.#busy = false;
      this.render();
    }
  }

  /** Delete a row: a data step is retracted from the pipeline, an analysis from the log. */
  async #removeRow(row) {
    if (this.#busy) return;
    this.#busy = true;
    this.render();
    try {
      if (row.kind === 'analysis') {
        const idx = (this.analysisLog?.entries() ?? []).findIndex((e) => e.runId === row.id);
        if (idx >= 0) this.analysisLog.remove(idx);
        // Deleting a step from History must not orphan its table/plot in the Output pane.
        this.results?.removeRun?.(row.id);
      } else {
        await this.store.removeOp(row.stepIndex);
      }
    } catch (err) {
      this.onError(err.message);
    } finally {
      this.#busy = false;
      this.render();
    }
  }

  /**
   * Show the R an analysis actually evaluated.
   *
   * Read-only, and deliberately plain: this is a record of what ran, not an editor. The
   * source is written with `textContent`, never markup — it is R that came from a plugin,
   * and the one job here is to display it exactly as it was without it ever being parsed
   * as HTML.
   */
  #showAnalysisSource(entry) {
    const runs = (entry.rSource || []).filter(Boolean);
    if (!runs.length) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog';
    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'ct-dialog__form';

    const title = el('h2', { text: `R source — ${stripEllipsis(entry.label || 'Analysis')}`, class: 'ct-dialog__title' });
    const hint = el('p', { text: `${entry.pluginName || 'A plugin'} ran this to produce the result. It binds its own data, so`
        + ' it is a record of what was computed rather than a script to run as-is.', class: 'ct-dialog__hint' });
    form.append(title, hint);

    runs.forEach((src, n) => {
      if (runs.length > 1) form.append(el('p', { text: `Evaluation ${n + 1} of ${runs.length}`, class: 'ct-dialog__hint' }));
      const pre = document.createElement('pre');
      pre.className = 'ct-source';
      pre.tabIndex = 0; // scrollable region, so a keyboard can reach and scroll it
      pre.textContent = String(src).replace(/\s+$/, '');
      form.append(pre);
    });
    if (entry.rSourceDropped) {
      form.append(el('p', { text: `${entry.rSourceDropped} further evaluation(s) were past the record size cap and not kept.`, class: 'ct-dialog__hint' }));
    }

    const menu = document.createElement('menu');
    menu.className = 'ct-dialog__buttons';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy';
    copy.addEventListener('click', async () => {
      const text = runs.join('\n\n');
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = 'Copied';
      } catch {
        // Clipboard access can be refused (permissions, insecure context). Say so instead
        // of leaving a button that silently did nothing; the text is selectable regardless.
        copy.textContent = 'Select and copy';
      }
    });
    const close = document.createElement('button');
    close.type = 'submit';
    close.value = 'close';
    close.className = 'ct-dialog__primary';
    close.textContent = 'Close';
    menu.append(copy, close);
    form.append(menu);

    dialog.append(form);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
  }

  #removeAnalysis(idx) {
    try {
      // Capture the runId BEFORE removing, so we can drop this analysis's output too —
      // deleting a step from History must not orphan its table/plot in the Output pane.
      const runId = this.analysisLog?.entries()[idx]?.runId;
      this.analysisLog?.remove(idx);
      if (runId) this.results?.removeRun?.(runId);
      this.render();
    } catch (err) {
      this.onError(err.message);
    }
  }
}

/** Source ops: a row that brings data in rather than changing it. The first one is the
 * base import, which is pinned — every later step is expressed against the data it brought. */
const SOURCE_TYPES = new Set(['load', 'append', 'join']);

/** How many records to show under one step before collapsing the rest. Cell notes all
 * hang off the import — its anchor is the only live writer of `ds:N/cell:...` until the
 * cell is edited — so a well-annotated dataset would otherwise bury the recipe. */
const RECORD_PREVIEW = 3;

/**
 * What an arrow will do, said in terms of the NEIGHBOUR it will cross.
 *
 * The tooltip is where the cost shows up before the click: crossing another analysis is
 * presentation, crossing a data step changes which data the result describes and re-runs it.
 */
function moveTip(row, neighbour, dir) {
  const where = dir < 0 ? 'above' : 'below';
  if (!neighbour) return dir < 0 ? 'Already first' : 'Already last';
  if (row.kind === 'analysis' && neighbour.kind === 'analysis') {
    return `Show this analysis ${where} “${neighbour.title}”`;
  }
  if (row.kind === 'analysis') {
    return `Run this ${dir < 0 ? 'before' : 'after'} “${neighbour.title}” — it will be recomputed`;
  }
  if (neighbour.kind === 'analysis') return `Move this step ${where} “${neighbour.title}”`;
  return `Move this step ${dir < 0 ? 'earlier' : 'later'}`;
}

/** A small control button for a history step (move/delete). */
function ctlBtn(glyph, title, disabled, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'history__ctlbtn';
  b.textContent = glyph;
  b.title = title;
  // The glyph is decorative; `title` alone is a weak accessible name (VoiceOver
  // ignores it in several contexts, and most of these buttons are destructive).
  b.setAttribute('aria-label', title);
  b.disabled = !!disabled;
  if (!disabled) {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      void onClick();
    });
  }
  return b;
}

/**
 * The floating **History panel** that hosts a {@link HistoryView}. Non-blocking
 * (docked to the right, no backdrop) so the Data grid behind it stays visible and
 * updates live as you click/reorder steps. Opened from Edit ▸ History….
 */
export class HistoryPanel {
  #store;
  #bus;
  #panel = null;
  #view = null;
  #errEl = null;
  #off = null;
  #escHandler = null;
  // Syntax mode (#134).
  #analysisLog = null;
  #pluginActions = null;
  #undo = null;
  #results = null;
  #syntax = false;
  #contentEl = null;
  #editorEl = null;
  #ta = null; // the free-form script textarea (the whole script as one editable text)
  #backdropInner = null; // syntax-highlight layer behind the (transparent-text) textarea
  #gutter = null; // left margin host (clips); #gutterInner is translated to track scroll
  #gutterInner = null;
  #dirty = false; // true once the user types — guards navigation from discarding the draft
  #runFailed = false; // last Run was rejected, so the draft is unapplied for a REASON
  #dirtyHint = null;
  #syntaxBtn = null;
  /** () => plugin-action rows for the timeline (#152). */
  #itemRecords = null;

  #removeRecord = null;

  #openGuide = null;

  /**
   * @param {import('./data-store.js').DataStore} store
   * @param {import('./event-bus.js').EventBus} bus
   * @param {{analysisLog?: object, pluginActions?: object, undo?: object}} [opts] -
   *   enable the Syntax editor (read/replay the analysis log + rebuild via Run) and
   *   pass the undo coordinator so the timeline can mark a just-run analysis 'current'.
   */
  constructor(store, bus, {
    analysisLog = null, pluginActions = null, undo = null, results = null,
    itemRecords = null, removeRecord = null, openGuide = null,
  } = {}) {
    this.#store = store;
    this.#bus = bus;
    this.#analysisLog = analysisLog;
    this.#pluginActions = pluginActions;
    this.#undo = undo;
    this.#results = results;
    this.#itemRecords = itemRecords;
    this.#removeRecord = removeRecord;
    // The syntax reference, opened by the editor's ❓. Injected rather than imported so
    // this view keeps no opinion about what the guide IS — it moved from a dialog of its
    // own into the shared how-to index without this file noticing.
    this.#openGuide = openGuide;
    // The Syntax gutter positions each label at `pad + i * lineHeight`, and the line
    // height DIFFERS between screen modes (26px, 44px on a phone — the taller line is
    // what gives its per-line controls room to be a real touch target). So a mode change
    // invalidates every marker position, and nothing was redrawing them: the gutter kept
    // the old spacing until the next keystroke happened to trigger a render.
    this.#bus?.on?.(CoreEvents.SCREEN_MODE_CHANGED, () => {
      if (this.#syntax && this.#ta) this.#renderGutter();
    });
  }

  #build() {
    const panel = el('div', { class: 'history-panel' });
    const head = el('div', { class: 'history-panel__head' });
    head.append(el('span', { text: 'History', class: 'history-panel__title' }));
    const close = ctlBtn('✕', 'Close', false, () => this.close());
    close.className = 'history-panel__close';
    head.append(close);

    // Toolbar: one-click "collect imports" — pull all data-loading steps to the
    // top, before the transforms (the clean "load, then process" order).
    const toolbar = el('div', { class: 'history-panel__toolbar' });
    const collect = el('button', { text: '↑ Collect imports', class: 'history-panel__action' });
    collect.type = 'button';
    collect.title = 'Move all data-loading steps (import, append, join) above the transforms';
    collect.addEventListener('click', async () => {
      this.#clearErr();
      try {
        await this.#store.collectImports();
      } catch (err) {
        this.#showErr(err.message);
      }
    });
    toolbar.append(collect);

    // Import / Export the script. These live on the PANEL toolbar, not inside the syntax
    // editor, because the script exists in both views — having to switch to Syntax to reach
    // "save my steps to a file" made a file operation look like a syntax feature.
    if (this.#analysisLog && this.#pluginActions) {
      const exportBtn = el('button', { text: '⬇ Export', class: 'history-panel__action' });
      exportBtn.type = 'button';
      exportBtn.title = 'Save this script — .ctscript (lossless), or a best-effort Stata .do / SPSS .sps';
      exportBtn.addEventListener('click', () => this.exportScript());
      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.ctscript,.txt,.do,.sps,text/plain';
      fileInput.style.display = 'none';
      fileInput.addEventListener('change', () => this.#importScript(fileInput));
      const importBtn = el('button', { text: '⬆ Import', class: 'history-panel__action' });
      importBtn.type = 'button';
      importBtn.title =
        'Load a .ctscript file — or a Stata .do / SPSS .sps file (best-effort translation) — as a draft to review and Run';
      importBtn.addEventListener('click', () => fileInput.click());
      toolbar.append(exportBtn, importBtn, fileInput);
    }

    // Syntax mode toggle — only when the editor deps are wired (#134).
    if (this.#analysisLog && this.#pluginActions) {
      const synBtn = el('button', { text: '✎ Syntax', class: 'history-panel__action' });
      synBtn.type = 'button';
      synBtn.title = 'View and edit the whole analysis as an editable script (CrossTab syntax), then Run to rebuild';
      synBtn.addEventListener('click', () => this.#toggleSyntax());
      toolbar.append(synBtn);
      this.#syntaxBtn = synBtn;
    }

    this.#errEl = el('div', { class: 'history-panel__err' });
    this.#errEl.hidden = true;
    const content = el('div', { class: 'history-panel__content' });
    this.#contentEl = content;
    panel.append(head, toolbar, this.#errEl, content);
    if (this.#analysisLog && this.#pluginActions) {
      panel.append(this.#buildEditor());
    }
    document.body.append(panel);
    this.#panel = panel;
    this.#view = new HistoryView(content, this.#store, {
      onError: (m) => this.#showErr(m),
      analysisLog: this.#analysisLog,
      undo: this.#undo,
      results: this.#results,
      itemRecords: this.#itemRecords,
      removeRecord: this.#removeRecord,
      pluginActions: this.#pluginActions,
    });
  }

  /** The Syntax editor: ONE free-form textarea holding the whole script (edit like a
   * notepad — insert/reorder/paste freely), with a left gutter that labels each line
   * with the step it maps to, kept aligned by a fixed line-height + no-wrap textarea.
   * Hidden until the Syntax toggle is on. */
  #buildEditor() {
    const wrap = el('div', { class: 'history-panel__syntax' });
    // Visibility is controlled via style.display (NOT the `hidden` attribute) because
    // the inline `display:flex` below would override `[hidden]`'s display:none and
    // leak the editor into the Steps view. Starts hidden; #toggleSyntax flips it.
    wrap.style.cssText = 'flex:1 1 auto; min-height:0; flex-direction:column; gap:8px; padding:8px 10px;';
    wrap.style.display = 'none';

    const hint = el('p', { text: 'Edit the script freely like a text file, then Run to rebuild the dataset and re-run the ' +
        'analyses. Alt+↑ / Alt+↓ moves the line you are on, so steps reorder here too — no need ' +
        'to switch to Steps. The left margin labels each line with the step it maps to. Lines ' +
        'starting with # are comments; 🔒 marks a data source (re-import to change it). ' +
        'Expressions are SQL.', class: 'history-panel__synhint' });
    hint.style.cssText = 'margin:0; font-size:12px; color:#6a7480; line-height:1.4;';

    const row = el('div', { class: 'history-panel__synrow' });
    row.style.cssText = 'display:flex; gap:8px;';
    const run = el('button', { text: '▶ Run', class: 'history-panel__action' });
    run.type = 'button';
    run.title = 'Rebuild the dataset from this script and re-run the analyses';
    run.style.cssText = 'background:var(--accent,#2572a5); color:#fff; border-color:var(--accent,#2572a5);';
    run.addEventListener('click', () => void this.#runScript());
    const refresh = el('button', { text: '↻ Refresh', class: 'history-panel__action' });
    refresh.type = 'button';
    refresh.title = 'Discard edits and reload the script from the current state';
    refresh.addEventListener('click', () => {
      // Refresh is the ONE explicit "throw away my draft" action — confirm if there's
      // unsaved work, so it's never a silent loss.
      if (this.#dirty && !confirm('Discard your unsaved script edits and reload from the current state?')) return;
      this.#fillEditor();
    });
    const guide = el('button', { text: '❓ Syntax guide', class: 'history-panel__action' });
    guide.type = 'button';
    guide.title = 'Open the CrossTab syntax reference';
    guide.addEventListener('click', () => this.#openGuide?.());
    // "Unsaved edits" indicator — the textarea is a draft until you Run; this makes
    // that visible so a draft never feels silently lost.
    const dirtyHint = el('span', { class: 'history-panel__dirty' });
    dirtyHint.style.cssText = 'margin-left:auto; align-self:center; font-size:12px; color:#b06a00;';
    dirtyHint.hidden = true;
    this.#dirtyHint = dirtyHint;
    row.append(run, refresh, guide, dirtyHint);

    // body: gutter (clips) | textarea (the editable script)
    const body = el('div', { class: 'history-panel__synbody' });
    body.style.cssText = 'flex:1 1 auto; min-height:0; display:flex; border:1px solid var(--line,#d8dee4); border-radius:6px; overflow:hidden;';

    const gutter = el('div', { class: 'history-panel__gutter' });
    gutter.style.cssText =
      'flex:0 0 172px; position:relative; overflow:hidden; background:#fafbfc; border-right:1px solid var(--line,#d8dee4);';
    const gutterInner = el('div', { class: 'history-panel__gutterinner' });
    gutterInner.style.cssText = 'position:absolute; top:0; left:0; right:0; will-change:transform;';
    gutter.append(gutterInner);
    this.#gutter = gutter;
    this.#gutterInner = gutterInner;

    // The editable area is an overlay: a transparent-text <textarea> sits on top of a
    // <div> "backdrop" that renders the SAME text as colour-coded token spans. Both use
    // pixel-identical font/line-height/padding + white-space:pre, so the caret and the
    // coloured glyphs line up exactly (same fixed-metrics trick the gutter relies on).
    // The textarea stays the interactive layer (typing/selection/caret); the backdrop is
    // purely visual (pointer-events:none) and is translated to follow the textarea scroll.
    ensureSyntaxStyles();
    // The font (and the slashed zero + no ligatures that make 0-vs-O and l-vs-1
    // unambiguous) now live in the stylesheet, on `.history-panel__ta` and
    // `.history-panel__code` together. Inline they could not be overridden for a small
    // screen — an inline `font:` shorthand beats every rule — and the gutter's alignment
    // depended on a number written in two places agreeing forever.

    const taWrap = el('div', { class: 'history-panel__tawrap' });
    taWrap.style.cssText = 'position:relative; flex:1 1 auto; min-width:0; overflow:hidden;';

    const backdrop = el('div', { class: 'history-panel__backdrop' });
    backdrop.style.cssText = 'position:absolute; inset:0; overflow:hidden; pointer-events:none;';
    const backdropInner = el('div', { class: 'history-panel__code' });
    backdropInner.style.cssText =
      `position:absolute; top:0; left:0; min-width:100%; box-sizing:border-box; will-change:transform; ` +
      `white-space:pre; tab-size:2; padding:${SYN_PAD}px 8px;`;
    backdrop.append(backdropInner);
    this.#backdropInner = backdropInner;

    const ta = document.createElement('textarea');
    ta.className = 'history-panel__ta';
    ta.spellcheck = false;
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('wrap', 'off'); // 1 logical line = 1 visual row → gutter math stays exact
    ta.style.cssText =
      `position:absolute; inset:0; width:100%; height:100%; resize:none; border:0; outline:none; box-sizing:border-box; ` +
      `white-space:pre; overflow:auto; tab-size:2; background:transparent; ` +
      `padding:${SYN_PAD}px 8px;`;
    // Reorder without leaving Syntax view. Replay is sequential and rebuilt from the text
    // in order, so moving a line IS moving the step — it just had no gesture, and the only
    // affordance for reordering lived on the Steps rows (▲/▼), one view away.
    ta.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const moved = moveScriptLines(ta.value, ta.selectionStart, ta.selectionEnd, e.key === 'ArrowUp' ? -1 : 1);
      if (!moved) return; // already at the top/bottom
      ta.value = moved.value;
      ta.setSelectionRange(moved.start, moved.end);
      this.#dirty = true;
      this.#runFailed = false;
      this.#updateDirtyHint();
      this.#renderGutter();
    });
    ta.addEventListener('input', () => {
      this.#dirty = true;
      this.#runFailed = false; // typing again: the draft is being edited, not stuck
      this.#updateDirtyHint();
      this.#renderGutter();
    });
    ta.addEventListener('scroll', () => this.#syncGutterScroll());
    this.#ta = ta;

    taWrap.append(backdrop, ta);
    body.append(gutter, taWrap);
    wrap.append(hint, row, body);
    this.#editorEl = wrap;
    return wrap;
  }

  /** Switch between the step timeline and the aligned syntax grid. */
  #toggleSyntax() {
    this.#syntax = !this.#syntax;
    this.#clearErr();
    // Entering Syntax: reload from committed state ONLY if there's no unsaved draft —
    // navigating between Steps and Syntax must never silently discard typed edits.
    // Entering Steps: re-render it — DATA_CHANGED/analysislog events are ignored while
    // in Syntax mode (so they can't clobber the textarea), so the timeline can be
    // stale after a Run; refresh it now to reflect the rebuilt data + analyses.
    if (this.#syntax) { if (this.#dirty) this.#renderGutter(); else this.#fillEditor(); }
    else this.#view.render();
    this.#contentEl.hidden = this.#syntax;
    this.#editorEl.style.display = this.#syntax ? 'flex' : 'none';
    this.#panel?.classList.toggle('history-panel--full', this.#syntax); // syntax = full-viewport editor
    if (this.#syntaxBtn) {
      this.#syntaxBtn.textContent = this.#syntax ? '↩ Steps' : '✎ Syntax';
      this.#syntaxBtn.classList.toggle('is-on', this.#syntax);
    }
  }

  /** Load the whole script into the textarea (serialized from the current data log +
   * analysis log) and (re)draw the step gutter. */
  #fillEditor() {
    if (!this.#ta) return;
    this.#ta.value = this.#scriptText();
    this.#dirty = false; // the textarea now matches committed state
    this.#runFailed = false;
    this.#updateDirtyHint();
    this.#renderGutter();
  }

  /** Show/hide the "unsaved edits" indicator (the draft isn't committed until Run). */
  #updateDirtyHint() {
    if (!this.#dirtyHint) return;
    // A failed Run leaves the draft unapplied, which is correct — but saying "edited —
    // Run to apply" next to an error reads as though the click never registered, which
    // is how it was reported. Name the actual state instead.
    this.#dirtyHint.textContent = !this.#dirty
      ? ''
      : this.#runFailed
        ? '● not applied — see the error above'
        : '● edited — Run to apply';
    this.#dirtyHint.hidden = !this.#dirty;
  }

  /** Keep the gutter scrolled in lockstep with the textarea (vertical only — the
   * markers are positioned absolutely, so we just translate the layer). */
  #syncGutterScroll() {
    if (!this.#ta) return;
    const y = -this.#ta.scrollTop;
    if (this.#gutterInner) this.#gutterInner.style.transform = `translateY(${y}px)`;
    // The highlight backdrop follows BOTH axes (the gutter only needs vertical).
    if (this.#backdropInner) this.#backdropInner.style.transform = `translate(${-this.#ta.scrollLeft}px, ${y}px)`;
  }

  /** Repaint the syntax-highlight backdrop from the current textarea text — one
   * coloured token layer per line, kept glyph-aligned with the transparent textarea
   * on top. Called from #renderGutter so it tracks every edit/scroll/reload. */
  #renderHighlight() {
    if (!this.#backdropInner || !this.#ta) return;
    this.#backdropInner.innerHTML = this.#ta.value.split('\n').map(highlightScriptLine).join('\n');
  }

  /** Redraw the left margin: one label per script line, positioned at the line's
   * pixel offset (`PAD + lineIndex * LINE_H`). Re-derives the step kind/label from the
   * line text each time, so it tracks edits live. Blank and plain `#` comment lines
   * get no marker. Runs on every keystroke — cheap for the small line counts here. */
  /**
   * The editor's ACTUAL line height and top padding, read from the element.
   *
   * The gutter places one label per line at `pad + i * lineHeight`, which is only correct
   * while that number matches what the text really measures. It was a constant written in
   * two places (an inline `font:13px/26px` and `SYN_LINE_H`), so anything that changed the
   * rendered size broke the alignment silently and cumulatively — further off with every
   * line. On an iPhone that was mobile WebKit's text auto-inflation; it could equally be a
   * font that failed to load, a user's zoom, or the small-screen rule that now deliberately
   * makes the line taller.
   *
   * Measuring costs one `getComputedStyle` per redraw and removes the whole class.
   */
  #metrics() {
    const cs = this.#ta ? getComputedStyle(this.#ta) : null;
    const lh = cs ? parseFloat(cs.lineHeight) : NaN;
    const pad = cs ? parseFloat(cs.paddingTop) : NaN;
    return {
      lineH: Number.isFinite(lh) && lh > 0 ? lh : SYN_LINE_H,
      pad: Number.isFinite(pad) ? pad : SYN_PAD,
    };
  }

  #renderGutter() {
    if (!this.#gutterInner || !this.#ta) return;
    const { lineH, pad } = this.#metrics();
    this.#renderHighlight(); // keep the colour backdrop in lockstep with the gutter
    const lines = this.#ta.value.split('\n');
    const frag = document.createDocumentFragment();
    let stepNo = 0;
    for (let i = 0; i < lines.length; i++) {
      const info = classifyScriptLine(lines[i], (line) => {
        try {
          const { transforms } = parse(line);
          return transforms[0] ? describeTransform(transforms[0]) : null;
        } catch { return null; }
      });
      if (!info) continue; // blank or plain comment
      if (info.kind !== 'analysis' && info.kind !== 'dataset') stepNo += 1;
      const marker = el('div', { class: `history-panel__gmark is-${info.kind}` });
      marker.style.cssText =
        `position:absolute; left:0; right:0; height:${lineH}px; top:${pad + i * lineH}px; ` +
        'display:flex; gap:5px; align-items:center; padding:0 6px 0 8px; overflow:hidden; white-space:nowrap;';
      const mk = el('span', { text: info.kind === 'analysis' ? '∑' : info.kind === 'source' ? '🔒' : info.kind === 'dataset' ? '▤' : String(stepNo), class: 'history__marker' });
      mk.style.cssText = 'flex:0 0 auto; opacity:.7; font-size:11px;' + (info.kind === 'analysis' ? 'color:var(--accent,#2572a5);' : '');
      const title = el('span', { text: info.title, class: 'history__title' });
      title.style.cssText =
        'flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; '
        + `font-size:12px;${info.kind === 'source' ? 'color:#9aa4ae;' : ''}`;
      marker.append(mk, title);

      // The same ▲ ▼ ✕ the Steps rows have (owner, 2026-09-27: "is there a reason the arrow and
      // 'x' icons on the steps view are not used in syntax view?"). There was not one.
      //
      // They do a DIFFERENT thing here, though, and that difference is the whole design: in
      // Steps view they mutate the committed log, while here they edit the TEXT. The textarea is
      // an unapplied draft, so moving a committed step behind it would leave two versions of the
      // list disagreeing — the bug shape that produced the duplicated deploy issues and the
      // diverged tooltip. Editing the text keeps one source, and Run is still what applies it.
      //
      // Not offered on a 🔒 data source: its line is a comment the parser ignores, so the
      // buttons would move something that does not move. Nor on a `dataset` heading, where
      // moving the line would silently re-attribute every step beneath it to another dataset.
      //
      // Always present rather than shown on hover, because a touch device has no hover — the
      // same lesson the plugin tooltips taught, and this is the only way to reorder in Syntax
      // view without a keyboard (Alt+↑/↓ needs one).
      if (info.kind !== 'source' && info.kind !== 'dataset') {
        const lineIndex = i;
        const controls = el('span', { class: 'history-panel__gctl' });
        controls.append(
          ctlBtn('▲', 'Move this line up', lineIndex === 0, () => this.#moveGutterLine(lineIndex, -1)),
          ctlBtn('▼', 'Move this line down', lineIndex >= lines.length - 1, () => this.#moveGutterLine(lineIndex, 1)),
          ctlBtn('✕', 'Delete this line', false, () => this.#deleteGutterLine(lineIndex)),
        );
        marker.append(controls);
      }
      marker.title = info.detail ? `${info.title} — ${info.detail}` : info.title;
      frag.append(marker);
    }
    this.#gutterInner.replaceChildren(frag);
    this.#syncGutterScroll();
  }

  /** Parse the edited script (the whole textarea), rebuild the data pipeline
   * (atomically — a bad script is rejected, not applied), then re-run the analyses
   * position-faithfully. */
  async #runScript() {
    this.#clearErr();
    this.#runFailed = false;
    const script = this.#ta ? this.#ta.value : '';
    const { steps, errors } = parse(script);
    if (errors.length) {
      const first = errors[0];
      this.#showErr(`Line ${first.line}: ${first.message}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ''}`);
      this.#runFailed = true;
      this.#updateDirtyHint();
      return;
    }
    let unknown = 0;
    try {
      // Position-faithful replay: data is rebuilt to each analysis's place in the
      // script before that analysis runs, so output matches the order shown. The
      // full transform set is validated first, so a bad data step aborts cleanly.
      ({ unknown } = await this.#pluginActions.replayScript(steps));
    } catch (err) {
      this.#showErr(err.message);
      this.#runFailed = true;
      this.#updateDirtyHint();
      return;
    }
    this.#fillEditor(); // reflect the rebuilt state (and drop any unknown lines)
    if (unknown > 0) this.#showErr(`${unknown} analysis line(s) referenced a plugin that isn’t active — skipped.`);
  }

  /**
   * The script the file buttons act on, from either view. In Steps view the textarea may
   * hold nothing (never opened) or a stale fill, so the committed state is serialised fresh;
   * an unapplied DRAFT wins, because exporting something other than what the editor is
   * showing would be the worse surprise. `draft` says which, so the dialog can disclose it.
   */
  #currentScript() {
    if (this.#dirty && this.#ta) return { text: this.#ta.value, draft: true };
    return { text: this.#scriptText(), draft: false };
  }

  /**
   * The project as script text — EVERY dataset, each in its own `dataset` section (#179).
   *
   * It used to serialize the active dataset's transforms against the whole project's analyses,
   * which in a two-dataset project interleaved one dataset's analyses into the other's
   * timeline and made Run re-execute them against the wrong data. `serializeProject` places
   * each analysis in the section of the dataset it actually ran against; a single-dataset
   * project is byte-identical to before, `dataset` statement included (there isn't one).
   */
  #scriptText() {
    const analyses = this.#analysisLog ? this.#analysisLog.entries() : [];
    const histories = this.#store.getHistories?.();
    if (histories?.length) return serializeProject(histories, analyses);
    // No manager (a bare store, as in tests): one unnamed dataset.
    return serializeProject(
      [{ id: null, name: '', applied: this.#store.getHistory().applied, order: this.#store.getOrder?.() ?? null }],
      analyses,
    );
  }

  /**
   * Move the line at `index` by one, from the gutter's ▲/▼. The mouse (and touch) equivalent
   * of Alt+↑/↓ — same helper, so the two gestures cannot drift apart.
   */
  #moveGutterLine(index, dir) {
    if (!this.#ta) return;
    const start = lineStartOffset(this.#ta.value, index);
    const moved = moveScriptLines(this.#ta.value, start, start, dir);
    if (!moved) return;
    this.#ta.value = moved.value;
    this.#ta.setSelectionRange(moved.start, moved.end);
    this.#afterDraftEdit();
  }

  /** Delete the line at `index`, from the gutter's ✕. One line, not the whole step: a recode
   * writes its metadata on following lines, and this is a text editor — what you see deleted is
   * what is deleted. */
  #deleteGutterLine(index) {
    if (!this.#ta) return;
    const lines = this.#ta.value.split('\n');
    if (index < 0 || index >= lines.length) return;
    lines.splice(index, 1);
    this.#ta.value = lines.join('\n');
    const caret = lineStartOffset(this.#ta.value, Math.min(index, Math.max(0, lines.length - 1)));
    this.#ta.setSelectionRange(caret, caret);
    this.#afterDraftEdit();
  }

  /** Shared tail of every draft edit made through a control rather than typing. */
  #afterDraftEdit() {
    this.#dirty = true;
    this.#runFailed = false;
    this.#updateDirtyHint();
    this.#renderGutter();
    this.#ta?.focus();
  }

  /**
   * Save the current script — also reachable from **File ▸ Export analysis script…**,
   * which is where someone handing their steps to a Stata colleague looks first (#176).
   * Public for that menu item: the chooser does not need the panel to be open, because
   * {@link HistoryPanel#currentScript} falls back to the applied steps when there is no
   * editor to hold a draft.
   *
   * CrossTab's own `.ctscript` is the lossless default (it is
   * `serialize()` output, so it imports back exactly); the Stata/SPSS choices are #176's
   * best-effort translation, for handing the data steps to a colleague who does not run
   * CrossTab. The dialog translates on SELECTION rather than on Export, because "12 of
   * 16 statements" is the fact that decides whether the file is worth sending — finding
   * that out after the download is too late to matter. */
  exportScript() {
    const { text, draft } = this.#currentScript();
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog';
    const choice = (value, label, note, checked) => `
      <label style="display:block; margin:8px 0; font-size:13px;">
        <input type="radio" name="fmt" value="${value}"${checked ? ' checked' : ''}> ${label}
        <span style="display:block; margin-left:22px; color:#6a7480;">${note}</span>
      </label>`;
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form">
        <h2 class="ct-dialog__title">Export script</h2>
        <fieldset style="border:0; padding:0; margin:0; min-width:0;">
        <legend class="ct-dialog__hint" style="padding:0;">Format</legend>
        ${choice('ctscript', 'CrossTab syntax (.ctscript)', 'Lossless — imports back into this editor exactly as it is.', true)}
        ${choice('stata', 'Stata do-file (.do)', 'Best-effort translation, checked by round-tripping it back through the importer.', false)}
        ${choice('spss', 'SPSS syntax (.sps)', 'Best-effort translation, checked by round-tripping it back through the importer.', false)}
        ${choice('r', 'R script (.R)', 'A runnable script: reads your data, repeats the preparation, then the analyses as a tutor would write them — with the R CrossTab ran recorded beneath each one.', false)}
        </fieldset>
        ${
          draft
            ? '<p class="ct-dialog__hint">This exports your <strong>unapplied draft</strong> — the edits you have not Run yet, not the applied steps.</p>'
            : ''
        }
        <p class="ct-dialog__hint" data-role="summary"></p>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Export</button>
        </menu>
      </form>`;
    const form = dialog.querySelector('form');
    const summary = dialog.querySelector('[data-role="summary"]');
    // The R dialect is also handed the analysis log, which carries what the script TEXT
    // cannot: each run's label, and the R that run actually evaluated. Matching is by
    // identity inside the exporter, so a hand-edited draft line simply finds no entry.
    const analyses = this.#analysisLog?.entries?.() ?? [];
    const done = new Map(); // translate each dialect at most once
    const translateTo = (fmt) => {
      if (!done.has(fmt)) {
        if (fmt === 'r') done.set(fmt, scriptToR(text, { analyses }));
        else done.set(fmt, (fmt === 'spss' ? scriptToSpss : scriptToStata)(text));
      }
      return done.get(fmt);
    };
    const render = () => {
      const fmt = form.fmt.value;
      if (fmt === 'ctscript') {
        summary.textContent = 'The whole script, verbatim.';
        return;
      }
      const { statements, translated, skipped } = translateTo(fmt).stats;
      const n = `${statements} statement${statements === 1 ? '' : 's'}`;
      summary.textContent = skipped
        ? `${translated} of ${n} translate; ${skipped} are written into the file as comments to finish by hand.`
        : `All ${n} translate.`;
    };
    form.addEventListener('change', render);
    dialog.addEventListener('close', () => {
      const fmt = form.fmt.value;
      const ok = dialog.returnValue === 'ok';
      dialog.remove();
      if (!ok) return;
      if (fmt === 'ctscript') downloadTextFile('analysis.ctscript', text);
      else downloadTextFile(scriptFileName(fmt), translateTo(fmt).text);
    });
    document.body.append(dialog);
    dialog.showModal();
    render();
  }

  /** Load a .ctscript (or .txt) file into the editor as a DRAFT — never auto-applied.
   * Respects the dirty-guard (confirm before replacing unsaved edits); the user
   * reviews then clicks Run. */
  async #importScript(input) {
    const file = input.files && input.files[0];
    input.value = ''; // reset so picking the same file again re-fires change
    if (!file || !this.#ta) return;
    if (this.#dirty && !confirm('Replace the current script with the imported file? Your unsaved edits will be discarded.')) return;
    try {
      const text = await file.text();
      // A Stata .do file is translated to CrossTab syntax (best-effort); a .ctscript
      // (or .txt) loads as-is. Either way it's a draft for review, never auto-applied.
      // A Stata .do or SPSS .sps is translated (best-effort); each carries its own
      // `# Imported from … — N/M …` header, so no separate banner is needed.
      const content = /\.do$/i.test(file.name)
        ? stataToScript(text).script
        : /\.sps$/i.test(file.name)
          ? spssToScript(text).script
          : text;
      this.#ta.value = content;
      this.#dirty = true; // an imported script is a draft until you Run it
      this.#updateDirtyHint();
      // An imported script is a draft to READ, so land in the view that shows it — importing
      // from Steps otherwise loaded it invisibly behind the toggle. After the draft is in
      // place and marked dirty, so a cancelled confirm or an unreadable file changes nothing,
      // and so the toggle re-renders the gutter instead of refilling over the import.
      if (!this.#syntax) this.#toggleSyntax();
      else this.#renderGutter();
      this.#clearErr();
    } catch (err) {
      this.#showErr(`Could not read file: ${err.message}`);
    }
  }

  #showErr(msg) {
    if (!this.#errEl) return;
    this.#errEl.textContent = msg;
    this.#errEl.hidden = false;
  }

  #clearErr() {
    if (this.#errEl) this.#errEl.hidden = true;
  }

  open() {
    if (!this.#panel) this.#build();
    this.#panel.hidden = false;
    this.#clearErr();
    // Sync which view is visible to the persisted mode (the editor uses style.display,
    // not [hidden], so it can't be shown by a stale inline display — see #buildEditor).
    if (this.#editorEl) this.#editorEl.style.display = this.#syntax ? 'flex' : 'none';
    if (this.#contentEl) this.#contentEl.hidden = this.#syntax;
    this.#panel.classList.toggle('history-panel--full', this.#syntax);
    // Reopen: keep an unsaved draft rather than reload over it (see #toggleSyntax).
    if (this.#syntax) { if (this.#dirty) this.#renderGutter(); else this.#fillEditor(); }
    else this.#view.render();
    // Re-render live as the dataset changes (rewind/move/delete/edit elsewhere).
    // In syntax mode, leave the textarea alone so a data change elsewhere can't
    // clobber the user's in-progress edits.
    const offData = this.#bus.on(CoreEvents.DATA_CHANGED, () => {
      this.#clearErr();
      if (!this.#syntax) this.#view.render();
    });
    // Also refresh when an analysis is logged/cleared, so a run shows up in the
    // timeline immediately (analyses aren't data changes). Skip in syntax mode so a
    // re-render can't clobber in-progress cell edits.
    const offLog = this.#bus.on('analysislog:changed', () => {
      if (!this.#syntax) this.#view.render();
    });
    // …and when a plugin record is written, undone or redone (#152). Without this the
    // timeline shows a coding that Undo has already removed — the data was right and only
    // the panel was stale, which is the most confusing way for it to be wrong.
    const offItems = this.#bus.on(CoreEvents.ITEMS_CHANGED, () => {
      if (!this.#syntax) this.#view.render();
    });
    this.#off = () => { offData?.(); offLog?.(); offItems?.(); };
    this.#escHandler = (e) => {
      if (e.key !== 'Escape') return;
      // A modal dialog opened FROM this panel (the Syntax guide, the Export chooser)
      // takes Escape for itself. Without this guard the one keypress closed the dialog
      // AND the panel behind it, which reads as the panel vanishing on Cancel.
      if (document.querySelector('dialog[open]')) return;
      this.close();
    };
    document.addEventListener('keydown', this.#escHandler);
  }

  close() {
    if (this.#panel) this.#panel.hidden = true;
    this.#off?.();
    this.#off = null;
    if (this.#escHandler) document.removeEventListener('keydown', this.#escHandler);
    this.#escHandler = null;
  }

  toggle() {
    if (this.#panel && !this.#panel.hidden) this.close();
    else this.open();
  }
}

// --- helpers -----------------------------------------------------------------

// `describeTransform` moved to core/timeline.js (imported above as `describeStep`).
// It names a timeline ROW, which is not a property of the view that happens to draw
// it: the Edit menu needs the same name to say what Undo would undo.

/** Classify one script line for the Syntax-mode gutter. Returns null for blank lines
 * and plain comments (no marker), else `{ kind, title, detail }` where kind is
 * 'source' (🔒 data anchor), 'analysis' (∑ run line), or 'transform'. `describe` maps
 * a transform line to a friendly {title,detail} via a single-line parse. */
// --- Syntax highlighting for the Syntax-mode editor -------------------------
// A tiny per-line tokenizer feeds the colour backdrop behind the textarea. It's
// purely cosmetic (a mis-colour never affects Run), so it favours robustness over
// a full parse: scan char-by-char, honouring strings/backticks/comments so a `#`
// or keyword inside a quoted value isn't mis-tagged. Keywords mirror the grammar
// in crosstab-syntax.js.

/** Leading command verbs (only coloured in first-word position). */
const HL_CMDS = new Set(['compute', 'recode', 'keep', 'drop', 'rename', 'label', 'set', 'run']);
/** Clause/keyword words anywhere in a statement. */
const HL_KEYWORDS = new Set([
  'as', 'into', 'if', 'to', 'else', 'variable', 'values', 'type', 'measure', 'missing', 'copy', 'sysmis', 'none',
]);
/** Type/measure literals (`set type x = numeric`, etc.). */
const HL_VALUES = new Set(['numeric', 'string', 'factor', 'nominal', 'ordinal', 'scale']);

/** Inject the token colours once (classes keep per-keystroke innerHTML small).
 *
 * The palette is **Okabe-Ito** — the same colourblind-safe scheme the chart layer
 * defaults to (see PALETTES in chart-renderer.js) — darkened where needed for text
 * contrast on white (WCAG-AA, ~4.5:1+). It deliberately avoids the red-vs-green pair
 * (which merges under the common deuteranopia/protanopia) and never relies on hue
 * ALONE: commands are bold AND line-initial, comments are italic, so token roles
 * survive even with no colour perception. Numbers get their own hue so a bare `0`
 * reads distinctly from an `O` in an identifier — reinforced by the layer's
 * slashed-zero font feature. Backtick identifiers stay the default text colour (the
 * backticks delimit them), keeping the coloured hues few and well-separated. */
function ensureSyntaxStyles() {
  if (document.getElementById('ct-syntax-hl-styles')) return;
  const s = document.createElement('style');
  s.id = 'ct-syntax-hl-styles';
  s.textContent = [
    '.history-panel__ta{color:transparent;-webkit-text-fill-color:transparent;caret-color:#1f2328;}',
    '.history-panel__ta::selection{background:#b3d4fc;}',
    '.history-panel__code{color:#1f2328;}',
    '.history-panel__code .tk-cmd{color:#0072b2;font-weight:600;}', // Okabe-Ito blue (bold)
    '.history-panel__code .tk-kw{color:#a84c86;}',                  // reddish-purple
    '.history-panel__code .tk-val{color:#a84c86;}',                 // reddish-purple (a keyword too)
    '.history-panel__code .tk-num{color:#b34700;}',                 // vermillion — 0 stands out
    '.history-panel__code .tk-str{color:#0a6b52;}',                 // bluish-green
    '.history-panel__code .tk-cmt{color:#57606a;font-style:italic;}',
    '.history-panel__code .tk-op{color:#57606a;}',
  ].join('\n');
  document.head.append(s);
}

/** Tokenize one script line into colour-coded HTML spans (escaped). */
function highlightScriptLine(line) {
  const s = String(line ?? '');
  const n = s.length;
  let out = '';
  let i = 0;
  let firstWord = true; // only the leading verb is a "command"
  const push = (cls, text) => {
    out += cls ? `<span class="tk-${cls}">${escapeHtml(text)}</span>` : escapeHtml(text);
  };
  while (i < n) {
    const c = s[i];
    if (c === '#') { push('cmt', s.slice(i)); break; } // comment → end of line
    if (c === '"') {
      let j = i + 1;
      while (j < n && !(s[j] === '"' && s[j - 1] !== '\\')) j++;
      j = Math.min(j + 1, n);
      push('str', s.slice(i, j)); i = j; firstWord = false; continue;
    }
    if (c === '`') {
      let j = i + 1;
      while (j < n && s[j] !== '`') j++;
      j = Math.min(j + 1, n);
      push('id', s.slice(i, j)); i = j; firstWord = false; continue;
    }
    if (c === ' ' || c === '\t') {
      let j = i; while (j < n && (s[j] === ' ' || s[j] === '\t')) j++;
      push(null, s.slice(i, j)); i = j; continue; // whitespace: leading verb still "first"
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i; while (j < n && /[A-Za-z0-9_.]/.test(s[j])) j++;
      const w = s.slice(i, j);
      const lw = w.toLowerCase();
      let cls = null;
      if (firstWord && HL_CMDS.has(lw)) cls = 'cmd';
      else if (HL_KEYWORDS.has(lw)) cls = 'kw';
      else if (HL_VALUES.has(lw)) cls = 'val';
      push(cls, w); i = j; firstWord = false; continue;
    }
    if (/[0-9]/.test(c) || (c === '-' && /[0-9]/.test(s[i + 1] || ''))) {
      let j = c === '-' ? i + 1 : i; while (j < n && /[0-9.]/.test(s[j])) j++;
      push('num', s.slice(i, j)); i = j; firstWord = false; continue;
    }
    if (s.startsWith('->', i) || s.startsWith('..', i)) { push('op', s.slice(i, i + 2)); i += 2; firstWord = false; continue; }
    if ('=:;,{}()[]<>+*/%&|!~'.includes(c)) { push('op', c); i++; firstWord = false; continue; }
    push(null, c); i++; firstWord = false;
  }
  return out;
}

function classifyScriptLine(rawLine, describe) {
  const trimmed = String(rawLine ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) {
    const sm = trimmed.match(/^#\s*(use|append|join)\b\s*(.*)$/i);
    if (sm) {
      const verb = sm[1].toLowerCase();
      const lblM = sm[2].match(/"((?:[^"\\]|\\.)*)"/);
      const label = (lblM ? lblM[1] : sm[2].trim()) || 'data';
      const titleVerb = verb === 'use' ? 'Imported' : verb === 'append' ? 'Appended' : 'Joined';
      return { kind: 'source', title: `${titleVerb} ${label}`.trim(), detail: 'data source' };
    }
    const em = trimmed.match(/^#\s*edit\b\s*(.*)$/i);
    if (em) return { kind: 'source', title: 'Cell edit', detail: em[1].trim() };
    return null; // plain comment
  }
  // A section heading, not a step: it changes which dataset the following lines describe and
  // applies nothing itself, so it must not take a step number (the numbers would then not
  // match the Steps view) and must not offer ▲▼✕ (there is nothing to reorder).
  if (/^dataset\s/i.test(trimmed)) {
    const nm = trimmed.replace(/^dataset\s+/i, '').trim().replace(/^"|"$/g, '');
    return { kind: 'dataset', title: nm || 'dataset', detail: 'dataset' };
  }
  if (/^run\s/i.test(trimmed)) {
    const lbl = (rawLine.match(/#\s*(.+?)\s*$/) || [])[1]; // trailing "# Label" from serialize
    const idm = trimmed.match(/^run\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)/i);
    return { kind: 'analysis', title: lbl || (idm ? `${idm[1]}.${idm[2]}` : 'analysis'), detail: 'analysis' };
  }
  const d = describe ? describe(trimmed) : null;
  if (d) return { kind: 'transform', title: d.title, detail: d.detail };
  return { kind: 'transform', title: trimmed.split(/\s+/)[0] || 'step', detail: '' };
}
/** Character offset of the first character of line `index`. */
export function lineStartOffset(value, index) {
  const lines = String(value ?? '').split('\n');
  const n = Math.max(0, Math.min(index, lines.length - 1));
  return lines.slice(0, n).reduce((acc, l) => acc + l.length + 1, 0);
}

/**
 * Move the line(s) the selection touches up or down by one.
 *
 * Reordering in Syntax view always worked — the replay rebuilds from the text in order, so
 * moving a line moves the step — but the only *gesture* for it was the ▲/▼ buttons on the
 * Steps rows, which meant leaving the editor to reorder and coming back to keep typing.
 *
 * Pure so it can be tested without a DOM: give it the value and the selection, get back the
 * new value and where the selection should sit, or null when the block is already at that end.
 *
 * @param {string} value @param {number} selStart @param {number} selEnd
 * @param {-1|1} dir  -1 = up, 1 = down
 * @returns {{value:string, start:number, end:number}|null}
 */
export function moveScriptLines(value, selStart, selEnd, dir) {
  const text = String(value ?? '');
  const lines = text.split('\n');
  const lineOf = (pos) => text.slice(0, Math.max(0, pos)).split('\n').length - 1;
  const first = lineOf(Math.min(selStart, selEnd));
  const last = lineOf(Math.max(selStart, selEnd));
  const to = dir < 0 ? first - 1 : last + 1;
  if (to < 0 || to >= lines.length) return null;

  // Where the caret sits within its line, so a plain caret keeps its column rather than
  // selecting the whole line it just moved.
  const startOf = (idx, arr) => arr.slice(0, idx).reduce((n, l) => n + l.length + 1, 0);
  const caretCol = selStart === selEnd ? selStart - startOf(first, lines) : null;

  const block = lines.splice(first, last - first + 1);
  const at = dir < 0 ? first - 1 : first + 1;
  lines.splice(at, 0, ...block);

  const offset = startOf(at, lines);
  if (caretCol != null) {
    const pos = offset + Math.min(caretCol, block[0].length);
    return { value: lines.join('\n'), start: pos, end: pos };
  }
  return { value: lines.join('\n'), start: offset, end: offset + block.join('\n').length };
}

/** Download a string as a text file (script export). */
function downloadTextFile(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function elWrap(tag, child) {
  const e = document.createElement(tag);
  e.append(child);
  return e;
}

/** Row-opener cell: the variable name as a real button, so the editor this row
 * opens on click is reachable without a mouse. */
function openerCellFor(meta, onOpen, isWeight = false) {
  const td = document.createElement('td');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'vargrid__open';
  const code = document.createElement('code');
  code.textContent = meta.name;
  btn.append(code);
  // A chip rather than only a row colour: colour alone is not information a screen
  // reader or a colourblind reader receives (WCAG 1.4.1), and this one changes what
  // every analysis does.
  if (isWeight) {
    const chip = document.createElement('span');
    chip.className = 'vargrid__weight';
    chip.textContent = '⚖ weight';
    btn.append(chip);
  }
  btn.setAttribute('aria-label', `Edit variable ${meta.label ? `${meta.label} (${meta.name})` : meta.name}${isWeight ? ' — the frequency weight' : ''}`);
  btn.addEventListener('click', (e) => { e.stopPropagation(); onOpen(); });
  td.append(btn);
  return td;
}

function elCode(tag, text) {
  const e = document.createElement(tag);
  const c = document.createElement('code');
  c.textContent = text;
  e.append(c);
  return e;
}

/** A zero-content row of a given pixel height — the vertical (row) spacer. */
function vspacerRow(heightPx, colspan) {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = colspan;
  td.className = 'spacer';
  td.style.height = `${Math.max(0, heightPx)}px`;
  tr.append(td);
  return tr;
}

/**
 * The separate runs of text in a cell, for measuring.
 *
 * A data cell is one string. A header may be two stacked elements (label over name),
 * and those occupy the same column rather than following each other, so each is its own
 * candidate for "how wide does this need to be". The checkbox contributes nothing.
 */
function cellTexts(cell) {
  const parts = [];
  for (const el2 of cell.querySelectorAll('.colhead__label, .colhead__name')) {
    const t = (el2.textContent ?? '').trim();
    if (t) parts.push(t);
  }
  if (parts.length) return parts;
  const whole = (cell.textContent ?? '').trim();
  return whole ? [whole] : [];
}

/**
 * Pin a cell to a width.
 *
 * All three properties, deliberately: the stylesheet sets `width` AND `max-width` on
 * every grid cell (the old fixed 120), and a table with auto layout treats `width` as a
 * suggestion it may grow past. Setting one of the three leaves the other two to argue
 * with it, and the column drawn is not the column the geometry measured — which shows up
 * as the header and its data drifting apart as you scroll.
 */
function sizeCell(cell, px) {
  const w = `${px}px`;
  cell.style.width = w;
  cell.style.minWidth = w;
  cell.style.maxWidth = w;
}

/** A zero-content cell of a given pixel width — the horizontal (column) spacer
 * that holds the place of the off-screen columns so the scroll extent is right. */
function hspacer(tag, widthPx) {
  const cell = document.createElement(tag);
  cell.className = 'spacer';
  cell.style.width = `${Math.max(0, widthPx)}px`;
  cell.style.minWidth = `${Math.max(0, widthPx)}px`;
  return cell;
}

/** Parse a comma-separated missing-codes string into numbers (or strings). */
/**
 * A span, as the Missing values field writes and reads it: `-99 to -90`.
 *
 * `to` is the word the Variable View cell already uses (`summariseMissing`), so the
 * editor speaks back what the reader was shown rather than inventing a second notation.
 * `thru` and `through` are accepted on input because SPSS spells it `LO THRU 0` and that
 * is what someone converting a syntax file will type; only `to` is ever written out.
 *
 * Deliberately NOT a bare hyphen: `-99 - -90` is ambiguous with the minus signs that
 * every missing code in practice carries.
 */
const SPAN = /^(-?[0-9.]+(?:e[-+]?[0-9]+)?)\s+(?:to|thru|through)\s+(-?[0-9.]+(?:e[-+]?[0-9]+)?)$/i;

/**
 * The Missing values field's text, split into the two things the metadata holds:
 * discrete codes (`missingValues`) and inclusive spans (`missingRanges`).
 *
 * ## Why one field for two keys
 *
 * They are one idea to the user — "what counts as missing" — and were two only because
 * the editor could not see spans at all. A variable imported from SPSS/Stata with
 * `MISSING VALUES income (LO THRU 0)` opened with an EMPTY box beside a Variable View
 * cell reading `-999999 to 0`, and nothing in the dialog could edit or remove it
 * (found 2026-10-07, fixed 2026-10-09).
 *
 * ## Shapes it accepts
 *
 * Commas or newlines between entries, because the field is two lines and a column pasted
 * out of an email is a likely input. A span is `A to B`. Anything else is a discrete
 * code, numeric where it parses as a number and a string otherwise — string variables
 * have string missing codes ("NA", "refused"), and `Number()` would turn those into NaN,
 * which compares equal to nothing and would match no rows at all.
 *
 * ## The normalisations, each for a reason
 *
 * - **`A to A` is a code, not a span.** `splitMissing` on import already does this; a
 *   one-value range is just a longer way to write the value.
 * - **Reversed bounds are swapped.** `designatedMissingSql` emits `BETWEEN lo AND hi` and
 *   skips the range entirely when `hi < lo`, so `0 to -99` would type as accepted and then
 *   silently match nothing. Swapping is what the user meant; dropping it is a trap.
 * - **A span with a non-numeric end is kept as a plain code.** It is almost certainly a
 *   string code that happens to contain the word, and inventing a NaN range would
 *   quietly match nothing.
 *
 * @param {string} text
 * @returns {{missingValues: Array<number|string>, missingRanges: Array<[number, number]>}}
 */
export function splitMissingSpec(text) {
  const missingValues = [];
  const missingRanges = [];
  for (const raw of String(text).split(/[,\r\n]+/)) {
    const tok = raw.trim();
    if (tok === '') continue;
    const m = tok.match(SPAN);
    if (m) {
      let lo = Number(m[1]);
      let hi = Number(m[2]);
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        if (lo > hi) [lo, hi] = [hi, lo];
        if (lo === hi) missingValues.push(lo);
        else missingRanges.push([lo, hi]);
        continue;
      }
    }
    const n = Number(tok);
    missingValues.push(Number.isFinite(n) ? n : tok);
  }
  return { missingValues, missingRanges };
}

/**
 * The inverse: what the field shows when the dialog opens.
 *
 * **Not `summariseMissing`**, which is the Variable View cell's renderer and would be the
 * obvious thing to reuse. It compresses a run of consecutive codes for display — `8, 9,
 * 10` becomes `8 to 10` — and that is right for a cell and wrong here, because the next
 * Save would read it back as a SPAN. A span covers everything between its ends, so three
 * discrete codes would silently become a declaration that 8.5 is missing too. Round-trip
 * fidelity is the whole job of this function; brevity is the other one's.
 */
export function formatMissingSpec(meta) {
  const parts = (meta?.missingValues || []).map((v) => String(v));
  for (const r of meta?.missingRanges || []) {
    const [lo, hi] = Array.isArray(r) ? r : [];
    if (Number.isFinite(lo) && Number.isFinite(hi)) parts.push(`${lo} to ${hi}`);
  }
  return parts.join(', ');
}

/** Parse a "code = label" per-line textarea into a `{code: label}` map. */
function parseLabels(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const i = line.indexOf('=');
    if (i < 0) continue;
    const code = line.slice(0, i).trim();
    const label = line.slice(i + 1).trim();
    if (code !== '') out[code] = label;
  }
  return out;
}

/** Compact "1=Male; 2=Female" summary (truncated) for the Variable View. */
function summariseLabels(valueLabels) {
  if (!valueLabels) return '';
  const entries = Object.entries(valueLabels);
  if (entries.length === 0) return '';
  const parts = entries.slice(0, 6).map(([code, label]) => `${code}=${label}`);
  if (entries.length > 6) parts.push(`… (${entries.length} total)`);
  return parts.join('; ');
}
