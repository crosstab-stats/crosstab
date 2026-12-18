/**
 * @file test/r-console-scope.test.mjs
 * The R Console is not part of any project, and has to say so.
 *
 * Reported by the owner: libraries loaded in the console, and the console's output, both
 * survive a project switch. They do, and deliberately — it is one REPL against one
 * persistent R session, which is what makes `x <- 5` on line one still mean something on
 * line ten, and tearing it down on every switch would unload packages that cost real time
 * to fetch. Probing it also showed user-defined objects surviving: a `marker <- 7` set
 * under one project still read `[1] 7` under the next.
 *
 * What was missing was any way to know that. The scrollback showed the previous project's
 * work with nothing to distinguish it, so it read as belonging to the project now open.
 *
 * Two answers, and the choice between them matters: a persistent banner saying what the
 * pane IS, and a divider drawn across the transcript when the project changes underneath.
 * Clearing the transcript on a switch would have answered the same complaint by throwing
 * away work that — since none of it is saved — the user could not get back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { projectChangeNote } from '../core/r-console.js';

const CONSOLE_SRC = readFileSync('core/r-console.js', 'utf8');
const APP_SRC = readFileSync('core/app.js', 'utf8');
const HTML = readFileSync('index.html', 'utf8');

// --- what the divider says ------------------------------------------------------

test('a named project is named', () => {
  assert.match(projectChangeNote({ name: 'Sarabia Lab', hasProject: true }), /now in project “Sarabia Lab”/);
});

test('an OPEN project with no bound name is not called closed', () => {
  // The bug the browser caught. PROJECT_CHANGED fires before the binding's name settles,
  // so a freshly opened project reads as nameless for a moment — and the first draft
  // announced "project closed" over a project that was very much open.
  const note = projectChangeNote({ name: null, hasProject: true });
  assert.match(note, /now in a different project/);
  assert.ok(!/closed/.test(note), 'an open project must never be described as closed');
});

test('a genuinely closed project is called closed', () => {
  assert.match(projectChangeNote({ name: null, hasProject: false }), /project closed/);
  // Even if a stale name is passed in, no project means no project.
  assert.match(projectChangeNote({ name: 'Old', hasProject: false }), /project closed/);
});

test('every wording says the R session continued', () => {
  // The whole point of the divider: the line above is earlier work, but the SESSION is
  // the same one, so objects and libraries from above are still live.
  for (const state of [
    { name: 'X', hasProject: true },
    { name: null, hasProject: true },
    { name: null, hasProject: false },
  ]) {
    assert.match(projectChangeNote(state), /still the same R session/, JSON.stringify(state));
  }
});

// --- the banner -------------------------------------------------------------------

test('the console carries a persistent banner about its scope', () => {
  assert.match(CONSOLE_SRC, /class="rc-scope"/, 'the scope banner is gone');
  const banner = /<div class="rc-scope">([\s\S]*?)<\/div>/.exec(CONSOLE_SRC)[1];
  // The three things a reader has to come away with.
  assert.match(banner, /not part of any project/i);
  assert.match(banner, /across project switches/i);
  assert.match(banner, /nothing here is saved/i);
  // And where to put work that should be kept.
  assert.match(banner, /Run R script/);
});

test('the banner is styled as a standing notice, not a transcript line', () => {
  // It must survive `reset()`, which wipes the transcript — so it lives outside
  // `.rc-term`, above it, and is not one of the rc-note/rc-err classes.
  const build = CONSOLE_SRC.slice(CONSOLE_SRC.indexOf('#build()'), CONSOLE_SRC.indexOf('.rc-vars\')'));
  assert.ok(
    build.indexOf('rc-scope') < build.indexOf('rc-term'),
    'the banner must sit above the terminal, outside the part reset() clears',
  );
  assert.match(HTML, /\.rc-scope\s*\{/, 'the banner has no styles');
  assert.match(HTML, /\.rc-switch\s*\{/, 'the divider has no styles');
});

// --- the wiring ---------------------------------------------------------------------

test('the switch marker is guarded against every non-switch project emit', () => {
  const at = APP_SRC.indexOf('noteProjectChange');
  assert.ok(at > 0, 'nothing calls noteProjectChange');
  const block = APP_SRC.slice(APP_SRC.lastIndexOf('if (rConsole) {', at), at + 400);

  // PROJECT_CHANGED fires on a save and on a co-author toggle too, so the key is what
  // distinguishes a real switch. Without this, every save stamps a divider.
  assert.match(block, /projectKey/, 'the listener does not compare projectKey');

  // A switch emits more than once — the old project closes before the new one opens —
  // and marking each emit printed "project closed" directly above "now in project X".
  assert.match(block, /setTimeout|clearTimeout/, 'the listener does not coalesce the emits of one switch');

  // Going from NO project to one is a project being created around work in progress;
  // nothing changed underneath the console. Without this the first imported dataset
  // draws a divider.
  assert.match(block, /wasInAProject|markedKey != null/, 'a project coming into being is treated as a switch');
});

test('the console is reachable from where the project services are built', () => {
  // `rConsole` is created inside the workspace-tabs block and the listener needs it much
  // further down, after `projects` exists. Reaching the other way — wiring the listener
  // beside `new RConsole(...)` — reads `projects` in its temporal dead zone and boots to
  // a blank page. That happened; `node --check` could not see it.
  assert.match(APP_SRC, /let rConsole = null;/, 'rConsole must be hoisted, not block-scoped');
  assert.ok(
    APP_SRC.indexOf('let rConsole = null;') < APP_SRC.indexOf('const projects = new ProjectSync'),
    'the hoisted declaration must precede the project services that use it',
  );
  assert.ok(
    APP_SRC.indexOf('const projects = new ProjectSync') < APP_SRC.indexOf('noteProjectChange'),
    'the listener must be wired AFTER projects is initialised',
  );
});

// --- what Clear console actually does ---------------------------------------------

test('Clear console does not claim to reset the R session', () => {
  // The reported bug: the tooltip read "Clear the console and reset the R session"
  // while reset() only runs `rm(list = ls())` against the CONSOLE environment. The owner
  // cleared the console and watched stargazer stay in the Libraries row directly above.
  const entry = /console:\s*\{[\s\S]*?\},/.exec(APP_SRC.slice(APP_SRC.indexOf('const CLEAR = {')))[0];
  assert.ok(
    !/reset the R session/i.test(entry),
    'the Clear console tooltip is claiming a session reset again',
  );
  // And it has to point at the thing that DOES clear libraries.
  assert.match(entry, /Restart R/);
});

test('reset() only touches the console environment, and says what survives', () => {
  const body = CONSOLE_SRC.slice(CONSOLE_SRC.indexOf('async reset()'), CONSOLE_SRC.indexOf('// --- variables'));
  // Scoped to the console env — NOT globalenv, which is where Run R script works (#160).
  assert.match(body, /scope:\s*'console'/);
  assert.ok(!/detach\(|unloadNamespace|library\.dynam/.test(body), 'reset() must not try to unload packages');
  // The note must name what is left behind rather than implying a clean slate.
  assert.match(body, /[Ll]oaded libraries/);
  assert.match(body, /Restart R/);
});

// --- the real reset ------------------------------------------------------------------

test('the console offers a genuine restart, and confirms before taking it', () => {
  assert.match(CONSOLE_SRC, /class="rc-restart"/, 'the Restart R control is gone');
  const body = CONSOLE_SRC.slice(CONSOLE_SRC.indexOf('async #restart()'), CONSOLE_SRC.indexOf('// --- variables'));
  assert.match(body, /webr\.restart\(\)/, 'it must restart the runtime, not fake it');
  // Destructive beyond the console's own state — every installed package goes — so it
  // asks first and says what survives.
  assert.match(body, /showModal\(\)/, 'a restart must be confirmed');
  assert.match(body, /every loaded library/i);
  assert.match(body, /data, projects and output are kept/i);
  // A cancelled restart must do nothing at all.
  assert.match(body, /if \(!go\) return;/);
  // Afterwards the Libraries row has to be re-read, or it keeps showing the old session.
  assert.match(body, /#refreshLibs\(\)/);
});

test('the scope banner survives both clearing and restarting', () => {
  // Both wipe `.rc-term`; the banner lives outside it, so neither may take it. Verified
  // in the browser too — the banner was still present after a real restart.
  const reset = CONSOLE_SRC.slice(CONSOLE_SRC.indexOf('async reset()'), CONSOLE_SRC.indexOf('// --- variables'));
  for (const [name, body] of [['reset', reset], ['restart', CONSOLE_SRC.slice(CONSOLE_SRC.indexOf('async #restart()'), CONSOLE_SRC.indexOf('// --- variables'))]]) {
    assert.ok(!/rc-scope/.test(body), `${name}() must not touch the scope banner`);
  }
});
