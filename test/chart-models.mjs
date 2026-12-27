/**
 * @file chart-models.mjs
 * One plausible model per chart kind, shared by the tests that need all of them.
 *
 * Extracted from chart-options-consistency.test.mjs when a second file (the tick-label
 * sweep) needed the same set. Two copies would have drifted the moment a kind was added
 * to one and not the other, and the guard that a new kind must appear here only works
 * if "here" is a single place.
 */
/** A plausible model per kind — enough for `describe()` to decide its controls. */
const cats = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }];
const ser = (n) => Array.from({ length: n }, (_, i) => ({ key: `s${i}`, label: `S${i}`, values: [1, 2] }));
const grp = (n) => Array.from({ length: n }, (_, i) => ({ key: `g${i}`, label: `G${i}`, values: [1, 2, 3, 4, 5] }));

export const MODELS = {
  categorical: { kind: 'categorical', title: 'T', categories: cats, series: ser(2), counts: true },
  scatter: { kind: 'scatter', title: 'T', points: [{ x: 1, y: 2 }, { x: 2, y: 3 }, { x: 3, y: 5 }], trend: { slope: 1, intercept: 0, r2: 0.9 } },
  pie: { kind: 'pie', title: 'T', slices: [{ key: 'a', label: 'A', value: 3 }, { key: 'b', label: 'B', value: 1 }] },
  violin: { kind: 'violin', title: 'T', groups: grp(2) },
  dots: { kind: 'dots', title: 'T', groups: grp(2) },
  paired: { kind: 'paired', title: 'T', groups: grp(2), lines: [[1, 2]] },
  box: { kind: 'box', title: 'T', groups: grp(2) },
  histogram: { kind: 'histogram', title: 'T', values: [1, 2, 3, 4, 5, 6, 7, 8] },
  steps: { kind: 'steps', title: 'T', curves: [{ key: 'c', label: 'C', points: [{ t: 0, s: 1 }, { t: 1, s: 0.5 }] }] },
  band: {
    kind: 'band', title: 'T',
    series: [{ key: 's', label: 'S', points: [{ x: 0, y: 1, lo: 0.5, hi: 1.5 }, { x: 1, y: 2, lo: 1.6, hi: 2.4 }] }],
  },
  forest: { kind: 'forest', title: 'T', rows: [{ key: 'r', label: 'R', est: 1, lo: 0, hi: 2 }] },
  path: {
    kind: 'path', title: 'T', layout: 'mediation',
    nodes: [
      { key: 'x', label: 'X', role: 'x' },
      { key: 'm', label: 'M', role: 'm' },
      { key: 'y', label: 'Y', role: 'y' },
    ],
    paths: [{ from: 'x', to: 'm', label: 'a = .40' }, { from: 'm', to: 'y', label: 'b = .25' }],
  },
  dendrogram: {
    kind: 'dendrogram', title: 'T',
    leaves: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }, { key: 'c', label: 'C' }],
    // hclust's convention: negative is a leaf, positive an earlier step, both 1-based.
    merge: [-1, -2, -3, 1],
    height: [0.4, 1.2],
  },
  density: {
    kind: 'density', title: 'T',
    series: [{ key: 'post', label: 'Posterior', values: [1, 1.2, 1.4, 1.1, 1.6, 1.3, 1.5], lo: 1.05, hi: 1.55 }],
  },
  heatmap: {
    kind: 'heatmap', title: 'T',
    rows: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }],
    columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }],
    // Straddling zero, so the diverging default is the one exercised here.
    values: [1, -0.4, -0.4, 1],
    scale: { label: 'r' },
  },
  sced: { kind: 'sced', title: 'T', cases: [{ key: 'c', label: 'C', phases: [{ key: 'A', label: 'A', points: [{ t: 1, y: 2 }] }] }] },
  wordcloud: { kind: 'wordcloud', title: 'T', words: [{ text: 'a', weight: 3 }, { text: 'b', weight: 1 }] },
  tornado: {
    kind: 'tornado', title: 'T', baseline: 100,
    rows: [{ label: 'Rate', lo: 40, hi: 180 }, { label: 'Uptake', lo: 90, hi: 120 }],
    axes: { x: { title: 'NPV' } },
  },
};
