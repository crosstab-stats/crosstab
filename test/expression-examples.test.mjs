/**
 * @file test/expression-examples.test.mjs
 * The examples in an expression dialog must be written the way the dialog writes them.
 *
 * Reported by the owner, who had hit it before: Compute variable's placeholder read
 * `income / 1000`, and clicking the `income` chip produced `"income" / 1000`. One field,
 * two styles — the sample text teaching one thing and the button doing another.
 *
 * It was worse underneath. `docs/howto-core.md` told readers that names with spaces go in
 * backticks and that strings use double quotes, and both halves are wrong for the
 * expression layer:
 *
 *   `income` / 1000     → Catalog Error: Scalar Function with name `__postfix…
 *   region = "North"    → resolves North as a COLUMN, not the word
 *
 * The second is the dangerous one. It errors here only because the types happen not to
 * match; against a dataset where they do, it silently compares two columns and reports a
 * confident wrong answer. All of this was measured in DuckDB before anything was changed
 * — see the table in the commit.
 *
 * So this file pins the one rule that keeps them from drifting apart again: **whatever
 * `identForExpr` produces is the form the examples show.**
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync('core/compute-recode.js', 'utf8');
const HOWTO = readFileSync('docs/howto-core.md', 'utf8');

/**
 * The dialog HTML for one `#open…` method, which is where its examples live.
 *
 * Anchored on the DEFINITION (`\n  #openCompute() {`), not the first mention: every one
 * of these is referenced from `activate()` above it, so a plain indexOf finds the call
 * site and then reads the wrong dialog's template.
 */
function dialogHtml(method) {
  const at = SRC.indexOf(`\n  #${method}(`);
  assert.ok(at > 0, `${method} definition not found`);
  const open = SRC.indexOf('dialog.innerHTML = `', at);
  const close = SRC.indexOf('`;', open + 20);
  assert.ok(open > 0 && close > open, `${method} has no dialog template`);
  return SRC.slice(open, close);
}

/**
 * How the app itself quotes a variable for an expression. Read out of the source rather
 * than restated, so this test cannot drift from the function it is about: if
 * `identForExpr` ever stops using double quotes, the expectations below move with it.
 */
function appQuoting() {
  const m = /function identForExpr\(name\) \{\s*return `([^`]*)`/.exec(SRC);
  assert.ok(m, 'identForExpr is gone or no longer a one-line template');
  return m[1].replace('${String(name).replace(/"/g, \'""\')}', 'NAME');
}

test('the app quotes variables with double quotes', () => {
  // Establishes the premise the rest of the file rests on.
  assert.equal(appQuoting(), '"NAME"');
});

/**
 * A placeholder attribute's value, unescaped AFTER extraction.
 *
 * The attribute has to carry `&quot;` to hold a double quote at all, so unescaping the
 * whole template first turns `placeholder="&quot;income&quot; / 1000"` into
 * `placeholder=""income" / 1000"` and the regex then captures the empty string between
 * the first two quotes — a confidently wrong read of a correct file.
 */
function placeholderOf(html, field) {
  const m = new RegExp(`name="${field}"[^>]*placeholder="([^"]*)"`).exec(html);
  return m ? m[1].replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<') : null;
}

test('Compute variable shows its examples in the form clicking produces', () => {
  const html = dialogHtml('openCompute');

  // The placeholder is the sample a reader copies first.
  const ph = placeholderOf(html, 'expr');
  assert.ok(ph, 'the expression textarea has no placeholder');
  assert.match(ph, /"income"/, `placeholder still shows a bare name: ${ph}`);

  // And so are the worked examples in the hint.
  const hint = /<p class="ct-dialog__hint">([\s\S]*?)<\/p>/.exec(html)[1];
  const examples = [...hint.matchAll(/<code>([^<]*)<\/code>/g)].map((m) => m[1]);
  assert.ok(examples.length >= 3, 'the hint lost its examples');
  for (const ex of examples) {
    // Every example that names a variable must quote it. A bare word next to an
    // operator is the shape being guarded against.
    assert.ok(
      !/(^|[\s(])[a-z_]\w*(\s*[-+/*]|\s*$)/i.test(ex.replace(/"[^"]*"/g, '').replace(/sqrt|round|upper|ln|log10|exp|abs/g, '')),
      `example teaches an unquoted variable: ${ex}`,
    );
  }
});

test('Select cases shows its examples in the same form', () => {
  const html = dialogHtml('openFilter');
  const ph = placeholderOf(html, 'cond');
  assert.ok(ph, 'the condition textarea has no placeholder');
  assert.match(ph, /"age"/, `placeholder still shows a bare name: ${ph}`);

  const hint = /<p class="ct-dialog__hint">([\s\S]*?)<\/p>/.exec(html)[1]
    .replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<');
  for (const ex of [...hint.matchAll(/<code>([^<]*)<\/code>/g)].map((m) => m[1])) {
    assert.ok(/"/.test(ex) || !/[a-z]/i.test(ex), `example teaches an unquoted variable: ${ex}`);
  }
});

test('both dialogs say which quote does what', () => {
  // Knowing the form is not the same as knowing why. The double/single distinction is
  // the one that produces a wrong ANSWER rather than an error, so each dialog states it.
  for (const method of ['openCompute', 'openFilter']) {
    const html = dialogHtml(method);
    assert.match(html, /double quotes/i, `${method} does not say what double quotes mean`);
    assert.match(html, /single quotes/i, `${method} does not say what single quotes mean`);
  }
});

test('the how-to does not teach backticks inside an expression', () => {
  // Backticks ARE right for the statement's own names — `compute `odd name` = …` — and
  // wrong inside the expression, where DuckDB rejects them outright. The docs conflated
  // the two layers; this keeps them apart.
  const compute = /--- id: compute-a-variable\n([\s\S]*?)\n--- id:/.exec(HOWTO)[1];
  assert.ok(!/backtick/i.test(compute), 'the compute topic is teaching backticks again');
  assert.match(compute, /double quotes/i);
  assert.match(compute, /single quotes/i);

  const expr = /--- id: syntax-expressions\n([\s\S]*?)\n--- id:/.exec(HOWTO)[1];
  // This topic may mention backticks, but only to place them at the statement layer and
  // to say they do not work in an expression.
  assert.match(expr, /do \*\*not\*\* work inside an expression|not work inside an expression/i);
  assert.ok(
    !/Strings use "double quotes"/.test(expr),
    'the backwards claim is back: in DuckDB a double-quoted token is an identifier',
  );
});

test('the how-to warns that a double-quoted value means a column', () => {
  // The failure this prevents is silent. `region = "North"` against a dataset with a
  // column called North compares two columns and returns a confident wrong answer.
  const compute = /--- id: compute-a-variable\n([\s\S]*?)\n--- id:/.exec(HOWTO)[1];
  assert.match(compute, /column called North|a column of that name/i);
});
