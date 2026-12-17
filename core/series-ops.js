/**
 * @file core/series-ops.js
 * The lag / lead / difference / trend recipe, and the one place that turns it into SQL.
 *
 * Three modules need this and none of them should own it:
 *  - `compute-recode.js` builds a recipe from the dialog and runs its SQL,
 *  - `crosstab-syntax.js` writes a recipe out as script text and reads one back,
 *  - `script-export.js` writes a recipe as Stata / SPSS / R.
 *
 * The recipe, not the SQL, is the thing that travels. Window SQL cannot be translated
 * into any of the three target languages — `OVER` is not a function, and a lag is a
 * time-series operator in Stata, a file-order scalar in SPSS and an explicit vector shift
 * in R — so an export that saw only the expression would have to give up. Keeping the
 * recipe means each dialect can answer in its own words.
 *
 * `partitionBy` is the field that matters most. Without it a lag reaches across a unit
 * boundary and reports one unit's last value as the next unit's first: wrong numbers, no
 * error, nothing on screen to suggest it.
 */

/** The kinds a series op can be, as they appear in CrossTab script text. */
export const SERIES_KINDS = ['lag', 'lead', 'change', 'growth', 'trend'];

/**
 * Collapse the dialog's two fields (`kind` + `direction`/`mode`) into the single word the
 * script text uses, so the grammar has one token per behaviour rather than a kind plus
 * modifiers nobody reading the script would expect.
 */
export function seriesWord(s) {
  if (s.kind === 'trend') return 'trend';
  if (s.kind === 'lag') return s.direction === 'lead' ? 'lead' : 'lag';
  return s.mode === 'pct' ? 'growth' : 'change';
}

/** The inverse of {@link seriesWord}: a script word back to the dialog's fields. */
export function seriesFromWord(word) {
  switch (String(word).toLowerCase()) {
    case 'lead': return { kind: 'lag', direction: 'lead', mode: 'abs' };
    case 'lag': return { kind: 'lag', direction: 'lag', mode: 'abs' };
    case 'growth': return { kind: 'diff', direction: 'lag', mode: 'pct' };
    case 'change': return { kind: 'diff', direction: 'lag', mode: 'abs' };
    case 'trend': return { kind: 'trend', direction: 'lag', mode: 'abs' };
    default: return null;
  }
}

/** Reference a variable in a DuckDB expression: double-quote it (handles spaces). */
function ident(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/**
 * The DuckDB window expression a series recipe runs as.
 *
 * @param {{kind: string, source?: string|null, orderBy: string, partitionBy?: string|null,
 *          direction?: string, mode?: string, periods?: number}} s
 * @returns {string}
 */
export function seriesExpr(s) {
  const over = `OVER (${s.partitionBy ? `PARTITION BY ${ident(s.partitionBy)} ` : ''}ORDER BY ${ident(s.orderBy)})`;
  if (s.kind === 'trend') return `row_number() ${over}`;
  const x = ident(s.source);
  const k = Math.max(1, Math.round(Number(s.periods) || 1));
  if (s.kind === 'lag') return `${s.direction === 'lead' ? 'lead' : 'lag'}(${x}, ${k}) ${over}`;
  const prev = `lag(${x}, ${k}) ${over}`;
  return s.mode === 'pct' ? `(${x} - ${prev}) / ${prev}` : `${x} - ${prev}`;
}

/** What the output note says a series transform did, in words. */
export function seriesSummary(s, name) {
  const within = s.partitionBy ? ` within each **${s.partitionBy}**` : '';
  const by = `, ordered by **${s.orderBy}**${within}`;
  if (s.kind === 'trend') return `Created **${name}** — a time trend${by}.`;
  const k = Math.max(1, Math.round(Number(s.periods) || 1));
  const per = k === 1 ? 'one period' : `${k} periods`;
  if (s.kind === 'lag') {
    return `Created **${name}** — **${s.source}** from ${s.direction === 'lead' ? 'ahead' : 'back'} ${per}${by}.`;
  }
  return `Created **${name}** — the ${s.mode === 'pct' ? 'growth rate' : 'change'} in **${s.source}** over ${per}${by}.`;
}
