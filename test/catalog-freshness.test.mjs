/**
 * @file catalog-freshness.test.mjs
 * Picker metadata changed in a manifest, and nothing made the devices notice.
 *
 * ## The bug this exists for
 *
 * `PluginManager#list()` reads `category`, `keywords` and `disciplines` **only** from the
 * persisted catalog in localStorage — never from the loaded manifest, because most
 * entries in the picker are not loaded. So editing a built-in's `disciplines` changes
 * nothing on any device that already has a catalog. The only thing that refreshes one is
 * `CATALOG_VERSION`, bumped by hand.
 *
 * Nineteen plugins gained `'Sport Performance Analysis'` in one sweep. The constant was
 * not bumped for it — it moved nine minutes later for an unrelated reason (a new plugin
 * arriving), which happened to cover the sweep. That is luck, not design, and the
 * symptom when the luck runs out is quiet and specific: the launcher's
 * "Recommended for <field>" group silently under-reports, and the plugins that *are*
 * missing look like plugins that were never filed under that field. It is invisible on
 * the machine of whoever made the change, because their catalog is fresh.
 *
 * ## What this does
 *
 * Fingerprints the picker-visible metadata across every bundled plugin. When the
 * fingerprint moves, this test fails and tells you to bump `CATALOG_VERSION` — which is
 * the entire remedy. Both values are then updated in the same commit, which is also the
 * record of what changed.
 *
 * Deliberately narrow. It covers the four fields the picker renders and filters on, not
 * every manifest field: a guard that fires on any edit to any `index.js` would be noise,
 * and noise is how a guard gets an exemption written for it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The fields `PluginManager#list()` serves from the catalog AND the picker then reads.
 * `rPackages` is catalogued too but drives prefetching rather than anything on screen,
 * and `menu`/`collections` are structural; a stale copy of those is a different bug
 * with a different fix.
 */
const WATCHED = ['category', 'keywords', 'disciplines', 'version'];

/** Every bundled plugin's watched metadata, as one stable string. */
function metadataFingerprint() {
  const dir = 'plugins';
  const parts = [];
  for (const d of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!d.isDirectory()) continue;
    const file = join(dir, d.name, 'index.js');
    if (!existsSync(file)) continue;
    // Comment-stripped: a doc comment that happens to contain `disciplines: [...]` would
    // otherwise make prose edits look like metadata edits, and this guard only earns its
    // keep if a failure always means something real moved.
    const src = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const field of WATCHED) {
      // Arrays may wrap across lines; a string value (category, version) may not.
      const arr = new RegExp(`\\b${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(src);
      const str = new RegExp(`\\b${field}\\s*:\\s*(['"])([^'"]*)\\1`).exec(src);
      const value = arr ? arr[1].replace(/\s+/g, ' ').trim() : (str ? str[2] : '');
      parts.push(`${d.name}/${field}=${value}`);
    }
  }
  return { hash: createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16), parts };
}

/** `CATALOG_VERSION` out of plugin-manager.js. */
function catalogVersion() {
  const m = /const CATALOG_VERSION = (\d+);/.exec(readFileSync('core/plugin-manager.js', 'utf8'));
  assert.ok(m, 'CATALOG_VERSION is no longer a literal in core/plugin-manager.js');
  return Number(m[1]);
}

/**
 * The fingerprint at the last bump, and the version it was bumped to.
 *
 * **Update BOTH, in the same commit as the manifest change.** If this test failed and
 * you only edited these two lines, every device keeps the stale metadata and the
 * failure you silenced is the bug.
 */
const EXPECTED = { version: 35, hash: '3504ff0ca8a3433b' };

test('picker metadata and CATALOG_VERSION move together', () => {
  const { hash, parts } = metadataFingerprint();
  assert.ok(parts.length > 100, `read ${parts.length} metadata fields — the scan found nothing`);

  if (EXPECTED.hash === null) {
    assert.fail(`First run: record this in EXPECTED.\n  hash: '${hash}'\n  (CATALOG_VERSION is currently ${catalogVersion()})`);
  }
  assert.equal(hash, EXPECTED.hash,
    'A bundled plugin\'s category/keywords/disciplines/version changed.\n'
    + '  The picker reads these from the persisted CATALOG, not from the manifest, so no\n'
    + '  device that already has one will see the change until CATALOG_VERSION moves.\n'
    + `  Fix: bump CATALOG_VERSION in core/plugin-manager.js (now ${catalogVersion()}), then set\n`
    + `  EXPECTED.hash = '${hash}' here, in the same commit.`);
  assert.equal(catalogVersion(), EXPECTED.version,
    'CATALOG_VERSION moved without the fingerprint being re-recorded — update EXPECTED.version.');
});

test('NEGATIVE CONTROL: the fingerprint actually depends on the metadata', () => {
  // A hash of nothing is stable too. Prove the scan reads the fields it claims to, and
  // that a change in any one of them would move the result.
  const { parts } = metadataFingerprint();
  const joined = parts.join('\n');
  assert.match(joined, /builtin-anova\/disciplines=.*Sport Performance Analysis/,
    'the sweep that motivated this file must be visible to it');
  assert.match(joined, /builtin-performance\/category=/);
  for (const field of WATCHED) {
    assert.ok(parts.some((p) => p.endsWith(`/${field}=`) === false && p.includes(`/${field}=`)),
      `${field} was read as empty for every plugin — the pattern is wrong`);
  }
  const a = createHash('sha256').update(joined).digest('hex');
  const b = createHash('sha256').update(`${joined}\nbuiltin-x/disciplines=Astrology`).digest('hex');
  assert.notEqual(a, b, 'a changed field must change the hash');
});

test('the discipline vocabulary has no near-duplicates', () => {
  // The typo that shipped with the sweep: `'Nursing, Food & Dietetics'` in one plugin,
  // against `'Nutrition, Food & Dietetics'` everywhere else. It created a whole extra
  // entry in the launcher's field dropdown with exactly one plugin behind it — which
  // reads as a field CrossTab barely supports rather than as a misspelling.
  const names = new Set();
  for (const p of metadataFingerprint().parts) {
    const m = /\/disciplines=(.*)$/.exec(p);
    if (!m || !m[1]) continue;
    for (const q of m[1].matchAll(/['"]([^'"]+)['"]/g)) names.add(q[1]);
  }
  assert.ok(names.size > 10, `found ${names.size} disciplines — the scan is not reading them`);

  // Near-duplicate = same after dropping case, punctuation and spaces. Exact pairs
  // cannot occur (it is a Set), so anything this finds is a spelling accident.
  const byNormal = new Map();
  for (const n of names) {
    const k = n.toLowerCase().replace(/[^a-z]/g, '');
    byNormal.set(k, [...(byNormal.get(k) || []), n]);
  }
  const clashes = [...byNormal.values()].filter((v) => v.length > 1);
  assert.deepEqual(clashes, [], `near-duplicate discipline names: ${JSON.stringify(clashes)}`);

  // And the specific typo, by name, because the normalised check above would not catch
  // it — "Nursing…" and "Nutrition…" are genuinely different words.
  assert.ok(!names.has('Nursing, Food & Dietetics'),
    '"Nursing, Food & Dietetics" is a typo for "Nutrition, Food & Dietetics"');
});
