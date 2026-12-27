/**
 * @file plugin-disciplines.test.mjs
 * The discipline labels that build the plugin picker's dropdown (#230).
 *
 * `plugin-picker.js` builds its filter from `[...new Set(list.flatMap(p => p.disciplines))]`,
 * so the dropdown is literally the union of whatever the manifests happen to say. Two
 * spellings of one field are therefore two one-item groups rather than one useful
 * shortlist, and nothing anywhere notices — the picker renders both perfectly.
 *
 * That had already happened: `builtin-performance` said `Kinesiology & Sport Science`
 * and `builtin-changepoint` said `Sport Science`, the second being drift introduced
 * three commits earlier while building the changepoint plugin. Both are now
 * `Sport Performance Analysis`.
 *
 * ## Why no general "every label must be shared" rule
 *
 * Tempting, and it would catch the next one — but several existing labels are genuinely
 * singletons (`Wildlife Biology`, `Nursing`) and are not wrong, just narrow. A rule
 * that fails on correct data gets an allowlist, then gets ignored, then gets deleted.
 * This pins the specific invariant that was asked for and the retired spellings that
 * caused it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';

/** Every plugin's declared disciplines, read from source without importing it. */
function disciplinesByPlugin() {
  const out = new Map();
  for (const dir of readdirSync('plugins')) {
    const file = `plugins/${dir}/index.js`;
    if (!existsSync(file)) continue;
    const src = readFileSync(file, 'utf8');
    const m = /^\s*disciplines: \[([\s\S]*?)\],\s*$/m.exec(src);
    if (!m) continue; // general-purpose infrastructure carries none, deliberately
    // BOTH quote styles. A single-quote-only reader splits "Women's & Gender Studies"
    // in half at the apostrophe and then reports the halves as malformed data — which
    // it did, and the data was fine. A reader that can misread its input will blame
    // the input.
    out.set(dir, [...m[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((x) => x[1] ?? x[2]));
  }
  return out;
}

const BY_PLUGIN = disciplinesByPlugin();
const ALL = [...BY_PLUGIN.values()].flat();

test('the field has ONE label, and it names a real group', () => {
  const LABEL = 'Sport Performance Analysis';
  const tagged = [...BY_PLUGIN].filter(([, ds]) => ds.includes(LABEL)).map(([k]) => k);
  // A shortlist, not a singleton and not everything — if it were every plugin the
  // filter would sort nothing, which is the other way to make the dropdown useless.
  assert.ok(tagged.length >= 10, `only ${tagged.length} plugins tagged`);
  assert.ok(tagged.length < BY_PLUGIN.size, 'not every plugin — then it sorts nothing');
  // The ones a reader would be most surprised to miss.
  for (const must of ['builtin-performance', 'builtin-changepoint', 'builtin-multilevel',
    'builtin-sna', 'builtin-factor', 'builtin-agreement']) {
    assert.ok(tagged.includes(must), `${must} should be recommended for this field`);
  }
});

test('the retired spellings are gone and stay gone', () => {
  // Both existed simultaneously, which is what split the dropdown.
  for (const retired of ['Sport Science', 'Kinesiology & Sport Science']) {
    const users = [...BY_PLUGIN].filter(([, ds]) => ds.includes(retired)).map(([k]) => k);
    assert.deepEqual(users, [], `${retired} is retired in favour of Sport Performance Analysis`);
  }
});

test('NEGATIVE CONTROL: the reader actually reads labels', () => {
  // Every assertion above is about absence, and absence passes trivially if the
  // extractor returns nothing. Prove it returns real data first.
  assert.ok(BY_PLUGIN.size > 30, `expected many plugins with disciplines, got ${BY_PLUGIN.size}`);
  assert.ok(ALL.includes('Sociology') && ALL.includes('Public Health'),
    'unrelated labels are still read, so the retired-spelling check means something');
  // The apostrophe case specifically, since getting it wrong looked like bad data.
  assert.ok(ALL.includes("Women's & Gender Studies"),
    'a double-quoted label with an apostrophe reads as ONE label');
  const perf = BY_PLUGIN.get('builtin-performance');
  assert.ok(perf && perf.length > 1, 'a multi-label plugin parses as several labels');
});

test('general-purpose plugins carry no discipline, on purpose', () => {
  // Codecs, exporters, the chart engine, plain regression: relevant to every field, so
  // tagging them for one would be a lie and tagging them for all would be noise. This
  // is a real pattern rather than an oversight — it holds for 19 of the 66 plugins —
  // and it is pinned so the next sweep does not "fix" it.
  for (const universal of ['builtin-charts', 'builtin-csv-codec', 'builtin-regression',
    'builtin-descriptives', 'builtin-plots']) {
    assert.ok(!BY_PLUGIN.has(universal), `${universal} should stay discipline-neutral`);
  }
});

test('no label is blank, padded, or duplicated within one plugin', () => {
  for (const [name, ds] of BY_PLUGIN) {
    for (const d of ds) {
      assert.equal(d, d.trim(), `${name}: "${d}" has stray whitespace`);
      assert.ok(d.length > 2, `${name}: "${d}" is too short to be a field`);
    }
    assert.equal(new Set(ds).size, ds.length, `${name} lists a discipline twice`);
  }
});
