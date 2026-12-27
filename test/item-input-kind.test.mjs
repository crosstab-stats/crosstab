/**
 * @file item-input-kind.test.mjs
 * #214 — `kind: 'item'`: a dialog that lists one of the calling plugin's own records.
 *
 * ## Why it is wiring rather than machinery
 *
 * Every piece already existed; nothing joined them:
 *
 *  - `services.itemsRead(pluginId, collection)` already returns a plugin's records scoped
 *    to its own owner token, built for verbs running outside a workspace mount.
 *  - `collections[].labelField` already names a record without the host learning the
 *    plugin's schema — it is what the sidebar inventory renders.
 *  - `level` already proves the pattern: enumerate at gather time so the pick lands in the
 *    recorded inputs and replays without re-prompting.
 *
 * What `choice` could never do is the reason this exists: its options are a literal array
 * in the manifest, parsed once at load, so it cannot name a record created five minutes
 * ago. `builtin-performance` shipped a free-text box for exactly that reason.
 *
 * ## The decision under test
 *
 * **The recorded value is the record's NAME.** Every other kind records something
 * human-meaningful (`variables` → column names, `level` → a category value), and a saved
 * script reading `{"rubric": "#6/8 hybrid midfielder"}` is editable by a person where an
 * opaque id is not. It is also what made this a drop-in: `builtin-performance` already
 * resolved by name, so the picker replaced the text box without changing one stored input.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { itemRowsFrom } = await import('../core/plugin-actions.js');

/** A manifest declaring one collection with a labelField and one without. */
const MANIFEST = {
  id: 'p1',
  name: 'Test plugin',
  collections: [
    { id: 'rubrics', label: 'Role profiles', labelField: 'name', scope: 'project' },
    { id: 'nameless', label: 'Nameless', scope: 'project' },
  ],
  menu: [],
};

/** Records in the shape `core/app.js~itemsRead` returns — `{id, fields, author}`. */
const RECORDS = {
  rubrics: [
    { id: 'rub2', fields: { name: 'Ball-playing centre back' }, author: null },
    { id: 'rub1', fields: { name: '#6/8 hybrid midfielder' }, author: null },
  ],
  nameless: [{ id: 'n1', fields: { whatever: 7 }, author: null }],
};

const labelFieldOf = (id) => MANIFEST.collections.find((c) => c.id === id)?.labelField ?? null;
const rows = (collection, records = RECORDS) =>
  itemRowsFrom(records[collection] ?? [], labelFieldOf(collection));

// =============================================================================
// Records → picker rows
// =============================================================================

test('records become picker rows labelled by the declared labelField', () => {
  assert.deepEqual(
    rows('rubrics').map((r) => r.label),
    ['#6/8 hybrid midfielder', 'Ball-playing centre back'],
    'sorted by label, not left in record order',
  );
});

test('the recorded VALUE is the name, which is what keeps a script readable', () => {
  const list = rows('rubrics');
  for (const r of list) assert.equal(r.value, r.label);
  assert.ok(!list.some((r) => /^rub\d/.test(r.value)), 'never the opaque id');
});

test('a collection with no labelField still lists, and says so in the label', () => {
  // Falling back to the id keeps the record selectable; the "(unnamed · …)" label is
  // deliberately ugly, because it is evidence the collection should declare a labelField
  // rather than a silent gap in the list.
  const list = rows('nameless');
  assert.equal(list.length, 1);
  assert.equal(list[0].value, 'n1');
  assert.match(list[0].label, /unnamed/);
});

test('a blank or whitespace name falls back rather than offering an empty row', () => {
  const list = rows('rubrics', { rubrics: [{ id: 'r1', fields: { name: '   ' }, author: null }] });
  assert.equal(list[0].value, 'r1', 'an unpickable blank row would be worse than an id');
});

test('an unknown or empty collection is empty, not an error', () => {
  assert.deepEqual(rows('nope'), []);
  assert.deepEqual(itemRowsFrom(null, 'name'), []);
});

test('NEGATIVE CONTROL: rows come from RECORDS, never from the manifest', () => {
  // Guards the whole file. The manifest declares `rubrics` either way, so a resolver that
  // listed DECLARATIONS instead of data would pass every test above against a plugin
  // holding nothing at all.
  assert.deepEqual(itemRowsFrom([], 'name'), [], 'no records, no rows');
  assert.equal(rows('rubrics').length, 2, 'two records, two rows');
});

// =============================================================================
// The gather branch
// =============================================================================

const SRC = readFileSync('core/plugin-actions.js', 'utf8');

test('an empty collection continues rather than cancelling the run', () => {
  // The plugin reports the empty case far better than a dialog can, because it knows what
  // the records ARE — "define a role profile in the Performance tab first" beats a picker
  // with nothing in it. So the branch falls through instead of returning null.
  const branch = SRC.slice(SRC.indexOf("} else if (kind === 'item') {"), SRC.indexOf("} else if (kind === 'file') {"));
  assert.ok(branch.length > 100, 'the item branch moved; this guard needs re-pointing');
  assert.match(branch, /out\[spec\.name\] = emptyVal\(\);\s*\n\s*continue;/,
    'an empty list must not abort the analysis');
});

test('the picker is bound to the calling plugin, so it cannot list another plugin\'s records', () => {
  // The owner token never reaches `gatherInputs` — the caller binds its own manifest in.
  // That makes "a plugin only ever reaches its own records" true by construction rather
  // than by a check somebody has to remember to write.
  assert.match(SRC, /\(c\) => this\.#itemRows\(manifest, c\)/);
  assert.match(SRC, /async function gatherInputs\(ui, specs, item, data, howto = null, itemRows = null\)/);
  const gather = SRC.slice(SRC.indexOf('async function gatherInputs('));
  assert.ok(!/itemsRead|ownerToken/.test(gather.slice(0, 6000)),
    'gatherInputs never sees an owner token');
});

// =============================================================================
// The plugin that uses it
// =============================================================================

const PLUGIN = readFileSync('plugins/builtin-performance/index.js', 'utf8');

test('builtin-performance asks for a picker over its own rubrics', () => {
  const items = [...PLUGIN.matchAll(/kind: 'item', collection: '(\w+)'/g)].map((m) => m[1]);
  assert.ok(items.length >= 2, 'the picker is used, not the old text box');
  // Both of its record kinds are pickable: role profiles, and the assessment rounds
  // added in #216. Every collection named must be one the plugin actually declares —
  // a typo here would silently produce an empty picker.
  const declared = new Set([...PLUGIN.matchAll(/^\s{6}id: '(\w+)',$/gm)].map((m) => m[1]));
  for (const c of new Set(items)) assert.ok(declared.has(c), `picks '${c}', which it does not declare`);
  assert.ok(new Set(items).has('rubrics'), 'the role profile picker is still there');
  assert.ok(!/name: 'rubric', kind: 'text'/.test(PLUGIN), 'the free-text box is gone');
});

test('switching to the picker changed no STORED input, which is the point', () => {
  // The plugin resolved its rubric by name and still does; `kind: 'item'` records a name.
  // A project or script saved against the text box replays unchanged. Worth a test because
  // the tempting alternative — record the id — would have silently broken every one of
  // them, and nothing would have failed until someone reopened an old project.
  assert.match(PLUGIN, /function resolveRubric\(rubrics, wanted\)/);
  assert.match(PLUGIN, /String\(r\.name\)\.trim\(\) === name/, 'still matched by name');
});
