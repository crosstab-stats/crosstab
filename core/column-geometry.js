/**
 * @file column-geometry.js
 * Where each column of the data grid starts and how wide it is.
 *
 * ## Why this is its own module
 *
 * The grid is virtualised in BOTH directions, and horizontal virtualisation used to
 * rest on one constant: every column was 120px, so the first visible column was
 * `scrollLeft / 120`, the left spacer was `startCol * 120`, and the table's width was
 * `nCols * 120`. Five expressions, each silently assuming uniform width.
 *
 * Draggable column edges break every one of them, so the arithmetic moves here and
 * becomes a prefix sum: offsets are precomputed per render, the first visible column is
 * a binary search, and the spacers read straight off the offsets. That is a change to
 * the geometry of the grid rather than a bit of CSS, which is why it is worth testing on
 * its own — a mistake here does not look like a mistake, it looks like a column drawn in
 * the wrong place or a row of blanks where the data should be.
 *
 * Pure: no DOM, no store. `data-views.js` builds one per render and asks it questions.
 */

/** The width a column has until someone drags it. */
export const DEFAULT_COL_W = 120;
/** Narrow enough to tuck an unwanted column out of the way, wide enough to grab again. */
export const MIN_COL_W = 40;
/** Past this a column is a page, not a column — and the prefix sums stay sane. */
export const MAX_COL_W = 1200;

/**
 * A width that can actually be drawn. Anything absent, negative, NaN or absurd falls
 * back to the default rather than propagating into every offset after it.
 *
 * @param {any} w
 * @param {number} [fallback]
 * @returns {number}
 */
export function clampWidth(w, fallback = DEFAULT_COL_W) {
  // `null` first, and deliberately: `Number(null)` is 0, which is finite, so a missing
  // width would clamp to MIN_COL_W and silently collapse the column instead of taking
  // the default. (`Number('')` is 0 too, and for the same reason.)
  if (w === null || w === undefined || w === '') return fallback;
  const n = typeof w === 'number' ? w : Number(w);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_COL_W, Math.min(MAX_COL_W, Math.round(n)));
}

/**
 * The geometry of one render's columns.
 *
 * @param {string[]} names - visible columns, in display order
 * @param {Map<string, number>|Object<string, number>} [widths] - name → px, for the ones
 *   that have been resized; everything else takes `defaultWidth`
 * @param {{defaultWidth?: number}} [opts]
 * @returns {{count: number, total: number, offset: (i: number) => number,
 *            width: (i: number) => number, firstAt: (x: number) => number,
 *            lastAt: (x: number, viewW: number) => number}}
 */
export function columnGeometry(names, widths = null, { defaultWidth = DEFAULT_COL_W } = {}) {
  const list = Array.isArray(names) ? names : [];
  const n = list.length;
  const get = widths instanceof Map
    ? (k) => widths.get(k)
    : (k) => (widths && Object.prototype.hasOwnProperty.call(widths, k) ? widths[k] : undefined);

  // offs[i] is the left edge of column i; offs[n] is the full width. One extra entry so
  // `offset(n)` answers "the right edge of the last column" without a special case.
  const offs = new Array(n + 1);
  offs[0] = 0;
  for (let i = 0; i < n; i++) {
    const raw = get(list[i]);
    offs[i + 1] = offs[i] + (raw === undefined ? clampWidth(defaultWidth, DEFAULT_COL_W) : clampWidth(raw, defaultWidth));
  }

  const clampIdx = (i) => Math.max(0, Math.min(n, i | 0));

  return {
    count: n,
    total: offs[n],
    offset: (i) => offs[clampIdx(i)],
    width: (i) => (i < 0 || i >= n ? 0 : offs[i + 1] - offs[i]),

    /**
     * The index of the column containing `x` — the first one to draw.
     *
     * Binary search rather than division, which is the whole reason this file exists.
     * Past the right-hand end it answers the last column, not `n`: a scroll position
     * beyond the content (rubber-banding, a stale scrollLeft after columns were hidden)
     * must still render something.
     */
    firstAt(x) {
      if (n === 0) return 0;
      const target = Math.max(0, Number(x) || 0);
      if (target >= offs[n]) return n - 1;
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (offs[mid] <= target) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    },

    /**
     * One PAST the last column that intersects the viewport — an exclusive end, so
     * `names.slice(firstAt(x), lastAt(x, w))` is exactly what to draw.
     */
    lastAt(x, viewW) {
      if (n === 0) return 0;
      const right = Math.max(0, Number(x) || 0) + Math.max(0, Number(viewW) || 0);
      // The first column whose LEFT edge is at or past the viewport's right edge — so a
      // viewport ending exactly on a boundary does not drag in the column beyond it.
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (offs[mid] >= right) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    },
  };
}
