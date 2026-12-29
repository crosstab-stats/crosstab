/**
 * @file scripts/fetch-coding-corpus.mjs
 * Build the fixture for the code-suggestion spike: human-coded passages, from corpora
 * that were coded by people for their own reasons rather than for us.
 *
 *   node scripts/fetch-coding-corpus.mjs            # both corpora
 *   node scripts/fetch-coding-corpus.mjs ami        # just one
 *
 * Writes `spike/coding-corpus.json` (gitignored — see below) and prints what it found.
 *
 * ## The question the fixture has to be able to answer
 *
 * *Would an on-device embedding model suggest the right code for an uncoded passage,
 * better than no model at all?* That needs passages a human assigned codes to, from a
 * fixed codebook, in a setting that resembles qualitative coding. And it needs more than
 * one such setting, because a single corpus lets whoever picked it pick a flattering one.
 *
 * Three codebooks, deliberately different in shape:
 *
 * | Codebook | Codes | Passage | Why it is here |
 * |---|---|---|---|
 * | **AMI topics** | ~20 named themes | a stretch of meeting transcript | the closest public analogue to thematic coding: content themes over real spoken transcript |
 * | **AMI dialogue acts** | 15 functions | one utterance | the HARD case — function, not content. An embedder reads meaning; "Elicit-Inform" is about what the utterance *does* |
 * | **GoEmotions** | 28 affects | one short comment | many overlapping codes, genuine multi-rater disagreement, short text |
 *
 * If the answer differs between them, that difference is the finding rather than a
 * problem with the fixture.
 *
 * ## Why a script and not committed data
 *
 * Same reasoning as `fetch-statsbomb-match.mjs` and `harvest-real-questions.mjs`: these
 * are other people's corpora with their own licences, and this repo is Unlicense.
 * Committing them would make the licence of the result somebody's problem.
 *
 * **Attribution:**
 *  - AMI Meeting Corpus, University of Edinburgh — CC BY 4.0.
 *    <https://groups.inf.ed.ac.uk/ami/corpus/>
 *  - GoEmotions, Google Research — Apache 2.0.
 *    <https://github.com/google-research/google-research/tree/master/goemotions>
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const AMI_ZIP = 'https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip';
const GOEMO = 'https://raw.githubusercontent.com/google-research/google-research/master/goemotions/data';

const want = (process.argv[2] || 'both').toLowerCase();
const say = (s) => process.stderr.write(`[corpus] ${s}\n`);

// --- a minimal zip reader -----------------------------------------------------
//
// Node has no unzip, and the alternative was telling the reader to run `Expand-Archive`
// first — a documented manual step is a step that gets skipped, and then the script
// reports "no AMI" and nobody knows why. The central directory is a well-specified
// table; only the entries we actually want are inflated.

/** Entries of a zip, as name -> {offset, method, size}. */
function zipIndex(buf) {
  // End-of-central-directory, scanned backwards (it has a variable-length comment).
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 70000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip: no end-of-central-directory');
  let n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  // Zip64, which a 22 MB archive will not be — but a silent wrap to 0xffffffff would
  // read the whole file as one entry, so say so rather than producing nonsense.
  if (p === 0xffffffff) throw new Error('zip64 archives are not supported here');
  const out = new Map();
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central header at ${p}`);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('latin1', p + 46, p + 46 + nameLen);
    out.set(name, { method, csize, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** One entry's bytes, as text. The local header's own name/extra lengths are the
 *  authority on where the data starts — the central directory's are not the same. */
function zipRead(buf, ent) {
  const p = ent.local;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new Error('bad local header');
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + ent.csize);
  const bytes = ent.method === 0 ? raw : inflateRawSync(raw);
  // AMI's XML declares ISO-8859-1 and means it.
  return Buffer.from(bytes).toString('latin1');
}

// --- AMI ----------------------------------------------------------------------

/** `<tag a="1" b="2">` -> {a:'1', b:'2'}; good enough for NXT's flat attribute lists. */
function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

const unescapeXml = (s) => s
  .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/**
 * An NXT child href -> the words it covers.
 *
 * `ES2002a.A.words.xml#id(ES2002a.A.words0)..id(ES2002a.A.words12)` is a RANGE over the
 * words file, and a single `id(x)` with no `..` is a range of one. Resolved against the
 * file's own order rather than by parsing the numeric suffix: the ids are not guaranteed
 * to be dense, and an arithmetic shortcut here would quietly drop or invent words.
 */
function wordsFor(href, wordsByFile) {
  const [file, frag] = href.split('#');
  const list = wordsByFile.get(file);
  if (!list) return [];
  const ids = [...(frag || '').matchAll(/id\(([^)]+)\)/g)].map((m) => m[1]);
  if (!ids.length) return [];
  const a = list.index.get(ids[0]);
  const b = list.index.get(ids[ids.length - 1]);
  if (a === undefined || b === undefined) return [];
  return list.words.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** Every `<w>` of one words file, in order, punctuation dropped. */
function parseWords(xml) {
  const words = [];
  const index = new Map();
  for (const m of xml.matchAll(/<w\b([^>]*)>([\s\S]*?)<\/w>/g)) {
    const a = attrs(m[1]);
    const id = a['nite:id'];
    index.set(id, words.length);
    // `punc="true"` is a comma or full stop as its own element. Keeping them would put a
    // space before every comma in the reconstructed passage.
    words.push(a.punc === 'true' ? '' : unescapeXml(m[2]).trim());
  }
  return { words, index };
}

/** A name table from one of AMI's ontology files: nite:id -> the human-readable name. */
function ontology(xml, tag) {
  const out = new Map();
  for (const m of xml.matchAll(new RegExp(`<${tag}\\b([^>]*)`, 'g'))) {
    const a = attrs(m[1]);
    if (a['nite:id']) out.set(a['nite:id'], a.gloss || a.name || a['nite:id']);
  }
  return out;
}

async function ami() {
  say('downloading AMI manual annotations (~22 MB)…');
  const res = await fetch(AMI_ZIP);
  if (!res.ok) throw new Error(`AMI: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const zip = zipIndex(buf);
  say(`zip opened: ${zip.size} entries`);

  const read = (name) => {
    const ent = zip.get(name);
    return ent ? zipRead(buf, ent) : null;
  };

  const daNames = ontology(read('ontologies/da-types.xml') || '', 'da-type');
  const topicNames = ontology(read('ontologies/default-topics.xml') || '', 'topicname');

  // Every words file, parsed once and shared by both layers.
  const wordsByFile = new Map();
  for (const name of zip.keys()) {
    const m = name.match(/^words\/(.+\.words\.xml)$/);
    if (m) wordsByFile.set(m[1], parseWords(read(name)));
  }
  say(`${wordsByFile.size} words files`);

  const text = (ws) => ws.join(' ').replace(/\s+/g, ' ').trim();

  // --- topics: content themes over stretches of transcript ---------------------
  const topics = [];
  for (const name of zip.keys()) {
    if (!/^topics\/.+\.topic\.xml$/.test(name)) continue;
    const xml = read(name);
    for (const m of xml.matchAll(/<topic\b([^>]*)>([\s\S]*?)<\/topic>/g)) {
      const a = attrs(m[1]);
      const body = m[2];
      // A nested <topic> is a subtopic; its own match handles it. Strip nested bodies so
      // a parent does not also claim every child's words.
      const own = body.replace(/<topic\b[^>]*>[\s\S]*?<\/topic>/g, '');
      // The CONTROLLED vocabulary only. A topic element carries either a pointer into
      // AMI's topic ontology — a real codebook, which is the thing being modelled — or
      // the annotator's own `other_description`, which is free text. Mixing them added
      // 33 codes applied exactly once each ("length of movie", "actors/cast") and would
      // have inflated the codebook with entries no method could ever get right.
      const ptr = own.match(/role="scenario_topic_type"\s+href="[^#]*#id\(([^)]+)\)"/);
      if (!ptr) continue;
      const code = topicNames.get(ptr[1]) || ptr[1];
      const ws = [];
      for (const c of own.matchAll(/<nite:child\s+href="([^"]+)"/g)) ws.push(...wordsFor(c[1], wordsByFile));
      const t = text(ws);
      // Short stretches are mostly "okay" and "mm-hmm"; they carry no signal for any
      // method and would flatter the trivial baselines by padding the easy cases.
      if (t.split(' ').length >= 15) topics.push({ code, text: t });
    }
  }

  // --- dialogue acts: what an utterance DOES ----------------------------------
  const acts = [];
  for (const name of zip.keys()) {
    if (!/^dialogueActs\/.+\.dialog-act\.xml$/.test(name)) continue;
    const xml = read(name);
    for (const m of xml.matchAll(/<dact\b([^>]*)>([\s\S]*?)<\/dact>/g)) {
      const body = m[2];
      const ptr = body.match(/role="da-aspect"\s+href="[^#]*#id\(([^)]+)\)"/);
      if (!ptr) continue; // an unlabelled segment is not a coding
      const code = daNames.get(ptr[1]) || ptr[1];
      const ws = [];
      for (const c of body.matchAll(/<nite:child\s+href="([^"]+)"/g)) ws.push(...wordsFor(c[1], wordsByFile));
      const t = text(ws);
      if (t.split(' ').length >= 4) acts.push({ code, text: t });
    }
  }

  return { 'ami-topics': topics, 'ami-dialogue-acts': acts };
}

// --- GoEmotions ---------------------------------------------------------------

async function goemotions() {
  say('downloading GoEmotions…');
  const labels = (await (await fetch(`${GOEMO}/emotions.txt`)).text()).trim().split('\n');
  const tsv = await (await fetch(`${GOEMO}/train.tsv`)).text();
  const rows = [];
  for (const line of tsv.split('\n')) {
    const [text, ids] = line.split('\t');
    if (!text || !ids) continue;
    const codes = ids.split(',').map((i) => labels[Number(i)]).filter(Boolean);
    // SINGLE-label rows only. A multi-label row is a legitimate coding, but recall@k
    // against "any of the true codes" and against "the one true code" are different
    // questions, and mixing them would make the headline number uninterpretable.
    if (codes.length === 1) rows.push({ code: codes[0], text: text.trim() });
  }
  return { goemotions: rows };
}

// --- write it out --------------------------------------------------------------

/**
 * Deterministically thin a corpus to about `target` rows, PRESERVING prevalence.
 *
 * 49k dialogue acts is a 9 MB fixture and a long embedding run for no extra signal. But
 * how it is thinned decides whether the measurement is honest, and the first version got
 * it wrong: capping at N per code flattened the skew, which weakens "always guess the
 * commonest code" — a trivial baseline the model has to beat. Thinning in a way that
 * handicaps the control is thinning in favour of the conclusion.
 *
 * So: a fixed stride over the original order, which keeps each code's share of the
 * corpus intact (AMI dialogue acts really are 52% Inform, and the baseline should get to
 * use that). Fixed rather than random so two runs of the spike are comparable.
 */
function thin(rows, target) {
  if (rows.length <= target) return rows;
  const stride = rows.length / target;
  const out = [];
  for (let i = 0; i < rows.length; i += stride) out.push(rows[Math.floor(i)]);
  return out;
}

const corpora = {};
if (want === 'both' || want === 'ami') Object.assign(corpora, await ami());
if (want === 'both' || want === 'goemotions') Object.assign(corpora, await goemotions());
for (const name of Object.keys(corpora)) {
  const before = corpora[name].length;
  corpora[name] = thin(corpora[name], 6000);
  if (corpora[name].length !== before) say(`${name}: thinned ${before} -> ${corpora[name].length}, prevalence kept`);
}

const summary = {};
for (const [name, rows] of Object.entries(corpora)) {
  const byCode = {};
  for (const r of rows) byCode[r.code] = (byCode[r.code] || 0) + 1;
  const words = rows.map((r) => r.text.split(' ').length).sort((a, b) => a - b);
  summary[name] = {
    passages: rows.length,
    codes: Object.keys(byCode).length,
    medianWords: words[Math.floor(words.length / 2)] ?? 0,
    commonest: Object.entries(byCode).sort((a, b) => b[1] - a[1]).slice(0, 5),
  };
}

// A fixture with one corpus in it would silently become a single-corpus finding.
const names = Object.keys(corpora);
if (want === 'both' && names.length < 3) {
  process.stderr.write(`[corpus] only produced ${names.join(', ')} — expected three codebooks\n`);
  process.exit(1);
}
for (const [name, s] of Object.entries(summary)) {
  if (s.passages < 200) {
    process.stderr.write(`[corpus] ${name}: only ${s.passages} passages — too few to measure\n`);
    process.exit(1);
  }
}

mkdirSync('spike', { recursive: true });
writeFileSync('spike/coding-corpus.json', JSON.stringify({
  built: 'run scripts/fetch-coding-corpus.mjs to rebuild',
  attribution: {
    'ami-topics': 'AMI Meeting Corpus, University of Edinburgh — CC BY 4.0',
    'ami-dialogue-acts': 'AMI Meeting Corpus, University of Edinburgh — CC BY 4.0',
    goemotions: 'GoEmotions, Google Research — Apache 2.0',
  },
  summary,
  corpora,
}));

for (const [name, s] of Object.entries(summary)) {
  say(`${name}: ${s.passages} passages, ${s.codes} codes, median ${s.medianWords} words`);
  say(`  commonest: ${s.commonest.map(([c, n]) => `${c} ${n}`).join(', ')}`);
}
say('wrote spike/coding-corpus.json');
