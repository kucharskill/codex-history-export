import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, appendFileSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { backup } from '../modules/backup.js';
import { latest, readTurns } from '../modules/journal.js';

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const archived = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const text = (value, phase = 'final_answer') => ({ type: 'agentMessage', text: value, phase });
const user = value => ({ type: 'userMessage', content: [{ type: 'text', text: value }] });
const header = (id, status = 'completed') => ({ id, status, items: [], itemsView: 'notLoaded' });

function fixture(t) {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync('.tmp/history-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'history/json', id + '.jsonl');
  const md = join(dir, 'history/md', id + '.md');
  const thread = { id, name: '[Title] #1', cwd: 'E:\\Łódź', createdAt: 1, updatedAt: 2,
    historyMode: 'paginated', section: null, projectId: null, preview: '', forkedFromId: null };
  const threads = [thread];
  const turns = [header('first'), header('second')];
  const entries = [
    { turnId: 'first', item: user('Hello') },
    { turnId: 'second', item: user('Next') },
    { turnId: 'first', item: text('Progress', 'commentary') },
    { turnId: 'first', item: text('World') },
    { turnId: 'second', item: { type: 'commandExecution', aggregatedOutput: 'private result' } },
    { turnId: 'second', item: text('Done') },
  ];
  const calls = [];
  const page = (data, p) => {
    const n = Number(p.cursor || 0);
    return { data: structuredClone(data.slice(n, n+1)), nextCursor: n+1 < data.length ? String(n+1) : null };
  };
  async function call(method, p) {
    calls.push({ method, ...p });
    if (method === 'thread/list') return page(threads.filter(x => (x.id === archived) === p.archived &&
      (!p.includedThreadIds || p.includedThreadIds.includes(x.id))), p);
    if (method === 'thread/read') return { thread: { ...threads.find(x => x.id === p.threadId), forkedFromId: other } };
    if (method === 'thread/turns/list') {
      if (p.itemsView === 'full') return page(turns.toReversed().map(x => ({
        ...x, itemsView: 'full', items: entries.filter(e => e.turnId === x.id).map(e => e.item),
      })), p);
      return page(turns, p);
    }
    if (method === 'thread/items/list') return page(entries.filter(e => !p.turnId || e.turnId === p.turnId), p);
    throw Error(method);
  }
  return { dir, thread, threads, turns, entries, calls, call, md, file,
    run: (rpc = call, select) => backup(dir, rpc, select, () => {}),
    content: () => readFileSync(md, 'utf8'), toc: () => readFileSync(join(dir,'toc.md'), 'utf8'),
    data: () => [...readTurns(file, latest(file, id))] };
}

test('no flags: all pages, both archive states, interleaved turns and YAML', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other }, { ...x.thread, id: archived });
  assert.deepEqual(await x.run(), { listed: 3, updated: 3, rendered: 3, retained: 0, failed: 0 });
  assert.ok(x.toc().includes('history/md/' + archived + '.md)'));
  assert.match(x.toc(), /archived/);
  const info = parse(x.content().split('---')[1]);
  assert.equal(info.cwd, 'E:/Łódź');
  assert.equal(info.forked_from_id, other);
  assert.equal(info.title, x.thread.name);
  assert.match(x.content(), /Hello[\s\S]*World[\s\S]*Next/);
  assert.doesNotMatch(x.content(), /private result|Progress/);
  assert.equal(x.data()[1].items[1].aggregatedOutput, 'private result');
});

test('second run skips history, rename and move update metadata, offline render is deterministic', async t => {
  const x = fixture(t);
  await x.run();
  x.calls.length = 0;
  const before = readFileSync(x.file);
  assert.equal((await x.run()).updated, 0);
  assert.ok(x.calls.every(c => c.method === 'thread/list'));
  x.thread.name = 'Renamed';
  x.thread.cwd = '/next';
  await x.run();
  assert.ok(readFileSync(x.file).subarray(0, before.length).equals(before));
  assert.match(x.toc(), /next[\s\S]*Renamed/);
  assert.ok(!x.calls.some(c => c.method === 'thread/items/list'));
  const md = x.content();
  assert.equal((await x.run(null)).rendered, 1);
  assert.equal(x.content(), md);
  x.threads.length = 0;
  assert.equal((await x.run()).retained, 1);
  assert.match(x.toc(), /Renamed/);
});

test('only refresh an unfinished turn and append new turns, retaining prior bytes', async t => {
  const x = fixture(t);
  x.turns[1].status = 'inProgress';
  await x.run();
  const old = readFileSync(x.file);
  x.calls.length = 0;
  x.turns[1].status = 'completed';
  x.turns.push(header('third'));
  x.entries.push({ turnId: 'third', item: text('a'.repeat(160000)) });
  assert.equal((await x.run()).updated, 1);
  assert.equal(x.data().length, 3);
  assert.ok(x.calls.filter(c => c.method === 'thread/items/list').every(c => c.turnId && c.turnId !== 'first'));
  assert.ok(readFileSync(x.file).subarray(0, old.length).equals(old));
});

test('interruption, pagination loop and shorter source preserve committed data', async t => {
  const x = fixture(t);
  await x.run();
  const old = readFileSync(x.file);
  appendFileSync(x.file, '{"kind":"items","partial":"');
  assert.equal(x.data().length, 2);
  x.thread.updatedAt++;
  const broken = async (m,p) => {
    const r = await x.call(m,p);
    if (m === 'thread/items/list') r.nextCursor = '1';
    return r;
  };
  assert.equal((await x.run(broken)).failed, 1);
  assert.deepEqual(readFileSync(x.file), old);
  x.entries.pop();
  assert.equal((await x.run()).failed, 1);
  x.turns.pop();
  assert.equal((await x.run()).failed, 1);
  assert.deepEqual(readFileSync(x.file), old);
});

test('legacy store, single-thread scope and annotation rendering', async t => {
  const x = fixture(t);
  x.thread.historyMode = 'legacy';
  x.threads.push({ ...x.thread, id: other });
  x.entries[0].item = user('# Response annotations:\n<response-annotations>[{"text":"quote","annotation":"note"}]</response-annotations>\n## My request:\nBody');
  assert.equal((await x.run(x.call,id)).updated, 1);
  assert.match(x.content(), /> quote\n\nnote\n\nBody/);
  assert.doesNotMatch(x.content(), /response-annotations/);
  assert.ok(!x.calls.some(c => c.method === 'thread/items/list'));
  assert.ok(statSync(x.md).size > 0);
});

test('one failed thread leaves no partial file and other threads remain available', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other });
  const partial = async (m,p) => {
    if (m === 'thread/items/list' && p.threadId === id && p.cursor)
      return { data: [], nextCursor: null };
    return x.call(m,p);
  };
  assert.equal((await x.run(partial)).failed, 1);
  assert.deepEqual(readdirSync(join(x.dir,'history/json')), [other + '.jsonl']);
  assert.ok(x.toc().includes(other + '.md'));
  assert.equal((await x.run()).updated, 1);
});

test('large snapshot survives restart, corrupted item cannot overwrite Markdown', async t => {
  const x = fixture(t);
  x.thread.preview = 'a'.repeat(80000);
  x.entries[0].item = user('<send_user_message_question_reply>[{"question":"Choose","answer":"A"}]</send_user_message_question_reply>');
  await x.run();
  const md = x.content();
  assert.match(md, /> Choose\n\nA/);
  assert.equal((await x.run()).updated, 0);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(x.file, readFileSync(x.file, 'utf8').replace('Choose','Change'));
  assert.equal((await x.run(null)).failed, 1);
  assert.equal(x.content(), md);
});
