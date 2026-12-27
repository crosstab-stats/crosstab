/**
 * @file r-in-template-literals.test.mjs
 * R source embedded in a JS template literal, across every plugin.
 *
 * CLAUDE.md lists this as a recurring trap and it earned the listing again: three
 * separate hits in one session, in three different plugins.
 *
 *  1. **A backslash is eaten before R sees it.** `sub("\.$", "", s)` written in the
 *     source arrives at R as `sub(".$", "", s)` — which strips the last character of
 *     every string rather than only a trailing dot, and silently matches the wrong
 *     column. The file parses, the R parses, the answer is wrong.
 *  2. **A backtick ends the literal.** An R comment mentioning a function name in
 *     backticks terminates the template early. That one at least fails at parse time —
 *     but it happened twice in an afternoon.
 *  3. **`${` starts an interpolation**, so an R string containing it is evaluated as
 *     JavaScript.
 *
 * The first guard written for this lived inside one plugin's test file, which caught
 * nothing when the next two happened elsewhere. A trap that recurs across the codebase
 * needs a check that reads the codebase.
 *
 * ## What is a bug and what is the correct idiom
 *
 * Not every backslash is wrong, and an earlier version of this file failed on six
 * plugins that were all correct. Inside a template literal:
 *
 *  - `\\` produces one backslash. **Deliberate** — `grepl("\\|", x)` in R is written
 *    `grepl("\\\\|", x)` here, and `builtin-ordinal`, `builtin-sem` and
 *    `builtin-spatial` all do exactly that on purpose.
 *  - An escaped backtick is how you write R's own quoting, as in `` \`%s\` ``. Also
 *    deliberate.
 *  - `\.` `\|` `\s` `\d` `\(` are **unknown escapes**. JS drops the backslash without
 *    complaint and R receives something that means something else.
 *
 * So the rule is not "no backslashes" but "no backslash that JavaScript will silently
 * eat", which is the thing that actually bites.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';

const BS = String.fromCharCode(92); // never a literal, or this file breaks itself

/**
 * Escapes a JS template literal gives meaning to. Anything else after a backslash is
 * an unknown escape and the backslash vanishes.
 */
const MEANINGFUL = new Set([BS, '`', '$', 'n', 't', 'r', 'b', 'f', 'v', '0', 'u', 'x', "'", '"', '\n']);

/**
 * Every template literal in a file that looks like embedded R.
 *
 * Identified by CONTENT rather than by variable name: `rCode` is the common spelling
 * but not the only one, and a guard keyed to a name misses the file that spells it
 * differently — which is how the per-plugin version missed two of the three hits.
 */
function rLiterals(src, { minLength = 80 } = {}) {
  const out = [];
  for (const m of src.matchAll(/`(?:[^`\\]|\\[\s\S])*`/g)) {
    const body = m[0];
    const looksLikeR = /\b(?:library\(|suppressMessages\(|as\.numeric\(|data\.frame\(|<-)/.test(body);
    if (looksLikeR && body.length >= minLength) out.push(body);
  }
  return out;
}

/** R comment lines — prose, and where the backticks keep coming from. */
const stripRComments = (block) => block.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** Positions of a backslash JS will silently discard. */
function eatenEscapes(block) {
  const hits = [];
  for (let i = 0; i < block.length - 1; i++) {
    if (block[i] !== BS) continue;
    const next = block[i + 1];
    if (!MEANINGFUL.has(next)) hits.push(block.slice(Math.max(0, i - 30), i + 20));
    i += 1; // a consumed escape cannot start the next one
  }
  return hits;
}

const PLUGINS = readdirSync('plugins')
  .map((d) => [d, `plugins/${d}/index.js`])
  .filter(([, f]) => existsSync(f));

test('no R block contains a backslash that JavaScript will silently eat', () => {
  // Comment-stripped: the comments explaining this trap quote the broken escape in
  // order to warn about it, and a guard its own documentation fails gets deleted.
  const bad = [];
  for (const [name, file] of PLUGINS) {
    for (const lit of rLiterals(readFileSync(file, 'utf8'))) {
      for (const hit of eatenEscapes(stripRComments(lit))) {
        bad.push(`${name}: …${hit.replace(/\n/g, ' ').trim()}…`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n  ${bad.join('\n  ')}\n`);
});

test('NEGATIVE CONTROL: the detector finds R, and an eaten escape inside it', () => {
  // Both halves can fail silently. If `rLiterals` matched nothing, the test above
  // would pass over every plugin in the repo.
  const found = PLUGINS.flatMap(([, f]) => rLiterals(readFileSync(f, 'utf8')));
  assert.ok(found.length > 20, `expected many R blocks across the plugins, found ${found.length}`);

  // The exact bug, as it was written: one backslash before a dot.
  const broken = '`\n  library(x)\n  y <- sub("' + BS + '.$", "", z)\n  w <- as.numeric(y)\n`';
  const lits = rLiterals(broken, { minLength: 10 });
  assert.equal(lits.length, 1, 'the detector recognises a small R block');
  assert.equal(eatenEscapes(lits[0]).length, 1, 'and catches the single backslash');

  // The CORRECT idiom must not be flagged, or the guard gets six false positives and
  // is deleted — which is what the first version of it did.
  const fine = '`\n  library(x)\n  y <- grepl("' + BS + BS + '|", z)\n  w <- as.numeric(y)\n`';
  assert.equal(eatenEscapes(rLiterals(fine, { minLength: 10 })[0]).length, 0,
    'a doubled backslash is deliberate and allowed');

  // A backslash in a COMMENT is ignored, which is why comments are stripped first.
  const commented = '`\n  library(x)\n  # about ' + BS + '. escapes\n  y <- as.numeric(1)\n`';
  assert.equal(eatenEscapes(stripRComments(rLiterals(commented, { minLength: 10 })[0])).length, 0);
});

test('no R comment carries a backtick, which would end the literal early', () => {
  // Form two. It throws at parse time rather than corrupting an answer, so the suite
  // already catches it — but it is listed and checked here so all three failure modes
  // live in one place instead of being rediscovered one at a time.
  const bad = [];
  for (const [name, file] of PLUGINS) {
    const src = readFileSync(file, 'utf8');
    for (const lit of rLiterals(src)) {
      for (const line of lit.split('\n')) {
        if (!/^\s*#/.test(line)) continue;
        // An unescaped backtick inside a comment line of an R block.
        if (/(^|[^\\])`/.test(line)) bad.push(`${name}: ${line.trim().slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n  ${bad.join('\n  ')}\n`);
});
