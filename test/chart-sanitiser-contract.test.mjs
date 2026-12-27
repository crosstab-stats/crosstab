/**
 * @file chart-sanitiser-contract.test.mjs
 * Every SVG attribute the charts EMIT must be one the host sanitiser KEEPS.
 *
 * ## Why this is its own file
 *
 * This has now been the same bug twice, and both times it was found by looking at a
 * rendered chart rather than by anything in the suite:
 *
 *  - **`paint-order`** (#213). Radar tick labels carry a white halo so they stay legible
 *    where a gridline crosses them. The sanitiser kept `stroke` and dropped
 *    `paint-order`, so the halo painted OVER the glyph and erased the label it existed
 *    to protect. Perfect in isolation; invisible in the app.
 *  - **`dy`** (#220). `tspan` was an allowed tag and `x` an allowed attribute, so a
 *    wrapped label arrived as the right number of lines at the right x and all at the
 *    same y — every line painted on top of the one before it. Worse than no wrapping,
 *    which at least leaves one readable string. It had been true for every chart kind
 *    since `textLines` was written; the fixtures just never used a label long enough to
 *    wrap.
 *
 * The shape is always the same: the TAG survives, so the markup looks right and the
 * element count is right, and one positioning or painting attribute is missing. Nothing
 * errors. The suite cannot see it because the suite compares strings before they are
 * sanitised, and `DOMParser` is not available here to run the real thing.
 *
 * So this guards the PROPERTY instead of the output: whatever the chart code emits, the
 * allowlist must contain. Derived from both sources, so it keeps working as either
 * changes — which is the point, since the next one of these will be an attribute nobody
 * has thought of yet.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** The sanitiser's allowlist, read out of its source. */
function allowedAttrs() {
  const src = readFileSync('core/sanitize-html.js', 'utf8');
  const block = /const ALLOWED_ATTRS = new Set\(\[([\s\S]*?)\]\);/.exec(src);
  assert.ok(block, 'ALLOWED_ATTRS is still a literal Set this test can read');
  // Quoted strings only, so the explanatory comments between them cannot contribute
  // entries — the "absence assertions read comment-stripped code" rule, in reverse.
  const body = block[1].split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  return new Set([...body.matchAll(/'([^']+)'/g)].map((m) => m[1].toLowerCase()));
}

/** Accessibility attributes the sanitiser passes by rule rather than by list. */
const BY_RULE = (name) => name === 'role' || name.startsWith('aria-') || name === 'xmlns';

const SVG_TAGS = 'svg|g|text|tspan|rect|circle|ellipse|line|polyline|polygon|path|defs'
  + '|lineargradient|radialgradient|stop|clippath|title|desc';

/** Every attribute name appearing on an SVG tag in a source file. */
function emittedAttrs(file) {
  const src = readFileSync(file, 'utf8');
  const found = new Map(); // attr -> sample
  const tagRe = new RegExp(`<(?:${SVG_TAGS})\\b([^>]*)>`, 'gi');
  for (const m of src.matchAll(tagRe)) {
    // `${...}` interpolations can contain anything; blank them out so an expression
    // inside an attribute value is not mistaken for another attribute.
    const attrs = m[1].replace(/\$\{[^}]*\}/g, '');
    for (const a of attrs.matchAll(/([a-zA-Z-]+)\s*=\s*["']/g)) {
      const name = a[1].toLowerCase();
      if (!found.has(name)) found.set(name, m[0].slice(0, 70));
    }
  }
  return found;
}

const SOURCES = [
  'core/charts/stdlib.js',
  'plugins/builtin-charts/index.js',
];

test('every SVG attribute the charts emit survives the sanitiser', () => {
  const allowed = allowedAttrs();
  const bad = [];
  for (const file of SOURCES) {
    for (const [name, sample] of emittedAttrs(file)) {
      if (allowed.has(name) || BY_RULE(name)) continue;
      bad.push(`${file}: "${name}" is emitted but not allowed — e.g. ${sample}`);
    }
  }
  assert.deepEqual(bad, [], `\n  ${bad.join('\n  ')}\n`);
});

test('the two attributes this was written for are in the list', () => {
  // Named explicitly, because a regression here is silent and visual. If the general
  // check above is ever weakened, these two still have to hold.
  const allowed = allowedAttrs();
  assert.ok(allowed.has('paint-order'), 'paint-order: the radar halo goes under the glyph');
  assert.ok(allowed.has('dy'), 'dy: a wrapped label stacks instead of overprinting');
});

test('NEGATIVE CONTROL: the check rejects an attribute that is not allowed', () => {
  // A guard built from two regexes can easily find nothing and pass forever. Prove it
  // separates allowed from not, using an attribute that is real SVG and deliberately
  // NOT on the list — `filter` would let a chart reference an external resource.
  const allowed = allowedAttrs();
  assert.ok(!allowed.has('filter'), 'filter is deliberately not allowed');
  assert.ok(!allowed.has('onload'), 'and nothing executable is');
  // …and that the extractor actually extracts.
  const found = emittedAttrs('core/charts/stdlib.js');
  assert.ok(found.size > 8, `expected many attributes, found ${found.size}`);
  assert.ok(found.has('font-size'), 'the extractor sees a real attribute');
});

test('textLines really does depend on dy — the thing dy was added for', () => {
  // If this helper stops using dy, the allowlist entry becomes dead weight and the
  // reason for it is lost. Tie the two together so they move as one.
  const src = readFileSync('core/charts/stdlib.js', 'utf8');
  const fn = /export function textLines\([\s\S]*?\n}/.exec(src);
  assert.ok(fn, 'textLines exists');
  assert.match(fn[0], /<tspan/, 'it stacks with tspans');
  assert.match(fn[0], /dy=/, 'positioned with dy, which the sanitiser must keep');
});
