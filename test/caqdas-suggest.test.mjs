/**
 * @file caqdas-suggest.test.mjs
 * The suggested-codes block (#240): the decisions that are invisible when broken.
 *
 * The suggestions themselves are measured in `spike/RESULTS.md` and verified in a
 * browser — a node test cannot run a 22 MB model, and asserting that it ranks well would
 * be asserting the measurement rather than the code. What IS worth holding is the set of
 * choices that look like styling and are not:
 *
 *  - **The block never changes height.** That is the entire reason it is a separate
 *    block rather than a reordering of the codebook, and a regression here is silent:
 *    the suggestions still work, the codebook just jumps under the reader's hand every
 *    time they select a passage.
 *  - **The thresholds are the measured ones.** 25 before suggesting, 50 before mixing in
 *    lexical signal. Both come from `spike/RESULTS.md`, and both are the kind of number
 *    a later edit rounds to something neater.
 *  - **A suggested row cannot delete a code.** The row is shared with the codebook, and
 *    the codebook's row carries a ✕ that removes the code AND every segment using it. In
 *    a list of guesses that is a misclick away from losing an afternoon's coding.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = readFileSync('plugins/builtin-caqdas/index.js', 'utf8');
/** Comments are not code — this file explains its own trade-offs at length. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** The body of a named function, by brace matching from its declaration. */
function fnBody(name) {
  const at = CODE.indexOf(`function ${name}(`);
  assert.ok(at > 0, `${name} should still exist`);
  const open = CODE.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < CODE.length; i++) {
    if (CODE[i] === '{') depth += 1;
    else if (CODE[i] === '}') {
      depth -= 1;
      if (depth === 0) return CODE.slice(at, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

// --- the thresholds, which are measurements rather than taste -------------------

test('suggestions start at the measured 25 codings, not a rounder number', () => {
  // Below this the hybrid is WORSE than the embedder alone and everything is weak.
  // The cost is not just a poor list: bad early suggestions teach people the block is
  // noise and they stop reading it before it becomes good.
  assert.match(CODE, /SUGGEST_MIN_CODINGS = 25/);
  assert.match(CODE, /items\.length < SUGGEST_MIN_CODINGS/, 'and it is actually consulted');
});

test('lexical signal is mixed in only from 50, the measured crossover', () => {
  // At 25 exemplars TF-IDF has almost no document frequency and drags the embedding
  // down (51.9% vs 54.2% recall@5); from 50 it contributes.
  assert.match(CODE, /HYBRID_FROM = 50/);
  assert.match(CODE, /items\.length >= HYBRID_FROM/);
});

test('the two measures are standardised before they are added', () => {
  // Both are cosines, but sparse TF-IDF sits near zero while dense embedding cosines
  // cluster at 0.3-0.9. A raw sum is the embedding ranking with a rounding error, and
  // would have read as "the hybrid changes nothing" for entirely the wrong reason.
  const body = fnBody('refreshSuggestions');
  assert.match(body, /zScores\(em\)/);
  assert.match(body, /zScores\(tfidfScores\(query, items\)\)/);
});

test('a code scores as its BEST exemplar, not its average', () => {
  // A code covering three situations must not be punished for the two that do not
  // match — that is the premise of suggestion-by-example, and a centroid quietly turns
  // a multi-faceted code into a blurred one.
  assert.match(fnBody('refreshSuggestions'), /if \(!\(best\.get\(i\.codeId\) >= score\[n\]\)\)/);
});

// --- the height, which is the whole design -------------------------------------

test('the block renders in EVERY state — it is never conditionally absent', () => {
  // A disappearing block is the movement the design exists to avoid, just triggered
  // differently. Owner: "a disappearing/reappearing suggested codes block generates
  // exactly that movement we are attempting to avoid."
  const at = CODE.indexOf("sugHead.textContent = 'Suggested for this passage'");
  assert.ok(at > 0, 'the header should still be unconditional');
  const around = CODE.slice(Math.max(0, at - 400), at);
  assert.ok(!/if \(/.test(around.split('\n').slice(-6).join('\n')),
    'nothing may gate the header on having suggestions');
});

test('every state fills the SAME number of slots', () => {
  // Always-present only buys stability if the height is stable too: one line of hint
  // text against five rows is still a four-row jump, arriving exactly as the eye does.
  const body = fnBody('fillSuggestSlots');
  assert.match(body, /const n = suggestSlots\(\);/);
  assert.match(body, /for \(let i = 0; i < n; i\+\+\)/, 'n slots, always');
  assert.match(body, /caqdas__code--ghost/, 'the unfilled ones are placeholders');
});

test('the message is positioned OVER the slots, so its wrapping cannot move anything', () => {
  // The subtle half. A message in flow would add its own height, and a sentence that
  // wraps to two lines in a 240px rail would move the codebook by a line.
  assert.match(CODE, /\.caqdas__suggmsg \{ position: absolute; inset: 0;/);
  assert.match(CODE, /\.caqdas__suggslots \{ position: relative; \}/);
});

test('a ghost row is shaped like a real one, so its height is computed not written down', () => {
  // `visibility: hidden` keeps the box; an empty div would be 10px of padding and
  // nothing else. Giving it the same children means the same CSS produces both heights
  // — no pixel constant to drift from the row styling.
  const body = fnBody('fillSuggestSlots');
  assert.match(body, /ghost\.append\(el\('span', \{ class: 'caqdas__sw' \}\)/);
  assert.match(CODE, /\.caqdas__code--ghost \{ visibility: hidden; \}/);
});

test('three slots on a small screen, five otherwise', () => {
  // The codebook pane is capped at 34vh in small-screen mode, where five rows would be
  // about 45% of the budget. Owner's call.
  assert.match(CODE, /dataset\.screen === 'small' \? 3 : 5/);
});

// --- the shared row --------------------------------------------------------------

test('a SUGGESTED row cannot delete a code', () => {
  // The codebook row's ✕ removes the code and every segment carrying it. In a list of
  // guesses that is one misclick from losing an afternoon's work.
  const body = fnBody('codeRow');
  assert.match(body, /if \(!ctx\.suggested\) \{[\s\S]*r\.append\(x\);/,
    'the delete button is behind the non-suggested branch');
  const applyAt = body.indexOf("r.addEventListener('pointerdown'");
  assert.ok(applyAt > 0, 'but the apply gesture is NOT conditional');
});

test('both places share one row builder, so the apply gesture cannot drift', () => {
  // pointerdown rather than click so the selection survives, plus tap-to-toggle for
  // untagging: subtle enough that a second copy would be a silent behaviour difference
  // between clicking a code in the suggestions and the same code below.
  assert.equal((CODE.match(/r\.addEventListener\('pointerdown'/g) || []).length, 1,
    'exactly one apply handler in the file');
  assert.match(CODE, /codePane\.append\(codeRow\(code, \{ armed, counts, activeIsMedia \}\)\)/);
  assert.match(CODE, /codeRow\(codeById\(hit\.codeId\), \{/);
});

test('a stale suggestion cannot land after a newer one', () => {
  // A selection moves faster than an embedding returns. Without the guard a slow
  // earlier query overwrites a fast later one, and the block shows suggestions for a
  // passage the reader has already left — with nothing on screen to say so.
  const body = fnBody('refreshSuggestions');
  assert.match(body, /const mine = \+\+suggestSeq;/);
  assert.match(body, /if \(mine !== suggestSeq\) return;/);
});

test('a failed suggestion is silent, not an error the reader must clear', () => {
  // The block is additive: the codebook below still works, so a model that could not
  // load is a missing convenience rather than a broken screen.
  assert.match(fnBody('refreshSuggestions'), /\} catch \{[\s\S]*suggested = null;/);
});
