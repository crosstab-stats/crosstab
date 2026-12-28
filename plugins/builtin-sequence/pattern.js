// =============================================================================
// The pattern language (#237)
// =============================================================================
/**
 * over timed event sequences, and the matcher for it.
 *
 * ## What it is for, and why it is not a sports feature
 *
 * It arrived from a soccer coach describing his weekly method, but the shape is
 * domain-free. The same question is asked wherever behaviour is coded in order against
 * a clock: an approach then a display then a retreat within 30 s (ethology); triage,
 * imaging, admission within four hours (clinical pathways); a question, two turns, a
 * repair (interaction analysis); off-task, redirect, back on task inside a minute
 * (classroom observation); search, search, abandon (support logs).
 *
 * ## The language
 *
 *   `pass[team=opp]{2,5} > duel@[player in A,B,C] >> (shot|corner) within 8s`
 *
 *  - **terms** are event values: `pass`, `(shot|corner)` for alternation, `*` for any
 *  - **`{m,n}`** repeats a term — `{2,5}`, `{2,}`, `{3}`
 *  - **`[col=val]`**, `[col!=val]`, `[col in a,b,c]` test other columns on that event
 *  - **`>`** means the very next event; **`>>`** means anywhere later in the same chain
 *  - **`within Ns`** / **`after Ns`** constrain the gap across the link they follow
 *  - **`@`** marks the ANCHOR term — see below, it is what makes the count meaningful
 *
 * `>` vs `>>` is borrowed from CSS child vs descendant on purpose: it is the one
 * convention most people have already met for "immediately" against "somewhere under".
 *
 * ## The anchor, which is the part that stops the result being misleading
 *
 * "Twelve occurrences" answers nothing. The coach's real question was whether his back
 * line *loses* its duels — a share, not a count, and a share needs a denominator the
 * matcher cannot guess. Marking a term with `@` says *this is the opportunity*: every
 * event matching that term alone is a trial, and the full pattern matching is a
 * success. "Of the 94 duels we entered, 31 were followed by a shot within 8 s" is an
 * answer; "31 occurrences" is a number waiting to be misread.
 *
 * ## Matching rules, stated because every one of them is a decision
 *
 *  - Matching never crosses a chain. A pattern spanning the end of one match and the
 *    start of the next is the same error `pairsFrom` exists to prevent.
 *  - Repetition is greedy **with backtracking**: `pass{2,5}` against seven passes
 *    followed by a duel tries five, then four, then three, then two. Greedy without
 *    backtracking would take five, find a sixth pass where it wanted a duel, and
 *    report no match — silently, which is the worst way to be wrong.
 *  - Matches are leftmost and non-overlapping: scanning resumes after a match ends, so
 *    one long run cannot inflate the count.
 *  - Values compare case-insensitively after trimming. Hand-coded event logs are messy
 *    and "Pass" / "pass " are not different behaviours.
 *  - Time constraints need a time column. Without one, `within`/`after` is an error
 *    rather than silently ignored — a pattern that quietly drops its 8-second limit
 *    answers a different question from the one asked.
 */

/** Tokens: a term, an operator, or a constraint. Kept separate from parsing so a
 *  syntax error can point at the offending token rather than the whole string. */
function tokenise(src) {
  const out = [];
  let i = 0;
  const s = String(src || '');
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (s.startsWith('>>', i)) { out.push({ t: 'op', v: '>>' }); i += 2; continue; }
    if (c === '>') { out.push({ t: 'op', v: '>' }); i += 1; continue; }
    const kw = /^(within|after)\s+([0-9]*\.?[0-9]+)\s*(s|sec|secs|seconds|m|min|mins|minutes)?\b/i.exec(s.slice(i));
    if (kw) {
      const mult = /^m/i.test(kw[3] || 's') ? 60 : 1;
      out.push({ t: 'time', kind: kw[1].toLowerCase(), secs: Number(kw[2]) * mult });
      i += kw[0].length;
      continue;
    }
    // A term runs to the next operator or time keyword, brackets included.
    let j = i; let depth = 0; let buf = '';
    while (j < s.length) {
      const d = s[j];
      if (d === '[' || d === '(') depth += 1;
      if (d === ']' || d === ')') depth -= 1;
      if (depth === 0 && (s.startsWith('>', j) || /^(within|after)\s/i.test(s.slice(j)))) break;
      buf += d;
      j += 1;
    }
    const text = buf.trim();
    if (!text) throw new Error(`Empty term near position ${i}.`);
    out.push({ t: 'term', v: text });
    i = j;
  }
  return out;
}

/** `[col=val]`, `[col!=val]`, `[col in a,b,c]` → predicate descriptors. */
function parsePredicates(text) {
  const preds = [];
  const rest = text.replace(/\[([^\]]*)\]/g, (_, body) => {
    const inList = /^\s*([^\s!=]+)\s+in\s+(.+)$/i.exec(body);
    if (inList) {
      preds.push({ col: inList[1].trim(), op: 'in', values: inList[2].split(',').map((x) => x.trim()).filter(Boolean) });
      return '';
    }
    const cmp = /^\s*([^\s!=]+)\s*(!=|=)\s*(.*)$/.exec(body);
    if (!cmp) throw new Error(`Cannot read the test [${body}]. Use [col=value], [col!=value] or [col in a,b,c].`);
    preds.push({ col: cmp[1].trim(), op: cmp[2], values: [cmp[3].trim()] });
    return '';
  });
  return { preds, rest: rest.trim() };
}

/**
 * Parse a pattern into terms.
 *
 * @param {string} src
 * @returns {{terms: Array<object>, anchor: number, columns: string[]}}
 *   `anchor` is the index of the `@` term, or -1.
 */
export function parsePattern(src) {
  const toks = tokenise(src);
  if (!toks.length) throw new Error('The pattern is empty.');

  const terms = [];
  let pendingOp = null;

  for (const tok of toks) {
    if (tok.t === 'op') {
      if (pendingOp) throw new Error(`Two operators in a row ("${pendingOp} ${tok.v}").`);
      if (!terms.length) throw new Error(`The pattern starts with "${tok.v}".`);
      pendingOp = tok.v;
      continue;
    }
    if (tok.t === 'time') {
      // The constraint TRAILS its term — `A >> B within 8s` limits the A→B gap, and B
      // has already been pushed by the time we read it. So it attaches backwards, to
      // the last term's incoming link. Attaching it forwards (to the next term) is the
      // obvious misreading and silently drops the limit on the final term, which is
      // exactly where these patterns put it.
      if (!terms.length) throw new Error(`"${tok.kind}" has no link to apply to.`);
      const last = terms[terms.length - 1];
      if (!last.op) throw new Error(`"${tok.kind}" needs a ">" before it to constrain.`);
      if (last.time) throw new Error(`Two time limits on one link, at "${last.src}".`);
      last.time = { kind: tok.kind, secs: tok.secs };
      continue;
    }
    // No "two terms with no operator" guard: the tokeniser cannot produce that state,
    // because a term runs until the next `>` or time keyword. Multi-word event values
    // are therefore ONE term, which is what real coding schemes need — "shot on goal",
    // "defensive duel", "off task". A guard for an impossible state would only have
    // read as a reason to doubt that.

    let text = tok.v;
    const anchored = /@/.test(text);
    text = text.replace(/@/g, '');

    const rep = /\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}\s*$/.exec(text);
    let min = 1; let max = 1;
    if (rep) {
      min = Number(rep[1]);
      max = rep[2] === undefined ? min : (rep[2] === '' ? Infinity : Number(rep[2]));
      if (max < min) throw new Error(`"{${rep[1]},${rep[2]}}" has a maximum below its minimum.`);
      text = text.slice(0, rep.index).trim();
    }

    const { preds, rest } = parsePredicates(text);
    const body = rest.replace(/^\(|\)$/g, '').trim();
    const values = body === '*' || body === ''
      ? null // any event
      : body.split('|').map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (values && !values.length) throw new Error(`Term "${tok.v}" names no event.`);

    terms.push({
      values, preds, min, max, anchor: anchored,
      op: terms.length ? pendingOp : null,
      time: null, // filled in by a trailing `within`/`after`, see above
      src: tok.v,
    });
    pendingOp = null;
  }
  if (pendingOp) throw new Error(`The pattern ends with "${pendingOp}".`);

  const anchors = terms.map((t, i) => (t.anchor ? i : -1)).filter((i) => i >= 0);
  if (anchors.length > 1) throw new Error('Only one term may carry "@".');
  const columns = [...new Set(terms.flatMap((t) => t.preds.map((p) => p.col)))];
  return { terms, anchor: anchors.length ? anchors[0] : -1, columns };
}

/** Does one event satisfy a term's value list and predicates? */
function termMatches(term, i, ev) {
  if (term.values) {
    const v = String(ev.event[i] ?? '').trim().toLowerCase();
    if (!term.values.includes(v)) return false;
  }
  for (const p of term.preds) {
    const col = ev.attrs[p.col];
    if (!col) return false; // a test on a column that was not supplied never matches
    const v = String(col[i] ?? '').trim().toLowerCase();
    const want = p.values.map((x) => x.toLowerCase());
    if (p.op === 'in' && !want.includes(v)) return false;
    if (p.op === '=' && v !== want[0]) return false;
    if (p.op === '!=' && v === want[0]) return false;
  }
  return true;
}

/** Is the gap from `fromIdx` to `toIdx` allowed by this term's time constraint? */
function timeOk(term, ev, fromIdx, toIdx) {
  if (!term.time) return true;
  if (!ev.time) return false; // guarded earlier; belt and braces
  const gap = Number(ev.time[toIdx]) - Number(ev.time[fromIdx]);
  if (!Number.isFinite(gap)) return false;
  return term.time.kind === 'within' ? gap <= term.time.secs : gap >= term.time.secs;
}

/**
 * Match `terms` against one chain's rows (already ordered), starting at `start`.
 *
 * Recursive with backtracking over repetition counts. Returns the index AFTER the last
 * matched event, or -1.
 */
function matchFrom(terms, ti, rows, pos, ev, prevEnd) {
  if (ti >= terms.length) return pos;
  const term = terms[ti];

  // Where this term may begin.
  const starts = [];
  if (ti === 0) {
    starts.push(pos);
  } else if (term.op === '>') {
    starts.push(pos);
  } else {
    for (let k = pos; k < rows.length; k += 1) starts.push(k);
  }

  for (const s of starts) {
    if (s >= rows.length) break;
    if (ti > 0 && !timeOk(term, ev, rows[prevEnd], rows[s])) {
      // For `>>` a later start may still satisfy `after`, but never `within`.
      if (term.time?.kind === 'within') break;
      continue;
    }
    // Greedy: take as many repetitions as possible, then give them back one at a time.
    let run = 0;
    while (run < term.max && s + run < rows.length && termMatches(term, rows[s + run], ev)) run += 1;
    for (let take = run; take >= term.min; take -= 1) {
      if (take === 0) continue;
      const end = s + take - 1;
      const got = matchFrom(terms, ti + 1, rows, end + 1, ev, end);
      if (got >= 0) return got;
    }
  }
  return -1;
}

/**
 * Find every non-overlapping occurrence of a pattern.
 *
 * @param {object} pattern from {@link parsePattern}
 * @param {object} data `{event, chain, time, attrs, ignore}` — `ignore` lists event
 * values to drop before matching (bookkeeping rows a pattern never means).
 * @returns {{matches: Array<object>, perChain: Map, anchors: number, chains: number}}
 */
export function matchPattern(pattern, data) {
  const { terms, anchor } = pattern;
  const n = data.event.length;
  const ev = { event: data.event, time: data.time || null, attrs: data.attrs || {} };

  // Group rows by chain, keeping their given order. One chain when none is supplied.
  const byChain = new Map();
  // Events to skip entirely, before any matching. Real logs are full of rows nobody
  // means: a StatsBomb match has 1,263 passes but only 36 pairs of ADJACENT ones,
  // because a Ball Receipt and a Carry sit between almost every two. Drop those and
  // the adjacent pairs become 530 — so "two to five passes in a row" is unmatchable
  // on raw data and ordinary once the bookkeeping is out of the way. Skipping happens
  // here rather than in the caller so that row indices stay ORIGINAL and an
  // opportunity still points at the row it came from.
  const ignore = new Set((data.ignore || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  for (let i = 0; i < n; i += 1) {
    if (data.event[i] == null || data.event[i] === '') continue;
    if (ignore.has(String(data.event[i]).trim().toLowerCase())) continue;
    const key = data.chain ? String(data.chain[i]) : '';
    if (!byChain.has(key)) byChain.set(key, []);
    byChain.get(key).push(i);
  }

  const matches = [];
  const perChain = new Map();
  const opportunities = [];
  let anchors = 0;

  for (const [key, rows] of byChain) {
    let occ = 0;
    let pos = 0;
    while (pos < rows.length) {
      const end = matchFrom(terms, 0, rows, pos, ev, -1);
      if (end < 0) { pos += 1; continue; }
      const first = rows[pos];
      const last = rows[end - 1];
      matches.push({
        chain: key,
        from: first,
        to: last,
        events: rows.slice(pos, end),
        startTime: ev.time ? Number(ev.time[first]) : null,
        endTime: ev.time ? Number(ev.time[last]) : null,
        span: ev.time ? Number(ev.time[last]) - Number(ev.time[first]) : null,
      });
      occ += 1;
      pos = end; // non-overlapping
    }
    // Opportunities: every event matching the anchor term on its own — recorded
    // INDIVIDUALLY, not just counted.
    //
    // The count answers "how often"; the rows answer "which ones", and that is the
    // difference between a summary and a dataset. It matters most when the pattern is
    // standing in for something unobserved: if a log records that a duel happened but
    // not who won it, then "a shot followed within 8 s" is being used to MEASURE the
    // outcome, and a measurement has to be checkable against something. One row per
    // opportunity can be joined to whatever else is known about that moment; a total
    // per match cannot.
    let opp = 0;
    if (anchor >= 0) {
      const a = terms[anchor];
      const inMatch = new Set();
      for (const m of matches) if (m.chain === key) for (const i of m.events) inMatch.add(i);
      for (const i of rows) {
        if (!termMatches(a, i, ev)) continue;
        opp += 1;
        opportunities.push({
          chain: key,
          row: i,
          time: ev.time ? Number(ev.time[i]) : null,
          // Part of a completed occurrence. Read as "the pattern finished from here",
          // which for a repeated anchor term is the honest claim — the event took part
          // in a match, not necessarily at the anchor's own position in it.
          completed: inMatch.has(i),
        });
      }
      anchors += opp;
    }
    perChain.set(key, { occurrences: occ, opportunities: anchor >= 0 ? opp : null, events: rows.length });
  }

  return {
    matches, perChain, opportunities,
    anchors: anchor >= 0 ? anchors : null,
    chains: byChain.size,
  };
}

/**
 * Sorted spans, and the empirical interval covering `p` of them.
 *
 * Deliberately NOT called a tolerance interval. A tolerance interval carries a
 * confidence that the stated proportion is covered in the population, and that needs
 * an order-statistic calculation with a minimum sample size — below it, no interval
 * exists at the requested level and saying so is the honest answer. This is the plain
 * empirical quantile pair, labelled as such, and the analysis says what it is.
 */
export function spanCoverage(spans, p = 0.9) {
  const xs = spans.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const lo = (1 - p) / 2;
  const at = (q) => xs[Math.min(xs.length - 1, Math.max(0, Math.round(q * (xs.length - 1))))];
  return { n: xs.length, lower: at(lo), upper: at(1 - lo), median: at(0.5), min: xs[0], max: xs[xs.length - 1] };
}
