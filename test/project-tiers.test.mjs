/**
 * @file project-tiers.test.mjs
 * Every tier of the one true log has to be in the thing that writes the log out.
 *
 * `ProjectSync#snapshot` assembles the flat log TIER BY TIER, by hand:
 *
 *     collection ops → each dataset's ops → orphaned ops → analysis → workspaces →
 *     assets → items → project meta → plugin activation → sharing → chart views
 *
 * That is a list someone has to remember to add to. A tier missing from it is not
 * half-broken, it is entirely absent: the ops exist in memory, fold correctly, undo
 * correctly, and are never written to a project or a bundle. Nothing else fails, which
 * is what makes it hard to notice — the chart-view tier shipped that way and was caught
 * only by exporting a bundle and searching the bytes for `setChartView`.
 *
 * So this test reads the assembly and insists each known tier predicate appears in it.
 * It is source-level because `#snapshot` is private, async, and needs a live DuckDB —
 * and because what is being checked is precisely whether a LINE WAS WRITTEN, which is a
 * question about the source.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from '../core/plugin-modules.js';

const SRC = stripComments(readFileSync('core/project-sync.js', 'utf8'));

/** The assembly itself: from the start of `#snapshot` to where it returns the manifest. */
const assembly = (() => {
  const i = SRC.indexOf('async #snapshot(');
  assert.notEqual(i, -1, '#snapshot is gone or renamed — this guard is measuring nothing');
  const j = SRC.indexOf('return {', i);
  assert.notEqual(j, -1);
  return SRC.slice(i, j);
})();

/**
 * Tiers that live on the project log and are selected by a predicate. Each must be
 * pushed into the assembled log. (The dataset, collection, analysis, workspace, asset
 * and item tiers come through their own getters and are checked separately below.)
 */
const PREDICATE_TIERS = [
  ['project name/meta', 'PROJECT_META.match'],
  ['plugin activation', 'isPluginOp'],
  ['sharing', 'isShareOp'],
  ['chart adjustments', 'isChartViewOp'],
];

for (const [label, predicate] of PREDICATE_TIERS) {
  test(`the ${label} tier is written into the project`, () => {
    assert.match(
      assembly,
      new RegExp(`log\\.push\\(\\.\\.\\.this\\.#log\\.slice\\(${predicate.replace('.', '\\.')}`),
      `${label} ops never reach a saved project or a .crosstab bundle without this line`,
    );
  });
}

test('every tier that has a getter is pushed too', () => {
  for (const getter of ['getAnalysisLog', 'getWorkspaceOps', 'getAssetOps', 'getItemOps']) {
    assert.ok(assembly.includes(getter), `${getter} is not read by the snapshot`);
  }
  assert.match(assembly, /collectionOps\(\)/);
  assert.match(assembly, /orphanDataOps\(\)/);
});

test('a predicate tier imported but never pushed is caught', () => {
  // The guard has to bite on the real failure, which is "imported and used in a fold
  // somewhere, but absent from the assembly". Confirm each predicate appears in the
  // ASSEMBLY, not merely somewhere in the file.
  for (const [, predicate] of PREDICATE_TIERS) {
    const inFile = SRC.includes(predicate);
    const inAssembly = assembly.includes(predicate);
    assert.ok(inFile, `${predicate} is not imported at all`);
    assert.ok(inAssembly, `${predicate} is used in the file but NOT in the snapshot assembly`);
  }
});

test('the chart tier is the one that shipped missing, so it is named here', () => {
  // A regression test with its history attached: chart adjustments were ops, folded,
  // undoable — and absent from every file the app wrote.
  assert.match(assembly, /isChartViewOp/);
  assert.ok(SRC.includes("from './chart-view-log.js'"), 'and the predicate has to be imported');
});
