import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validId } from './links.js';

export class DuplicateThreadError extends Error {}

// The per-thread reservation covers only the wait for the global lock.
// Keep the file so all contenders lock the same SQLite database.
export async function locked(dir, work, id) {
  if (!id) return processLock(dir, work);
  if (!validId(id)) throw Error('Invalid thread ID.');
  const locks = join(dir, 'locks');
  mkdirSync(locks, { recursive: true, mode: 0o700 });
  const reservation = new DatabaseSync(join(locks, id.toLowerCase() + '.sqlite'));
  try {
    reservation.exec('PRAGMA busy_timeout = 0');
    try { reservation.exec('BEGIN IMMEDIATE'); }
    catch (e) {
      if (e.errcode !== 5) throw e;
      throw new DuplicateThreadError('This conversation is currently being processed. Please try again in 30 seconds.');
    }
    return await processLock(dir, () => {
      // We now own the global lock. Admit one follow-up before reading
      // any history so that an event arriving during this run is covered.
      reservation.exec('ROLLBACK');
      return work();
    });
  } finally { reservation.close(); }
}

// Acquire before starting Codex. The OS releases this separate database lock
// if the process dies, even when the file itself remains on disk.
async function processLock(dir, work) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const guard = new DatabaseSync(join(dir, 'process.lock.sqlite'));
  try {
    guard.exec('PRAGMA busy_timeout = 500');
    for (;;) {
      try { guard.exec('BEGIN IMMEDIATE'); break; }
      catch (e) {
        if (e.errcode !== 5) throw e;
        await sleep(50 + Math.random() * 100);
      }
    }
    return await work();
  } finally { guard.close(); }
}

export function openHistory(dir) {
  const db = new DatabaseSync(join(dir, 'history.sqlite'));
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS threads(
        id TEXT PRIMARY KEY, metadata TEXT NOT NULL, stamp TEXT, checked INTEGER,
        active INTEGER DEFAULT 1, revision INTEGER DEFAULT 0, rendered TEXT
      );
      CREATE TABLE IF NOT EXISTS turns(
        thread TEXT REFERENCES threads(id), id TEXT, position INTEGER NOT NULL,
        header TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '[]', item_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(thread,id)
      );
      CREATE INDEX IF NOT EXISTS chronology ON turns(thread,position);
      CREATE TABLE IF NOT EXISTS render_cache(
        thread TEXT PRIMARY KEY REFERENCES threads(id), anchors TEXT NOT NULL, tools TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items(
        thread TEXT, turn TEXT, position INTEGER, id TEXT, type TEXT, entry TEXT NOT NULL,
        PRIMARY KEY(thread,turn,position), FOREIGN KEY(thread,turn) REFERENCES turns(thread,id)
      );
      CREATE TABLE IF NOT EXISTS gaps(
        thread TEXT, scope TEXT, turn_id TEXT DEFAULT '', range_start TEXT, range_end TEXT,
        attempts INTEGER, last_attempt INTEGER, last_error TEXT, next_run INTEGER,
        PRIMARY KEY(thread,scope,turn_id)
      );
      CREATE TABLE IF NOT EXISTS progress(run INTEGER NOT NULL);
      INSERT INTO progress SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM progress);
      CREATE TEMP TABLE incoming(turn TEXT, position INTEGER, entry TEXT, PRIMARY KEY(turn,position));
    `);
    return db;
  } catch (e) { db.close(); throw e; }
}

export function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// Backoff is measured in normal online runs. A gap never blocks newer turns.
export function repairs(db, run) {
  const get = db.prepare('SELECT * FROM gaps WHERE thread=? AND scope=? AND turn_id=?');
  const clear = db.prepare('DELETE FROM gaps WHERE thread=? AND scope=? AND turn_id=?');
  const put = db.prepare('INSERT OR REPLACE INTO gaps VALUES(?,?,?,?,?,?,?,?,?)');
  return {
    due: (thread, scope, turn = '') => (get.get(thread, scope, turn)?.next_run ?? 0) <= run,
    clear: (thread, scope, turn = '') => clear.run(thread, scope, turn),
    fail(thread, scope, message, turn = '', start = null, end = null) {
      const n = (get.get(thread, scope, turn)?.attempts ?? 0) + 1;
      put.run(thread, scope, turn, start, end, n, Date.now(), message,
        run + Math.min(32, 2 ** Math.max(0, n - 2)));
    },
  };
}

export function* readTurns(db, id, chronological = false) {
  const items = db.prepare('SELECT entry FROM items WHERE thread=? AND turn=? ORDER BY position');
  const order = chronological ? 'ASC' : 'DESC';
  for (const row of db.prepare('SELECT * FROM turns WHERE thread=? ORDER BY position ' + order).iterate(id)) {
    const entries = Array.from(items.iterate(id, row.id), r => JSON.parse(r.entry).item);
    if (entries.length !== row.item_count) throw Error('Inconsistent saved item count.');
    yield { ...JSON.parse(row.header), items: entries, number: row.position + 1 };
  }
}
