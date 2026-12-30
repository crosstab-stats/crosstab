/**
 * @file howto-questions.test.mjs
 * `questions` on a how-to topic (#241) — and the promise they make.
 *
 * A question listed on a card is a claim that the card answers it. Same contract as a
 * manifest keyword, and the same failure if it is broken: *"how do I know if my sample
 * is big enough?"* on a page that never mentions power is a confident signpost to a
 * dead end, and the reader blames themselves for not finding the answer. Silence would
 * have been kinder.
 *
 * So the honesty check is the heart of this file: a question's content words must
 * actually appear in the page that claims to address it. The bar is **half** of them —
 * low enough that ordinary phrasing survives ("Did these groups differ on a number?"
 * against a body that says groups and differ but not number), high enough that a
 * question about a subject the page never raises cannot pass.
 *
 * Where a topic is a ROUTER whose body is mostly links — `task-choose-a-test` is the
 * exemplar — the titles of the topics it links to count as part of the answer, because
 * routing you to the right page IS the answer there.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';

import { normalizeTopic, filterTopics, rankTopics } from '../core/howto.js';
import { CORE_HOWTO } from '../core/howto-core.js';

/** Sidecar bodies as `{id: text}` for one file. */
function bodiesOf(path) {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  const out = {};
  let id = null;
  const buf = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^---\s*id:\s*([\w-]+)\s*$/);
    if (m) {
      if (id) out[id] = buf.join('\n');
      id = m[1];
      buf.length = 0;
    } else if (id) buf.push(line);
  }
  if (id) out[id] = buf.join('\n');
  return out;
}

/**
 * Every topic that declares questions, paired with the text that must answer them.
 *
 * Read from the SOURCE rather than by importing each plugin: a plugin module is an ES
 * module with imports of its own, and the manifests are what this test is about.
 */
function topicsWithQuestions() {
  const out = [];

  const push = (topic, body, titles) => {
    if (topic?.questions?.length) out.push({ topic, body, titles });
  };

  const coreBodies = bodiesOf('docs/howto-core.md');
  const byId = new Map();
  for (const raw of CORE_HOWTO.howtoIndex) {
    const t = normalizeTopic(raw, { pluginId: 'crosstab' });
    if (t) byId.set(t.id, t);
  }
  // Plugin topics, so a core topic's seeAlso into a plugin page still resolves.
  const pluginBodies = {};
  for (const dir of readdirSync('plugins')) {
    const idx = `plugins/${dir}/index.js`;
    if (!existsSync(idx)) continue;
    const src = readFileSync(idx, 'utf8');
    for (const m of src.matchAll(/\{\s*\n\s*id:\s*'([\w-]+)',\s*\n\s*title:\s*'([^']*)'/g)) {
      byId.set(m[1], { id: m[1], title: m[2], questions: [], seeAlso: [] });
    }
    Object.assign(pluginBodies, bodiesOf(`plugins/${dir}/howto.md`));
    // Questions declared by a plugin. Anchored by scanning BACK from each `questions:`
    // to the nearest preceding `id:` -- a forward window from `id:` spanned the gap
    // between two topics and filed crosstabs-percentages' questions under
    // crosstabs-basics, so the honesty test ran them against the wrong body.
    for (const m of src.matchAll(/questions:\s*\[([\s\S]*?)\]/g)) {
      const owner = [...src.slice(0, m.index).matchAll(/\bid:\s*'([\w-]+)'/g)].pop();
      if (!owner) continue;
      const id = owner[1];
      const questions = [...m[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)]
        .map((x) => x[1].replace(/\\(['\\])/g, '$1'));
      if (questions.length) {
        push({ id, title: byId.get(id)?.title ?? id, questions }, pluginBodies[id] ?? '', []);
      }
    }
  }

  for (const t of byId.values()) {
    if (!t.questions?.length) continue;
    const titles = (t.seeAlso ?? []).map((id) => byId.get(id)?.title ?? '').join(' ');
    push(t, coreBodies[t.id] ?? '', titles);
  }
  return out;
}

const STOP = new Set(('a an the i my me and or but is are was were do does did of for to in on at it its'
  + ' that this these those with from by as be been so if then than when what which who how why'
  + ' can could should would will not no nor you your they them their there here out up about'
  + ' have has had get got go going one two three some any all each other into').split(/\s+/));

// Hyphens SPLIT. Prose spells the same name three ways -- Shapiro-Wilk,
// Shapiro–Wilk, Shapiro Wilk -- and treating the hyphenated form as one token
// made a question fail against a body that says exactly the same thing with an
// en-dash. That is a tokeniser artefact masquerading as a dishonest question.
const words = (s) => (String(s).toLowerCase().match(/[a-z]+/g) || [])
  .filter((w) => !STOP.has(w) && w.length > 2);
/**
 * Crude singular/plural fold, so "groups" matches "group".
 *
 * Strips ONE trailing `s`, not `es`: the greedy version turned "places" into "plac" and
 * "maximises" into "maximis" while the singular on the page stayed whole, so a question
 * using the same word in the other number read as unanswered. Three false failures
 * before the rule was wrong rather than the questions. Length-guarded so "yes" is not
 * folded to "ye".
 */
const stem = (w) => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y`
  : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1)
    : w);

// --- the field itself ----------------------------------------------------------

test('normalizeTopic keeps questions, and defaults them to an empty list', () => {
  // It is an explicit allow-list that builds a new object from named fields, so an
  // unknown field is silently dropped — the failure mode would be a manifest that looks
  // right and does nothing.
  const t = normalizeTopic({ id: 'x', title: 'X', questions: ['Why?', 42, '  '] });
  assert.deepEqual(t.questions, ['Why?'], 'strings only, trimmed, non-strings dropped');
  assert.deepEqual(normalizeTopic({ id: 'y', title: 'Y' }).questions, []);
});

test('a whole typed question can now match a topic, which it could not before', () => {
  // The defect this feature is for: filterTopics AND-matches every term, so a sentence
  // failed on its connective words. "does" and "affect" are in nobody's keyword list.
  const topics = [normalizeTopic({
    id: 't', title: 'Two numeric variables', keywords: ['correlation'],
    questions: ['Do these two numbers move together?'],
  })];
  assert.equal(filterTopics(topics, 'do these numbers move together').length, 1);
  // And the control: without the questions the same query finds nothing.
  const bare = [normalizeTopic({ id: 't', title: 'Two numeric variables', keywords: ['correlation'] })];
  assert.equal(filterTopics(bare, 'do these numbers move together').length, 0);
});

test('questions never make a topic match a query about something else', () => {
  const topics = [normalizeTopic({
    id: 't', title: 'Recode a variable', questions: ['How do I group ages into bands?'],
  })];
  assert.equal(filterTopics(topics, 'kaplan meier survival').length, 0);
});

// --- the promise ---------------------------------------------------------------

test('every question is answered by the page that claims to address it', () => {
  const failures = [];
  for (const { topic, body, titles } of topicsWithQuestions()) {
    const hay = new Set(words(`${topic.title} ${body} ${titles}`).map(stem));
    for (const q of topic.questions) {
      const ws = [...new Set(words(q).map(stem))];
      if (!ws.length) continue;
      const hits = ws.filter((w) => hay.has(w));
      if (hits.length * 2 < ws.length) {
        failures.push(`${topic.id}: "${q}" — only ${hits.length}/${ws.length} of its words `
          + `appear on the page (missing: ${ws.filter((w) => !hay.has(w)).join(', ')})`);
      }
    }
  }
  assert.deepEqual(failures, [], `\n${failures.join('\n')}\n`);
});

test('a question is not just the title again', () => {
  // A question that restates the title adds nothing to search and nothing to the card.
  const failures = [];
  for (const { topic } of topicsWithQuestions()) {
    const t = new Set(words(topic.title).map(stem));
    for (const q of topic.questions) {
      const ws = [...new Set(words(q).map(stem))];
      if (ws.length && ws.every((w) => t.has(w))) failures.push(`${topic.id}: "${q}"`);
    }
  }
  assert.deepEqual(failures, [], 'these questions restate their own title');
});

test('no topic lists more than five, and none are duplicated', () => {
  // The spike's held-out figure (32% against 76% authored) says questions overfit their
  // author; the answer is few and distinct, not many and synonymous.
  for (const { topic } of topicsWithQuestions()) {
    assert.ok(topic.questions.length <= 5, `${topic.id} lists ${topic.questions.length}`);
    const seen = new Set(topic.questions.map((q) => q.toLowerCase().trim()));
    assert.equal(seen.size, topic.questions.length, `${topic.id} repeats a question`);
  }
});

test('the authored set is real, so these guards are exercised', () => {
  const all = topicsWithQuestions();
  assert.ok(all.length >= 12, `expected at least 12 topics with questions, found ${all.length}`);
  const n = all.reduce((a, t) => a + t.topic.questions.length, 0);
  assert.ok(n >= 25, `expected at least 25 questions, found ${n}`);
});

// --- the near-miss fallback ------------------------------------------------------

const SOME = [
  normalizeTopic({ id: 'predict', title: 'How do I predict an outcome from several variables?',
    keywords: ['regression', 'predictors', 'categorical'] }),
  normalizeTopic({ id: 'logit', title: 'Binary logistic regression',
    keywords: ['outcome', 'two categories', 'odds'] }),
  normalizeTopic({ id: 'km', title: 'Kaplan-Meier curves', keywords: ['survival', 'censoring'] }),
];

test('a reasonable question that matches nothing exactly still gets near misses', () => {
  // The report: "How to determine which of two categories best determines outcome"
  // returned an empty list, because `filterTopics` needs EVERY term and three of these
  // words appear nowhere in the catalogue. An empty list reads as "the program cannot
  // do that", which was false.
  const q = 'How to determine which of two categories best determines outcome';
  assert.equal(filterTopics(SOME, q).length, 0, 'the exact filter still finds nothing');
  const near = rankTopics(SOME, q);
  assert.ok(near.length >= 1, 'but the fallback finds something');
  assert.ok(near.some((n) => n.topic.id === 'logit' || n.topic.id === 'predict'));
  assert.ok(!near.some((n) => n.topic.id === 'km'), 'and not the unrelated one');
});

test('a word the catalogue has never used is dropped, not counted against everything', () => {
  // Otherwise it raises the bar for the words that CAN discriminate: the report's query
  // asked for five things, three of which no topic carries.
  const withJunk = rankTopics(SOME, 'xyzzy outcome categorical predictors');
  const without = rankTopics(SOME, 'outcome categorical predictors');
  assert.deepEqual(withJunk.map((n) => n.topic.id), without.map((n) => n.topic.id));
});

test('inflections fold together, so determine and determines are one word', () => {
  const t = [normalizeTopic({ id: 'a', title: 'Determining the winner', keywords: ['category'] })];
  assert.ok(rankTopics(t, 'determine category').length, 'determine finds determining');
  assert.ok(rankTopics(t, 'determines categories').length, 'and so do their inflections');
});

test('nonsense still returns nothing — the floor is the honest half', () => {
  // Every query returning something is its own lie. Two distinct known words minimum,
  // and at least half the query's weight.
  assert.deepEqual(rankTopics(SOME, 'zzz qqq'), []);
  assert.deepEqual(rankTopics(SOME, 'outcome'), [], 'one word is not enough to rank on');
  assert.deepEqual(rankTopics(SOME, ''), []);
});

test('a rare word outweighs a common one, so half the WEIGHT is not half the words', () => {
  // "is my data normal" found only Mann-Whitney while the floor counted words: with two
  // terms, half-of-them is both of them, which is the AND this fallback exists to escape.
  // The page named "Check normality" never says "data", and it is the answer.
  // Rarity has to be REAL for an IDF weight to mean anything: in the live catalogue
  // "data" is in 39 of 196 topics and "normal" in 5. A three-topic fixture made them
  // equally rare and measured nothing, so the filler below is the corpus, not padding.
  const topics = [
    normalizeTopic({ id: 'normality', title: 'Check normality', keywords: ['shapiro wilk', 'qq plot'] }),
    normalizeTopic({ id: 'mw', title: 'Mann-Whitney U', keywords: ['data', 'no normality assumption'] }),
    normalizeTopic({ id: 'prep', title: 'Prepare data', keywords: ['data', 'import', 'clean'] }),
    ...['import', 'export', 'merge', 'reshape', 'filter', 'sort', 'codebook', 'grid']
      .map((k) => normalizeTopic({ id: `f-${k}`, title: `Work with ${k}`, keywords: ['data', k] })),
  ];
  const near = rankTopics(topics, 'is my data normal');
  assert.equal(near[0]?.topic.id, 'normality', 'the page about normality comes first');
  // The negative control: a topic carrying only the COMMON word must not clear the floor,
  // or "data" alone would drag in everything that mentions it.
  assert.ok(!near.some((n) => n.topic.id === 'prep'), 'the common word alone is not enough');
});

test('a term in the title counts double — where a word sits is evidence', () => {
  // Both topics carry both words; only one is NAMED for them. Without this, the topic
  // that merely mentions the rare word in passing can outrank the one about it.
  const topics = [
    normalizeTopic({ id: 'about', title: 'Missing values', keywords: ['codes'] }),
    normalizeTopic({ id: 'mentions', title: 'Describe a variable', keywords: ['missing values', 'mean', 'counts'] }),
  ];
  const near = rankTopics(topics, 'missing values');
  assert.equal(near[0]?.topic.id, 'about');
  // Negative control: strip the title match and the order reverses, so the test is
  // measuring the title weighting and not the tie-break on haystack length.
  const flat = [
    normalizeTopic({ id: 'about', title: 'Blank entries', keywords: ['codes', 'missing values'] }),
    normalizeTopic({ id: 'mentions', title: 'Missing values', keywords: ['codes'] }),
  ];
  assert.equal(rankTopics(flat, 'missing values')[0]?.topic.id, 'mentions');
});

test('ranking never promotes a topic the exact filter would have found anyway', () => {
  // The fallback only runs when filterTopics is empty, but it must agree about what a
  // topic SAYS — one haystack, so the two can never disagree.
  const hits = filterTopics(SOME, 'logistic regression');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'logit');
});
