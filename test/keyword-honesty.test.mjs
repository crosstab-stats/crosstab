/**
 * @file test/keyword-honesty.test.mjs
 * **A keyword is a promise.** This guard holds every plugin to it.
 *
 * The finding that produced this test: `builtin-econometrics`'s Panel regression listed
 * `hausman` among its search keywords while the run reported coefficients, an R², and
 * nothing else. Someone searching for the test that picks their panel estimator was sent
 * to an item that did not compute it and said nothing about it. Nothing was broken, every
 * other test passed, and the output looked complete.
 *
 * Asking the same question of all 65 plugins turned up two more of the same shape, so the
 * question is now asked automatically.
 *
 * **The standard.** A keyword that names a specific procedure is honest when the
 * destination either COMPUTES that procedure or NAMES it in its own output. Silence is
 * the failure mode. Two things follow:
 *
 *  - Evidence is read from COMMENT-STRIPPED source. A keyword must not be justified by a
 *    doc comment explaining the statistic, only by code that runs or text a user reads.
 *    (CLAUDE.md records this trap from the other direction — a guard asserting ABSENCE
 *    that matched the comment explaining the absence. Presence has the mirror problem.)
 *  - A keyword is never its own evidence, so the keyword arrays are removed before
 *    searching.
 *
 * **What is NOT audited.** Topic words — `economics`, `regression`, `nvivo`, `otter` —
 * are search aids. `nvivo` does not claim CrossTab runs NVivo, it claims relevance, and
 * a keyword that catches a word the UI never uses is a keyword doing its job. Only the
 * eponymous-test and named-statistic vocabulary below is a promise about output.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';

// --- the vocabulary that counts as a promise ---------------------------------

/**
 * Words that name a specific procedure. A plugin claiming one of these is claiming the
 * reader will meet that statistic, not merely that the topic is nearby.
 *
 * Eponyms dominate because a surname has no generic meaning to hide behind: nobody types
 * "goldfeld" hoping for a vibe. Add to this list when a new named procedure appears; the
 * cost of a false positive is one allowlist line with a reason, which is cheap, and the
 * cost of a false negative is another hausman.
 */
const PROMISE_WORDS = new Set(`
hausman sargan basmann
breusch pagan godfrey durbin watson goldfeld quandt koenker
jarque bera ramsey reset chow
shapiro wilk levene bartlett anderson darling kolmogorov smirnov lilliefors
mauchly greenhouse geisser huynh feldt
tukey bonferroni sidak scheffe dunnett holm hochberg benjamini
welch satterthwaite mann whitney kruskal wallis wilcoxon mcnemar cochran friedman
hosmer lemeshow nagelkerke snell mcfadden tjur brier
brant wald
dickey fuller kpss phillips perron johansen granger engle bollerslev ljung
arellano newey
sobel baron kenny
cronbach guttman
kaiser meyer olkin varimax promax oblimin scree
mahalanobis procrustes
bray curtis jaccard sorensen shannon simpson chao pielou
gini theil atkinson lorenz palma herfindahl hoover duncan
kaplan meier aalen schoenfeld
moran geary getis lisa
cramer somers tschuprow yule
hedges orwin egger begg dersimonian laird
rao scott horvitz
rubin
`.trim().split(/\s+/));

// --- reading the sources ------------------------------------------------------

/**
 * Strip comments so a doc comment cannot vouch for a keyword.
 *
 * Handles JS block and line comments, plus `#` comments inside the R that plugins
 * interpolate into template literals — a plugin's R is full of explanatory `#` lines, and
 * several of them name the very statistics being audited.
 */
export function stripComments(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    if (src.startsWith('/*', i)) {
      const j = src.indexOf('*/', i + 2);
      i = j < 0 ? n : j + 2;
      continue;
    }
    if (src.startsWith('//', i)) {
      const j = src.indexOf('\n', i);
      i = j < 0 ? n : j;
      continue;
    }
    // An R comment: `#` at the start of a line (allowing indentation).
    if (src[i] === '#') {
      let k = out.length - 1;
      while (k >= 0 && (out[k] === ' ' || out[k] === '\t')) k -= 1;
      if (k < 0 || out[k] === '\n') {
        const j = src.indexOf('\n', i);
        i = j < 0 ? n : j;
        continue;
      }
    }
    out.push(src[i]);
    i += 1;
  }
  return out.join('');
}

/** Every `keywords: [...]` array in a source, as arrays of words. */
export function keywordArrays(src) {
  return [...src.matchAll(/keywords:\s*\[(.*?)\]/gs)]
    .map((m) => [...m[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1]));
}

/** The source with its keyword arrays blanked: a keyword is not its own evidence. */
export function withoutKeywordArrays(src) {
  return src.replace(/keywords:\s*\[.*?\]/gs, '');
}

/**
 * Does `haystack` show any trace of the procedure `keyword` names?
 *
 * Matched per promise-word rather than on the whole phrase, because the keyword and the
 * thing it refers to are spelled differently all over this codebase: a keyword says
 * `breusch pagan`, the output says `Breusch–Pagan` with an en dash, and the R says
 * `bptest`. Requiring every promise-word in the phrase to appear somewhere is the
 * check that survives all three spellings.
 */
export function hasTrace(haystack, keyword) {
  const words = keyword.toLowerCase().split(/[\s-]+/).filter((w) => PROMISE_WORDS.has(w));
  if (!words.length) return true; // not a promise — nothing to honour
  const hay = haystack.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Is this keyword in the audited vocabulary at all? */
export function isPromise(keyword) {
  return keyword.toLowerCase().split(/[\s-]+/).some((w) => PROMISE_WORDS.has(w));
}

/**
 * Audit one module. Returns the keywords that promise a procedure with no trace of it.
 *
 * @param {{code: string, prose?: string}} sources
 * @returns {string[]}
 */
export function unkeptPromises({ code, prose = '' }) {
  const claimed = keywordArrays(code).flat();
  // Prose counts as evidence: a how-to page that explains the statistic is a destination
  // that addresses it, which is the standard. Code counts for the obvious reason.
  const evidence = `${stripComments(withoutKeywordArrays(code))}\n${prose}`;
  return [...new Set(claimed.filter((k) => isPromise(k) && !hasTrace(evidence, k)))];
}

// --- the allowlist ------------------------------------------------------------

/**
 * Keywords where the word legitimately differs from the implementation, with the reason.
 *
 * Every entry is a case where the procedure IS produced under another name. The reason
 * field is the point of the list: it is the documentation of why the audit was overruled,
 * and a future reader can check the claim rather than trust it.
 */
const ALLOWED = {
  'builtin-trend': {
    'theil-sen': 'computed as trend::sens.slope and labelled "Sen\'s slope" — the Theil–Sen '
      + 'estimator IS the median of pairwise slopes, so these are two names for one statistic',
  },
};

// --- the audit over the real tree ----------------------------------------------

const PLUGINS = readdirSync('plugins').filter((d) => existsSync(`plugins/${d}/index.js`));

test('every plugin keyword that names a procedure has that procedure behind it', () => {
  const violations = [];
  for (const plug of PLUGINS) {
    const code = readFileSync(`plugins/${plug}/index.js`, 'utf8');
    const prosePath = `plugins/${plug}/howto.md`;
    const prose = existsSync(prosePath) ? readFileSync(prosePath, 'utf8') : '';
    for (const kw of unkeptPromises({ code, prose })) {
      if (ALLOWED[plug]?.[kw]) continue;
      violations.push(`${plug}: '${kw}'`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    'These keywords name a statistic the plugin never produces or mentions. Either compute '
    + 'it, say something about it in the output, or drop the keyword — see the file header.',
  );
});

test('core’s own how-to topics keep their keyword promises', () => {
  const code = readFileSync('core/howto-core.js', 'utf8');
  const prose = readFileSync('docs/howto-core.md', 'utf8');
  assert.deepEqual(unkeptPromises({ code, prose }), []);
});

// --- the guard must actually discriminate ---------------------------------------

test('NEGATIVE CONTROL: the guard catches the hausman case it was written for', () => {
  // The panel manifest as it really was: the keyword present, the test absent.
  const before = `
    export const manifest = {
      keywords: ['panel', 'fixed effects', 'hausman', 'within'],
      menu: [{ label: 'Panel regression…', run: 'panel' }],
    };
    export async function panel(app, { dv, ivs }) {
      const rCode = \`fit <- plm(fml, data = pd, model = "within")
        list(terms = rownames(co), r2 = s$r.squared)\`;
      await app.results.appendTable({ columns: ['', 'B'] }, { caption: 'Panel' });
    }`;
  assert.deepEqual(unkeptPromises({ code: before }), ['hausman']);

  // And passes once the test is actually computed.
  const after = before.replace(
    'list(terms = rownames(co), r2 = s$r.squared)',
    'haus <- phtest(wfit, rfit); list(hStat = .st(haus))',
  ).replace(
    "{ caption: 'Panel' }",
    "{ caption: 'Which panel estimator?' }",
  ) + "\n// a row named for it\nconst row = ['Hausman (FE vs RE)', stat];";
  assert.deepEqual(unkeptPromises({ code: after }), []);
});

test('NEGATIVE CONTROL: a doc comment does not vouch for a keyword', () => {
  // This is the trap from the other direction. A plugin whose ONLY mention of the
  // statistic is the comment explaining it must still fail.
  const commentOnly = `
    /**
     * Panel regression. The Hausman test is the usual arbiter between FE and RE,
     * and a Breusch-Pagan LM test compares pooled OLS against random effects.
     */
    export const manifest = { keywords: ['hausman', 'breusch pagan'] };
    export async function panel(app) { /* nothing */ }`;
  assert.deepEqual(unkeptPromises({ code: commentOnly }).sort(), ['breusch pagan', 'hausman']);

  // An R `#` comment is a comment too, and plugins are full of them.
  const rComment = `
    export const manifest = { keywords: ['jarque bera'] };
    const r = \`
      # Jarque-Bera on the residuals, on the uncorrected moments
      x <- residuals(fit)\`;`;
  assert.deepEqual(unkeptPromises({ code: rComment }), ['jarque bera']);
});

test('NEGATIVE CONTROL: a keyword is not its own evidence', () => {
  // Two keyword arrays, so a word in one cannot vouch for the same word in the other.
  const twice = `
    export const manifest = {
      keywords: ['levene'],
      howtoIndex: [{ id: 'x', keywords: ['levene', 'homogeneity'] }],
    };`;
  assert.deepEqual(unkeptPromises({ code: twice }), ['levene']);
});

test('POSITIVE CONTROL: evidence in output text, in R, or in prose all count', () => {
  const inOutput = `export const manifest = { keywords: ['mann-whitney'] };
    const rows = [['Mann-Whitney U', u]];`;
  assert.deepEqual(unkeptPromises({ code: inOutput }), [], 'an output label is evidence');

  // The R function name differs from the statistic's name more often than not.
  const inR = `export const manifest = { keywords: ['shapiro'] };
    const r = \`sw <- shapiro.test(x)\`;`;
  assert.deepEqual(unkeptPromises({ code: inR }), [], 'the R call is evidence');

  // A COMPOUND name needs both halves, and that is deliberate rather than pedantry:
  // `shapiro.test` alone does not tell a reader the statistic is Shapiro–Wilk, which is
  // why the real plugin labels its column "Shapiro–Wilk W". Claiming `wilk` on the R call
  // alone is a thinner promise than claiming `shapiro`.
  const halfOnly = `export const manifest = { keywords: ['shapiro', 'wilk'] };
    const r = \`sw <- shapiro.test(x)\`;`;
  assert.deepEqual(unkeptPromises({ code: halfOnly }), ['wilk']);

  const labelled = `export const manifest = { keywords: ['shapiro', 'wilk'] };
    const r = \`sw <- shapiro.test(x)\`;
    const cols = ['Shapiro-Wilk W', 'Sig.'];`;
  assert.deepEqual(unkeptPromises({ code: labelled }), [], 'the label completes the name');

  const inProse = `export const manifest = { keywords: ['welch'] };`;
  assert.deepEqual(
    unkeptPromises({ code: inProse, prose: 'prefer the Welch "equal variances not assumed" row' }),
    [],
    'a how-to that addresses the statistic is a destination that keeps the promise',
  );
});

test('POSITIVE CONTROL: topic words are not audited, in either direction', () => {
  // The audit must not start demanding that `nvivo` be implemented.
  const topical = `export const manifest = {
      keywords: ['qualitative', 'nvivo', 'atlas', 'economics', 'regression', 'otter'],
    };`;
  assert.deepEqual(unkeptPromises({ code: topical }), []);
  assert.equal(isPromise('nvivo'), false);
  assert.equal(isPromise('regression'), false);
  assert.equal(isPromise('hausman'), true);
  assert.equal(isPromise('breusch pagan lm'), true);
});

test('the promise vocabulary covers what the audit actually found', () => {
  // Spot-check that the words whose absence was a real bug are in the list. A vocabulary
  // that quietly lost `hausman` would make this whole file pass while proving nothing.
  for (const w of ['hausman', 'lisa', 'wald', 'brant', 'sargan', 'greenhouse']) {
    assert.ok(PROMISE_WORDS.has(w), `${w} dropped out of the promise vocabulary`);
  }
});

test('NEGATIVE CONTROL: reverting a real fix brings the real violation back', () => {
  // Synthetic fixtures prove the function works on synthetic input. This proves it
  // protects the two fixes that prompted the audit, by mutating the REAL sources.
  const spatial = readFileSync('plugins/builtin-spatial/index.js', 'utf8');
  const spatialProse = readFileSync('plugins/builtin-spatial/howto.md', 'utf8');

  // As it stands: clean.
  assert.deepEqual(unkeptPromises({ code: spatial, prose: spatialProse }), []);

  // Now take the local statistic back out — the state the plugin was actually in, where
  // it computed global Moran's I and Geary's C and claimed LISA anyway.
  const noLisa = spatial
    .replace(/localmoran/g, 'XXX')
    .replace(/lisa(Type|Count|Sig|Min|Max)/g, 'yyy$1')
    .replace(/LISA/g, 'ZZZ')
    .replace(/local Moran/gi, 'qqq');
  assert.deepEqual(
    unkeptPromises({ code: noLisa }),
    ['lisa'],
    'with the local statistic gone the lisa keyword must be reported again',
  );

  // Same for the Wald naming in econometrics: the fix was to NAME what
  // car::linearHypothesis already computed, so removing the name must fail.
  const econ = readFileSync('plugins/builtin-econometrics/index.js', 'utf8');
  const econProse = readFileSync('plugins/builtin-econometrics/howto.md', 'utf8');
  assert.deepEqual(unkeptPromises({ code: econ, prose: econProse }), []);
  const noWald = econ.replace(/Wald test/g, 'restriction test').replace(/— Wald /g, '');
  assert.deepEqual(
    unkeptPromises({ code: noWald }),
    ['wald'],
    'with the word gone from the output the wald keyword must be reported again',
  );
});

test('the prose tier is deliberate, and the code tier is checked separately', () => {
  // Worth stating outright: a plugin may satisfy a promise through its how-to page, since
  // a page that explains the statistic is a destination that addresses it. But that is a
  // weaker tier than computing it, so this records which plugins rely on prose alone —
  // if the list grows, the standard is being leaned on rather than met.
  const proseOnly = [];
  for (const plug of PLUGINS) {
    const code = readFileSync(`plugins/${plug}/index.js`, 'utf8');
    const prosePath = `plugins/${plug}/howto.md`;
    if (!existsSync(prosePath)) continue;
    const prose = readFileSync(prosePath, 'utf8');
    const withProse = unkeptPromises({ code, prose });
    const withoutProse = unkeptPromises({ code });
    for (const kw of withoutProse) {
      if (!withProse.includes(kw) && !ALLOWED[plug]?.[kw]) proseOnly.push(`${plug}: '${kw}'`);
    }
  }
  // Empty, and that is the stronger result: EVERY procedure keyword in the tree is kept
  // by the plugin's own code, counting the text it writes into the output. `welch` on
  // builtin-assumptions was the case expected to land here, and it does not — Levene's
  // own closing line names Welch as the remedy it decides on, and that line is a string
  // in index.js rather than documentation.
  //
  // A name appearing here later is not a failure, it is a notice: that plugin is keeping
  // its promise in the how-to page and nowhere a user running the analysis would see.
  assert.deepEqual(proseOnly, []);
});
