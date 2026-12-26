/**
 * @file source-control-chars.test.mjs
 * No source file may contain a raw C0 control character.
 *
 * ## Why this is worth a test of its own
 *
 * A regex escape that gets mangled on its way into a file does not break the file. `\b`
 * written through a shell or a scripted edit can arrive as the single byte U+0008, and
 * `/\x08(base|small)\x08/i` is a perfectly valid regex — it just cannot match anything.
 * The file parses, the linter is happy, `node --check` passes, and the test containing it
 * goes green forever. An `assert.doesNotMatch` against a regex that cannot match ALWAYS
 * passes; an `assert.match` fails loudly, which is why only the negative assertions rot.
 *
 * Three such bytes were found in the repo when this was written — two in
 * `test/transcribe.test.mjs` from the #201 air-gap work, where the guard asserting that the
 * model menu does not leak Whisper's own size names had been asserting nothing since it was
 * written, and one in a guard added minutes earlier in #211. Each was invisible in every
 * diff, every review and every editor; `cat -A` is the only thing that shows them.
 *
 * CLAUDE.md's standing rule is that shells silently mangle code and the breakage appears at
 * runtime. This is the cheapest possible detector for the version of that which never
 * reaches runtime at all, because the only thing it breaks is a test.
 *
 * Tab, newline and carriage return are the legitimate ones and are allowed. Everything else
 * below U+0020, plus U+007F, is a mangling artefact — none of them can be typed by accident
 * and none has a reason to appear in source. Where a control character is genuinely meant,
 * write the escape (`'\\x08'`), which is ASCII on disk and passes this.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Source we own. Excludes vendored bytes, which are someone else's to spell. */
const ROOTS = ['core', 'plugins', 'test', 'scripts', 'sdk', 'site-plugins'];
const FILES = ['index.html', 'plugin-host.html', 'testing.html', 'sw.js', 'manifest.json'];
const EXTENSIONS = /\.(m?js|html|json|md|css)$/;

/** Allowed: tab (9), newline (10), carriage return (13). */
const isMangled = (code) => (code < 0x20 && code !== 9 && code !== 10 && code !== 13) || code === 0x7f;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (EXTENSIONS.test(name)) out.push(path);
  }
  return out;
}

function scan(path) {
  const text = readFileSync(path, 'utf8');
  const hits = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (!isMangled(code)) continue;
    const line = text.slice(0, i).split('\n').length;
    hits.push(`${path}:${line} U+${code.toString(16).padStart(4, '0').toUpperCase()}`);
  }
  return hits;
}

test('no source file contains a raw control character', () => {
  const files = [...FILES, ...ROOTS.flatMap((r) => walk(r))];
  assert.ok(files.length > 200, `expected to scan the repo, found only ${files.length} files`);
  const hits = files.flatMap(scan);
  assert.deepEqual(hits, [],
    'a mangled escape — most likely `\\b` or `\\t` that lost its backslash in transit. '
    + 'A regex holding one is valid and matches nothing, so any guard using it passes blindly.');
});

test('NEGATIVE CONTROL: the scanner sees the byte it is looking for', () => {
  // Without this the test above could be passing because `isMangled` never returns true,
  // which is the exact failure mode it exists to catch — a check that cannot fail.
  assert.equal(isMangled(0x08), true, 'backspace: what a mangled \\b becomes');
  assert.equal(isMangled(0x0c), true, 'formfeed: what a mangled \\f becomes');
  assert.equal(isMangled(0x1b), true, 'escape');
  assert.equal(isMangled(0x7f), true, 'delete');
  assert.equal(isMangled(0x09), false, 'tab is legitimate');
  assert.equal(isMangled(0x0a), false, 'newline is legitimate');
  assert.equal(isMangled(0x0d), false, 'carriage return is legitimate');
  assert.equal(isMangled(0x41), false, 'A is not a control character');
});
