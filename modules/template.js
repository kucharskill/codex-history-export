import { stringify } from 'yaml';
import { createHash } from 'node:crypto';
import { validId, url, references } from './links.js';

const iso = seconds => seconds == null ? null : new Date(seconds * 1000).toISOString();
export const inline = text => String(text).replace(/\s+/g, ' ').trim().replace(/[\\`*_[\]<>|]/g, '\\$&');

export function describe(thread, count, gaps, templateMd5) {
  const cwd = thread.cwd?.replaceAll('\\', '/') ?? '';
  return {
    template_md5: templateMd5,
    title: thread.name || thread.preview?.split('\n')[0].slice(0, 100) || thread.id,
    thread_id: thread.id, project: cwd.split('/').filter(Boolean).at(-1) || 'Unassigned',
    cwd, project_id: thread.projectId ?? null, forked_from_id: thread.forkedFromId ?? null,
    created_at: iso(thread.createdAt), updated_at: iso(thread.updatedAt),
    turn_count: count, incomplete: gaps > 0, source: 'codex', tags: ['codex', 'conversation'],
  };
}

function userText(text, info, numbering) {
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
      let target;
      if (threadId == null || threadId === info.thread_id) {
        if (validId(turnId) && info.turnIds.has(turnId)) target = '#' + anchor(turnId);
      } else if (validId(threadId)) {
        target = 'codex://threads/' + threadId + (validId(turnId) ? '?turnId=' + turnId : '');
      }
      const number = ++numbering.fragment;
      const label = 'Zaznaczony fragment ' + number + ':';
      const source = target ? '[' + label + '](' + target + ')' : label;
      const reply = n.annotation ? '\n\n**Odpowiedź na zaznaczony fragment ' + number + ':**\n\n' + n.annotation : '';
      return '**' + source + '**\n\n> ' + n.text.replaceAll('\n', '\n> ') + reply;
    }),
      text.slice(match[0].length).replace(/^## My request:\s*/m, '')].join('\n\n');
  } catch { return text; }
}

function userPart(part, info, numbering) {
  if (part.type === 'text') return userText(part.text, info, numbering);
  const ref = part.path || part.fileId || part.name;
  return '**' + inline(part.type) + '** ' + (ref ? inline(ref) : '(see SQLite)');
}

function anchor(id) { return 'turn-' + encodeURIComponent(id); }

function relative(text, catalog, anchors) {
  // Process destinations first, then auto-links and bare Codex links.
  const path = (id, turn) => {
    const key = id.toLowerCase();
    if (turn) anchors.push([key, turn]);
    const target = catalog.get(key);
    if (!target) return null;
    return target.linkPath +
      (turn && target.turnIds.has(turn) ? '#' + anchor(turn) : '');
  };
  return text.replace(new RegExp('\\]\\(' + url + '\\)', 'gi'), (_, id, turn) => {
    const dest = path(id, turn);
    return dest ? '](' + dest + ')' : '] (' + id + ', unavailable)';
  }).replace(new RegExp('<' + url + '>', 'gi'), (_, id, turn) => {
    const dest = path(id, turn);
    return dest ? '[' + id + '](' + dest + ')' : id + ' (unavailable)';
  }).replace(references, (_, id, turn) => {
    const dest = path(id, turn);
    return dest ? '[' + id + '](' + dest + ')' : id + ' (unavailable)';
  });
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

function toolLink(info, turn, item, position, saveTool) {
  const title = inline([item.server, item.tool || item.type].filter(Boolean).join('.'));
  const name = hash(JSON.stringify([turn.id, item.id ?? position, position])).slice(0, 32) + '.md';
  saveTool(name, turn.number, item, () => toolDocument(title, info, turn, item));
  return '- [' + title + '](tools/' + info.thread_id + '/' + name + ')\n';
}

function toolDocument(title, info, turn, item) {
  const back = '../../' + info.thread_id + '.md#' + anchor(turn.id);
  const lines = ['# ' + title + '\n\n[Return to turn ' + turn.number + '](' + back + ')\n'];
  if (item.type === 'commandExecution') {
    lines.push('\n## Command\n\n', block(item.command), '\n## Working directory\n\n', block(item.cwd),
      '\n## Output\n\n', block(item.aggregatedOutput ?? 'No output recorded.'));
  } else if (['mcpToolCall','dynamicToolCall'].includes(item.type)) {
    lines.push('\n## Arguments\n\n', block(item.arguments), '\n## Result\n\n', block(item.result ?? item.contentItems));
  } else lines.push('\n', block(item));
  return lines.join('');
}

function threadLink(id, catalog) {
  const target = catalog.get(id);
  return target ? '[' + inline(target.title) + '](' + target.linkPath + ')' : inline(id) + ' (unavailable)';
}

const pad = value => String(value).padStart(2, '0');

function message(author, time, body) {
  // Keep block Markdown (including tables, fenced code and quotes) on its own line.
  const separate = body.includes('\n') || /^(?:[#>|`~]|[-+*](?:\s|[-*])|\d+[.)]\s)/.test(body);
  return '\n**' + author + (time ? ' · ' + time : '') + ':**' + (separate ? '\n\n' : ' ') + body + '\n';
}

export function* markdown(info, turns, catalog, anchors, saveTool) {
  const { turnIds, gaps, refs, revision, rendered, chronological, linkPath, ...frontmatter } = info;
  yield '---\n' + stringify(frontmatter, { lineWidth: 0 }) + '---\n\n# ' + inline(info.title) + '\n\n';
  const order = chronological ? 'Oldest' : 'Newest';
  yield '[All conversations](../../toc.md) · ' + order + ' turns first. Messages within each turn are chronological.\n';
  if (gaps.length) yield '\n> Incomplete history. Some content is missing or from an earlier backup.\n';
  if (info.forked_from_id) yield '\nForked from ' + threadLink(info.forked_from_id, catalog) + '\n';
  const related = [...refs].filter(id => id !== info.forked_from_id);
  if (related.length) yield '\nRelated conversations: ' + related.map(id => threadLink(id, catalog)).join(' · ') + '\n';

  const parent = catalog.get(info.forked_from_id);
  const incomplete = new Set(gaps.map(g => g.turn_id));
  const boundary = parent && [...turnIds].findLast(id => parent.turnIds.has(id));
  const divider = boundary ? '\n---\n\nContinued from ' + threadLink(parent.thread_id, catalog) + '\n\n---\n' : '';
  let lastDay;
  for (const turn of turns) {
    if (!chronological && turn.id === boundary) yield divider;
    yield '\n<a id="' + anchor(turn.id) + '"></a>\n';
    let time;
    if (turn.startedAt != null) {
      const date = new Date(turn.startedAt * 1000);
      const day = [pad(date.getDate()), pad(date.getMonth() + 1), date.getFullYear()].join('.');
      if (day !== lastDay) yield '\n**' + day + '**\n';
      lastDay = day;
      time = pad(date.getHours()) + ':' + pad(date.getMinutes());
    }
    if (turn.status !== 'completed') yield '\n*' + inline(turn.status) + '*\n';
    if (incomplete.has(turn.id)) yield '\n> Incomplete turn.\n';
    let toolList = false;
    for (const [index, item] of turn.items.entries()) {
      if (item.type === 'userMessage') {
        const numbering = { fragment: 0 };
        const body = item.content.map(part => userPart(part, info, numbering)).join('\n\n').trim();
        yield message('User', time, relative(body, catalog, anchors));
        time = null;
      } else if (item.type === 'agentMessage' && item.phase !== 'commentary') {
        const body = item.text.replace(/:codex-annotation\{index="(\d+)"[^}]*\}/g, '**$1.**');
        yield message('Codex', time, relative(body.trim(), catalog, anchors));
        time = null;
      } else if (successful(item)) {
        if (!toolList) yield '\n### Tools\n\n';
        toolList = true;
        yield toolLink(info, turn, item, index, saveTool);
        continue;
      } else continue;
      toolList = false;
    }
    if (chronological && turn.id === boundary) yield divider;
  }
}
