/**
 * @file scripts/add-howto-questions.mjs
 * Put authored `questions` into the manifest that declares each topic (#241).
 *
 *   node scripts/add-howto-questions.mjs path/to/questions.json
 *
 * The JSON is `{ "<topic-id>": ["…?", "…?"] }`. Each id is found in whichever manifest
 * declares it — `core/howto-core.js` or a plugin's `index.js` — and a `questions:` block
 * is inserted into that topic's object literal, after `seeAlso` where there is one.
 *
 * ## Why a script rather than hand-editing
 *
 * There are 195 topics across 68 files. Hand-editing is where a block lands in the
 * neighbouring topic's object and nobody notices, because both still parse — the exact
 * mistake the honesty test caught when its own extraction regex spanned two topics and
 * filed crosstabs-percentages' questions under crosstabs-basics.
 *
 * Idempotent: a topic that already has `questions` is REPLACED, not doubled, so a pass
 * can be re-run after editing the JSON.
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  process.stderr.write('usage: node scripts/add-howto-questions.mjs <questions.json>\n');
  process.exit(1);
}
const wanted = JSON.parse(readFileSync(file, 'utf8'));

const targets = ['core/howto-core.js'];
for (const d of readdirSync('plugins')) {
  const p = `plugins/${d}/index.js`;
  if (existsSync(p) && /howtoIndex\s*:/.test(readFileSync(p, 'utf8'))) targets.push(p);
}

/**
 * The bounds of the object literal that declares `id`, or null.
 *
 * Searched only from `howtoIndex:` onwards, because the same id string can name
 * something else entirely: `spatial-map` is a WORKSPACE id in builtin-spatial, and a
 * whole-file search put a questions block inside the workspaces array, where it parsed
 * fine, rendered nowhere, and made the honesty test blame the nearest verb id.
 */
function objectFor(src, id) {
  const from = src.indexOf('howtoIndex:');
  if (from < 0) return null;
  const at = src.indexOf(`id: '${id}',`, from);
  if (at < 0) return null;
  // Back to this object's opening brace.
  let open = -1;
  for (let i = at; i >= 0; i--) {
    if (src[i] === '}') return null; // we left the object before finding its start
    if (src[i] === '{') { open = i; break; }
  }
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return { open, close: i };
    }
  }
  return null;
}

const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

let placed = 0;
const missing = [];
for (const [id, questions] of Object.entries(wanted)) {
  if (!Array.isArray(questions) || !questions.length) continue;
  let done = false;
  for (const path of targets) {
    let src = readFileSync(path, 'utf8');
    const obj = objectFor(src, id);
    if (!obj) continue;
    let body = src.slice(obj.open, obj.close + 1);
    // Re-runnable: drop any block already there before adding this one.
    body = body.replace(/\n\s*questions: \[[\s\S]*?\n\s*\],/, '');
    // Indent from the object's own `id:` line, so the block sits with its siblings
    // whether the manifest indents by four spaces or by six.
    const pad = (body.match(/\n(\s*)id: '/) || [, '      '])[1];
    const block = `\n${pad}questions: [\n`
      + questions.map((q) => `${pad}  '${esc(q)}',\n`).join('')
      + `${pad}],`;
    // After the last of the fields a topic normally ends with, so the new block reads
    // in the same place every time rather than wherever the author happened to stop.
    const anchor = [/\n\s*seeAlso: \[[\s\S]*?\],/, /\n\s*needs: \[[\s\S]*?\],/, /\n\s*keywords: \[[\s\S]*?\],/]
      .map((re) => body.match(re)).find(Boolean);
    if (anchor) body = body.replace(anchor[0], `${anchor[0]}${block}`);
    else body = body.replace(/\n(\s*)\}$/, `${block}\n$1}`);
    src = src.slice(0, obj.open) + body + src.slice(obj.close + 1);
    writeFileSync(path, src);
    placed += 1;
    done = true;
    break;
  }
  if (!done) missing.push(id);
}

process.stderr.write(`[questions] placed ${placed} topic(s)\n`);
if (missing.length) {
  process.stderr.write(`[questions] NO SUCH TOPIC: ${missing.join(', ')}\n`);
  process.exit(1);
}
