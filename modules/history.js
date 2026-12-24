import { linkedIds, validId } from './links.js';
import { transaction } from './store.js';

const sourceKinds = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
  'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

async function* pages(call, method, params) {
  const seen = new Set();
  let cursor;
  do {
    const page = await call(method, { limit: 100, ...params, cursor });
    if (!Array.isArray(page?.data) || !(page.nextCursor === null ||
        (typeof page.nextCursor === 'string' && page.nextCursor.length && !seen.has(page.nextCursor))))
      throw Error('Invalid or repeated cursor in ' + method);
    yield page.data;
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (cursor);
}

async function* activeThreads(call, ids, recent) {
  const params = { archived: false, sourceKinds, modelProviders: [], sortKey: 'created_at' };
  if (ids) params.includedThreadIds = ids;
  if (recent) Object.assign(params, { sortKey: 'updated_at', sortDirection: 'desc', limit: Math.min(100, recent) });
  for await (const page of pages(call, 'thread/list', params)) {
    for (const thread of page) {
      if (!validId(thread.id) || (ids && !ids.includes(thread.id))) throw Error('Unexpected thread ID.');
      if (!thread.archived && !thread.ephemeral) yield thread;
    }
  }
}

export async function listThreads(call, ids, result) {
  for await (const thread of activeThreads(call, ids)) result.set(thread.id, thread);
}

export async function recentIds(call, limit) {
  const ids = new Set();
  for await (const thread of activeThreads(call, undefined, limit)) {
    ids.add(thread.id.toLowerCase());
    if (ids.size === limit) break;
  }
  return [...ids];
}

function stamp(t) {
  return JSON.stringify([t.updatedAt, t.name, t.cwd, t.projectId, t.forkedFromId,
    t.historyMode, t.preview, t.section]);
}

async function headers(call, threadId, result, recentOnly, checkpoint) {
  const seen = new Set();
  for await (const page of pages(call, 'thread/turns/list', {
    threadId, itemsView: 'notLoaded', sortDirection: 'desc',
  })) {
    for (const header of page) {
      if (!header.id || seen.has(header.id)) throw Error('Invalid or duplicate turn ID.');
      seen.add(header.id);
      result.push(header);
      if (checkpoint(header)) return true;
    }
    if (recentOnly) break;
  }
}

// For a first import, stream interleaved pages into a temporary SQLite table.
// Read back only one turn at a time. Later repairs fetch individual turns.
async function firstImport(db, call, threadId, wanted) {
  const insert = db.prepare('INSERT INTO incoming VALUES(?,?,?)');
  let position = 0;
  db.exec('DELETE FROM incoming');
  try {
    for await (const page of pages(call, 'thread/items/list', { threadId, sortDirection: 'asc' })) {
      transaction(db, () => {
        for (const entry of page) {
          if (!wanted.has(entry.turnId)) throw Error('Thread changed during import.');
          insert.run(entry.turnId, position++, JSON.stringify(entry));
        }
      });
    }
    return true;
  } catch (e) {
    if (e.code === 'ERR_SQLITE_ERROR') throw e;
    // A broken page cannot be trusted to end on a turn boundary.
    // Fall back to independent turn reads, so one bad range cannot block others.
    return false;
  }
}

async function singleTurn(call, threadId, turnId) {
  const result = [];
  for await (const page of pages(call, 'thread/items/list', { threadId, turnId, sortDirection: 'asc' })) {
    for (const entry of page) {
      if (entry.turnId !== turnId) throw Error('Wrong turn ID.');
      result.push(entry);
    }
  }
  return result;
}

export async function update(db, call, entry, gaps, run) {
  const id = entry.id;
  const old = db.prepare('SELECT * FROM threads WHERE id=?').get(id);
  const pending = db.prepare('SELECT * FROM gaps WHERE thread=?').all(id);
  const gapsByTurn = new Map(pending.filter(g => g.scope === 'items').map(g => [g.turn_id, g]));
  const changed = !old || !old.active || old.stamp !== stamp(entry) || entry.status?.type === 'active'
    || old.checked <= (entry.updatedAt + 1) * 1000;
  const due = pending.filter(g => g.next_run <= run);
  if (!changed && !due.length) return false;
  const refresh = changed || due.some(g => g.scope !== 'items');
  const existing = new Map(db.prepare('SELECT * FROM turns WHERE thread=? ORDER BY position')
    .all(id).map(row => [row.id, row]));
  let meta = old && JSON.parse(old.metadata);
  let current = [...existing.values()].map(row => JSON.parse(row.header));
  let partial = false;
  let metadataLoaded = false;
  if (refresh) {
    try {
      const { thread } = await call('thread/read', { threadId: id });
      if (thread.id !== id) throw Error('Incorrect thread ID.');
      if (thread.archived) {
        db.prepare('UPDATE threads SET active=0 WHERE id=?').run(id);
        return false;
      }
      meta = { ...entry, ...thread };
      metadataLoaded = true;
      gaps.clear(id, 'metadata');
    } catch {
      gaps.fail(id, 'metadata', 'thread/read unavailable');
      meta ??= entry;
    }
    const newest = [];
    let prefix = [];
    partial = !gaps.due(id, 'headers');
    try {
      // Reuse only a known prefix. A failed header scan or an unfinished
      // older turn must never be hidden by a more recent matching turn.
      const repair = due.some(g => g.scope === 'headers' || g.scope === 'range');
      const unfinished = current.findIndex(h => h.status === 'inProgress');
      const overlap = await headers(call, id, newest, partial, h => {
        const row = existing.get(h.id);
        return !partial && !repair && h.status === 'completed' && row?.item_count > 0 &&
          (unfinished < 0 || row.position < unfinished) &&
          !gapsByTurn.has(h.id) && row.header === JSON.stringify(h);
      });
      if (overlap) prefix = current.slice(0, existing.get(newest.at(-1).id).position);
      if (!partial) gaps.clear(id, 'headers');
    } catch {
      // Older pages can be inaccessible while the newest turns remain readable.
      if (!partial) gaps.fail(id, 'headers', 'Missing older headers', '', null, newest.at(-1)?.id ?? null);
      partial = true;
    }
    if (partial) {
      const recent = new Set(newest.map(h => h.id));
      current = current.filter(h => !recent.has(h.id)).concat(newest.reverse());
    } else current = prefix.concat(newest.reverse());
  }
  const previous = old && JSON.parse(old.metadata);
  const wanted = new Map();
  const missing = new Set(existing.keys());
  const last = [...existing.keys()].at(-1);
  for (const h of current) {
    missing.delete(h.id);
    const prior = existing.get(h.id);
    const gap = gapsByTurn.get(h.id);
    const newActivity = h.id === last && (previous?.updatedAt !== meta.updatedAt || current.at(-1)?.id !== last);
    const needsRefresh = !prior || h.status === 'inProgress' || prior.header !== JSON.stringify(h);
    if (newActivity || (gap ? gap.next_run <= run : needsRefresh))
      wanted.set(h.id, { h, prior });
  }
  if (missing.size) {
    const lost = [...missing];
    gaps.fail(id, 'range', 'Source omitted saved turns', '', lost[0], lost.at(-1));
    // Keep reverted turns in their original positions ahead of any new branch.
    const refreshed = new Map(current.map(h => [h.id, h]));
    current = [...existing.values()].map(row => refreshed.get(row.id) ?? JSON.parse(row.header))
      .concat(current.filter(h => !existing.has(h.id)));
  } else if (!partial && refresh && gaps.due(id, 'range')) gaps.clear(id, 'range');

  const legacy = meta.historyMode === 'legacy';
  const bulk = !legacy && !partial && !existing.size && wanted.size && await firstImport(db, call, id, wanted);
  const staged = db.prepare('SELECT entry FROM incoming WHERE turn=? ORDER BY position');
  const putTurn = db.prepare(`INSERT INTO turns(thread,id,position,header) VALUES(?,?,?,?)
    ON CONFLICT(thread,id) DO UPDATE SET position=excluded.position`);
  const putItem = db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?)');
  const putHeader = db.prepare('UPDATE turns SET header=?,refs=?,item_count=? WHERE thread=? AND id=?');
  const removeItems = db.prepare('DELETE FROM items WHERE thread=? AND turn=?');
  // A crash before completion leaves the stamp unset and triggers a new check.
  transaction(db, () => {
    db.prepare(`INSERT INTO threads(id,metadata,revision) VALUES(?,?,1)
      ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata, stamp=NULL,
      active=1, revision=revision+1`).run(id, JSON.stringify(meta));
    for (const [position, h] of current.entries()) {
      if (existing.get(h.id)?.position !== position)
        putTurn.run(id, h.id, position, JSON.stringify(h));
      if (!existing.has(h.id)) gaps.fail(id, 'items', 'Import interrupted', h.id, h.id, h.id);
    }
  });

  function save(key, entries) {
    const { h, prior } = wanted.get(key);
    if ((!entries.length && h.status === 'completed') || entries.length < (prior?.item_count ?? 0)
        || entries.some(e => !e.item?.type)) throw Error('Incomplete item data.');
    const refs = linkedIds(entries.map(e => e.item));
    transaction(db, () => {
      removeItems.run(id, key);
      for (const [index, e] of entries.entries())
        putItem.run(id, key, index, e.item.id ?? null, e.item.type, JSON.stringify(e));
      putHeader.run(JSON.stringify(h), JSON.stringify(refs), entries.length, id, key);
      gaps.clear(id, 'items', key);
    });
    wanted.delete(key);
  }
  function incomplete(key) {
    if (!existing.has(key)) gaps.clear(id, 'items', key);
    gaps.fail(id, 'items', 'Incomplete item range', key, key, key);
  }
  if (legacy && wanted.size) {
    try {
      for await (const page of pages(call, 'thread/turns/list', {
        threadId: id, itemsView: 'full', sortDirection: 'desc', limit: 10,
      })) {
        for (const turn of page) {
          if (wanted.has(turn.id) && turn.itemsView === 'full')
            save(turn.id, turn.items.map(item => ({ turnId: turn.id, item })));
        }
        if (!wanted.size) break;
      }
    } catch (e) { if (e.code === 'ERR_SQLITE_ERROR') throw e; }
    for (const key of wanted.keys()) incomplete(key);
  } else {
    for (const key of [...wanted.keys()].reverse()) {
      try {
        const batch = bulk ? Array.from(staged.iterate(key), row => JSON.parse(row.entry))
          : await singleTurn(call, id, key);
        save(key, batch);
      } catch (e) {
        if (e.code === 'ERR_SQLITE_ERROR') throw e;
        incomplete(key);
      }
    }
  }
  if (bulk) db.exec('DELETE FROM incoming');
  if (metadataLoaded) {
    try {
      const { thread } = await call('thread/read', { threadId: id });
      if (thread.id !== id || stamp(thread) !== stamp(meta)) throw Error('Concurrent change.');
    } catch { gaps.fail(id, 'metadata', 'Thread changed during export'); }
  }
  const active = current.some(h => h.status === 'inProgress');
  db.prepare('UPDATE threads SET stamp=?, checked=? WHERE id=?')
    .run(active ? null : stamp(entry), Date.now(), id);
  return true;
}
