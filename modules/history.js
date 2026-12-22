import { isDeepStrictEqual } from 'node:util';
import { append } from './journal.js';

const sourceKinds = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
  'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

export async function* pages(call, method, params) {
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

export const validId = id => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);

export async function listThreads(call, id) {
  const threads = new Map();
  for (const archived of [false, true]) {
    const params = { archived, sourceKinds, modelProviders: [], sortKey: 'created_at' };
    if (id) params.includedThreadIds = [id];
    for await (const page of pages(call, 'thread/list', params)) {
      for (const thread of page) {
        if (!validId(thread.id) || (id && thread.id !== id)) throw Error('Unexpected thread ID.');
        threads.set(thread.id, { thread, archived });
      }
    }
  }
  if (id && !threads.size) throw Error('Requested thread was not found.');
  return threads;
}

function metadata(thread) {
  const { id, updatedAt, name, cwd, projectId, forkedFromId, historyMode, preview, section } = thread;
  return { id, updatedAt, name: name ?? null, cwd, projectId: projectId ?? null,
    forkedFromId: forkedFromId ?? null, historyMode, preview, section: section ?? null };
}

async function headers(call, threadId) {
  const turns = new Map();
  for await (const page of pages(call, 'thread/turns/list', {
    threadId, itemsView: 'notLoaded', sortDirection: 'asc',
  })) {
    for (const header of page) {
      if (!header.id || turns.has(header.id)) throw Error('Invalid or duplicate turn ID.');
      turns.set(header.id, { header, count: 0, parts: [] });
    }
  }
  return turns;
}

function storePage(entries, turns, save) {
  // Adjacent entries can be split across pages or interleaved with another turn.
  for (let i = 0; i < entries.length;) {
    const id = entries[i].turnId;
    const turn = turns.get(id);
    if (!turn) throw Error('Turn list changed during export. Retry.');
    let j = i;
    while (j < entries.length && entries[j].turnId === id) {
      if (!entries[j].item?.type) throw Error('Missing item.');
      j++;
    }
    turn.parts.push(save(id, entries.slice(i, j)));
    turn.count += j - i;
    i = j;
  }
}

async function loadItems(call, thread, changed, all, save) {
  const threadId = thread.id;
  if (!changed.size) return;
  if (thread.historyMode === 'legacy') {
    // Older stores may not implement thread/items/list.
    for await (const page of pages(call, 'thread/turns/list', {
      threadId, itemsView: 'full', sortDirection: 'desc', limit: 10,
    })) {
      for (const turn of page) {
        if (!changed.has(turn.id)) continue;
        if (turn.itemsView !== 'full') throw Error('Incomplete legacy history.');
        storePage(turn.items.map(item => ({ turnId: turn.id, item })), changed, save);
        changed.delete(turn.id);
      }
      if (!changed.size) return;
    }
    throw Error('Missing legacy turns.');
  }
  for (const turnId of all ? [undefined] : changed.keys()) {
    for await (const page of pages(call, 'thread/items/list', { threadId, turnId, sortDirection: 'asc' })) {
      if (turnId && page.some(entry => entry.turnId !== turnId)) throw Error('Wrong turn ID.');
      storePage(page, changed, save);
    }
  }
}

export async function update(call, file, listed, previous) {
  const { thread: entry, archived } = listed;
  const stamp = metadata(entry);
  const old = previous?.turns ?? [];
  const active = t => t.header.status === 'inProgress';
  if (previous && entry.status?.type !== 'active' && archived === previous.archived && isDeepStrictEqual(previous.listed, stamp)
      && !old.some(active) && previous.savedAt > (entry.updatedAt + 1) * 1000) return previous;

  const threadId = entry.id;
  const { thread } = await call('thread/read', { threadId });
  if (thread.id !== threadId) throw Error('Wrong thread returned.');
  const current = await headers(call, threadId);
  const existing = new Map(old.map(t => [t.header.id, t]));
  for (const id of existing.keys()) {
    if (!current.has(id)) throw Error('Source lost turns. Previous backup preserved.');
  }
  const changed = new Map();
  for (const [id, turn] of current) {
    const prior = existing.get(id);
    if (!prior || active(turn) || !isDeepStrictEqual(prior.header, turn.header)
      || (id === old.at(-1)?.header.id && stamp.updatedAt !== previous?.listed.updatedAt)) {
      changed.set(id, turn);
    } else current.set(id, prior);
  }
  return append(file, previous, async save => {
    await loadItems(call, thread, changed, changed.size === current.size, save);
    for (const [id, turn] of current) {
      if (turn.header.status === 'completed' && !turn.count)
        throw Error('A completed turn has no items. Backup not replaced.');
      if (turn.count < (existing.get(id)?.count ?? 0)) throw Error('Source lost items. Previous backup preserved.');
    }
    const { thread: after } = await call('thread/read', { threadId });
    if (!isDeepStrictEqual(metadata(thread), metadata(after))) throw Error('Thread changed during export. Retry.');
    return { thread: { ...entry, ...thread }, listed: stamp, archived, turns: [...current.values()], savedAt: Date.now() };
  });
}
