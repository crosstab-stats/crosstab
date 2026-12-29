/**
 * @file embed-index.test.mjs
 * The similarity index (#240): the ranking, the cache, and the two ways it can lie.
 *
 * The model itself is not testable here — it is 22 MB of ONNX in a worker, and its
 * quality is measured in `spike/RESULTS.md` rather than asserted. What IS testable is
 * everything that would make a correct model produce wrong neighbours, and both of those
 * failures look exactly like working software:
 *
 *  - **A mis-paired vector.** If the embedder returns fewer vectors than it was asked
 *    for, zipping them positionally pairs every passage after the gap with someone
 *    else's meaning. The result is a plausible neighbour list that is simply wrong, with
 *    nothing on screen to suggest it.
 *  - **A stale index.** Re-indexing has to REPLACE, or a deleted paragraph keeps being
 *    offered as a passage to go and look at.
 *
 * The embedder is injected, so the stand-in here produces deterministic vectors from the
 * text and the tests can assert exact neighbours.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { EmbedIndex, dot, nearest } from '../core/embed.js';

/**
 * A deterministic stand-in for the model.
 *
 * Deliberately NOT more capable than the real thing: it returns one NORMALISED vector per
 * text, in order, exactly as `embed-worker.js` does — because `nearest` treats a dot
 * product as a cosine and would be quietly wrong if the real worker ever stopped
 * normalising. A stub returning un-normalised vectors would hide that.
 *
 * The vector is a bag of characters, so texts sharing words score high and unrelated ones
 * do not. Crude, and enough to assert an ordering.
 */
function fakeEmbedder({ onCall = null, short = false } = {}) {
  const calls = [];
  const fn = async (texts, onProgress) => {
    calls.push(texts.slice());
    onCall?.(texts);
    onProgress?.(texts.length, texts.length);
    const out = texts.map((t) => {
      const v = new Array(26).fill(0);
      for (const ch of t.toLowerCase()) {
        const i = ch.charCodeAt(0) - 97;
        if (i >= 0 && i < 26) v[i] += 1;
      }
      const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
      return v.map((x) => x / n);
    });
    // The failure under test in one case: a worker that comes back short.
    return short ? out.slice(0, -1) : out;
  };
  fn.calls = calls;
  return fn;
}

const ITEMS = [
  { id: 'a', text: 'the budget is too tight for another prototype' },
  { id: 'b', text: 'we cannot afford a second prototype on this budget' },
  { id: 'c', text: 'zzz qqq xxx' },
];

// --- the pure ranking ----------------------------------------------------------

test('nearest ranks by cosine and respects the limit', () => {
  const entries = [
    { id: 'x', vec: [1, 0] },
    { id: 'y', vec: [0.8, 0.6] },
    { id: 'z', vec: [0, 1] },
  ];
  const r = nearest([1, 0], entries, { limit: 2 });
  assert.deepEqual(r.map((h) => h.id), ['x', 'y']);
  assert.ok(r[0].score > r[1].score);
});

test('a passage is not its own best match when excluded', () => {
  // Without this the top hit for "find things like this" is always this, every time.
  const entries = [{ id: 'x', vec: [1, 0] }, { id: 'y', vec: [0.9, 0.44] }];
  assert.deepEqual(nearest([1, 0], entries, { exclude: ['x'] }).map((h) => h.id), ['y']);
  assert.deepEqual(nearest([1, 0], entries, { exclude: new Set(['x']) }).map((h) => h.id), ['y']);
});

test('minScore drops weak matches rather than padding the list', () => {
  // A five-slot suggestion row filled with the five least-bad options is worse than a
  // row with two: it spends the reader's trust on noise.
  const entries = [{ id: 'x', vec: [1, 0] }, { id: 'z', vec: [0, 1] }];
  assert.deepEqual(nearest([1, 0], entries, { minScore: 0.5 }).map((h) => h.id), ['x']);
});

test('nearest survives an empty or broken index without throwing', () => {
  assert.deepEqual(nearest([1, 0], []), []);
  assert.deepEqual(nearest(null, [{ id: 'x', vec: [1, 0] }]), []);
  assert.deepEqual(nearest([1, 0], [null, { id: 'y' }]), []); // no vec
});

test('dot is a cosine only because vectors arrive normalised', () => {
  assert.equal(dot([1, 0], [1, 0]), 1);
  assert.equal(Math.round(dot([0.6, 0.8], [0.6, 0.8]) * 1e6) / 1e6, 1);
});

// --- the index -----------------------------------------------------------------

test('similar finds the paraphrase, not the unrelated passage', async () => {
  const ix = new EmbedIndex(fakeEmbedder());
  await ix.index(ITEMS);
  const hits = await ix.similar(ITEMS[0].text, { exclude: ['a'] });
  assert.equal(hits[0].id, 'b');
  assert.ok(hits[0].score > hits[1].score);
});

test('an unchanged passage is never re-embedded', async () => {
  // The whole reason the cache is keyed by TEXT: re-indexing after one edit must not
  // pay for the other 999 passages.
  const embed = fakeEmbedder();
  const ix = new EmbedIndex(embed);
  const first = await ix.index(ITEMS);
  assert.equal(first.embedded, 3);

  const edited = [ITEMS[0], { id: 'b', text: 'a completely different sentence here' }, ITEMS[2]];
  const second = await ix.index(edited);
  assert.equal(second.embedded, 1, 'only the edited passage');
  assert.deepEqual(embed.calls[1], ['a completely different sentence here']);
});

test('a passage that moves id, or two passages sharing text, cost nothing extra', async () => {
  const embed = fakeEmbedder();
  const ix = new EmbedIndex(embed);
  await ix.index(ITEMS);
  // Same text under a new id, plus a duplicate: neither is new WORK.
  const again = await ix.index([
    { id: 'renamed', text: ITEMS[0].text },
    { id: 'dup', text: ITEMS[0].text },
    ...ITEMS.slice(1),
  ]);
  assert.equal(again.embedded, 0);
  assert.equal(again.indexed, 4);
});

test('re-indexing REPLACES: a deleted passage stops being offered', async () => {
  // Merging instead would keep recommending a paragraph that is no longer in the
  // document — a dead end the reader cannot act on and cannot explain.
  const ix = new EmbedIndex(fakeEmbedder());
  await ix.index(ITEMS);
  await ix.index(ITEMS.slice(0, 2));
  const hits = await ix.similar('zzz qqq xxx');
  assert.ok(!hits.some((h) => h.id === 'c'), 'the dropped passage must be gone');
  assert.equal(ix.size, 2);
});

test('a short result from the embedder THROWS rather than mis-pairing', async () => {
  // The quiet catastrophe this file exists for. Zipping positionally would pair every
  // passage after the gap with another passage's meaning, and the neighbour list would
  // look entirely normal.
  const ix = new EmbedIndex(fakeEmbedder({ short: true }));
  await assert.rejects(() => ix.index(ITEMS), /asked for 3 vectors, got 2/);
  assert.equal(ix.size, 0, 'and nothing half-built is left queryable');
  assert.match(ix.status().error, /asked for 3/);
  assert.equal(ix.status().indexing, false, 'the status must not stay stuck at indexing');
});

test('blank and malformed items are dropped, not embedded', async () => {
  const embed = fakeEmbedder();
  const ix = new EmbedIndex(embed);
  const r = await ix.index([
    { id: 'ok', text: 'real text' },
    { id: 'blank', text: '   ' },
    { id: 'none' },
    null,
    { text: 'no id' },
  ]);
  assert.equal(r.indexed, 1);
  assert.deepEqual(embed.calls[0], ['real text']);
});

test('status is plain data, because it has to cross the plugin bridge', async () => {
  const ix = new EmbedIndex(fakeEmbedder());
  await ix.index(ITEMS);
  const s = ix.status();
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s, 'structured-clone safe');
  assert.equal(s.size, 3);
  assert.equal(s.indexing, false);
});

test('querying text the index has never seen embeds it once and caches it', async () => {
  const embed = fakeEmbedder();
  const ix = new EmbedIndex(embed);
  await ix.index(ITEMS);
  await ix.similar('an arbitrary selection the reader made');
  await ix.similar('an arbitrary selection the reader made');
  assert.equal(embed.calls.length, 2, 'indexed once, queried once, second query cached');
});

test('clear forgets the cache too', async () => {
  const embed = fakeEmbedder();
  const ix = new EmbedIndex(embed);
  await ix.index(ITEMS);
  ix.clear();
  assert.equal(ix.size, 0);
  await ix.index(ITEMS);
  assert.equal(embed.calls.length, 2, 'cleared means re-embedded');
});

// --- the parts that cannot drift ------------------------------------------------

const WORKER = readFileSync('core/embed-worker.js', 'utf8');
const VENDOR = readFileSync('scripts/vendor-assets.mjs', 'utf8');
const ASSETS = readFileSync('core/assets.js', 'utf8');
const codeOf = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('the air-gapped build vendors the model the worker actually loads', () => {
  // The #201 gap, which is exactly this shape: a LOCAL asset path declared for a model
  // nothing mirrored. An air-gapped machine then sets allowRemoteModels=false and the
  // feature dies on a device with no way to fetch the fix.
  const model = codeOf(WORKER).match(/const MODEL = '([^']+)'/);
  const vendored = codeOf(VENDOR).match(/const EMBED_REPO = '([^']+)'/);
  assert.ok(model, 'the worker should still name its model');
  assert.ok(vendored, 'the vendor script should still name the repo it mirrors');
  assert.equal(model[1], vendored[1], 'the worker and the mirror disagree about the model');
});

test('both asset modes declare the embedder path, so neither can be the odd one out', () => {
  // Shape parity is the check that caught #201: CDN declared no counterpart for a LOCAL
  // entry, and nothing compared the two maps.
  const code = codeOf(ASSETS);
  assert.match(code, /embedModelPath: null/, 'CDN mode must declare it (as null)');
  assert.match(code, /embedModelPath: '\.\/vendor\/embed\/'/, 'LOCAL mode must point at the mirror');
  assert.match(code, /'whisperModelPath', 'embedModelPath'/, 'and it must be resolved to absolute');
});

test('the worker asks for the quantised weights the mirror downloads', () => {
  // `dtype: 'q8'` resolves to onnx/model_quantized.onnx. This repo ships eight variants,
  // so a mirror that grabbed a different one would leave the air-gapped build asking for
  // a file that is not there.
  assert.match(codeOf(WORKER), /dtype: 'q8'/);
  assert.match(codeOf(VENDOR), /f === 'onnx\/model_quantized\.onnx'/);
});

test('the worker normalises, which is what makes a dot product a cosine', () => {
  assert.match(codeOf(WORKER), /normalize: true/);
  assert.match(codeOf(WORKER), /pooling: 'mean'/);
});
