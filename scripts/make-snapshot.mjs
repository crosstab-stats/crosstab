/**
 * @file scripts/make-snapshot.mjs
 * #233 — build a **pinned snapshot**: the app at this commit, frozen, with its R
 * packages frozen too, ready to serve from a dated URL.
 *
 *   node scripts/make-snapshot.mjs --label "Fall 2026" --out snapshot/2026-fall
 *   node scripts/make-snapshot.mjs --label "Fall 2026" --no-packages   # app only
 *
 * ## What is actually mutable, which is the whole design
 *
 * A CrossTab build has exactly one dependency that moves under it. WebR, DuckDB, Arrow
 * and the rest already load from VERSION-STAMPED urls (`core/assets.js`'s `VERSIONS`),
 * so `webr.r-wasm.org/v0.6.0/…` is the same bytes for ever. The app's own files are
 * frozen by being a copy. That leaves the **R package index**: WebR resolves versions
 * against `PACKAGES`, the repo publishes new ones, and whoever installs tomorrow gets
 * different numbers from whoever installed today.
 *
 * So freezing the index IS the pin, and that is all this script does beyond copying.
 *
 * ## Self-contained on purpose
 *
 * An earlier sketch served a frozen index and let the TARBALLS come from r-wasm, on
 * the grounds that their urls carry their version. That works only while r-wasm retains
 * superseded tarballs — true today, promised nowhere. A term's worth of teaching should
 * not rest on another project's retention policy, so the snapshot mirrors the tarballs
 * as well. The cost is disk (a few hundred MB for every plugin); the gain is that the
 * snapshot keeps working if the upstream repo garbage-collects, moves, or disappears.
 *
 * The closure walk and the index writer are imported from `vendor-assets.mjs` rather
 * than copied — same reason that file gives for having one of them.
 *
 * ## Two flags, because they are read at different times
 *
 * `deploy.json`'s `pinned` is the label the start screen shows. The index.html global
 * `CROSSTAB_PINNED` is the same fact available SYNCHRONOUSLY, which `sw.js`'s page-side
 * registration needs: the self-update reload is wired at script load, long before any
 * settings file has been fetched. The script writes both, and
 * `test/pinned-build.test.mjs` checks it writes both.
 *
 * Not vendoring the runtimes: that is `vendor-assets.mjs` (`--vendor` here runs it for
 * you), and it is a different thing — air-gap, not pinning. A snapshot still loads
 * WebR and DuckDB from their pinned CDN urls, which is what keeps it a ~50 MB directory
 * instead of a ~1 GB one.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mirrorPackages } from './vendor-assets.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const log = (...a) => console.log('[snapshot]', ...a);
const die = (m) => { console.error('[snapshot] ERROR:', m); process.exit(1); };

/**
 * Which files make up the build: **whatever git tracks**, minus the trees that are not
 * part of a running app.
 *
 * The first version of this was a hand-written allow-list of directories, on the
 * reasoning that an ignore-list silently ships whatever is added next. It shipped a
 * snapshot with no `plugin-host.html` -- the sandbox document EVERY plugin is loaded
 * into -- and no `vendor/readstat/`, so the snapshot booted, listed its plugins, and
 * could not run one. An allow-list does not fail safe; it fails quietly, in the
 * direction of a build that is missing something.
 *
 * `git ls-files` is the honest answer to "what is this build made of", and it is the
 * same answer the deploy already uses. It cannot pick up a scratch file (untracked) or
 * a vendored runtime (gitignored), which were the two risks the allow-list was for.
 */
const EXCLUDE_TOP = new Set(['test', 'spike', 'scripts', '.github', 'snapshot']);
const EXCLUDE_FILES = new Set(['deploy.json', 'package.json', 'package-lock.json', 'testing.html', '.gitignore', '.gitattributes']);

/** Repo-relative paths of every file the snapshot should contain. */
function buildFiles() {
  let listed;
  try {
    listed = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
      // `-z` so a filename with a newline in it cannot split one entry into two.
      .split(String.fromCharCode(0));
  } catch {
    die('not a git checkout -- this script takes the file list from `git ls-files`');
  }
  const files = listed
    .filter(Boolean)
    .filter((f) => !EXCLUDE_TOP.has(f.split('/')[0]))
    .filter((f) => !EXCLUDE_FILES.has(f));
  // The one file every plugin is loaded into. Named explicitly because its absence is
  // the failure this list was rewritten for, and a silent snapshot is worse than none.
  if (!files.includes('plugin-host.html')) die('plugin-host.html is not tracked -- no plugin would run');
  if (!files.includes('index.html')) die('index.html is not tracked');
  return files;
}

/** `--flag value` / `--flag` out of argv. */
function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { out[k] = next; i += 1; } else out[k] = true;
  }
  return out;
}

/** The commit this snapshot is of, or null outside a git checkout. */
function commit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** Whether the working tree has uncommitted changes — a snapshot of an unknown state
 *  is not a snapshot, so this is a refusal rather than a warning. */
function dirty() {
  try {
    return execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim().length > 0;
  } catch {
    return false;
  }
}

/** Bytes under a directory, for the line that tells the operator what they just made. */
function dirBytes(dir) {
  let total = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    total += e.isDirectory() ? dirBytes(p) : statSync(p).size;
  }
  return total;
}

const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;

/**
 * Put the synchronous pin into the copied index.html, immediately before the script
 * that registers the service worker.
 *
 * Before, not after, and not at the end of `<body>`: `sw.js` reads the flag at load,
 * and a flag set afterwards is a flag that was false when it mattered.
 */
function pinIndexHtml(file, label) {
  const html = readFileSync(file, 'utf8');
  const marker = /<script[^>]*\ssrc=["'][^"']*sw\.js["'][^>]*>/i;
  const m = marker.exec(html);
  if (!m) die('index.html no longer loads sw.js with a recognisable <script src>; pin it by hand');
  const tag = `<script>window.CROSSTAB_PINNED = ${JSON.stringify(label)};</script>\n    `;
  writeFileSync(file, html.slice(0, m.index) + tag + html.slice(m.index));
}

/** The snapshot's own deploy.json — the label the UI shows, and the frozen repo. */
function writeDeployJson(out, label, { packages }) {
  const cfg = {
    pinned: label,
    ...(packages
      ? {
        // Only `repoUrl`. The snapshot deliberately does NOT switch to local asset mode:
        // WebR, DuckDB and Arrow load from their pinned, version-stamped CDN urls, which
        // cannot change under it. Mirroring those as well is `vendor-assets.mjs`'s job
        // (air-gap), and it turns a ~50 MB directory into a ~1 GB one.
        assets: { webrOptions: { repoUrl: './r-packages/' } },
      }
      : {}),
  };
  writeFileSync(join(out, 'deploy.json'), `${JSON.stringify(cfg, null, 2)}\n`);
}

/** What this snapshot is, written where whoever finds the directory will read it. */
function writeReadme(out, { label, sha, when, packages }) {
  writeFileSync(join(out, 'SNAPSHOT.md'), [
    `# ${label}`,
    '',
    'A pinned snapshot of CrossTab. It does not update itself, and it will keep giving',
    'the same numbers for the same data as long as it is served.',
    '',
    `- Built: ${when}`,
    `- Commit: ${sha || '(not a git checkout)'}`,
    `- R packages: ${packages ? 'frozen in ./r-packages/ and served from there' : 'NOT frozen — this build still resolves them live'}`,
    '',
    '## What is pinned',
    '',
    'The app files are a copy, so they are frozen by construction. WebR, DuckDB, Arrow',
    'and the other runtimes load from version-stamped URLs that are the same bytes for',
    'ever. The one thing that would otherwise move is the R package index, which WebR',
    'resolves versions against — so this build serves its own frozen copy, together with',
    'the package tarballs that index names. Nothing here depends on the upstream R',
    'repository keeping superseded versions available.',
    '',
    '## Serving it',
    '',
    'Any static host. CrossTab supplies its own cross-origin-isolation headers through',
    'its service worker, so no special server configuration is needed — see',
    '`docs/OFFLINE.md` for ready-to-copy launcher scripts if you are serving it from a',
    'folder on one machine.',
    '',
    '## What it will not do',
    '',
    'Check for updates, reload itself into a newer build, or ask the network whether one',
    'exists. The start screen says so. To move a class to a newer CrossTab, hand out a',
    'different URL.',
    '',
    '## Projects made here',
    '',
    'A project saved by a newer CrossTab will refuse to open in this one, and will say so',
    'plainly rather than reporting damage. A project saved HERE and opened in a newer',
    'build is migrated on its next save, with a warning first.',
    '',
  ].join('\n'));
}

async function main() {
  const a = args(process.argv.slice(2));
  const label = typeof a.label === 'string' ? a.label.trim() : '';
  if (!label) die('--label "Fall 2026 snapshot" is required — it is what the start screen shows');
  if (label.length > 80) die('--label is too long (80 characters max)');

  const out = join(ROOT, typeof a.out === 'string' ? a.out : join('snapshot', label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')));
  const withPackages = a['no-packages'] !== true;

  if (relative(ROOT, out).startsWith('..')) die('--out must be inside the repo');
  if (existsSync(out)) {
    if (a.force !== true) die(`${relative(ROOT, out)} already exists — pass --force to replace it`);
    rmSync(out, { recursive: true, force: true });
  }

  const sha = commit();
  if (dirty() && a.force !== true) {
    die('the working tree has uncommitted changes. A snapshot of an unknown state is not '
      + 'a snapshot — commit first, or pass --force if you know what you are doing.');
  }

  mkdirSync(out, { recursive: true });
  log(`building "${label}" -> ${relative(ROOT, out)}`);

  const files = buildFiles();
  for (const f of files) {
    const dest = join(out, f);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(ROOT, f), dest);
  }
  log(`  copied ${files.length} tracked files`);

  pinIndexHtml(join(out, 'index.html'), label);
  log('  index.html carries window.CROSSTAB_PINNED');

  writeDeployJson(out, label, { packages: withPackages });
  log('  deploy.json written');

  if (withPackages) {
    const res = await mirrorPackages(join(out, 'r-packages'), 'r-packages');
    if (res.mirrored < res.closure) {
      log(`  ! ${res.closure - res.mirrored} package(s) could not be mirrored — see above. `
        + 'Those analyses will not work in this snapshot.');
    }
  } else {
    log('  --no-packages: R packages are NOT frozen. The app is pinned; its statistics are not.');
  }

  writeReadme(out, { label, sha, when: new Date().toISOString().slice(0, 10), packages: withPackages });
  log(`done: ${relative(ROOT, out)} (${mb(dirBytes(out))})`);
  log('Serve that directory from a dated URL. See docs/DEPLOY.md.');
}

main();
