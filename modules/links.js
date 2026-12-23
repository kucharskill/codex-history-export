const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const exact = new RegExp('^' + uuid + '$', 'i');
export const validId = id => typeof id === 'string' && exact.test(id);
const threadLink = new RegExp('^codex://threads/(' + uuid + ')(?:/turns/' + uuid + ')?/?(?:[?#]\\S*)?$', 'i');

export function threadId(value) {
  const id = validId(value) ? value : threadLink.exec(value)?.[1];
  if (!id) throw Error('Expected a thread UUID or codex://threads/UUID link.');
  return id.toLowerCase();
}

export const url = 'codex://threads/(' + uuid + ')(?:/turns/|[?#](?:turnId=|turn-|turn=)?)?(' + uuid + ')?';
export const references = new RegExp(url, 'gi');

export function linkedIds(items) {
  const result = new Set();
  function add(id) { if (validId(id)) result.add(id.toLowerCase()); }
  function scan(text) {
    if (typeof text !== 'string') return;
    for (const match of text.matchAll(references)) add(match[1]);
  }
  for (const item of items) {
    // Limit traversal to conversation references, never follow arbitrary tool output.
    if (item.type === 'userMessage') {
      for (const part of item.content ?? []) {
        scan(part.text);
        scan(part.path);
        add(part.threadId);
        const notes = part.text?.match(/<response-annotations>([\s\S]*?)<\/response-annotations>/);
        if (notes) {
          try { for (const note of JSON.parse(notes[1])) add(note.source?.threadId); }
          catch { /* Leave unrecognized annotations in the original message. */ }
        }
      }
    }
    if (item.type === 'agentMessage') {
      scan(item.text);
      for (const id of item.memoryCitation?.threadIds ?? []) add(id);
      for (const entry of item.memoryCitation?.entries ?? []) add(entry.threadId);
    }
  }
  return [...result];
}

export function outgoing(db, id, thread) {
  const refs = new Set();
  for (const target of [thread.forkedFromId, thread.parentThreadId]) {
    if (validId(target)) refs.add(target.toLowerCase());
  }
  for (const { refs: list } of db.prepare("SELECT refs FROM turns WHERE thread=? AND refs != '[]'").iterate(id))
    for (const target of JSON.parse(list)) refs.add(target);
  refs.delete(id);
  return refs;
}
