import { stringify } from 'yaml';
import { openSync, closeSync, readFileSync, writeFileSync, renameSync, unlinkSync, fsyncSync,
  existsSync, mkdirSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { readTurns } from './store.js';
import { anchor, outgoing, relative, validId } from './links.js';

const iso = seconds => seconds == null ? null : new Date(seconds * 1000).toISOString();
const inline = text => String(text).replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>|]/g, '\\$&');
const renderer = 3;

function describe(thread, count, gaps) {
  const cwd = thread.cwd?.replaceAll('\\', '/') ?? '';
  return {
    renderer,
    title: thread.name || thread.preview?.split('\n')[0].slice(0, 100) || thread.id,
    thread_id: thread.id, project: cwd.split('/').filter(Boolean).at(-1) || 'Unassigned',
    cwd, project_id: thread.projectId ?? null, forked_from_id: thread.forkedFromId ?? null,
    created_at: iso(thread.createdAt), updated_at: iso(thread.updatedAt),
    turn_count: count, incomplete: gaps > 0, source: 'codex', tags: ['codex', 'conversation'],
  };
}

function userText(text) {
  // Desktop wraps selected text and the user's comments in a machine prompt.
  text = text.replace(/<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>/g,
    (original, data) => {
      try {
        return JSON.parse(data).map(q => '> ' + q.question.replaceAll('\n', '\n> ') +
          '\n\n' + q.answer).join('\n\n');
      } catch { return original; }
    });
  const match = /^\s*# Response annotations:[\s\S]*?<response-annotations>([\s\S]*?)<\/response-annotations>\s*/.exec(text);
  if (!match) return text;
  try {
    const notes = JSON.parse(match[1]);
    return [...notes.map(n => {
      const { threadId, turnId } = n.source ?? {};
      const target = validId(threadId) ? 'codex://threads/' + threadId +
        (validId(turnId) ? '?turnId=' + turnId : '') : null;
      const source = target ? '[Quoted message](' + target + ')\n\n' : '';
      return source + '> ' + n.text.replaceAll('\n', '\n> ') + '\n\n' + (n.annotation ?? '');
    }),
      text.slice(match[0].length).replace(/^## My request:\s*/m, '')].join('\n\n');
  } catch { return text; }
}

function userPart(part) {
  if (part.type === 'text') return userText(part.text);
  const ref = part.path || part.fileId || part.name;
  return '**' + inline(part.type) + '** ' + (ref ? inline(ref) : '(see SQLite)');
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

function successful(item) {
  if (item.status !== 'completed' || item.error || item.success === false || item.result?.isError) return false;
  switch (item.type) {
    case 'commandExecution': return item.exitCode === 0;
    case 'mcpToolCall': return item.result != null;
    case 'dynamicToolCall': return item.success === true;
    case 'collabAgentToolCall':
    case 'fileChange':
    case 'webSearch':
    case 'imageGeneration': return true;
    default: return false;
  }
}

function block(value) {
  if (value == null) return '';
  const plain = typeof value === 'string';
  const text = plain ? value : JSON.stringify(value, null, 2);
  let length = 3;
  for (const match of text.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length);
  return fence + (plain ? 'text' : 'json') + '\n' + text + '\n' + fence + '\n';
}

const hash = text => createHash('sha256').update(text).digest('hex');

function toolLink(dir, info, turn, item, position) {
  const title = inline([item.server, item.tool || item.type].filter(Boolean).join('.'));
  const name = hash(JSON.stringify([turn.id, item.id ?? position, position])).slice(0, 32) + '.md';
  const folder = join(dir, 'tools', info.thread_id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const back = '../../' + info.thread_id + '.md#' + anchor(turn.id);
  const lines = ['# ' + title + '\n\n[Return to turn ' + turn.number + '](' + back + ')\n'];
  if (item.type === 'commandExecution') {
    lines.push('\n## Command\n\n', block(item.command), '\n## Working directory\n\n', block(item.cwd),
      '\n## Output\n\n', block(item.aggregatedOutput ?? 'No output recorded.'));
  } else if (['mcpToolCall','dynamicToolCall'].includes(item.type)) {
    lines.push('\n## Arguments\n\n', block(item.arguments), '\n## Result\n\n', block(item.result ?? item.contentItems));
  } else lines.push('\n', block(item));
  changedFile(join(folder, name), lines);
  return '- [' + title + '](tools/' + info.thread_id + '/' + name + ')\n';
}

function threadLink(id, catalog) {
  const target = catalog.get(id);
  return target ? '[' + inline(target.title) + '](' + id + '.md)' : inline(id) + ' (unavailable)';
}

function* markdown(dir, info, turns, catalog) {
  const { turnIds, gaps, refs, revision, rendered, ...frontmatter } = info;
  yield '---\n' + stringify(frontmatter, { lineWidth: 0 }) + '---\n\n# ' + inline(info.title) + '\n\n';
  yield '[All conversations](../../toc.md) · Newest turns first. Messages within each turn are chronological.\n';
  if (gaps.length) yield '\n> Incomplete history. Some content is missing or from an earlier backup.\n';
  if (info.forked_from_id) yield '\nForked from ' + threadLink(info.forked_from_id, catalog) + '\n';
  const related = [...refs].filter(id => id !== info.forked_from_id);
  if (related.length) yield '\nRelated conversations: ' + related.map(id => threadLink(id, catalog)).join(' · ') + '\n';

  const parent = catalog.get(info.forked_from_id);
  const incomplete = new Set(gaps.map(g => g.turn_id));
  let boundary = false;
  for (const turn of turns) {
    if (!boundary && parent?.turnIds.has(turn.id)) {
      yield '\n---\n\nContinued from ' + threadLink(parent.thread_id, catalog) + '\n\n---\n';
      boundary = true;
    }
    const date = iso(turn.startedAt);
    yield '\n<a id="' + anchor(turn.id) + '"></a>\n\n## ' + turn.number +
      (date ? ' · ' + date.replace('T', ' ').replace('.000Z', ' UTC') : '') +
      (turn.status === 'completed' ? '' : ' · ' + inline(turn.status)) + '\n';
    if (incomplete.has(turn.id)) yield '\n> Incomplete turn.\n';
    let toolList = false;
    for (const [index, item] of turn.items.entries()) {
      if (item.type === 'userMessage') {
        const body = item.content.map(userPart).join('\n\n').trim();
        yield '\n### User\n\n' + relative(body, catalog) + '\n';
      } else if (item.type === 'agentMessage' && item.phase !== 'commentary') {
        const body = item.text.replace(/:codex-annotation\{index="(\d+)"[^}]*\}/g, '**$1.**');
        yield '\n### Codex\n\n' + relative(body.trim(), catalog) + '\n';
      } else if (successful(item)) {
        if (!toolList) yield '\n### Tools\n\n';
        toolList = true;
        yield toolLink(dir, info, turn, item, index);
        continue;
      } else continue;
      toolList = false;
    }
  }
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
  for (const row of db.prepare('SELECT * FROM threads WHERE active=1 ORDER BY id').all()) {
    const thread = JSON.parse(row.metadata);
    const turnIds = new Set(db.prepare('SELECT id FROM turns WHERE thread=?').all(row.id).map(t => t.id));
    const gaps = db.prepare('SELECT scope,turn_id FROM gaps WHERE thread=?').all(row.id);
    catalog.set(row.id, { ...describe(thread, turnIds.size, gaps.length), turnIds, gaps,
      refs: outgoing(db, row.id, thread), revision: row.revision, rendered: row.rendered });
  }
  for (const [id, info] of catalog) {
    const path = join(dir, id + '.md');
    const fingerprint = hash(JSON.stringify([renderer, info.revision, info.gaps,
      [...info.refs].map(key => [key, catalog.get(key)?.title, catalog.get(key)?.turn_count])]));
    if (!(force && (!selected || selected === id)) && fingerprint === info.rendered && existsSync(path)) continue;
    try {
      atomic(path, markdown(dir, info, readTurns(db, id), catalog));
      db.prepare('UPDATE threads SET rendered=? WHERE id=?').run(fingerprint, id);
      stats.rendered++;
    } catch (e) {
      console.error(id + ' Markdown export failed (' + (e.code || e.name) + ').');
      stats.failed++;
    }
  }
  const lines = ['# Codex History\n\nNewest conversations first.\n\n'];
  const latest = [...catalog.values()].sort((a,b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  for (const info of latest) {
    const title = inline(info.title);
    const link = existsSync(join(dir, info.thread_id + '.md'))
      ? '[' + title + '](history/md/' + info.thread_id + '.md)' : title + ' (unavailable)';
    lines.push('- ' + link + ' · ' + (info.updated_at?.replace('T', ' ').replace('.000Z', ' UTC') || 'Unknown date') +
      ' · ' + inline(info.cwd) + (info.incomplete ? ' · incomplete' : '') + '\n');
  }
  changedFile(join(root, 'toc.md'), lines);
}
