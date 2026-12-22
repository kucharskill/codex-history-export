import { stringify } from 'yaml';
import { openSync, closeSync, readSync, readFileSync, writeFileSync, renameSync, unlinkSync, fsyncSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { readTurns } from './journal.js';

const iso = seconds => seconds == null ? null : new Date(seconds * 1000).toISOString();
const inline = text => String(text).replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>|]/g, '\\$&');
const renderer = 2;

export function describe({ thread, archived, turns, offset }) {
  const cwd = thread.cwd?.replaceAll('\\', '/') ?? '';
  return {
    snapshot: offset, renderer,
    title: thread.name || thread.preview?.split('\n')[0].slice(0, 100) || thread.id,
    thread_id: thread.id, project: cwd.split('/').filter(Boolean).at(-1) || 'Unassigned',
    cwd, project_id: thread.projectId ?? null, forked_from_id: thread.forkedFromId ?? null,
    created_at: iso(thread.createdAt), updated_at: iso(thread.updatedAt),
    archived, turn_count: turns.length, source: 'codex', tags: ['codex', 'conversation'],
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
    return [...notes.map(n => '> ' + n.text.replaceAll('\n', '\n> ') + '\n\n' + (n.annotation ?? '')),
      text.slice(match[0].length).replace(/^## My request:\s*/m, '')].join('\n\n');
  } catch { return text; }
}

function userPart(part) {
  if (part.type === 'text') return userText(part.text);
  const ref = part.path || part.fileId || part.name;
  return '**' + inline(part.type) + '** ' + (ref ? inline(ref) : '(see JSONL)');
}

export function* markdown(info, turns) {
  yield '---\n' + stringify(info, { lineWidth: 0 }) + '---\n\n# ' + inline(info.title) + '\n\n';
  yield '[Codex](codex://threads/' + info.thread_id + ') · [All conversations](../../toc.md) · [JSONL](../json/' + info.thread_id + '.jsonl)\n';
  if (info.forked_from_id) yield '\n[Forked from ' + inline(info.forked_from_id) + '](codex://threads/' + encodeURIComponent(info.forked_from_id) + ')\n';
  let n = 0;
  for (const turn of turns) {
    const date = iso(turn.startedAt);
    yield '\n## ' + (++n) + (date ? ' · ' + date.replace('T', ' ').replace('.000Z', ' UTC') : '') +
      (turn.status === 'completed' ? '' : ' · ' + inline(turn.status)) + '\n\n<!-- turn ' + turn.id + ' -->\n';
    let hidden = 0;
    for (const item of turn.items) {
      if (item.type === 'userMessage') {
        yield '\n### User\n\n' + item.content.map(userPart).join('\n\n').trim() + '\n';
      } else if (item.type === 'agentMessage' && item.phase !== 'commentary') {
        const body = item.text.replace(/:codex-annotation\{index="(\d+)"[^}]*\}/g, '**$1.**');
        yield '\n### Codex\n\n' + body.trim() + '\n';
      } else hidden++;
    }
    if (hidden) yield '\n_' + hidden + ' additional ' + (hidden === 1 ? 'item' : 'items') + ' in JSONL._\n';
  }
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

export function render(file, source, snapshot, force) {
  if (!force) {
    try {
      const fd = openSync(file, 'r');
      const buf = Buffer.alloc(100);
      try { readSync(fd, buf); } finally { closeSync(fd); }
      if (buf.toString().startsWith('---\nsnapshot: ' + snapshot.offset + '\nrenderer: ' + renderer + '\n')) return false;
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  atomic(file, markdown(describe(snapshot), readTurns(source, snapshot)));
  return true;
}

export function toc(file, entries) {
  const groups = Map.groupBy(entries, info => info.cwd || 'Unassigned');
  const lines = ['# Codex History\n'];
  for (const cwd of [...groups.keys()].sort()) {
    lines.push('\n## ' + inline(cwd) + '\n\n');
    for (const info of groups.get(cwd).sort((a,b) => (b.updated_at || '').localeCompare(a.updated_at || ''))) {
      lines.push('- [' + inline(info.title) + '](history/md/' + info.thread_id + '.md) · ' +
        (info.updated_at?.replace('T', ' ').replace('.000Z', ' UTC') || 'Unknown date') +
        (info.archived ? ' · archived' : '') + '\n');
    }
  }
  try {
    if (readFileSync(file, 'utf8') === lines.join('')) return;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  atomic(file, lines);
}
