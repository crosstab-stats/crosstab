/**
 * @file duckdb-sql-dialect.test.mjs
 * SQL this DuckDB-WASM build does not accept, pinned so it cannot come back.
 *
 * The suite cannot execute DuckDB — it is WASM in a worker — so these are source-level
 * guards. That makes them weak as proofs and strong as memory: each one is a function
 * signature we have already shipped a bug on, and the comment says what the build
 * actually answered when asked.
 *
 * ## octet_length
 *
 * `maxOctetLengths` measured string widths with `octet_length(CAST(col AS VARCHAR))`.
 * In this build `octet_length` is declared for BLOB and BIT only, so the call was a
 * binder error and **every .sav and .dta export failed** — the whole SPSS/Stata write
 * path, which is what the format-equality promise rests on, with nothing in the suite
 * to notice because `.sav`/`.dta` had no test file at all. Found by pointing the
 * round-trip harness at SPSS:
 *
 *     Export failed: Binder Error: No function matches the given name and argument
 *     types 'octet_length(VARCHAR)'. Candidate functions: octet_length(BLOB) -> BIGINT,
 *     octet_length(BIT) -> BIGINT
 *
 * The obvious repair is worse than the bug. Asked directly, the same build says:
 *
 *     octet_length(CAST('héllo' AS BLOB))  →  Conversion Error: Invalid byte
 *                                             encountered in STRING -> BLOB conversion
 *     strlen('héllo')                      →  6   (bytes — what a fixed-width
 *                                                  string variable must declare)
 *     length('héllo')                      →  5   (characters — the wrong number)
 *
 * So a cast to BLOB would have failed on exactly the non-ASCII text whose width this
 * exists to measure, and `length` would have under-declared it. `strlen` is the one
 * that answers the question asked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripComments } from '../core/plugin-modules.js';

/** Every file that builds SQL. Comments stripped — this file's own prose names the
 *  banned call in order to ban it, and would otherwise trip its own guard. */
const SQL_FILES = ['core/data-store.js', 'core/duckdb-manager.js', 'core/dataset-manager.js',
  'core/compute-recode.js', 'core/dataset-ops.js'];
const code = (f) => stripComments(readFileSync(f, 'utf8'));

test('nothing asks this build for octet_length at all', () => {
  // Banned outright rather than "banned on VARCHAR". The first version of this guard
  // tried to inspect the argument and matched `octet_length(CAST(${quoteIdent(n` —
  // the regex stopped at the inner paren of a nested call, never reached the word
  // VARCHAR, and passed against the very code that was broken. We have no BLOB or BIT
  // columns, so the only honest rule is the simple one.
  for (const f of SQL_FILES) {
    assert.doesNotMatch(code(f), /octet_length\s*\(/,
      `${f}: octet_length is declared for BLOB and BIT only here — a VARCHAR call is a binder error and every .sav/.dta export dies on it. Use strlen().`);
  }
});

test('string widths are measured in BYTES, by the function that returns bytes', () => {
  const src = code('core/data-store.js');
  const body = src.slice(src.indexOf('async maxOctetLengths'), src.indexOf('async maxOctetLengths') + 700);
  assert.match(body, /strlen\s*\(/, 'strlen is the byte-length function in this build');
  assert.doesNotMatch(body, /\blength\s*\(\s*CAST/,
    'length() counts characters, which under-declares the width of any non-ASCII value');
  assert.doesNotMatch(body, /AS\s+BLOB/i,
    'casting text to BLOB throws on non-ASCII — the very data this measures');
});

test('the SPSS/Stata writer still asks for those widths', () => {
  // If this call ever goes away the guards above are measuring nothing, and the next
  // person to touch widths has no idea they were ever load-bearing.
  const codec = code('plugins/builtin-readstat-codec/index.js');
  assert.match(codec, /app\.data\.maxOctetLengths\(/,
    'the writer declares fixed string widths up front; that is why the query exists');
});
