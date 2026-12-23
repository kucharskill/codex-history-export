import { openSync, closeSync, readSync, readFileSync, writeFileSync, renameSync, unlinkSync, fsyncSync,
  existsSync, mkdirSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { readTurns } from './store.js';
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

export function renderAll(db, root, stats, force, selected) {
  const dir = join(root, 'history', 'md');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const catalog = new Map();
  // Source availability controls synchronization only. All saved conversations
  // remain available to the index, relative links and offline regeneration.
  for (const row of db.prepare('SELECT * FROM threads ORDER BY id').all()) {
    const thread = JSON.parse(row.metadata);
    const turnIds = new Set(db.prepare('SELECT id FROM turns WHERE thread=?').all(row.id).map(t => t.id));
    const gaps = db.prepare('SELECT scope,turn_id FROM gaps WHERE thread=?').all(row.id);
    catalog.set(row.id, { ...describe(thread, turnIds.size, gaps.length, templateMd5), turnIds, gaps,
      refs: outgoing(db, row.id, thread), revision: row.revision, rendered: row.rendered });
  }
  for (const [id, info] of catalog) {
    const path = join(dir, id + '.md');
    const fingerprint = hash(JSON.stringify([info.revision, info.gaps,
      [...info.refs].map(key => [key, catalog.get(key)?.title, catalog.get(key)?.turn_count])]));
    try {
      if (!(force && (!selected || selected === id)) && fingerprint === info.rendered && currentTemplate(path)) continue;
      atomic(path, markdown(dir, info, readTurns(db, id), catalog, changedFile));
      db.prepare('UPDATE threads SET rendered=? WHERE id=?').run(fingerprint, id);
      stats.rendered++;
    } catch (e) {
      console.error(id + ' Markdown export failed (' + (e.code || e.name) + ').');
      stats.failed++;
    }
  }
  writeToc(root, dir, catalog);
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
