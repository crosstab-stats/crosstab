/**
 * @file embed.js
 * The similarity index: passages in, "what else looks like this" out (#240).
 *
 * ## What this is for
 *
 * Two surfaces in qualitative coding want the same thing — *find passages like this one*,
 * and *which of my codes fits this passage* — and both are one nearest-neighbour search
 * over embedded text. So there is one index and two readings of it, rather than two
 * features that each grew their own.
 *
 * ## Why the HOST holds the vectors
 *
 * A plugin could be handed raw vectors and do its own arithmetic, and that was the first
 * design. It is wrong on two counts. The bridge to a sandbox is a structured clone, so
 * 1,000 × 384 floats would cross it on every query — and the content-addressed cache that
 * stops a passage being re-embedded has to live somewhere single, or two plugins indexing
 * the same transcript pay twice. The plugin sends text and asks questions; nothing large
 * crosses the boundary.
 *
 * ## What a "passage" is, is not decided here
 *
 * The caller supplies `{id, text}` and gets ids back. A paragraph, a VTT cue, a coded
 * segment, a survey response — this file has no opinion, which is what keeps it usable by
 * the second surface without a rewrite. `core/transcribe.js` draws the same line.
 *
 * ## Cached by TEXT, and why that is the right key for now
 *
 * Re-indexing after one edit must not re-embed the other 999 passages. The cache is keyed
 * by the passage's own text, so an unchanged passage is free however its id or position
 * moved. A content HASH is the key this wants once vectors are persisted across sessions
 * — in memory the text is already unique, and hashing would add a collision class for
 * nothing. Persistence is deliberately not in this first build: it brings invalidation,
 * a storage budget, and an interaction with at-rest encryption, none of which the feature
 * needs to be useful.
 *
 * ## Costs, measured rather than estimated (`spike/RESULTS.md`)
 *
 * 8 ms per short passage, 154 ms per 172-word one, 22 MB model, 0.9 s to load. So a
 * thousand paragraph-length passages is about two and a half minutes of indexing, once,
 * in a worker — which is why {@link EmbedIndex#status} exists and why the caller is
 * expected to show progress rather than await in silence.
 */

import { getAssets } from './assets.js';

/** Dot product. Vectors arrive normalised from the worker, so this IS cosine. */
export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * The best matches for a query vector, as `{id, score}` highest first.
 *
 * Pure, and separated from everything asynchronous so the ranking can be tested without
 * a model, a worker or a browser. `exclude` is how a passage avoids being its own best
 * match — the top hit for "find things like this" is otherwise always this.
 *
 * @param {number[]} query
 * @param {Array<{id: string, vec: number[]}>} entries
 * @param {{limit?: number, exclude?: Set<string>|Array<string>, minScore?: number}} [opts]
 * @returns {Array<{id: string, score: number}>}
 */
export function nearest(query, entries, { limit = 10, exclude = null, minScore = -Infinity } = {}) {
  if (!query || !entries?.length) return [];
  const skip = exclude instanceof Set ? exclude : new Set(exclude || []);
  const out = [];
  for (const e of entries) {
    if (!e || skip.has(e.id) || !e.vec) continue;
    const score = dot(query, e.vec);
    if (score < minScore) continue;
    out.push({ id: e.id, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, Math.max(0, limit));
}

/**
 * One index: a set of passages, embedded, queryable.
 *
 * `embedder` is injected rather than imported so the ranking and bookkeeping can be
 * tested against a deterministic stand-in. It takes `(texts, onProgress)` and resolves to
 * one vector per text, in order.
 */
export class EmbedIndex {
  #embed;

  /** text -> vector. The cache AND the store: an id maps to text, text maps to a vector. */
  #byText = new Map();

  /** id -> text, for the passages currently in this index. */
  #byId = new Map();

  #state = { indexing: false, done: 0, total: 0, error: '' };

  constructor(embedder) {
    this.#embed = embedder;
  }

  /** How many passages this index can answer about. */
  get size() { return this.#byId.size; }

  /** A snapshot a caller can poll while {@link index} runs. Plain data, so it crosses
   *  the plugin bridge — a progress callback could not. */
  status() {
    return { ...this.#state, size: this.#byId.size, cached: this.#byText.size };
  }

  /**
   * Make this index describe exactly `items`, embedding only what is new.
   *
   * Replaces rather than merges: a document that lost a paragraph must lose it here too,
   * or "find similar" keeps offering a passage that no longer exists. Vectors for dropped
   * passages stay in the cache — they cost a few KB and save the whole embedding if the
   * text comes back, which an undo makes likely.
   *
   * @param {Array<{id: string, text: string}>} items
   * @returns {Promise<{indexed: number, embedded: number, ms: number}>}
   */
  async index(items) {
    const t0 = Date.now();
    const list = (items || []).filter((i) => i && i.id != null && typeof i.text === 'string' && i.text.trim());
    const fresh = [];
    const seen = new Set();
    for (const i of list) {
      if (this.#byText.has(i.text) || seen.has(i.text)) continue;
      seen.add(i.text);
      fresh.push(i.text);
    }

    this.#state = { indexing: true, done: 0, total: fresh.length, error: '' };
    try {
      if (fresh.length) {
        const vecs = await this.#embed(fresh, (done) => {
          this.#state = { ...this.#state, done };
        });
        // Length-checked rather than zipped on faith: a short result would silently pair
        // every passage after the gap with the wrong vector, and a wrong neighbour looks
        // exactly like a right one.
        if (!Array.isArray(vecs) || vecs.length !== fresh.length) {
          throw new Error(`embed: asked for ${fresh.length} vectors, got ${vecs?.length}`);
        }
        fresh.forEach((text, n) => this.#byText.set(text, vecs[n]));
      }
      this.#byId = new Map(list.map((i) => [i.id, i.text]));
      this.#state = { indexing: false, done: fresh.length, total: fresh.length, error: '' };
      return { indexed: this.#byId.size, embedded: fresh.length, ms: Date.now() - t0 };
    } catch (err) {
      this.#state = { ...this.#state, indexing: false, error: String(err?.message || err) };
      throw err;
    }
  }

  /** The entries {@link nearest} ranks over. */
  #entries() {
    const out = [];
    for (const [id, text] of this.#byId) {
      const vec = this.#byText.get(text);
      if (vec) out.push({ id, vec });
    }
    return out;
  }

  /**
   * Passages most like `text`.
   *
   * The query is embedded too — it may be an arbitrary selection rather than one of the
   * indexed passages — but it goes through the same cache, so asking about a passage
   * already indexed costs nothing.
   *
   * @param {string} text
   * @param {{limit?: number, exclude?: Array<string>, minScore?: number}} [opts]
   * @returns {Promise<Array<{id: string, score: number}>>}
   */
  async similar(text, opts = {}) {
    if (typeof text !== 'string' || !text.trim()) return [];
    let vec = this.#byText.get(text);
    if (!vec) {
      const [v] = await this.#embed([text], () => {});
      if (!v) return [];
      this.#byText.set(text, v);
      vec = v;
    }
    return nearest(vec, this.#entries(), opts);
  }

  /** Drop everything, including the cache. For a project close. */
  clear() {
    this.#byText.clear();
    this.#byId.clear();
    this.#state = { indexing: false, done: 0, total: 0, error: '' };
  }
}

/**
 * The worker-backed embedder, and the service a plugin reaches through the broker.
 *
 * One worker, created on first use and kept: unlike transcription there is no pool here,
 * because embedding a batch is milliseconds rather than minutes and a second worker would
 * buy a second 22 MB model load to save nothing measurable.
 */
export function createEmbedService() {
  let worker = null;
  let seq = 0;
  const pending = new Map();
  const indexes = new Map(); // key -> EmbedIndex

  const ensureWorker = () => {
    if (worker) return worker;
    worker = new Worker(new URL('./embed-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const { type, id } = e.data || {};
      const job = pending.get(id);
      if (!job) return;
      if (type === 'batch') { job.onProgress?.(e.data.done, e.data.total); return; }
      pending.delete(id);
      if (type === 'done') job.resolve(e.data.vectors);
      else if (type === 'cancelled') job.resolve([]);
      else job.reject(new Error(e.data.message || 'embedding failed'));
    };
    worker.onerror = (e) => {
      // A worker that dies takes every in-flight job with it, and a promise nobody
      // rejects is a UI that waits for ever. Fail them all, then let the next call
      // build a fresh worker rather than talking to a corpse.
      const err = new Error(e?.message || 'the embedding worker stopped');
      for (const job of pending.values()) job.reject(err);
      pending.clear();
      worker = null;
    };
    const a = getAssets();
    worker.postMessage({
      type: 'config',
      libUrl: a.transformersUrl,
      ortWasmPaths: a.ortWasmPaths,
      modelPath: a.embedModelPath,
    });
    return worker;
  };

  const embed = (texts, onProgress) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onProgress });
    ensureWorker().postMessage({ type: 'embed', id, texts });
  });

  const indexFor = (key) => {
    if (!indexes.has(key)) indexes.set(key, new EmbedIndex(embed));
    return indexes.get(key);
  };

  return {
    /** Whether this device can run it at all. A plugin asks before offering the button. */
    available: () => ({
      ok: typeof Worker === 'function',
      model: 'all-MiniLM-L6-v2',
      mb: 22,
    }),
    /** Build or refresh the index named `key`. */
    index: (key, items) => indexFor(key).index(items),
    /** Poll while it runs — plain data, so it crosses the plugin bridge. */
    status: (key) => indexFor(key).status(),
    /** Nearest passages to `text`, as `[{id, score}]`. */
    similar: (key, text, opts) => indexFor(key).similar(text, opts),
    /** Forget one index (a project closed, a dataset was swapped). */
    forget: (key) => { indexes.get(key)?.clear(); indexes.delete(key); },
  };
}
