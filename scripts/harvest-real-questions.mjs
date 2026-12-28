/**
 * @file scripts/harvest-real-questions.mjs
 * Fetch real questions people actually asked, as a HELD-OUT test set for the router.
 *
 *   node scripts/harvest-real-questions.mjs > spike/real-questions.tsv
 *
 * ## Why this exists
 *
 * The router spike reached 76% top-1 against questions the same author also wrote the
 * index for. That number is an upper bound and nothing else — the phrasings were kept
 * apart deliberately, but one person's idea of how a question sounds is still one
 * person's idea. The only way to learn the real rate is to ask it of questions nobody
 * here wrote.
 *
 * Stack Exchange's `stats` site is the closest public thing to our users typing: people
 * describing data they have and asking what to do with it.
 *
 * ## Why nothing is committed
 *
 * Stack Exchange content is CC BY-SA. This repo is Unlicense. Committing a few hundred
 * question titles would mix the two and make the licence of the result a question
 * somebody has to answer — so the SCRIPT is committed (it is ours) and the data is
 * fetched when you run it. Attribution travels with the output, and the output is
 * gitignored.
 *
 * ## What it keeps
 *
 * Titles that read like "I have data, what do I do", not "why is ANOVA equivalent to
 * regression". The second kind dominates the high-vote lists and is not what a router
 * is for — it is a question about statistics, not a request to run one.
 */
const SITE = 'stats';
const PAGESIZE = 100;

/** Tags spanning our answer space. Deliberately broad: a test set drawn from three
 *  tags would measure three corners of the index. */
const TAGS = [
  'anova', 't-test', 'regression', 'logistic', 'chi-squared', 'mixed-model',
  'repeated-measures', 'nonparametric', 'survival', 'time-series', 'factor-analysis',
  'clustering', 'correlation', 'count-data', 'ordinal-data', 'multiple-comparisons',
  'sample-size', 'bootstrap', 'missing-data', 'panel-data', 'causality',
  'structural-equation-modeling', 'meta-analysis', 'spatial', 'text-mining',
  'reliability', 'survey', 'experiment-design', 'mediation', 'quantile-regression',
];

/**
 * Looks like somebody describing their own situation.
 *
 * Tuned to REJECT the theory questions that dominate by votes. The signal is a
 * first-person description of data or a request for a recommendation; the anti-signal
 * is a question about why two methods relate to each other.
 */
const WANTED = /\b(which|what)\b.{0,40}\b(test|model|analysis|method|approach)\b|^how (do|can|should) i\b|\bi have\b.{0,60}\b(data|sample|groups|variables|observations|participants|subjects)\b|\bis (a|an|the)\b.{0,30}\bappropriate\b|\bbest way to\b/i;
const UNWANTED = /\bwhy is\b|\bwhat is the difference between\b|\bequivalent\b|\bintuition\b|\bderiv|\bproof\b|\bprove\b|\bnotation\b|\bterminology\b/i;

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&hellip;/g, '…');

async function page(tag) {
  const url = `https://api.stackexchange.com/2.3/questions?order=desc&sort=votes`
    + `&tagged=${encodeURIComponent(tag)}&site=${SITE}&pagesize=${PAGESIZE}`;
  const res = await fetch(url, { headers: { 'accept-encoding': 'gzip' } });
  if (!res.ok) throw new Error(`${tag}: HTTP ${res.status}`);
  return res.json();
}

const seen = new Set();
const out = [];
let quota = null;

for (const tag of TAGS) {
  try {
    // eslint-disable-next-line no-await-in-loop -- sequential on purpose: the API is
    // rate-limited and a burst earns a backoff that costs more than the wait.
    const d = await page(tag);
    quota = d.quota_remaining ?? quota;
    for (const q of d.items || []) {
      const title = decode(q.title || '').trim();
      if (!title || seen.has(title)) continue;
      if (!WANTED.test(title) || UNWANTED.test(title)) continue;
      seen.add(title);
      out.push({ tag, title, link: q.link });
    }
  } catch (e) {
    process.stderr.write(`[harvest] ${e.message}\n`);
  }
}

process.stderr.write(`[harvest] ${out.length} candidate questions from ${TAGS.length} tags; API quota left ${quota}\n`);
process.stdout.write('# Real questions from stats.stackexchange.com, CC BY-SA.\n');
process.stdout.write('# Fetched, not committed — see scripts/harvest-real-questions.mjs.\n');
process.stdout.write('# tag\ttitle\tlink\n');
for (const r of out) process.stdout.write(`${r.tag}\t${r.title}\t${r.link}\n`);
