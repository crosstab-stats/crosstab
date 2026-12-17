/**
 * @file crosstab-syntax.js
 * CrossTab's native command syntax — the textual form of the script (#133/#134).
 *
 * This is the canonical, **lossless, bidirectional** serialization of the operation
 * timeline: the data-store's log (loads/transforms) plus the analysis log. Unlike
 * the R-syntax export (which *translates* CrossTab's stored DuckDB expressions into
 * R — one-way and lossy), this keeps each expression **verbatim**, so `serialize`
 * then `parse` round-trips exactly. That's what lets the Syntax-mode editor treat
 * the text as an editable view of the real pipeline.
 *
 * Pure module — no DOM, no app deps. `serialize` returns a string; `parse` returns
 * `{ transforms, analyses, errors }`.
 *
 * ## The grammar (one statement per line; `#` starts a comment; blank lines ignored)
 *   Data sources (READ-ONLY anchors — data isn't embedded in text, so these are
 *   emitted as comments and ignored on parse; edit them via File ▸ import / History):
 *     # use "Label"        # append "Label"        # join "Label" on key
 *       …optionally ` via <importer>` and ` missing "CODE", "CODE"`
 *     # edit row N: col = value          (a manual cell override)
 *   Editable data transforms:
 *     compute NAME [as TYPE] = EXPR            (EXPR is a DuckDB scalar expression)
 *     recode SRC into NAME [as TYPE]: RULE; RULE; …; else TO
 *         RULE := VALUE -> TO | LO..HI -> TO | missing -> TO
 *         TO   := VALUE | copy | sysmis
 *     keep if EXPR                             (row filter; EXPR is DuckDB boolean)
 *     drop VAR1, VAR2 …                        (remove columns from the view)
 *     keep VAR1, VAR2 …                        (keep only these columns)
 *     rename OLD to NEW                        (rename a column)
 *     label variable NAME "Text"
 *     label values NAME code "Label", code "Label", …
 *     set type NAME = numeric|string|factor
 *     set measure NAME = nominal|ordinal|scale
 *     set missing NAME = v1, v2   (or `none`)
 *     weight by NAME                           (the dataset's frequency weight)
 *     weight off
 *   Analyses:
 *     run pluginId.fn {json-inputs}            # Label
 *
 * NAME/SRC are bare identifiers, or backtick-quoted if they contain spaces/punct.
 * String VALUEs are double-quoted; numbers are bare.
 */

import { stripEllipsis } from './text.js';
import { buildTimeline, TRANSFORM_TYPES } from './timeline.js';
import { seriesExpr, seriesWord, seriesFromWord } from './series-ops.js';

const TYPES = new Set(['numeric', 'string', 'factor']);
const MEASURES = new Set(['nominal', 'ordinal', 'scale']);
/** Op types that count as a "data transform" (what getTransforms returns) — used to
 * position analyses in the timeline by how many transforms preceded them. */
// TRANSFORM_TYPES and the interleaving rule both live in core/timeline.js now. This
// file held two copies of the rule (bodyLines and timeline) and a transform set that
// disagreed with the History panel's and the data store's.

// =============================================================================
// SERIALIZE  (timeline → text)
// =============================================================================

/**
 * @param {object[]} applied - the data-store log (history.applied).
 * @param {import('./analysis-log.js').AnalysisEntry[]} [analyses] - analysis log entries.
 * @returns {string}
 */
export function serialize(applied, analyses = [], order = null) {
  return `${[HEADER, '', ...bodyLines(applied, analyses, order)].join('\n')}\n`;
}

/** The one-line preamble every script carries. */
const HEADER = '# CrossTab syntax — edit and Run to rebuild. Lines starting with # are comments.';

/**
 * One dataset's transforms with its analyses spliced in at their `at` positions — the body
 * of a script, without the header, so {@link serialize} and {@link serializeProject} share it
 * rather than keeping two copies of the interleaving rule.
 *
 * @param {object[]} applied @param {object[]} analyses  ALREADY scoped to this dataset
 * @returns {string[]}
 */
function bodyLines(applied, analyses = [], order = null) {
  const { rows } = buildTimeline({ steps: applied || [], analyses: analyses || [], order });
  const lines = [];
  for (const row of rows) {
    if (row.kind === 'analysis') { lines.push(analysisToLine(row.entry)); continue; }
    if (row.kind !== 'data') continue; // the Start row has no text
    const out = opToLines(row.step);
    if (out) for (const l of out) lines.push(l);
  }
  return lines;
}

/**
 * The whole project as one script, when it holds more than one dataset (#179 step 1).
 *
 * **The bug this exists to fix.** `serialize()` took the ACTIVE dataset's transforms and
 * *every* analysis in the log, and placed each analysis by its `at` count alone. But `at`
 * means "after N transforms of the dataset this ran against", and the entry says which
 * dataset that was (`datasetId`) — so in a two-dataset project the script interleaved
 * dataset B's analyses into dataset A's transform sequence by a number that measured
 * something else, and a Run then re-executed them against A. Nothing errored; the output
 * just quietly described the wrong data.
 *
 * The log was never at fault — one `ProjectLog`, ops targeted `ds:<id>/…`, every analysis
 * carrying its `datasetId`. It was the readers that ignored it.
 *
 * **The fix is a `dataset` statement.** Each dataset gets a section, introduced by
 * `dataset "Name"`, holding its own transforms with its own analyses placed among them.
 * `at` is then read inside the section it belongs to, which is what it always meant.
 *
 * Sections are emitted in COLLECTION order (the order the dataset switcher shows), not
 * active-first: the serialized text must not change when the user clicks a different
 * dataset tab, or the unsaved-draft detection would flap every time they switched.
 *
 * A single-dataset project emits **no** `dataset` statement and is byte-identical to what
 * it produced before — the overwhelmingly common case pays nothing, and every existing
 * script still round-trips.
 *
 * @param {Array<{id: number|string, name: string, applied: object[]}>} datasets
 *   in collection order
 * @param {import('./analysis-log.js').AnalysisEntry[]} [analyses] the whole project's
 * @returns {string}
 */
export function serializeProject(datasets, analyses = []) {
  const sets = Array.isArray(datasets) ? datasets.filter(Boolean) : [];
  if (sets.length <= 1) return serialize(sets[0]?.applied ?? [], analyses, sets[0]?.order ?? null);

  const runs = Array.isArray(analyses) ? analyses : [];
  // An analysis recorded before `datasetId` was tracked cannot be attributed, and guessing
  // would put it under a heading that asserts something untrue. They go in the first
  // section, which is where an un-sectioned script would have run them anyway.
  const known = new Set(sets.map((d) => String(d.id)));
  const orphans = runs.filter((a) => a.datasetId == null || !known.has(String(a.datasetId)));

  const lines = [HEADER, ''];
  sets.forEach((d, i) => {
    const mine = runs.filter((a) => String(a.datasetId) === String(d.id));
    lines.push(`dataset ${str(d.name ?? '')}`);
    lines.push(...bodyLines(d.applied ?? [], i === 0 ? [...orphans, ...mine] : mine, d.order ?? null));
    if (i < sets.length - 1) lines.push('');
  });
  return `${lines.join('\n')}\n`;
}

/**
 * The ordered, interleaved timeline used by the aligned Syntax grid (#134): one row
 * per data op (in log order) with analyses spliced in at their `at` position — the
 * same ordering {@link serialize} produces, but as structured rows so the UI can put
 * each step's text on the same line as its GUI step.
 *
 * @param {object[]} applied - the data-store log (history.applied).
 * @param {import('./analysis-log.js').AnalysisEntry[]} [analyses]
 * @returns {Array<{kind:'transform'|'source'|'analysis', op?:object, entry?:object, text:string, editable:boolean}>}
 */
export function timeline(applied, analyses = [], order = null) {
  const built = buildTimeline({ steps: applied || [], analyses: analyses || [], order });
  const rows = [];
  for (const row of built.rows) {
    if (row.kind === 'analysis') {
      rows.push({ kind: 'analysis', entry: row.entry, text: analysisToLine(row.entry), editable: true });
      continue;
    }
    if (row.kind !== 'data') continue; // Start has no line
    // Every data transform — including a cell edit — is editable as text; only the data
    // sources (load/append/join) are read-only (you cannot re-type the data).
    const editable = TRANSFORM_TYPES.has(row.step.type);
    const out = opToLines(row.step) || [];
    rows.push({ kind: editable ? 'transform' : 'source', op: row.step, text: out.join('\n'), editable });
  }
  return rows;
}

function opToLines(op) {
  switch (op.type) {
    case 'load':
      return [`# use ${str(srcLabel(op))}${srcVia(op)}${srcMissing(op)}`];
    case 'append':
      return [`# append ${str(srcLabel(op))}${srcVia(op)}${srcMissing(op)}`];
    case 'join':
      return [`# join ${str(srcLabel(op))}${op.joinKey ? ` on ${ident(String(op.joinKey))}` : ''}${srcVia(op)}${srcMissing(op)}`];
    case 'setCell':
      return [`set cell row ${op.row != null ? op.row + 1 : 1} ${ident(op.column)} = ${val(op.value)}`];
    case 'computeVar':
      // A series op is written as its RECIPE, not as the window SQL it runs. The SQL is
      // recoverable from the recipe (one function), while the recipe is not recoverable
      // from the SQL — and the recipe is what Stata, SPSS and R can each be told.
      if (op.series) {
        const s = op.series;
        const args = s.kind === 'trend' ? '' : `${ident(s.source)}, ${Math.max(1, Math.round(Number(s.periods) || 1))}`;
        return [
          `series ${ident(op.name)} = ${seriesWord(s)}(${args}) by ${ident(s.orderBy)}`
          + (s.partitionBy ? ` within ${ident(s.partitionBy)}` : ''),
        ];
      }
      return [`compute ${ident(op.name)}${typeSuffix(op.varType)} = ${op.expr}`];
    case 'filterCases':
      return [`keep if ${op.expr}`];
    case 'dropVars':
      return [`drop ${(op.names || []).map(ident).join(', ')}`];
    case 'keepVars':
      return [`keep ${(op.names || []).map(ident).join(', ')}`];
    case 'renameVar':
      return [`rename ${ident(op.from)} to ${ident(op.to)}`];
    case 'recodeVar':
      return recodeToLines(op);
    case 'setVariable':
      return setVarToLines(op);
    case 'setWeight':
      // SPSS spells it `WEIGHT BY x.` / `WEIGHT OFF.`, and a script that cannot say
      // which weight was in force does not reproduce the numbers it claims to.
      return [op.name ? `weight by ${ident(op.name)}` : 'weight off'];
    default:
      return null; // unknown op kind: skip (kept in the live log, not shown)
  }
}

/**
 * What a source line calls its data, and what read it.
 *
 * `origin` — the file it was imported from — leads, because this line exists to tell a
 * reader what to open. It used to fall through to `src.table`, the internal DuckDB name
 * (`src_1`), on the commonest import of all: a single file replacing the dataset writes
 * no `source_file` column, so it set no `label` either, and the syntax said `# use
 * "src_1"` (owner, 2026-11-17). A reader cannot act on that, and neither can the script
 * exporter.
 *
 * The table name stays as the last resort rather than being dropped: for data that never
 * came from a file — a plugin's `data.create`, a derived dataset — it is the only handle
 * that exists, and a wrong name is worse than an internal one.
 */
function srcLabel(op) {
  return op.src?.origin || op.src?.label || op.src?.table || 'data';
}

/**
 * ` via <importer>`, when we know which reader parsed the file.
 *
 * It rides in the line rather than beside it for three reasons. It is the answer to
 * "how was this read?", which a reader of the syntax wants as much as the filename. The
 * script exporter re-parses this text with the real parser and has no second channel,
 * so a fact that is not in the line cannot reach it. And a comment cannot affect Run,
 * so the line stays as safe to extend as it was.
 *
 * The id is written bare — it is an identifier, not prose, and quoting it would suggest
 * it is a filename.
 */
function srcVia(op) {
  const id = op.src?.importer;
  return id ? ` via ${String(id)}` : '';
}

/**
 * ` missing "NA", "PS"` — the values this import read as missing.
 *
 * In the line for the same reason `via` is: the script exporter re-parses this text and
 * has no second channel. And it needs this one. An exported R script opens the file with
 * `read.csv(...)`, which leaves "PS" as text — so without the codes the 3,347 columns
 * CrossTab typed as numeric come back as character and every analysis below runs on
 * different data. A script that reproduces nothing is the thing #176 exists to prevent.
 *
 * Quoted, because these ARE values rather than identifiers: a code can be anything the
 * file put in a numeric column, including one with a space in it.
 *
 * Omitted entirely when empty, so the overwhelmingly common import is unchanged.
 */
function srcMissing(op) {
  const codes = op.src?.missingCodes;
  if (!Array.isArray(codes) || !codes.length) return '';
  return ` missing ${codes.map((c) => str(String(c))).join(', ')}`;
}

function typeSuffix(varType) {
  return varType && varType !== 'numeric' ? ` as ${varType}` : '';
}

function recodeToLine(op) {
  const parts = [];
  for (const r of op.rules || []) {
    if (r.from === 'missing') parts.push(`missing -> ${toStr(r.to)}`);
    else if (r.from === 'range') parts.push(`${num(r.lo)}..${num(r.hi)} -> ${toStr(r.to)}`);
    else parts.push(`${val(r.value)} -> ${toStr(r.to)}`);
  }
  parts.push(`else ${toStr(op.elseRule || { kind: 'copy' })}`);
  return `recode ${ident(op.source)} into ${ident(op.name)}${typeSuffix(op.varType)}: ${parts.join('; ')}`;
}

/** The recode line, plus any metadata the op carries (label / value labels / measure —
 * folded onto the recode op so the dialog's recode is ONE undoable step). The metadata
 * is emitted as its own lines so export stays lossless; they parse back as setVariable
 * ops, which produce identical data. */
function recodeToLines(op) {
  const lines = [recodeToLine(op)];
  const name = ident(op.name);
  if (op.measure && MEASURES.has(op.measure)) lines.push(`set measure ${name} = ${op.measure}`);
  if (op.valueLabels && Object.keys(op.valueLabels).length) {
    const pairs = Object.entries(op.valueLabels).map(([code, lbl]) => `${val(code)} ${str(lbl)}`);
    lines.push(`label values ${name} ${pairs.join(', ')}`);
  }
  if (op.label) lines.push(`label variable ${name} ${str(op.label)}`);
  return lines;
}

function toStr(to) {
  if (!to || to.kind === 'copy') return 'copy';
  if (to.kind === 'sysmis') return 'sysmis';
  return val(to.value);
}

function setVarToLines(op) {
  const name = ident(op.name);
  const p = op.patch || {};
  const out = [];
  if ('type' in p && TYPES.has(p.type)) out.push(`set type ${name} = ${p.type}`);
  if ('measurementLevel' in p && MEASURES.has(p.measurementLevel)) out.push(`set measure ${name} = ${p.measurementLevel}`);
  if ('missingValues' in p) {
    const mv = p.missingValues;
    out.push(`set missing ${name} = ${mv && mv.length ? mv.map(val).join(', ') : 'none'}`);
  }
  if ('valueLabels' in p && p.valueLabels) {
    const pairs = Object.entries(p.valueLabels).map(([code, lbl]) => `${val(code)} ${str(lbl)}`);
    if (pairs.length) out.push(`label values ${name} ${pairs.join(', ')}`);
  }
  if ('label' in p) out.push(`label variable ${name} ${str(p.label ?? '')}`);
  return out.length ? out : [`# (no-op metadata edit on ${op.name})`];
}

function analysisToLine(a) {
  // Host actions (e.g. "Run R script", #137) aren't native CrossTab commands — they
  // run R, not the declarative grammar — so they can't round-trip as `run id.fn`.
  // Emit a comment so the script stays valid and notes the step; the R step itself
  // lives in History/Output and is preserved across a Run (see replayScript).
  if (a.host) return `# ${stripEllipsis(a.label || 'R script')} — R script (Transform ▸ Run R script; not editable here)`;
  const json = JSON.stringify(a.inputs ?? {});
  const label = a.label ? `   # ${stripEllipsis(a.label)}` : '';
  return `run ${a.pluginId}.${a.run} ${json}${label}`;
}

// --- value/identifier formatting ---

/**
 * Escape the body of a quoted token.
 *
 * The quote character and the backslash have to be escaped to survive the quoting. The
 * LINE BREAKS have to be escaped to survive the FILE: this is a line-based language, so
 * a raw newline inside a name turns one statement into two and the script stops parsing.
 * That is reachable rather than theoretical — RFC 4180 permits a newline inside a quoted
 * CSV header field, and imported names never pass through `varNameError`.
 *
 * U+2028/U+2029 go too: they are not line breaks to `split('\n')`, but `\s` in the
 * tokeniser's regexes matches them, so a name containing one failed to parse in a way
 * nothing on screen could explain.
 *
 * Paired with {@link unescapeAt} — the two must agree, so they live next to each other.
 */
function escapeBody(s, quote) {
  let out = '';
  for (const ch of String(s ?? '')) {
    if (ch === '\\' || ch === quote) out += '\\' + ch;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch < ' ' || ch === '\u2028' || ch === '\u2029') {
      out += '\\u' + ch.codePointAt(0).toString(16).padStart(4, '0');
    } else out += ch;
  }
  return out;
}

/**
 * Decode one escape. `s[i]` is the character AFTER the backslash.
 * @returns {[string, number]} the decoded character and how many chars it consumed.
 */
function unescapeAt(s, i) {
  const c = s[i];
  if (c === 'n') return ['\n', 1];
  if (c === 'r') return ['\r', 1];
  if (c === 't') return ['\t', 1];
  if (c === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) {
    return [String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)), 5];
  }
  return [c, 1]; // \" and \\ and anything else: the character itself
}

/** A bare identifier, or backtick-quoted if it has spaces/punctuation. */
function ident(name) {
  const s = String(name ?? '');
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(s) ? s : '`' + escapeBody(s, '`') + '`';
}

/** A double-quoted string literal. */
function str(s) {
  return '"' + escapeBody(s, '"') + '"';
}

/** A recode/cell VALUE: bare if a finite number, else a quoted string. null → sysmis-ish blank. */
function val(v) {
  if (v == null) return '""';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v !== '' && Number.isFinite(Number(v))) return v; // numeric-looking code, keep bare
  return str(v);
}

function num(n) {
  return Number.isFinite(Number(n)) ? String(Number(n)) : '0';
}


// =============================================================================
// PARSE  (text → ops)
// =============================================================================

/**
 * @param {string} text
 * @returns {{transforms: object[], analyses: {pluginId:string,run:string,inputs:object}[], errors: {line:number,message:string}[]}}
 */
export function parse(text) {
  const transforms = [];
  const analyses = [];
  const steps = []; // ordered, interleaved: { kind:'transform', op } | { kind:'analysis', ref }
  const errors = [];
  const raw = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const line = stripComment(raw[i]).trim();
    if (!line) continue;
    try {
      const op = parseLine(line);
      if (!op) continue;
      if (op.__dataset != null) {
        steps.push({ kind: 'dataset', name: op.__dataset, line: i + 1 });
      } else if (op.__analysis) {
        analyses.push(op.__analysis);
        steps.push({ kind: 'analysis', ref: op.__analysis });
      } else {
        transforms.push(op);
        steps.push({ kind: 'transform', op });
      }
    } catch (err) {
      errors.push({ line: i + 1, message: err.message });
    }
  }
  return { transforms, analyses, steps, errors };
}

/** Strip a trailing ` # comment` (a `#` not inside quotes/backticks). Keeps `#`
 * that appears within a quoted string or a `run … {json}` payload intact. */
function stripComment(s) {
  let inS = false; // "
  let inB = false; // `
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' && !inB) inS = !inS;
    else if (c === '`' && !inS) inB = !inB;
    else if (c === '#' && !inS && !inB) return s.slice(0, i);
  }
  return s;
}

function parseLine(line) {
  // dataset "Name"  — which dataset the lines that follow belong to (#179). Absent in a
  // single-dataset script, which is why it is optional rather than required: every script
  // written before this statement existed still means exactly what it meant.
  // `\b` so the rule owns the word without swallowing `dataset_id`; a bare `dataset` then
  // reports the missing name instead of falling through to be misread as something else.
  let dm = line.match(/^dataset\b\s*(.*)$/i);
  if (dm) {
    const arg = dm[1].trim();
    if (!arg) throw new Error('dataset: expected a dataset name');
    const name = arg.startsWith('"') ? readStr(arg) : readIdent(arg);
    if (!name) throw new Error('dataset: expected a dataset name');
    return { __dataset: name };
  }

  // run pluginId.fn {json}
  let m = line.match(/^run\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)\s*(\{.*\})?\s*$/);
  if (m) {
    let inputs = {};
    if (m[3]) {
      try { inputs = JSON.parse(m[3]); } catch { throw new Error(`invalid analysis inputs (not JSON): ${m[3]}`); }
    }
    return { __analysis: { pluginId: m[1], run: m[2], inputs } };
  }

  // series NAME = KIND(SOURCE, PERIODS) by ORDER [within GROUP]
  // Reconstitutes a computeVar whose expression is DERIVED from the recipe, so the
  // round trip cannot drift: there is one function that turns a recipe into SQL and
  // both the dialog and this parser call it.
  if (/^series\b/i.test(line)) {
    m = line.match(
      /^series\s+(.+?)\s*=\s*(lag|lead|change|growth|trend)\s*\(([^)]*)\)\s+by\s+(.+?)(?:\s+within\s+(.+?))?$/i,
    );
    if (!m) {
      throw new Error('series: expected `series NAME = lag(VAR, N) by TIME [within UNIT]`');
    }
    const shape = seriesFromWord(m[2]);
    const args = m[3].split(',').map((a) => a.trim()).filter(Boolean);
    if (shape.kind !== 'trend' && args.length < 1) {
      throw new Error(`series: ${m[2]}() needs a variable, e.g. ${m[2]}(gdp, 1)`);
    }
    const series = {
      ...shape,
      source: shape.kind === 'trend' ? null : readIdent(args[0]),
      orderBy: readIdent(m[4].trim()),
      partitionBy: m[5] ? readIdent(m[5].trim()) : null,
      periods: shape.kind === 'trend' ? 1 : Math.max(1, Math.round(Number(args[1] ?? 1)) || 1),
    };
    return {
      type: 'computeVar',
      name: readIdent(m[1].trim()),
      varType: 'numeric',
      expr: seriesExpr(series),
      series,
    };
  }

  // compute NAME [as TYPE] = EXPR
  m = line.match(/^compute\s+(.+?)(?:\s+as\s+(numeric|string|factor))?\s*=\s*(.+)$/i);
  if (/^compute\b/i.test(line)) {
    if (!m) throw new Error('compute: expected `compute NAME [as TYPE] = EXPR`');
    return { type: 'computeVar', name: readIdent(m[1].trim()), varType: m[2] || 'numeric', expr: m[3].trim() };
  }

  // keep if EXPR
  if (/^keep\s+if\b/i.test(line)) {
    const expr = line.replace(/^keep\s+if\b/i, '').trim();
    if (!expr) throw new Error('keep if: expected a condition');
    return { type: 'filterCases', expr, label: expr };
  }

  // keep VAR1, VAR2 …  (column keep — distinct from `keep if`)
  if (/^keep\b/i.test(line)) {
    const names = parseIdentList(line.replace(/^keep\b/i, ''));
    if (!names.length) throw new Error('keep: expected `keep if EXPR` or `keep VAR1, VAR2 …`');
    return { type: 'keepVars', names };
  }

  // drop VAR1, VAR2 …  (column drop). `drop if` isn't a thing here — use keep if NOT(…).
  if (/^drop\s+if\b/i.test(line)) throw new Error('drop if isn’t supported — use `keep if NOT (…)` for a row filter');
  if (/^drop\b/i.test(line)) {
    const names = parseIdentList(line.replace(/^drop\b/i, ''));
    if (!names.length) throw new Error('drop: expected `drop VAR1, VAR2 …`');
    return { type: 'dropVars', names };
  }

  // rename OLD to NEW
  if (/^rename\b/i.test(line)) {
    const m = line.match(/^rename\s+(.+?)\s+to\s+(.+)$/i);
    if (!m) throw new Error('rename: expected `rename OLD to NEW`');
    return { type: 'renameVar', from: readIdent(m[1].trim()), to: readIdent(m[2].trim()) };
  }

  // recode SRC into NAME [as TYPE]: RULES
  if (/^recode\b/i.test(line)) return parseRecode(line);

  // label variable NAME "Text"
  m = line.match(/^label\s+variable\s+(.+?)\s+("(?:[^"\\]|\\.)*")\s*$/i);
  if (m) return setVar(readIdent(m[1].trim()), { label: readStr(m[2]) });

  // label values NAME code "Label", …
  if (/^label\s+values\b/i.test(line)) return parseLabelValues(line);

  // set cell row N COL = VALUE
  if (/^set\s+cell\b/i.test(line)) return parseSetCell(line);

  // set type|measure|missing NAME = …
  if (/^set\s+(type|measure|missing)\b/i.test(line)) return parseSet(line);
  if (/^weight\b/i.test(line)) return parseWeight(line);

  throw new Error(`unrecognised command: ${line.split(/\s+/)[0]}`);
}

function parseRecode(line) {
  const m = line.match(/^recode\s+(.+?)\s+into\s+(.+?)(?:\s+as\s+(numeric|string|factor))?\s*:\s*(.+)$/i);
  if (!m) throw new Error('recode: expected `recode SRC into NAME[ as TYPE]: rules`');
  const source = readIdent(m[1].trim());
  const name = readIdent(m[2].trim());
  const varType = m[3] || 'numeric';
  const segs = splitTop(m[4], ';').map((s) => s.trim()).filter(Boolean);
  const rules = [];
  let elseRule = { kind: 'copy' };
  for (const seg of segs) {
    const em = seg.match(/^else\s+(.+)$/i);
    if (em) { elseRule = readTo(em[1].trim()); continue; }
    const am = seg.match(/^(.+?)->(.+)$/);
    if (!am) throw new Error(`recode rule: expected \`X -> Y\` in "${seg}"`);
    const lhs = am[1].trim();
    const to = readTo(am[2].trim());
    if (/^missing$/i.test(lhs)) rules.push({ from: 'missing', to });
    else if (/\.\./.test(lhs)) {
      const [lo, hi] = lhs.split('..');
      rules.push({ from: 'range', lo: Number(lo), hi: Number(hi), to });
    } else rules.push({ from: 'value', value: readVal(lhs), to });
  }
  return { type: 'recodeVar', name, source, varType, rules, elseRule };
}

function readTo(s) {
  if (/^copy$/i.test(s)) return { kind: 'copy' };
  if (/^sysmis$/i.test(s)) return { kind: 'sysmis' };
  return { kind: 'value', value: readVal(s) };
}

function parseLabelValues(line) {
  const rest = line.replace(/^label\s+values\s+/i, '');
  // first token is the NAME (bare or backticked), the remainder is `code "lbl", …`
  const { value: name, rest: after } = takeIdent(rest);
  const labels = {};
  for (const pair of splitTop(after, ',')) {
    const t = pair.trim();
    if (!t) continue;
    const pm = t.match(/^(.+?)\s+("(?:[^"\\]|\\.)*")$/);
    if (!pm) throw new Error(`label values: expected \`code "label"\` in "${t}"`);
    labels[String(readVal(pm[1].trim()))] = readStr(pm[2]);
  }
  return setVar(name, { valueLabels: labels });
}

function parseSetCell(line) {
  const m = line.match(/^set\s+cell\s+row\s+(\d+)\s+([\s\S]+)$/i);
  if (!m) throw new Error('set cell: expected `set cell row N COLUMN = VALUE`');
  const row = parseInt(m[1], 10) - 1; // shown 1-based; stored 0-based
  const { value: column, rest } = takeIdent(m[2]);
  const em = rest.match(/^\s*=\s*([\s\S]+)$/);
  if (!em) throw new Error('set cell: expected `= VALUE` after the column');
  // rid is resolved at apply time (reuse the existing edit's id, or look it up by
  // row) — the text only carries the display row.
  return { type: 'setCell', row: row < 0 ? 0 : row, column, value: readVal(em[1].trim()) };
}

function parseSet(line) {
  const m = line.match(/^set\s+(type|measure|missing)\s+(.+?)\s*=\s*(.+)$/i);
  if (!m) throw new Error('set: expected `set type|measure|missing NAME = value`');
  const kind = m[1].toLowerCase();
  const name = readIdent(m[2].trim());
  const rhs = m[3].trim();
  if (kind === 'type') {
    if (!TYPES.has(rhs)) throw new Error(`set type: expected numeric|string|factor, got "${rhs}"`);
    return setVar(name, { type: rhs });
  }
  if (kind === 'measure') {
    if (!MEASURES.has(rhs)) throw new Error(`set measure: expected nominal|ordinal|scale, got "${rhs}"`);
    return setVar(name, { measurementLevel: rhs });
  }
  // missing
  const mv = /^none$/i.test(rhs) ? [] : splitTop(rhs, ',').map((s) => readVal(s.trim()));
  return setVar(name, { missingValues: mv });
}

function setVar(name, patch) {
  return { type: 'setVariable', name, patch };
}

/** `weight by NAME` / `weight off` — SPSS's WEIGHT BY, in this dialect. */
function parseWeight(line) {
  if (/^weight\s+off\s*$/i.test(line)) return { type: 'setWeight', name: null };
  const m = line.match(/^weight\s+by\s+(.+)$/i);
  if (!m) throw new Error('weight: expected `weight by NAME` or `weight off`');
  return { type: 'setWeight', name: readIdent(m[1].trim()) };
}

// --- parsing helpers ---

/** Read a single identifier that should be the WHOLE token (bare or `backticked`). */
function readIdent(s) {
  const { value, rest } = takeIdent(s);
  if (rest.trim()) throw new Error(`unexpected text after name: "${rest.trim()}"`);
  return value;
}

/** Take a leading identifier (bare or backtick-quoted) off `s`; return {value, rest}. */
function takeIdent(s) {
  s = s.trim();
  if (s[0] === '`') {
    let out = '';
    let i = 1;
    for (; i < s.length; i++) {
      if (s[i] === '\\' && i + 1 < s.length) {
        const [ch, used] = unescapeAt(s, i + 1);
        out += ch;
        i += used;
        continue;
      }
      if (s[i] === '`') { i++; break; }
      out += s[i];
    }
    return { value: out, rest: s.slice(i) };
  }
  const m = s.match(/^([A-Za-z_][A-Za-z0-9_.]*)/);
  if (!m) throw new Error(`expected a variable name at "${s}"`);
  return { value: m[1], rest: s.slice(m[1].length) };
}

/** Parse a list of identifiers separated by commas and/or whitespace (for
 * `drop`/`keep` varlists — accepts both `a, b` and Stata-style `a b`). */
function parseIdentList(s) {
  const names = [];
  let rest = String(s ?? '').trim();
  while (rest) {
    const taken = takeIdent(rest);
    names.push(taken.value);
    rest = taken.rest.replace(/^[\s,]+/, '');
  }
  return names;
}

/** Read a VALUE token: a double-quoted string, or a bare number/word. Returns a
 * number when it looks numeric, else the string. */
function readVal(s) {
  s = s.trim();
  if (s[0] === '"') return readStr(s);
  if (s !== '' && Number.isFinite(Number(s))) return Number(s);
  return s;
}

/** Decode a double-quoted string literal. */
function readStr(s) {
  s = s.trim();
  if (s[0] !== '"') return s;
  let out = '';
  for (let i = 1; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      const [ch, used] = unescapeAt(s, i + 1);
      out += ch;
      i += used;
      continue;
    }
    if (s[i] === '"') break;
    out += s[i];
  }
  return out;
}

/** Split `s` on `sep`, but not inside quotes/backticks/parens (so an expression
 * with commas or a quoted label with `;` stays intact). */
function splitTop(s, sep) {
  const out = [];
  let depth = 0;
  let inS = false;
  let inB = false;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    // An escaped character is never a delimiter. Without this, `\"` flipped the
    // in-string flag: with an EVEN number of escaped quotes the flips paired up and it
    // worked by accident, and with an odd one — a label like `under 5"` — the next comma
    // split the list mid-label and the value-label map came back with the code and the
    // label fused into a single key. No error, just wrong data.
    if (c === '\\' && (inS || inB) && i + 1 < s.length) { cur += c + s[i + 1]; i++; continue; }
    if (c === '"' && !inB) { inS = !inS; cur += c; continue; }
    if (c === '`' && !inS) { inB = !inB; cur += c; continue; }
    if (!inS && !inB) {
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    }
    cur += c;
  }
  out.push(cur);
  return out;
}
