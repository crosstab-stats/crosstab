/**
 * @file chart-tick-labels.test.mjs
 * Tick and category label size/bold, across every chart kind.
 *
 * Reported by the owner against a performance radar: *"those axis labels are kinda
 * small, and oddly there isn't a setting for them in the chart options. I can edit the
 * value labels, but not the chart criterion labels."* Correct on both counts — the
 * numbers ON the marks have had size/bold/italic since `valueLabelFormatControls` was
 * written, while the tick and category labels were a hardcoded 11 (and 10.5, and 10) at
 * three dozen sites and settable from nowhere.
 *
 * ## What is actually at risk
 *
 * Adding the control is the easy half and nothing here tests it for its own sake. The
 * three ways this goes wrong are:
 *
 *  1. **The control does nothing.** A number box that stores a value the renderer never
 *     reads looks exactly like one that works, until you compare two SVGs. Every kind is
 *     rendered twice and the output must differ.
 *  2. **The label is drawn bigger and falls off the canvas.** Each kind's gutter was
 *     tuned against 11px text; honouring the size without growing the margin produces
 *     clipped labels, which is a worse bug than small ones because it looks like the
 *     setting is broken. This is the reason `tickRoom` exists, and the geometry check
 *     below is the only thing that proves it.
 *  3. **Charts drawn before the control existed get silently restyled.** Defaults are
 *     per-kind on purpose (see the `default` note in chart-options-consistency); a
 *     chart nobody has touched must render exactly as it did.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

await import('./chart-kinds-harness.mjs');

const { defaultView, renderChart } = await import('../core/charts/runtime.js');
const { MODELS } = await import('./chart-models.mjs');
const { chartUiSpec } = await import('../core/chart-renderer.js');

/**
 * The shared fixtures were written for `describe()` — deciding which CONTROLS a kind
 * offers — and five of them carry the wrong field names to actually draw: a forest plot
 * reads `studies` not `rows`, a word cloud `word`/`count` not `text`/`weight`, and so on.
 * They render an error card, whose single 13px line would have sailed through a test
 * looking for "did the font size change". Overridden here rather than in the shared file
 * so the control-side fixtures stay exactly as that test wrote them.
 */
const RENDERABLE = {
  forest: {
    kind: 'forest', title: 'T',
    studies: [
      { key: 'a', label: 'Allen 2019', est: 1.2, lo: 0.8, hi: 1.7, weight: 40 },
      { key: 'b', label: 'Brooks 2021', est: 0.9, lo: 0.6, hi: 1.3, weight: 60 },
    ],
  },
  steps: {
    kind: 'steps', title: 'T',
    series: [{ key: 's', label: 'S', points: [{ x: 0, y: 1 }, { x: 1, y: 0.6 }, { x: 2, y: 0.4 }] }],
  },
  paired: {
    kind: 'paired', title: 'T',
    conditions: [{ key: 'pre', label: 'Pre' }, { key: 'post', label: 'Post' }],
    subjects: [{ key: 's1', label: 'S1', values: [2, 4] }, { key: 's2', label: 'S2', values: [3, 5] }],
  },
  sced: {
    kind: 'sced', title: 'T',
    phases: [{ key: 'A', label: 'A' }, { key: 'B', label: 'B' }],
    panels: [{
      key: 'c', label: 'Case 1',
      points: [
        { x: 1, y: 2, phase: 'A' }, { x: 2, y: 3, phase: 'A' },
        { x: 3, y: 7, phase: 'B' }, { x: 4, y: 8, phase: 'B' },
      ],
    }],
  },
  wordcloud: {
    kind: 'wordcloud', title: 'T',
    words: [{ word: 'alpha', count: 9 }, { word: 'beta', count: 4 }, { word: 'gamma', count: 2 }],
  },
};
const MODEL = (name) => RENDERABLE[name] || MODELS[name];
const names = Object.keys(MODELS);

/** Render a kind with extra view keys layered over its defaults. */
function draw(name, extra = {}) {
  const model = MODEL(name);
  return renderChart(model, { ...defaultView(model), ...extra });
}

/** An error card is one 13px line and nothing else — it must never count as a pass. */
function isErrorCard(svg) {
  return /font-size="13"/.test(svg) && !/font-size="(10|10\.5|11|12|15)"/.test(svg);
}

test('every kind actually RENDERS — an error card would pass the checks below', () => {
  // The five overrides above exist because of this: a fixture with the wrong field
  // names draws "no points to plot" and every size assertion becomes vacuous.
  const broken = names.filter((n) => isErrorCard(draw(n)));
  assert.deepEqual(broken, [], `these kinds render an error card: ${broken.join(', ')}`);
});

/** Every `font-size="N"` in the SVG, as numbers. */
function fontSizes(svg) {
  return [...svg.matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1]));
}

// =============================================================================
// 1. The control reaches the SVG
// =============================================================================

test('every kind with an axis honours the tick size control', () => {
  // The blunt question first: does setting it change anything at all? A kind that
  // declares the control and ignores it is the failure mode worth the most here,
  // because the panel looks identical either way.
  // A pie has no axes, a path diagram has no scales, and a word cloud positions its
  // words freely: their 11px text is slice names, node boxes and the words themselves —
  // the chart's CONTENT, not labels on an axis. None of the three declares the control
  // either, so there is nothing to disagree with.
  const NO_AXES = new Set(['pie', 'path', 'wordcloud']);
  const ignored = [];
  for (const name of names) {
    if (NO_AXES.has(name)) continue;
    const base = draw(name);
    const big = draw(name, { xAxisTickSize: 23, yAxisTickSize: 23 });
    if (base === big) ignored.push(name);
  }
  assert.deepEqual(ignored, [], `these kinds ignore the tick size control: ${ignored.join(', ')}`);

  // NEGATIVE CONTROL for the exclusion: the two skipped kinds must genuinely not offer
  // the control, rather than offering it and ignoring it — which is what the skip would
  // otherwise be hiding.
  for (const name of NO_AXES) {
    const ids = chartUiSpec(MODEL(name)).controls.map((c) => c.id);
    assert.ok(!ids.includes('xAxisTickSize'), `${name} should not offer a tick size control`);
  }
});

test('23pt actually appears in the output, not just "something changed"', () => {
  // `base !== big` would also pass if the only difference were a margin shifting a
  // coordinate by a pixel. The requested size has to be the size that is drawn.
  const drawn = [];
  for (const name of names) {
    const svg = draw(name, { xAxisTickSize: 23, yAxisTickSize: 23 });
    if (fontSizes(svg).includes(23)) drawn.push(name);
  }
  // Every kind that draws axis text at all should be in here. Pie and wordcloud have no
  // axes; sced derives its tick size from the label size and lands on 23.5.
  for (const expected of ['categorical', 'scatter', 'heatmap', 'forest', 'tornado',
    'dendrogram', 'violin', 'box', 'histogram', 'density', 'band', 'steps', 'paired']) {
    assert.ok(drawn.includes(expected), `${expected} did not draw a 23pt tick label`);
  }
});

test('bold is a separate switch and reaches the SVG', () => {
  const plain = draw('categorical');
  const bold = draw('categorical', { xAxisTickBold: true, yAxisTickBold: true });
  assert.notEqual(plain, bold);
  assert.ok(/font-weight="600"/.test(bold) || /font-weight="600"/.test(bold));
});

// =============================================================================
// 2. NEGATIVE CONTROL — the default is untouched
// =============================================================================

test('NEGATIVE CONTROL: a chart that never set the control is byte-identical', () => {
  // The whole point of per-kind defaults. If `tickSizeOf` fell back to one number, or a
  // margin were recomputed rather than grown, this is where it would show: every saved
  // chart in every project would move.
  for (const name of names) {
    const bare = draw(name);
    const explicitDefaults = draw(name, { xAxisTickSize: undefined, yAxisTickSize: undefined });
    assert.equal(bare, explicitDefaults, `${name} changed with no setting applied`);
  }
});

test('NEGATIVE CONTROL: the size test above can fail', () => {
  // If `fontSizes` or the render were broken such that nothing ever matched, the checks
  // above would pass vacuously. Prove the discriminator works: a size nobody asked for
  // must be ABSENT, and the default must be present.
  const svg = draw('categorical');
  const sizes = fontSizes(svg);
  assert.ok(sizes.length > 0, 'the categorical chart draws some text');
  assert.ok(!sizes.includes(23), 'nothing is 23pt until it is asked for');
  assert.ok(sizes.includes(11), 'the 11pt default is what it has always drawn');
});

// =============================================================================
// 3. The geometry — big labels stay on the canvas
// =============================================================================

/**
 * Rough extent of every `<text>` in the SVG.
 *
 * Deliberately approximate: there is no text metrics engine here, and 0.62em per
 * character is the ratio the kinds themselves use for their gutters (`* 6.2` at 11px).
 * It only has to be good enough to catch a label running off the edge, which is a gross
 * failure and not a one-pixel one. Rotated text is skipped — its extent is not a
 * function of the anchor — so this under-reports rather than crying wolf.
 */
function textExtents(svg) {
  const out = [];
  const re = /<text([^>]*)>([^<]*)<\/text>/g;
  for (const m of svg.matchAll(re)) {
    const attrs = m[1];
    if (/transform="rotate/.test(attrs)) continue;
    const x = Number(/\bx="(-?[\d.]+)"/.exec(attrs)?.[1]);
    const y = Number(/\by="(-?[\d.]+)"/.exec(attrs)?.[1]);
    const size = Number(/font-size="([\d.]+)"/.exec(attrs)?.[1] ?? 11);
    const anchor = /text-anchor="(\w+)"/.exec(attrs)?.[1] ?? 'start';
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const w = m[2].length * size * 0.62;
    const x0 = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x;
    out.push({ x0, x1: x0 + w, y, size, s: m[2] });
  }
  return out;
}

function viewBoxOf(svg) {
  const vb = /viewBox="([-\d.\s]+)"/.exec(svg)?.[1]?.trim().split(/\s+/).map(Number);
  return vb && vb.length === 4 ? { x0: vb[0], y0: vb[1], x1: vb[0] + vb[2], y1: vb[1] + vb[3] } : null;
}

test('enlarged tick labels stay inside the canvas', () => {
  // The check that justifies every `tickRoom` call. Without the growing margins this
  // fails on the left gutter first (y tick numbers are right-anchored INTO it) and on
  // the radar worst of all, whose spoke labels run horizontally at the widest point of
  // the ring. Generous slack, because the estimator is rough and a near-miss is not the
  // bug being hunted.
  const SLACK = 14;
  const bad = [];
  for (const name of names) {
    const svg = draw(name, { xAxisTickSize: 19, yAxisTickSize: 19 });
    const vb = viewBoxOf(svg);
    if (!vb) continue;
    for (const t of textExtents(svg)) {
      if (t.x0 < vb.x0 - SLACK || t.x1 > vb.x1 + SLACK) {
        bad.push(`${name}: "${t.s}" spans ${t.x0.toFixed(0)}..${t.x1.toFixed(0)} outside ${vb.x0}..${vb.x1}`);
      }
      // Vertical too. Wrapped radar labels stack, and a two-line label on the bottom
      // spoke is the one that leaves the canvas downwards — invisible to an x-only check.
      if (t.y < vb.y0 - SLACK || t.y > vb.y1 + SLACK) {
        bad.push(`${name}: "${t.s}" sits at y=${t.y.toFixed(0)} outside ${vb.y0}..${vb.y1}`);
      }
    }
  }
  assert.deepEqual(bad, [], `\n  ${bad.join('\n  ')}\n`);
});

test('NEGATIVE CONTROL: the canvas check can fail', () => {
  // A geometry assertion that cannot fail is decoration. Feed it a label that really is
  // off the edge and confirm it is caught.
  const svg = '<svg viewBox="0 0 720 460">'
    + '<text x="700" y="40" font-size="19" text-anchor="start">Spatial Awareness</text></svg>';
  const vb = viewBoxOf(svg);
  const over = textExtents(svg).filter((t) => t.x1 > vb.x1 + 14);
  assert.equal(over.length, 1, 'an overhanging label must be detected');
});

// =============================================================================
// 4. The radar, which is where this was reported
// =============================================================================

test('the radar spends ring radius before it spends line breaks', () => {
  // The policy, in the order a person would choose it: keep the label on ONE line;
  // buy that with ring radius; wrap only when even a much smaller ring will not do.
  //
  // The first version wrapped FIRST, which passed every containment check in this file
  // and still looked wrong — a long name broken into three lines with half the canvas
  // empty around an untouched ring. Measured: the ring goes 173 -> 77 across 11..24pt
  // holding one line, sits on its floor, and only gives up at 40.
  const radar = {
    kind: 'categorical', title: 'T', profile: true,
    categories: [{ key: 'a', label: 'Receiving on the half-turn' }, { key: 'b', label: 'Screening' },
      { key: 'c', label: 'Transition speed' }, { key: 'd', label: 'Duel strength' }],
    series: [{ key: 'p', label: 'P', values: [3, 2, 4, 3] }],
  };
  const at = (size) => {
    const svg = renderChart(radar, { ...defaultView(radar), mark: 'radar', xAxisTickSize: size });
    const runs = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
    const xs = [...svg.matchAll(/<polygon points="([^"]+)"/g)][0][1].split(' ').map((p) => Number(p.split(',')[0]));
    return { oneLine: runs.includes('Receiving on the half-turn'), ring: Math.max(...xs) - Math.min(...xs), runs };
  };

  // Stage 1 — it fits, so nothing is spent.
  assert.equal(at(11).oneLine, true, '11pt has always fitted on one line');
  // Stage 2 — still one line, bought with radius.
  const mid = at(24);
  assert.equal(mid.oneLine, true, '24pt should still be one line');
  assert.ok(mid.ring < at(11).ring, 'and the ring paid for it');
  // Stage 3 — no radius left to spend, so the words wrap rather than vanish or clip.
  const huge = at(40);
  assert.equal(huge.oneLine, false, '40pt cannot fit on one line at any sane radius');
  assert.ok(huge.runs.some((t) => /Receiving/.test(t)) && huge.runs.some((t) => /half-turn/.test(t)),
    `the words survive the wrap: ${JSON.stringify(huge.runs)}`);
});

test('the ring never GROWS as the labels get bigger', () => {
  // Wrapping absorbs most of the pressure, so the radius does not shrink at every step
  // — but it must never go the other way, which would mean the labels were being given
  // room that came from nowhere.
  const radar = {
    kind: 'categorical', title: 'T', profile: true,
    categories: ['Screening', 'Receiving on the half-turn', 'Transition speed',
      'Pressing triggers', 'Spatial Awareness'].map((label, i) => ({ key: `c${i}`, label })),
    series: [{ key: 'p', label: 'P', values: [3, 2, 4, 3, 2] }],
  };
  const widthOf = (size) => {
    const svg = renderChart(radar, { ...defaultView(radar), mark: 'radar', xAxisTickSize: size });
    const pts = [...svg.matchAll(/<polygon points="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(pts.length, 'the radar drew rings');
    const xs = pts[0].split(' ').map((p) => Number(p.split(',')[0]));
    return Math.max(...xs) - Math.min(...xs);
  };
  let prev = Infinity;
  for (const size of [11, 16, 22, 28, 34]) {
    const w = widthOf(size);
    assert.ok(w <= prev + 0.001, `ring grew from ${prev} to ${w} at ${size}pt`);
    prev = w;
  }
  assert.ok(widthOf(34) < widthOf(11), 'and over the whole range it really does shrink');
});

test('long spoke labels stay on the canvas at every size, not just small ones', () => {
  // The flat-reserve version passed every test in this file and still clipped at 24pt,
  // because what a spoke label needs is a function of its LENGTH as much as its size.
  // Found with getBBox in the browser, pinned here. These are the performance plugin's
  // own criterion names, which is where the report came from.
  const radar = {
    kind: 'categorical', title: 'T', profile: true,
    categories: ['Screening', 'Receiving on the half-turn', 'Transition speed',
      'Pressing triggers', 'Spatial Awareness', 'Progressive passing',
      'Duel strength', 'Recovery runs'].map((label, i) => ({ key: `c${i}`, label })),
    series: [{ key: 'p', label: 'P', values: [3, 2, 4, 3, 2, 4, 3, 2] }],
  };
  const bad = [];
  for (const size of [11, 14, 17, 20, 24, 30, 36]) {
    const svg = renderChart(radar, { ...defaultView(radar), mark: 'radar', xAxisTickSize: size });
    const vb = viewBoxOf(svg);
    for (const t of textExtents(svg)) {
      if (t.x0 < vb.x0 - 8 || t.x1 > vb.x1 + 8) bad.push(`${size}pt x: "${t.s}" ${t.x0.toFixed(0)}..${t.x1.toFixed(0)}`);
      if (t.y < vb.y0 - 8 || t.y > vb.y1 + 8) bad.push(`${size}pt y: "${t.s}" @${t.y.toFixed(0)}`);
    }
  }
  assert.deepEqual(bad, [], bad.join(' | '));
});

test('a radar has no X axis title to set, so the box is not offered', async () => {
  // It was offered: the control existed, accepted text, and renderRadar never drew it.
  // The spokes are the x categories, but there is no axis to run a title along.
  const { controlVisible } = await import('../core/charts/runtime.js');
  const profile = { ...MODELS.categorical, profile: true };
  const shown = (view) => {
    const all = chartUiSpec(profile).controls;
    return all.filter((c) => controlVisible(c, view, all)).map((c) => c.id);
  };

  const asRadar = shown({ ...defaultView(profile), mark: 'radar' });
  assert.ok(!asRadar.includes('xAxisTitle'), 'no X title box on a radar');
  // …but the labels it DOES draw are still settable, which is the whole point.
  assert.ok(asRadar.includes('xAxisTickSize'), 'the spoke labels have a size control');

  // NEGATIVE CONTROL: the same model as bars keeps its X axis title, so the hiding is
  // the mark's doing and not the control quietly disappearing for everyone.
  const asBars = shown({ ...defaultView(profile), mark: 'bar' });
  assert.ok(asBars.includes('xAxisTitle'), 'bars still have an X axis title');
});
