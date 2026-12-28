/**
 * @file scripts/build-llm-corpus.mjs
 * Freeze the real CrossTab index into `spike/llm-corpus.json`, for the router spike.
 *
 *   node scripts/build-llm-corpus.mjs
 *
 * ## Why a generated file rather than reading manifests at run time
 *
 * The spike has to run on a phone, off a static URL, with no app booted beside it — and
 * the numbers it produces have to be comparable between devices and between runs. Both
 * of those want a fixed input. Fetching 67 plugin modules and evaluating them in the
 * spike would measure the plugin loader as much as the model, on a corpus that quietly
 * changes whenever someone edits a manifest.
 *
 * So this is a build step, re-run deliberately, and the file it writes is committed. If
 * it drifts from the manifests that is visible in a diff rather than in a result.
 *
 * ## What goes in
 *
 * Exactly what a router could legitimately see: the plugin's name and category, its
 * `keywords`, its menu entries (label + the `run` a call would name + the input labels
 * and hints), and its how-to topic titles. No prose bodies — the sidecars are large,
 * and a router's job is to reach the topic, not to quote it.
 *
 * The input hints are the point, and nobody wrote them for this. "The column naming
 * each event — pass, tackle, shot" is a better match for a coach's question than any
 * keyword list, and there are hundreds of them already in the repo.
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const log = (...a) => console.log('[corpus]', ...a);

/** Strip comments so a doc block that happens to contain `keywords: [...]` is not read
 *  as metadata — the same hazard the catalog-freshness guard runs into. */
const stripped = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

/** `field: '...'` */
const str = (src, field) => new RegExp(`\\b${field}\\s*:\\s*['"]([^'"]*)['"]`).exec(src)?.[1] || '';

/** `field: [ '...', '...' ]` → the quoted strings */
function arr(src, field) {
  const m = new RegExp(`\\b${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(src);
  if (!m) return [];
  return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((q) => q[1]);
}

/**
 * The menu entries, as `{label, run, hints}`.
 *
 * The call field is `run`, not `fn`. The first version guessed `fn` and silently
 * produced ONE menu item across sixty-seven plugins — the failure mode of scraping a
 * hand-written literal is not an error, it is a plausible-looking corpus that is empty.
 * The count in the log line is there so that cannot happen quietly again.
 *
 * Anchored on `run:` and worked outwards by INDEXING rather than by one big pattern.
 * The first attempt used a lookahead containing `\n`; a shell heredoc turned those into
 * real line breaks inside the literal and the regex would not compile. Indexing cannot
 * be mis-escaped, and these manifests are hand-written literals with comments, nesting
 * and conditionals that no sane regex is going to parse properly anyway — so this
 * deliberately over-collects and the spike treats the result as candidate text.
 */
function menuEntries(src) {
  const out = [];
  const at = src.indexOf('menu:');
  if (at < 0) return out;
  const region = src.slice(at);

  const runs = [...region.matchAll(/\brun:\s*'([^']+)'/g)];
  for (let i = 0; i < runs.length; i += 1) {
    const here = runs[i].index;
    const body = region.slice(here, runs[i + 1]?.index ?? here + 4000);
    // This entry's label is the last one declared before its `run`.
    const before = [...region.slice(Math.max(0, here - 300), here).matchAll(/\blabel:\s*'([^']+)'/g)];
    const label = before.length ? before[before.length - 1][1] : '';
    if (!label) continue;
    const hints = [
      ...[...body.matchAll(/\blabel:\s*'([^']+)'/g)].map((q) => q[1]),
      ...[...body.matchAll(/\bhint:\s*'([^']+)'/g)].map((q) => q[1]),
    ];
    out.push({ label, run: runs[i][1], hints: [...new Set(hints)].slice(0, 24) });
  }
  const seen = new Set();
  return out.filter((e) => {
    const k = `${e.label}|${e.run}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** How-to topic titles. Scanned from `howtoIndex` to the next top-level manifest key,
 *  because the index contains nested arrays and a lazy `]` terminator stops at the
 *  first of them. */
function howtoTitles(src) {
  const at = src.indexOf('howtoIndex');
  if (at < 0) return [];
  const region = src.slice(at, at + 24000);
  return [...new Set([...region.matchAll(/title:\s*'([^']+)'/g)].map((q) => q[1]))];
}

const plugins = [];
for (const d of readdirSync(join(ROOT, 'plugins'), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!d.isDirectory()) continue;
  const file = join(ROOT, 'plugins', d.name, 'index.js');
  if (!existsSync(file)) continue;
  const src = stripped(readFileSync(file, 'utf8'));
  const id = str(src, 'id');
  const name = str(src, 'name');
  if (!id || !name) continue;
  plugins.push({
    id,
    name,
    category: str(src, 'category') || 'Other',
    keywords: arr(src, 'keywords'),
    menu: menuEntries(src),
    topics: howtoTitles(src),
  });
}

const counts = {
  plugins: plugins.length,
  menuItems: plugins.reduce((n, p) => n + p.menu.length, 0),
  topics: plugins.reduce((n, p) => n + p.topics.length, 0),
  keywords: plugins.reduce((n, p) => n + p.keywords.length, 0),
};

// A corpus that scraped almost nothing looks fine in a diff and ruins every number the
// spike produces. Refuse rather than write one.
if (counts.menuItems < 100) {
  console.error(`[corpus] ERROR: only ${counts.menuItems} menu items scraped — the manifest shape has changed.`);
  process.exit(1);
}

const out = {
  // Stamped by the caller, not by the script: Date.now() here would make every rebuild
  // a diff even when nothing changed.
  generatedFrom: 'plugins/*/index.js',
  counts,
  plugins,
};

writeFileSync(join(ROOT, 'spike', 'llm-corpus.json'), `${JSON.stringify(out, null, 1)}\n`);
log(`spike/llm-corpus.json: ${counts.plugins} plugins, ${counts.menuItems} menu items, `
  + `${counts.topics} topics, ${counts.keywords} keywords`);
