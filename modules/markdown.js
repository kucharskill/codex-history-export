import { openSync, closeSync, readSync, readFileSync, writeFileSync, renameSync, unlinkSync, fsyncSync,
  existsSync, mkdirSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { readTurns, transaction } from './store.js';
import { outgoing } from './links.js';
import { describe, inline, markdown } from './template.js';

// The template is distributed as source. Normalize checkout line endings so
// the same template has one cache key on Windows, Linux and macOS.
const templateMd5 = createHash('md5')
  .update(readFileSync(new URL('./template.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
  .digest('hex');
const hash = text => createHash('sha256').update(text).digest('hex');

function currentTemplate(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    // template_md5 is the first field in the generated YAML header.
    const head = Buffer.alloc(96);
    const length = readSync(fd, head);
    const match = /^---\r?\ntemplate_md5: ["']?([a-f0-9]{32})["']?\r?\n/.exec(head.toString('utf8', 0, length));
    return match?.[1] === templateMd5;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function atomic(file, lines) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      for (const line of lines) writeFileSync(fd, line);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, file);
  } catch (e) { unlinkSync(temp); throw e; }
}

function changedFile(path, lines) {
  const content = lines.join('');
  try { if (readFileSync(path, 'utf8') === content) return; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  atomic(path, [content]);
}

function fingerprint(info, catalog, anchors) {
  const parent = catalog.get(info.forked_from_id);
  const shared = parent && [...info.turnIds].findLast(id => parent.turnIds.has(id));
  return hash(JSON.stringify([info.revision, info.gaps, shared,
    [...info.refs].map(key => [key, catalog.get(key)?.title]),
    anchors.map(([key, turn]) => catalog.get(key)?.turnIds.has(turn) ?? false)]));
}

// Old exports have no tool fingerprints. Check their files once in bounded
// batches. On subsequent edits only new or changed calls need formatting.
async function saveDocument(path, folder, info, turns, catalog, cached) {
  const anchors = [], tools = {}, pending = [];
  let names;
  function saveTool(name, number, item, format) {
    if (!names) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      names = new Set(readdirSync(folder));
    }
    const signature = hash(JSON.stringify([number, item]));
    tools[name] = signature;
    if (names.has(name) && cached?.[name] === signature) return;
    pending.push({ name, content: format() });
  }
  async function flush() {
    const batch = pending.splice(0);
    const results = await Promise.allSettled(batch.map(async ({ name, content }) => {
      const file = join(folder, name);
      if (names.has(name)) {
        try { if (await readFile(file, 'utf8') === content) return; }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      atomic(file, [content]);
    }));
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
  const temp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      let buffer = '';
      for (const line of markdown(info, turns, catalog, anchors, saveTool)) {
        buffer += line;
        if (buffer.length >= 65536) {
          writeFileSync(fd, buffer);
          buffer = '';
        }
        if (pending.length >= 64) await flush();
      }
      if (pending.length) await flush();
      writeFileSync(fd, buffer);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (e) {
    unlinkSync(temp);
    throw e;
  }
  return { anchors, tools };
}

export async function renderAll(db, root, stats, force, renderIds, chronological = false) {
  const dir = join(root, 'history', chronological ? 'chronological' : 'md');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const catalog = new Map();
  // Source availability controls synchronization only. All saved conversations
  // remain available to the index, relative links and offline regeneration.
  for (const row of db.prepare('SELECT * FROM threads ORDER BY id').all()) {
    const thread = JSON.parse(row.metadata);
    const turnIds = new Set(db.prepare('SELECT id FROM turns WHERE thread=? ORDER BY position').all(row.id).map(t => t.id));
    const gaps = db.prepare('SELECT scope,turn_id FROM gaps WHERE thread=?').all(row.id);
    catalog.set(row.id, { ...describe(thread, turnIds.size, gaps.length, templateMd5), turnIds, gaps,
      chronological, linkPath: (chronological && !renderIds.has(row.id) ? '../md/' : '') + row.id + '.md',
      refs: outgoing(db, row.id, thread), revision: row.revision, rendered: row.rendered });
  }
  for (const [id, info] of catalog) {
    if (renderIds && !renderIds.has(id)) continue;
    const path = join(dir, id + '.md');
    try {
      if (chronological) {
        // The regular Markdown cache describes only the newest-first files.
        await saveDocument(path, join(dir, 'tools', id), info, readTurns(db, id, true), catalog);
        stats.rendered++;
        continue;
      }
      let cached;
      if (!force && currentTemplate(path)) {
        const row = db.prepare('SELECT anchors FROM render_cache WHERE thread=?').get(id);
        if (row && fingerprint(info, catalog, JSON.parse(row.anchors)) === info.rendered) continue;
        if (row) cached = JSON.parse(db.prepare('SELECT tools FROM render_cache WHERE thread=?').get(id).tools);
      }
      // Failed or interrupted writes must not leave a trusted stale manifest.
      db.prepare('DELETE FROM render_cache WHERE thread=?').run(id);
      const { anchors, tools } = await saveDocument(path, join(dir, 'tools', id), info, readTurns(db, id), catalog, cached);
      transaction(db, () => {
        db.prepare('INSERT OR REPLACE INTO render_cache VALUES(?,?,?)')
          .run(id, JSON.stringify(anchors), JSON.stringify(tools));
        db.prepare('UPDATE threads SET rendered=? WHERE id=?').run(fingerprint(info, catalog, anchors), id);
      });
      stats.rendered++;
    } catch (e) {
      console.error(id + ' Markdown export failed (' + (e.code || e.name) + ').');
      stats.failed++;
    }
  }
  writeToc(root, join(root, 'history', 'md'), catalog);
}

function writeToc(root, dir, catalog) {
  const lines = ['# Codex History Export\n\nWorking directories and conversations are sorted by latest activity.\n'];
  const latest = [...catalog.values()].sort((a,b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  for (const [cwd, threads] of Map.groupBy(latest, info => info.cwd)) {
    lines.push('\n## ' + inline(cwd || 'Unassigned') + '\n\n');
    for (const info of threads) {
      const title = inline(info.title);
      const link = existsSync(join(dir, info.thread_id + '.md'))
        ? '[' + title + '](history/md/' + info.thread_id + '.md)' : title + ' (unavailable)';
      lines.push('- ' + link + ' · ' + (info.updated_at?.replace('T', ' ').replace('.000Z', ' UTC') || 'Unknown date') +
        (info.incomplete ? ' · incomplete' : '') + '\n');
    }
  }
  changedFile(join(root, 'toc.md'), lines);
}
