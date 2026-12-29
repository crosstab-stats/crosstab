/**
 * @file testing-fixtures.test.mjs
 * The manual checklist must say where its data comes from.
 *
 * Reported by the owner working through `docs/TESTING.md`: *"for Compare models it
 * starts with 'Generate an endogenous regressor' but doesn't say how to do so. It does
 * give `educ = 8 + 1.1z + 1.5u, wage = 5 + 2·educ + 0.1·exper + 3u + e` but I don't know
 * where to put that."* Scanning for the same shape found **seven** entries handing the
 * reader an equation and no way to run it, plus a §36 that said "pick an audio file"
 * for fixtures that exist but are gitignored.
 *
 * It is a doc bug, so the guard is over the doc. The failure mode is quiet in the worst
 * way: a tester hits a step they cannot perform, and the entry silently stops being
 * tested rather than failing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const DOC = readFileSync('docs/TESTING.md', 'utf8');
const FIXTURES = readFileSync('scripts/validation/testing-fixtures.R', 'utf8');

/** Every frame the fixture script builds, by its assignment. */
function framesInScript() {
  return [...FIXTURES.matchAll(/^(\w+)\s*<-\s*data\.frame\(/gm)].map((m) => m[1]);
}

test('every frame the checklist asks for is actually built by the script', () => {
  // The direction that matters most: a checklist naming a frame nobody generates sends
  // the reader to an import dialog that does not list it.
  const built = new Set(framesInScript());
  const asked = [...DOC.matchAll(/\*\*Data: import the `(\w+)` frame/g)].map((m) => m[1]);
  assert.ok(asked.length >= 7, `expected the seven data-hungry entries, found ${asked.length}`);
  for (const name of asked) {
    assert.ok(built.has(name), `TESTING.md asks for the "${name}" frame; the script builds ${[...built].join(', ')}`);
  }
});

test('every frame the script builds is used by the checklist', () => {
  // And the other direction, because an unused fixture is 500 rows of maintenance
  // nobody is checking.
  const asked = new Set([...DOC.matchAll(/\*\*Data: import the `(\w+)` frame/g)].map((m) => m[1]));
  for (const name of framesInScript()) {
    assert.ok(asked.has(name), `the script builds "${name}" and no entry imports it`);
  }
});

test('no frame is called `data`, which the import dialog filters out', () => {
  // `data` is the bound active dataset. A fixture with that name is generated, never
  // offered, and leaves the reader staring at a dialog missing the thing they came for.
  assert.ok(!framesInScript().includes('data'));
});

test('the script is seeded, or the figures quoted against it are fiction', () => {
  assert.match(FIXTURES, /^set\.seed\(\d+\)/m);
});

test('the checklist says HOW to run it, and warns it is a file picker', () => {
  // The specific thing that defeated the reader: there is no text box. An entry that
  // says "type" cannot be followed.
  assert.match(DOC, /scripts\/validation\/testing-fixtures\.R/);
  assert.match(DOC, /file PICKER, not a text box/i);
  const rs = DOC.slice(DOC.indexOf('- [ ] **Run R script…**'), DOC.indexOf('- [ ] **Run R script…**') + 1200);
  assert.ok(!/→ type `summary\(data\)`/.test(rs),
    'the Run R script entry must not tell the reader to type into a file picker');
});

test('the media entries say where the audio comes from', () => {
  // `sample-data/` is gitignored, so "pick an audio file" is an instruction a fresh
  // clone cannot follow.
  assert.match(DOC, /node scripts\/fetch-sample-audio\.mjs/);
});

test('no recipe still hands over an equation with nowhere to put it', () => {
  // The scan that found the original seven, kept as a guard. A recipe that says
  // "Generate …" must also name the frame that generates it.
  const entries = DOC.split(/\n- \[[ x~]\] /);
  const offenders = [];
  for (const e of entries) {
    if (!/\bGenerate\b|\bgenerated series\b/.test(e)) continue;
    if (/Data: import the `\w+` frame/.test(e)) continue;
    offenders.push(e.split('\n')[0].slice(0, 60));
  }
  assert.deepEqual(offenders, [], 'these entries ask the reader to generate data with no recipe');
});
