import { dirname } from 'node:path';
import { withServer } from './server.js';
import { listThreads, update } from './history.js';
import { outgoing } from './links.js';
import { locked, openHistory, repairs } from './store.js';
import { renderAll } from './markdown.js';

async function lookup(call, ids, listed, gaps, unavailable) {
  try {
    await listThreads(call, ids, listed);
  } catch {
    // A bad ID or an older server's batch limit must not block other threads.
    for (const id of ids) {
      if (listed.has(id)) continue;
      if (ids.length > 1) await lookup(call, [id], listed, gaps, unavailable);
      else {
        gaps.fail(id, 'lookup', 'Lookup unavailable');
        unavailable.add(id);
      }
    }
  }
}

async function synchronize(db, call, id, follow, stats, renderIds) {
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

  const queue = id ? [id] : [...listed.keys()];
  const seen = new Set(queue);
  const saved = db.prepare('SELECT 1 FROM threads WHERE id=?');
  for (let offset = 0; offset < queue.length;) {
    const batch = queue.slice(offset, offset + 100);
    offset += batch.length;
    const unavailable = new Set();
    if (id || !complete) {
      const ids = batch.filter(key => {
        if (listed.has(key)) return false;
        if (gaps.due(key, 'lookup')) return true;
        unavailable.add(key);
        return false;
      });
      if (ids.length) await lookup(call, ids, listed, gaps, unavailable);
    }
    for (const key of batch) if (!unavailable.has(key)) await visit(key);
  }
  stats.listed = listed.size;

  async function visit(key) {
    const entry = listed.get(key);
    gaps.clear(key, 'lookup');
    if (!entry) {
      if (id) db.prepare('UPDATE threads SET active=0 WHERE id=?').run(key);
      stats.skipped++;
      return;
    }
    try {
      if (await update(db, call, entry, gaps, run)) stats.updated++;
    } catch (e) {
      if (e.code === 'ERR_SQLITE_ERROR') throw e;
      gaps.fail(key, 'metadata', 'Could not refresh thread');
    }
    if (id && follow === 'never') return;
    const row = db.prepare('SELECT metadata FROM threads WHERE id=?').get(key);
    for (const target of outgoing(db, key, row ? JSON.parse(row.metadata) : entry)) {
      if (seen.has(target)) continue;
      seen.add(target);
      if (id && follow === 'missing' && saved.get(target)) continue;
      queue.push(target);
      renderIds?.add(target);
    }
  }
}

export function followMode({ chronological, follow = chronological ? 'never' : 'missing' }) {
  if (chronological && follow !== 'never') throw Error('--chronological only supports --follow never.');
  if (!['always', 'missing', 'never'].includes(follow))
    throw Error('Expected --follow always, missing or never.');
  return follow;
}

export async function backup(root, { id, chronological = false, follow, offline, server = withServer } = {}) {
  if (chronological && !id) throw Error('--chronological requires a conversation.');
  follow = followMode({ chronological, follow });
  const dir = dirname(root);
  return locked(dir, async () => {
    const db = openHistory(dir);
    try {
      const stats = { listed: 0, updated: 0, rendered: 0, skipped: 0, gaps: 0, failed: 0 };
      // Only queued threads are in scope. A saved link can be seen but skipped.
      const renderIds = id ? new Set([id]) : null;
      try {
        if (!offline) await server(call => synchronize(db, call, id, follow, stats, renderIds));
      } finally {
        // A server startup failure must not block recovery from the local database.
        stats.gaps = db.prepare('SELECT count(*) AS n FROM gaps').get().n;
        await renderAll(db, root, stats, offline, renderIds, chronological);
      }
      return stats;
    } finally { db.close(); }
  }, id);
}
