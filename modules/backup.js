import { dirname } from 'node:path';
import { withServer } from './server.js';
import { listThreads, update } from './history.js';
import { outgoing } from './links.js';
import { locked, openHistory, repairs } from './store.js';
import { renderAll } from './markdown.js';

async function synchronize(db, call, id, stats) {
  const run = db.prepare('UPDATE progress SET run=run+1 RETURNING run').get().run;
  const gaps = repairs(db, run);
  const listed = new Map();
  let complete = true;
  if (!id) {
    try {
      await listThreads(call, undefined, listed);
      gaps.clear('', 'listing');
    } catch {
      complete = false;
      gaps.fail('', 'listing', 'Thread listing interrupted');
    }
    // Never call thread/read on IDs absent from the non-archived listing.
    if (complete) {
      const markInactive = db.prepare('UPDATE threads SET active=0 WHERE id=?');
      for (const row of db.prepare('SELECT id FROM threads WHERE active=1').all())
        if (!listed.has(row.id)) markInactive.run(row.id);
    }
  }

  // Set iteration includes newly appended IDs and visits cycles only once.
  const queue = new Set(id ? [id] : listed.keys());
  for (const key of queue) {
    if (!listed.has(key) && (id || !complete)) {
      if (!gaps.due(key, 'lookup')) continue;
      try { await listThreads(call, key, listed); }
      catch { gaps.fail(key, 'lookup', 'Lookup unavailable'); continue; }
    }
    const entry = listed.get(key);
    if (!entry) {
      if (id) db.prepare('UPDATE threads SET active=0 WHERE id=?').run(key);
      stats.skipped++;
      continue;
    }
    gaps.clear(key, 'lookup');
    try {
      if (await update(db, call, entry, gaps, run)) stats.updated++;
    } catch (e) {
      if (e.code === 'ERR_SQLITE_ERROR') throw e;
      gaps.fail(key, 'metadata', 'Could not refresh thread');
    }
    const row = db.prepare('SELECT metadata FROM threads WHERE id=?').get(key);
    for (const target of outgoing(db, key, row ? JSON.parse(row.metadata) : entry)) queue.add(target);
  }
  stats.listed = listed.size;
}

export async function backup(root, { id, offline, server = withServer } = {}) {
  const dir = dirname(root);
  return locked(dir, async () => {
    const db = openHistory(dir);
    try {
      const stats = { listed: 0, updated: 0, rendered: 0, skipped: 0, gaps: 0, failed: 0 };
      try {
        if (!offline) await server(call => synchronize(db, call, id, stats));
      } finally {
        // A server startup failure must not block recovery from the local database.
        stats.gaps = db.prepare('SELECT count(*) AS n FROM gaps').get().n;
        renderAll(db, root, stats, offline, id);
      }
      return stats;
    } finally { db.close(); }
  }, id);
}
