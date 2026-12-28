/**
 * @file project-format.test.mjs
 * #236 — what the app says when it and a project disagree about the format.
 *
 * Both directions, because only one of them is obvious. The loud one is a project
 * from a NEWER build, which until now parsed far enough to look like a project and
 * then surfaced through the recovery path as "its data may be damaged" — false, and
 * the worst possible advice, since the natural response is to delete the file. The
 * quiet one is a project from an OLDER build, which migrates on the next autosave and
 * is discovered when a colleague cannot open it.
 *
 * The `.crosstab` bundle has written a `formatVersion` since it existed and NOTHING
 * ever read it, which is the shape of defect this file is here to make impossible.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  BUNDLE_FORMAT, PROJECT_FORMAT, assertReadableFormat, checkFormat, isFormatError,
} from '../core/project-format.js';

const PROJ = { current: PROJECT_FORMAT, what: 'project' };

// =============================================================================
// The verdict
// =============================================================================

test('a matching format is silent', () => {
  const v = checkFormat(PROJECT_FORMAT, PROJ);
  assert.equal(v.state, 'ok');
  assert.equal(v.message, '');
});

test('a newer file is named as newer, never as damaged', () => {
  const v = checkFormat(PROJECT_FORMAT + 1, PROJ);
  assert.equal(v.state, 'newer');
  assert.match(v.message, /newer version of CrossTab/);
  assert.match(v.message, /Nothing is wrong with it/, 'the user must not be told to delete it');
  assert.match(v.message, new RegExp(`format ${PROJECT_FORMAT + 1}`), 'names what it found');
  assert.match(v.message, new RegExp(`reads ${PROJECT_FORMAT}`), 'and what it can read');
  for (const word of ['damaged', 'corrupt', 'delete']) {
    assert.ok(!v.message.toLowerCase().includes(word), `must not say "${word}"`);
  }
});

test('an older file warns that the migration is one-way', () => {
  // The sentence the owner asked for, and the reason it is said at open rather than
  // at save: by the time the autosave has run, the door has already closed.
  const v = checkFormat(PROJECT_FORMAT - 1, PROJ);
  assert.equal(v.state, 'older');
  assert.match(v.message, /will not open in older versions of CrossTab/);
  assert.match(v.message, /Export a copy first/, 'and says what to do about it');
});

test('what "absent" means differs per format, and that is deliberate', () => {
  // A stored project written before the field existed is not an older SHAPE — nothing
  // changed, the field is simply new. Treating it as older would make every existing
  // project announce a migration that did not happen, which teaches people to ignore
  // the warning. A bundle without one IS a genuine v1 export.
  assert.equal(checkFormat(undefined, PROJ).state, 'ok');
  assert.equal(checkFormat(undefined, { current: BUNDLE_FORMAT, whenAbsent: 1, what: 'bundle' }).state, 'older');
});

test('junk in the field reads as absent rather than as a version', () => {
  for (const junk of [null, 'two', NaN, {}, []]) {
    assert.equal(checkFormat(junk, PROJ).state, 'ok', `${JSON.stringify(junk)} must not decide anything`);
  }
});

// =============================================================================
// The guard
// =============================================================================

test('the guard throws for a newer file and passes everything else through', () => {
  assert.throws(() => assertReadableFormat(PROJECT_FORMAT + 1, PROJ), (err) => {
    assert.ok(isFormatError(err), 'carries the code the caller branches on');
    assert.equal(err.foundFormat, PROJECT_FORMAT + 1);
    assert.equal(err.readsFormat, PROJECT_FORMAT);
    return true;
  });
  assert.equal(assertReadableFormat(PROJECT_FORMAT, PROJ).state, 'ok');
  assert.equal(assertReadableFormat(PROJECT_FORMAT - 1, PROJ).state, 'older');
});

test('NEGATIVE CONTROL: an ordinary error is not mistaken for a format error', () => {
  // `isFormatError` gates the wording in the open path's catch, which also catches
  // genuine damage. If it said yes to everything, a corrupt project would be reported
  // as "just update CrossTab" and the user would never find out.
  assert.equal(isFormatError(new Error('unexpected end of JSON input')), false);
  assert.equal(isFormatError(null), false);
  assert.equal(isFormatError({ code: 'ENOENT' }), false);
});

// =============================================================================
// That it is actually wired in — the defect being fixed is an UNREAD field
// =============================================================================

/** Source with comments stripped: every claim below is about code, and the prose above
 *  each guard says the same words the guard does. */
const codeOf = (f) => readFileSync(f, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');

test('the stored project WRITES a format version', () => {
  assert.match(codeOf('core/project-store.js'), /formatVersion:\s*PROJECT_FORMAT/,
    'buildManifest must stamp the format, or there is nothing for a future build to check');
});

test('both readers CHECK it — the whole defect was a field nobody read', () => {
  for (const [file, fn] of [
    ['core/project-store.js', 'load'],
    ['core/project-bundle.js', 'importProjectBundle'],
  ]) {
    assert.match(codeOf(file), /assertReadableFormat\(/, `${file} (${fn}) does not check the format`);
  }
});

test('the guard runs BEFORE the load materialises anything', () => {
  // A refusal that happens after the datasets have been torn down and half-rebuilt is
  // not a refusal, it is the damage path with better wording.
  const code = codeOf('core/project-store.js');
  const load = code.slice(code.indexOf('  async load(id) {'));
  const body = load.slice(0, load.indexOf('\n  }'));
  assert.ok(body.indexOf('assertReadableFormat(') < body.indexOf('#readBytes('),
    'the format is checked before any source bytes are read');
});

test('the open path tells a too-new project apart from a damaged one', () => {
  const code = codeOf('core/project-sync.js');
  assert.match(code, /isFormatError\(err\)/, 'the catch must branch on it');
  // And the damage wording must still exist for the case it is actually about.
  assert.match(code, /may be damaged/);
  const i = code.indexOf('isFormatError(err)');
  const branch = code.slice(i, i + 700);
  assert.ok(!/may be damaged[\s\S]{0,80}isFormatError/.test(branch.slice(0, 200)),
    'the damage sentence must be the FALSE arm, not the shared one');
});

test('the open failure is reported AFTER the recovery, not before it', () => {
  // Found by driving the real thing: the recovery clears the Output pane
  // (`#applyOutput([])`), so a message appended first was wiped on its way in. The
  // guard fired correctly and the user saw nothing — a refusal nobody can read is
  // indistinguishable from a crash.
  const code = codeOf('core/project-sync.js');
  const i = code.indexOf('async #loadProject(');
  const fn = code.slice(i, code.indexOf('\n  }\n', code.indexOf('} finally {', i)));
  const clear = fn.indexOf('this.#applyOutput?.([])');
  const report = fn.indexOf('isFormatError(err)');
  assert.ok(clear > 0 && report > 0, 'both landmarks are still in #loadProject');
  assert.ok(report > clear, 'the error must be appended after the pane is cleared');
});

test('the migration notice uses a method the injected facade actually has', () => {
  // ProjectSync is handed `results.api` — the PLUGIN-facing surface, which omits
  // `appendNotice` deliberately. The first version called it anyway, threw
  // "appendNotice is not a function" for every older project, and the throw was then
  // reported as data damage. Widening the facade to fix one message would widen what
  // every sandboxed plugin can call, so the message moved instead.
  const api = codeOf('core/results-pane.js');
  const surface = api.slice(api.indexOf('beginAnalysis: (t, a)'), api.indexOf('setActiveAttribution: (a)'));
  assert.ok(!surface.includes('appendNotice'), 'appendNotice is still off the plugin surface');
  const sync = codeOf('core/project-sync.js');
  assert.ok(!/formatNotice\)?\s*\)?\s*this\.#results\.appendNotice/.test(sync)
    && !sync.includes('#results.appendNotice'),
  'project-sync must not call a method the facade does not expose');
  assert.match(sync, /formatNotice\) this\.#results\.appendText\(/);
});
