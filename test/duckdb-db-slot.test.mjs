/**
 * @file duckdb-db-slot.test.mjs
 * One database file per window, arbitrated by a Web Lock.
 *
 * ## Why slots exist
 *
 * Chrome allows one sync access handle per file, so the first window to open
 * `crosstab-duckdb.db` owns it and every later window's `db.open` throws - which used to
 * cost that window every import, because the ingest path kept writing OPFS parts into a
 * filesystem the database had never opened and they landed as 0 bytes.
 *
 * The database is not project state: it is rebuilt from the project's Parquet on every
 * open, and per `#warnIfNotDiskBacked` it does not currently land on OPFS at all. So its
 * NAME is free to vary per window, which is what makes real multi-window work possible
 * rather than merely survivable (owner, 2026-12-01).
 *
 * ## Why a lock and not "try names until one opens"
 *
 * Trial-and-error races: two windows booting together both see slot 0 free, both try it,
 * and one ends up with a half-initialised filesystem - the exact state whose symptom took
 * four layers to trace. A lock is decided by the browser, and released BY the browser
 * when the document dies, so a crashed window frees its slot with nobody watching.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { claimDbSlot, dbSlotName, dbSlotLock } = await import('../core/duckdb-manager.js');

/**
 * A Web Locks stand-in with real `ifAvailable` semantics: a held name calls back with
 * null, a free one calls back with the lock and stays held until the callback's promise
 * resolves.
 */
function fakeLocks() {
  const held = new Set();
  return {
    held,
    request(name, opts, cb) {
      if (held.has(name)) {
        if (!opts?.ifAvailable) throw new Error('would queue forever in this test');
        return Promise.resolve(cb(null));
      }
      held.add(name);
      const done = cb({ name });
      return Promise.resolve(done).then(() => { held.delete(name); });
    },
  };
}

test('one window takes slot 0 and the historic filename', async () => {
  const locks = fakeLocks();
  const got = await claimDbSlot(locks);
  assert.equal(got.slot, 0);
  assert.equal(got.name, 'crosstab-duckdb.db', 'a single window must write exactly what it always did');
  assert.ok(locks.held.has(dbSlotLock(0)), 'and must still be holding the slot');
});

test('THE POINT: a second window gets its own file instead of colliding', async () => {
  const locks = fakeLocks();
  const first = await claimDbSlot(locks);
  const second = await claimDbSlot(locks);
  assert.equal(first.slot, 0);
  assert.equal(second.slot, 1);
  assert.notEqual(second.name, first.name);
  assert.equal(second.name, 'crosstab-duckdb-1.db');
});

test('a closed window frees its slot for the next one', async () => {
  const locks = fakeLocks();
  const first = await claimDbSlot(locks);
  const second = await claimDbSlot(locks);
  first.release();
  await null; // let the lock settle
  const third = await claimDbSlot(locks);
  assert.equal(third.slot, 0, 'the lowest free slot is reused, so files do not accumulate');
  assert.equal(second.slot, 1, 'and the window still open keeps the one it has');
});

test('claiming does not wait for the other window to close', async () => {
  // The trap this was written around: `await locks.request(...)` with a callback that
  // holds the lock NEVER RESOLVES, because request() resolves only when the callback
  // does. Claiming has to observe the grant, not the release. If that is ever rewritten
  // as a plain await, this test hangs rather than failing - which is itself the signal.
  const locks = fakeLocks();
  await claimDbSlot(locks);
  const second = await Promise.race([
    claimDbSlot(locks),
    new Promise((_, reject) => setTimeout(() => reject(new Error('claimDbSlot blocked')), 1000)),
  ]);
  assert.equal(second.slot, 1);
});

test('more windows than slots falls back rather than failing', async () => {
  const locks = fakeLocks();
  const claimed = [];
  for (let i = 0; i < 3; i++) claimed.push(await claimDbSlot(locks, { max: 3 }));
  const overflow = await claimDbSlot(locks, { max: 3 });
  assert.equal(overflow.slot, null, 'no slot left');
  assert.equal(overflow.name, dbSlotName(0), 'still hands back a name to try');
  assert.doesNotThrow(() => overflow.release(), 'and a release that owns nothing is safe');
  assert.deepEqual(claimed.map((c) => c.slot), [0, 1, 2]);
});

test('an engine without Web Locks behaves exactly as it did before slots', async () => {
  // Explicit stand-ins rather than `undefined`: the default argument reads
  // `globalThis.navigator?.locks`, and Node 24 IMPLEMENTS Web Locks - so passing
  // undefined here claims a real lock in the test process and measures the opposite of
  // what it says. (It did, and said slot 0.)
  for (const locks of [null, {}, { request: null }, { request: 'nope' }]) {
    const got = await claimDbSlot(locks);
    assert.equal(got.slot, null, 'no lock API means no slot to claim');
    assert.equal(got.name, 'crosstab-duckdb.db', 'and the historic name is still what it tries');
    assert.doesNotThrow(() => got.release());
  }
});

test('a request that throws is treated as unavailable, not as a boot failure', async () => {
  const locks = { request: () => { throw new Error('locks are broken here'); } };
  const got = await claimDbSlot(locks, { max: 2 });
  assert.equal(got.slot, null);
  assert.equal(got.name, 'crosstab-duckdb.db');
});

test('slot names and locks are distinct per slot', () => {
  const names = [0, 1, 2, 3].map(dbSlotName);
  assert.equal(new Set(names).size, names.length);
  const locks = [0, 1, 2, 3].map(dbSlotLock);
  assert.equal(new Set(locks).size, locks.length);
});
