/**
 * @file embed-worker.js
 * Sentence embeddings, off the main thread (#240).
 *
 * ## Why a worker, and why in core
 *
 * The same two reasons `transcribe-worker.js` gives, and the first one was measured here
 * rather than assumed: `spike/code-suggest-spike.html`'s first run put ONNX on the main
 * thread and **froze the tab for minutes** — not slow, unresponsive, unpollable. A worker
 * is the feature's shape, not an optimisation.
 *
 * And it cannot live in a plugin: a sandbox frame is opaque-origin so it cannot create a
 * Worker at all (`createObjectURL` yields an unfetchable `blob:null/…`), and every CSP
 * tier there is `connect-src 'none'`, so it could not fetch the weights either. Core owns
 * the runtime; the plugin owns what a passage is and what to do with the answer.
 *
 * ## Why this model
 *
 * `all-MiniLM-L6-v2`, 22 MB, q8, mean-pooled and normalised — chosen by measurement twice
 * over, both recorded in `spike/RESULTS.md`:
 *
 *  - In the router spike, six embedders from 22 MB to 105 MB spanned 23–42% top-1 and
 *    **the smallest and oldest won**. Five times the parameters (bge-base) bought three
 *    points of top-3 and LOST two of top-1. Model size does not predict quality here.
 *  - In the code-suggestion spike it reached 83.4% recall@5 on thematic coding when
 *    combined with TF-IDF, at 8 ms per short passage and 154 ms per 172-word one.
 *
 * Normalised on the way out, so every consumer can use a dot product and none of them has
 * to remember to divide. {@link module:core/embed} relies on that.
 */

/* global self */

/** Pinned, like every other runtime this project loads. Overridden by the host for a
 * vendored/air-gapped build — the worker never decides where its code comes from. */
let LIB_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.1';

/** The one embedder. A second would need its own measurement, not a dropdown. */
const MODEL = 'Xenova/all-MiniLM-L6-v2';

/** Air-gap overrides, null in CDN mode (#201). Applied the moment the library exists,
 * because `env` is the library's own object. */
let ORT_WASM_PATHS = null;
let MODEL_PATH = null;

let lib = null;
let pipe = null;

const post = (type, payload) => self.postMessage({ type, ...payload });

async function loadLib() {
  if (lib) return lib;
  lib = await import(/* @vite-ignore */ LIB_URL);
  // Both must be set BEFORE any pipeline is built: transformers.js applies its own
  // jsDelivr default only while `wasmPaths` is unset, and resolves a model id against
  // `localModelPath` at from_pretrained time.
  if (ORT_WASM_PATHS && lib.env?.backends?.onnx?.wasm) {
    lib.env.backends.onnx.wasm.wasmPaths = { ...ORT_WASM_PATHS };
  }
  if (MODEL_PATH && lib.env) {
    lib.env.allowLocalModels = true;
    lib.env.localModelPath = MODEL_PATH;
    // The point of an air-gapped build: a missing local file must FAIL rather than
    // quietly succeed over the network months later on a machine that does have one.
    lib.env.allowRemoteModels = false;
  }
  return lib;
}

async function getPipe() {
  if (pipe) return pipe;
  const t = await loadLib();
  pipe = await t.pipeline('feature-extraction', MODEL, {
    device: 'wasm',
    dtype: 'q8',
    progress_callback: (p) => {
      if (p?.status === 'progress' && p.total) {
        post('progress', { stage: 'model', file: p.file, loaded: p.loaded, total: p.total });
      }
    },
  });
  return pipe;
}

/**
 * Embed a batch, returning plain arrays.
 *
 * One tensor comes back for the whole batch and is sliced per row. `Array.from` rather
 * than the tensor's own typed view: the view is a window onto one big buffer that the
 * next call reuses, so keeping it would hand every caller the same silently-changing
 * numbers. Measured cost of the copy is noise against the inference.
 */
async function embedBatch(texts) {
  const p = await getPipe();
  const out = await p(texts, { pooling: 'mean', normalize: true });
  const [n, d] = out.dims;
  const flat = out.data;
  const vecs = [];
  for (let i = 0; i < n; i++) vecs.push(Array.from(flat.subarray(i * d, (i + 1) * d)));
  return vecs;
}

/**
 * How many passages go to the model at once.
 *
 * Not a throughput knob — a RESPONSIVENESS one. Everything in a batch is one synchronous
 * run inside this worker, so the batch size is how long `cancel` and a progress report
 * have to wait. 16 of the longest realistic passage is well under a second on the
 * hardware measured.
 */
const BATCH = 16;

let cancelled = false;

self.onmessage = async (e) => {
  const { type, id } = e.data || {};
  if (type === 'config') {
    if (e.data.libUrl) LIB_URL = e.data.libUrl;
    if (e.data.ortWasmPaths) ORT_WASM_PATHS = e.data.ortWasmPaths;
    if (e.data.modelPath) MODEL_PATH = e.data.modelPath;
    return;
  }
  if (type === 'cancel') { cancelled = true; return; }
  if (type !== 'embed') return;

  cancelled = false;
  const texts = e.data.texts || [];
  try {
    const vectors = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      if (cancelled) { post('cancelled', { id }); return; }
      vectors.push(...await embedBatch(texts.slice(i, i + BATCH)));
      // After the batch, not before: a report of "0 done" before any work is a report
      // about nothing, and the host's first poll would read it as a stall.
      post('batch', { id, done: vectors.length, total: texts.length });
    }
    post('done', { id, vectors });
  } catch (err) {
    post('error', { id, message: String(err?.message || err) });
  }
};
