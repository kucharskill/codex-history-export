import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { listThreads, validId, update } from './history.js';
import { latest } from './journal.js';
import { describe, render, toc } from './markdown.js';

export async function backup(root, call, id, log = console.error) {
  const dir = kind => join(root, 'history', kind);
  for (const kind of ['json', 'md']) mkdirSync(dir(kind), { recursive: true, mode: 0o700 });
  const unlock = await lockfile.lock(root, { stale: 120000 });
  try {
    const listed = call ? await listThreads(call, id) : new Map();
    const local = readdirSync(dir('json')).filter(f => f.endsWith('.jsonl'))
      .map(f => f.slice(0, -6)).filter(validId);
    if (!call && id && !local.includes(id)) throw Error('No local backup for this thread.');
    const ids = new Set([...listed.keys(), ...local]);
    const stats = { listed: listed.size, updated: 0, rendered: 0, retained: 0, failed: 0 };
    const catalog = [];
    let lostEntry = false;
    for (const key of ids) {
      const file = join(dir('json'), key + '.jsonl');
      let snapshot;
      try {
        snapshot = latest(file, key);
        if (listed.has(key)) {
          const next = await update(call, file, listed.get(key), snapshot);
          if (snapshot !== next) stats.updated++;
          snapshot = next;
        } else if (call) stats.retained++;
        if (!snapshot) throw Error('No complete snapshot.');
        if ((!id || key === id) && render(join(dir('md'), key + '.md'), file, snapshot, !call))
          stats.rendered++;
      } catch (e) {
        stats.failed++;
        if (!snapshot && local.includes(key)) lostEntry = true;
        log(key + ' ' + (e instanceof SyntaxError ? 'Malformed local data.' : e.message));
      }
      if (snapshot) catalog.push(describe(snapshot));
    }
    if (!lostEntry) toc(join(root, 'toc.md'), catalog);
    return stats;
  } finally { await unlock(); }
}
