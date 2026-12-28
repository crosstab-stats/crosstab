/**
 * @file ml-backends.js
 * What machine-learning hardware this browser will actually give us.
 *
 * One owner, two consumers: the Versions screen (#234) reports it, and
 * `spike/llm-router-spike.html` selects against it. A second copy of this probe in the
 * spike would be a probe that disagrees with the thing it is meant to be measuring.
 *
 * ## Why this is worth reporting at all
 *
 * The device story for on-device models is not knowable from a user agent string. WebGPU
 * shipped broadly; **WebNN — the standard that actually reaches an NPU, and the only one
 * with a `deviceType: 'npu'` — has not**, and is flag-gated even where it exists. Apple's
 * Neural Engine has no public low-level API at all, natively or otherwise, so "my phone
 * has a neural chip" and "the browser can use it" are separate questions with different
 * answers. The only honest way to know is to ask the device in front of you, which is why
 * this ships in the app rather than living in a compatibility table someone maintains.
 *
 * ## Rules
 *
 * Never throws, never blocks for long, and never claims a capability it did not
 * construct. `navigator.ml` merely existing does not mean an NPU context can be created —
 * so each device type is probed by actually creating one, and the failure is recorded
 * verbatim rather than flattened to "no".
 */

/** How long any single probe may take before it is reported as a timeout. */
const PROBE_MS = 4000;

/** Resolve `p`, or `{ error }` after {@link PROBE_MS}. Never rejects. */
async function bounded(p) {
  let timer;
  const timeout = new Promise((res) => { timer = setTimeout(() => res({ timedOut: true }), PROBE_MS); });
  try {
    return await Promise.race([p, timeout]);
  } catch (e) {
    return { error: `${e?.name || 'Error'}: ${String(e?.message || e).slice(0, 120)}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * WebGPU: present, and what adapter.
 *
 * `maxStorageBufferBindingSize` is reported because it is the limit that decides whether
 * a given model can run at all — a weight tensor larger than it cannot be bound, and the
 * failure arrives as an opaque validation error partway through loading rather than as a
 * refusal up front.
 */
async function probeWebGPU() {
  if (typeof navigator === 'undefined' || !navigator.gpu) return { available: false, why: 'navigator.gpu is absent' };
  const got = await bounded((async () => {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { available: false, why: 'no adapter (software rendering, or blocked)' };
    const info = adapter.info || {};
    return {
      available: true,
      vendor: info.vendor || '(not disclosed)',
      architecture: info.architecture || '',
      maxBufferMB: Math.round((adapter.limits?.maxBufferSize || 0) / 1048576),
      maxStorageBindingMB: Math.round((adapter.limits?.maxStorageBufferBindingSize || 0) / 1048576),
      fp16: !!adapter.features?.has?.('shader-f16'),
    };
  })());
  if (got?.timedOut) return { available: false, why: 'the adapter request did not return' };
  if (got?.error) return { available: false, why: got.error };
  return got;
}

/**
 * WebNN, per device type — the only route to an NPU.
 *
 * Each type is probed by CONSTRUCTING a context. The API's presence says nothing: a
 * browser can expose `navigator.ml` and still refuse `npu` because no driver backs it,
 * and that refusal is the answer we want recorded.
 */
async function probeWebNN() {
  if (typeof navigator === 'undefined' || !navigator.ml) {
    return { available: false, why: 'navigator.ml is absent (WebNN not shipped or not enabled)', devices: {} };
  }
  const devices = {};
  for (const deviceType of ['cpu', 'gpu', 'npu']) {
    // eslint-disable-next-line no-await-in-loop -- three probes, each bounded; order aids reading
    const got = await bounded((async () => {
      await navigator.ml.createContext({ deviceType });
      return { ok: true };
    })());
    if (got?.ok) devices[deviceType] = 'available';
    else if (got?.timedOut) devices[deviceType] = 'no answer';
    else devices[deviceType] = got?.error || 'refused';
  }
  return { available: true, devices };
}

/** The WASM backend's two multipliers: SIMD and threads. Threads need cross-origin
 *  isolation, which is the single most common reason a device is unexpectedly slow. */
function probeWasm() {
  let simd = false;
  try {
    // The canonical 'does this validate' probe: a module whose body uses v128.
    simd = WebAssembly.validate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
      10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ]));
  } catch { /* an engine that throws here simply has no SIMD */ }
  const isolated = typeof crossOriginIsolated === 'boolean' ? crossOriginIsolated : false;
  return {
    simd,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    crossOriginIsolated: isolated,
    // What transformers.js can actually use. SharedArrayBuffer without isolation is the
    // trap: the constructor exists, threads do not.
    threads: isolated && typeof SharedArrayBuffer !== 'undefined',
    cores: typeof navigator !== 'undefined' ? (navigator.hardwareConcurrency || null) : null,
    // Chrome-only, coarse (capped at 8), and absent on Safari — reported as null rather
    // than guessed, because "unknown" and "low" are different planning answers.
    deviceMemoryGB: typeof navigator !== 'undefined' ? (navigator.deviceMemory ?? null) : null,
  };
}

/**
 * Everything, in one object.
 *
 * @returns {Promise<{webgpu: object, webnn: object, wasm: object, recommended: string}>}
 */
export async function mlBackends() {
  const [webgpu, webnn] = await Promise.all([probeWebGPU(), probeWebNN()]);
  const wasm = probeWasm();
  return { webgpu, webnn, wasm, recommended: recommendDevice({ webgpu, webnn, wasm }) };
}

/**
 * Which transformers.js `device` to reach for first.
 *
 * NPU over GPU over WASM, which is the throughput order — **but note what this does not
 * say.** It is a ranking of compute, and compute is not what dominated the one real
 * measurement this project has: whisper was 3.9 s to first use on WASM q8 against 50.9 s
 * on WebGPU q4, because the cost was loading weights, not running them. For short
 * structured output the same is likely true. Treat this as a starting point for a
 * measurement, never as a conclusion.
 */
export function recommendDevice({ webgpu, webnn, wasm }) {
  if (webnn?.devices?.npu === 'available') return 'webnn-npu';
  if (webgpu?.available) return 'webgpu';
  return wasm?.threads ? 'wasm (threaded)' : 'wasm (single-threaded)';
}

/**
 * The same thing as lines of text, for the Versions screen's paste.
 *
 * @param {object} b from {@link mlBackends}
 * @returns {string[]}
 */
export function mlBackendLines(b) {
  const out = [];
  const g = b?.webgpu || {};
  out.push(g.available
    ? `WebGPU: ${g.vendor}${g.architecture ? ` (${g.architecture})` : ''}, max buffer ${g.maxBufferMB} MB${g.fp16 ? ', fp16' : ''}`
    : `WebGPU: not available — ${g.why || 'unknown'}`);

  const n = b?.webnn || {};
  if (!n.available) {
    out.push(`WebNN: not available — ${n.why || 'unknown'}`);
  } else {
    const d = n.devices || {};
    out.push(`WebNN: present — ${['cpu', 'gpu', 'npu'].map((k) => `${k} ${d[k] === 'available' ? 'yes' : 'no'}`).join(', ')}`);
    for (const k of ['cpu', 'gpu', 'npu']) {
      if (d[k] && d[k] !== 'available') out.push(`  WebNN ${k}: ${d[k]}`);
    }
  }

  const w = b?.wasm || {};
  out.push(`WASM: SIMD ${w.simd ? 'yes' : 'no'}, threads ${w.threads ? 'yes' : 'no'}`
    + `${w.sharedArrayBuffer && !w.crossOriginIsolated ? ' (SharedArrayBuffer present but not isolated)' : ''}`);
  out.push(`CPU cores: ${w.cores ?? 'unknown'}`
    + (w.deviceMemoryGB != null ? `, device memory ≥ ${w.deviceMemoryGB} GB` : ', device memory not reported'));
  out.push(`Fastest backend offered: ${b?.recommended || 'unknown'}`);
  return out;
}
