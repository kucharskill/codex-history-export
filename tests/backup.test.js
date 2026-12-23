import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parse } from 'yaml';
import { backup } from '../modules/backup.js';
import { openHistory, readTurns } from '../modules/store.js';

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const archived = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const first = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const text = (value, phase = 'final_answer') => ({ type: 'agentMessage', text: value, phase });
const user = value => ({ type: 'userMessage', content: [{ type: 'text', text: value }] });
const header = (id, status = 'completed') => ({ id, status, items: [], itemsView: 'notLoaded' });

function fixture(t) {
  mkdirSync('.tmp', { recursive: true });
  const dir = mkdtempSync('.tmp/history-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir,'exports'), out = join(root, 'history/md');
  const md = join(out, id + '.md');
  const thread = { id, name: '[Title] #1', cwd: 'E:\\Łódź', createdAt: 1, updatedAt: 2,
    historyMode: 'paginated', section: null, projectId: null, preview: '', forkedFromId: null };
  const threads = [thread];
  const turns = [header(first), header('second')];
  const entries = [
    { turnId: first, item: user('Hello') },
    { turnId: 'second', item: user('Next') },
    { turnId: first, item: text('Progress', 'commentary') },
    { turnId: first, item: text('World') },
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
    if (method === 'thread/read') return { thread: { ...threads.find(x => x.id === p.threadId) } };
    if (method === 'thread/turns/list') {
      const list = p.sortDirection === 'desc' ? turns.toReversed() : turns;
      if (p.itemsView === 'full') return page(list.map(x => ({
        ...x, itemsView: 'full', items: entries.filter(e => e.turnId === x.id).map(e => e.item),
      })), p);
      return page(list, p);
    }
    if (method === 'thread/items/list') return page(entries.filter(e => !p.turnId || e.turnId === p.turnId), p);
    throw Error(method);
  }
  function inspect(fn) {
    const db = openHistory(dir);
    try { return fn(db); } finally { db.close(); }
  }
  return { dir, thread, threads, turns, entries, calls, call, md, out, inspect,
    run: (rpc = call, select) => backup(root, { id: select, offline: !rpc, server: work => work(rpc) }),
    content: () => readFileSync(md, 'utf8'), toc: () => readFileSync(join(root,'toc.md'), 'utf8'),
    data: () => inspect(db => [...readTurns(db, id)].reverse()),
    gaps: () => inspect(db => db.prepare('select * from gaps').all()) };
}

test('no flags: all active pages, interleaved turns, newest first and YAML', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other, name: 'Latest', updatedAt: 8 }, { ...x.thread, id: archived });
  assert.deepEqual(await x.run(), { listed: 2, updated: 2, rendered: 2, skipped: 0, gaps: 0, failed: 0 });
  assert.ok(!x.calls.some(c => c.archived || c.threadId === archived));
  assert.ok(!x.toc().includes(archived));
  assert.ok(x.toc().indexOf(other) < x.toc().indexOf(id));
  const info = parse(x.content().split('---')[1]);
  assert.equal(info.cwd, 'E:/Łódź');
  assert.equal(info.title, x.thread.name);
  assert.match(x.content(), /Newest turns first[\s\S]*Next[\s\S]*Done[\s\S]*Hello[\s\S]*World/);
  assert.doesNotMatch(x.content(), /private result|Progress|codex:\/\//);
  assert.equal(x.data()[1].items[1].aggregatedOutput, 'private result');
  assert.ok(!readdirSync(x.dir).some(n => n.endsWith('.jsonl')));
});

test('second run skips history, rename and move update metadata, offline render is deterministic', async t => {
  const x = fixture(t);
  await x.run();
  x.calls.length = 0;
  assert.equal((await x.run()).updated, 0);
  assert.ok(x.calls.every(c => c.method === 'thread/list'));
  x.thread.name = 'Renamed';
  x.thread.cwd = '/next';
  await x.run();
  assert.match(x.toc(), /## \/next\n\n- \[Renamed\]/);
  assert.doesNotMatch(x.toc(), /Łódź/);
  assert.ok(!x.calls.some(c => c.method === 'thread/items/list'));
  const md = x.content();
  assert.equal((await x.run(null)).rendered, 1);
  assert.equal(x.content(), md);
  x.threads.length = 0;
  await x.run();
  assert.equal(x.content(), md);
  assert.match(x.toc(), /Renamed/);
  assert.equal(x.data().length, 2);
});

test('a saved parent stays linked and recoverable when it becomes archived', async t => {
  const x = fixture(t);
  x.thread.forkedFromId = other;
  const parent = { ...x.thread, id:other, name:'Saved parent', forkedFromId:null };
  x.threads.push(parent);
  await x.run(x.call, id);
  const parentFile = join(x.out, other + '.md');
  const saved = readFileSync(parentFile, 'utf8');
  const index = x.toc();
  const link = '[Saved parent](' + other + '.md)';
  assert.ok(x.content().includes(link));
  x.calls.length = 0;
  parent.archived = true;
  unlinkSync(parentFile);
  const sync = await x.run(x.call, id);
  assert.equal(sync.skipped, 1);
  assert.equal(sync.rendered, 1);
  assert.equal(readFileSync(parentFile, 'utf8'), saved);
  assert.equal(x.toc(), index);
  assert.ok(x.content().includes(link));
  assert.ok(!x.calls.some(c => c.archived || c.threadId === other));
  assert.equal(x.inspect(db => db.prepare('select active from threads where id=?').get(other).active), 0);
  x.threads.pop();
  await x.run();
  assert.equal(x.toc(), index);
  unlinkSync(parentFile);
  await x.run(null, other);
  assert.equal(readFileSync(parentFile, 'utf8'), saved);
  assert.equal(x.inspect(db => [...readTurns(db, other)].length), 2);
  parent.archived = false;
  parent.name = 'Restored parent';
  x.threads.push(parent);
  await x.run();
  assert.match(x.content(), /Restored parent/);
});

test('a server outage still restores the last local Markdown and index', async t => {
  const x = fixture(t);
  await x.run();
  const md = x.content(), index = x.toc();
  unlinkSync(x.md);
  unlinkSync(join(x.dir,'exports','toc.md'));
  await assert.rejects(backup(join(x.dir,'exports'), {
    server: async () => { throw Error('Server unavailable'); },
  }), /Server unavailable/);
  assert.equal(x.content(), md);
  assert.equal(x.toc(), index);
});

test('build one index after following references, grouped by cwd and latest activity', async t => {
  const x = fixture(t);
  const third = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  x.thread.forkedFromId = other;
  x.threads.push(
    { ...x.thread, id: other, cwd: '/next', name: 'Middle', updatedAt: 4, forkedFromId: third },
    { ...x.thread, id: third, cwd: 'E:/Łódź', name: 'Latest', updatedAt: 7, forkedFromId: null },
  );
  await x.run(x.call, id);
  const index = x.toc();
  assert.deepEqual(index.match(/^## .+$/gm), ['## E:/Łódź', '## /next']);
  assert.deepEqual([...index.matchAll(/history\/md\/([a-f0-9-]+)\.md/g)].map(m => m[1]), [third,id,other]);
  unlinkSync(join(x.dir,'exports','toc.md'));
  assert.equal((await x.run(x.call, id)).rendered, 0);
  assert.equal(x.toc(), index);
});

test('only documents missing the current template checksum need a refresh when data is unchanged', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other });
  await x.run();
  const source = readFileSync(new URL('../modules/template.js', import.meta.url), 'utf8');
  const expected = createHash('md5').update(source.replace(/\r\n/g, '\n')).digest('hex');
  const original = x.content();
  const info = parse(original.split('---')[1]);
  assert.equal(info.template_md5, expected);
  assert.ok(!('renderer' in info));
  x.calls.length = 0;
  for (const header of ['renderer: 3', 'template_md5: ' + 'a'.repeat(32), '']) {
    writeFileSync(x.md, original.replace(/^template_md5: .+$/m, header));
    const result = await x.run();
    assert.equal(result.updated, 0);
    assert.equal(result.rendered, 1);
    assert.equal(x.content(), original);
  }
  assert.equal((await x.run()).rendered, 0);
  assert.ok(x.calls.every(c => c.method === 'thread/list'));
});

test('refresh unfinished and new turns without replaying older items', async t => {
  const x = fixture(t);
  x.turns[1].status = 'inProgress';
  await x.run();
  x.calls.length = 0;
  x.turns[1].status = 'completed';
  x.turns.push(header('third'));
  x.entries.push({ turnId: 'third', item: text('a'.repeat(160000)) });
  assert.equal((await x.run()).updated, 1);
  assert.equal(x.data().length, 3);
  assert.ok(x.calls.filter(c => c.method === 'thread/items/list').every(c => c.turnId && c.turnId !== first));
});

test('failed range backs off while new history advances, repair is selective', async t => {
  const x = fixture(t);
  const broken = async (m,p) => {
    if (m === 'thread/items/list' && (!p.turnId || p.turnId === first) && p.cursor)
      throw Error('unavailable');
    return x.call(m,p);
  };
  for (let i=0;i<3;i++) assert.equal((await x.run(broken)).gaps,1);
  assert.equal(x.gaps()[0].attempts,3);
  assert.equal(x.gaps()[0].turn_id,first);
  assert.match(x.content(), /Incomplete turn/);
  x.turns.push(header('new'));
  x.entries.push({turnId:'new',item:text('New reply')});
  x.thread.updatedAt++;
  x.calls.length=0;
  await x.run(broken);
  assert.match(x.content(),/New reply/);
  assert.ok(!x.calls.some(c=>c.turnId===first));
  x.calls.length=0;
  assert.equal((await x.run()).gaps,0);
  assert.deepEqual([...new Set(x.calls.filter(c=>c.method==='thread/items/list').map(c=>c.turnId))],[first]);
  assert.match(x.content(), /World/);
  assert.doesNotMatch(x.content(),/Incomplete turn/);
});

test('a broken older header page does not hide new turns or force a fresh bulk read', async t => {
  const x = fixture(t);
  const partial = async (method, params) => {
    if (method === 'thread/turns/list' && params.cursor) throw Error('older page unavailable');
    return x.call(method, params);
  };
  assert.equal((await x.run(partial)).gaps,1);
  assert.match(x.content(), /Done/);
  assert.doesNotMatch(x.content(), /World/);
  x.turns.push(header('third'));
  x.entries.push({turnId:'third',item:text('Third reply')});
  x.thread.updatedAt++;
  await x.run(partial);
  assert.match(x.content(), /Third reply[\s\S]*Done/);
  assert.equal(x.gaps()[0].attempts,2);
  x.calls.length=0;
  assert.equal((await x.run()).gaps,0);
  assert.match(x.content(), /Third reply[\s\S]*Done[\s\S]*World/);
  assert.ok(x.calls.filter(c=>c.method==='thread/items/list').every(c=>c.turnId===first));
});

test('short source and pagination loop preserve previous results', async t => {
  const x = fixture(t);
  await x.run();
  x.thread.updatedAt++;
  const broken = async (m,p) => {
    const r = await x.call(m,p);
    if (m === 'thread/items/list') r.nextCursor = '1';
    return r;
  };
  assert.equal((await x.run(broken)).gaps,1);
  assert.match(x.content(),/Done/);
  x.entries.pop();
  assert.equal((await x.run()).gaps,1);
  assert.equal(x.data()[1].items.length,3);
  x.turns.pop();
  x.thread.updatedAt++;
  await x.run();
  assert.equal(x.data().length,2);
  assert.ok(x.gaps().some(g=>g.scope==='range'));
});

test('legacy store, scope, annotations and questionnaire rendering', async t => {
  const x = fixture(t);
  x.thread.historyMode = 'legacy';
  x.threads.push({ ...x.thread, id: other });
  x.entries[0].item = user('# Response annotations:\n<response-annotations>[{"text":"quote","annotation":"note"}]</response-annotations>\n## My request:\nBody');
  x.entries[1].item = user('<send_user_message_question_reply>[{"question":"Choose","answer":"A"}]</send_user_message_question_reply>');
  assert.equal((await x.run(x.call,id)).updated, 1);
  assert.match(x.content(), /> quote\n\nnote\n\nBody/);
  assert.match(x.content(), /> Choose\n\nA/);
  assert.doesNotMatch(x.content(), /response-annotations/);
  assert.ok(!x.calls.some(c => c.method === 'thread/items/list'));
});

test('follow forks and citations once, avoid cycles and never load an archived target', async t => {
  const x=fixture(t);
  x.threads.push({...x.thread,id:other,name:'Origin',forkedFromId:id},{...x.thread,id:archived});
  x.thread.forkedFromId=other;
  x.entries[0].item=user('[there](codex://threads/'+other+'?turnId='+first+') codex://threads/'+archived);
  const result=await x.run(x.call,id);
  assert.equal(result.updated,2);
  assert.equal(result.skipped,1);
  assert.equal(x.calls.filter(c=>c.method==='thread/list').length,3);
  assert.ok(!x.calls.some(c=>c.archived||c.threadId===archived));
  assert.ok(x.content().includes('[there]('+other+'.md#turn-'+first+')'));
  assert.ok(x.content().includes('Continued from [Origin]('+other+'.md)'));
  assert.doesNotMatch(x.content(),/codex:\/\//);
  x.calls.length=0;
  const repeat=await x.run(x.call,other);
  assert.equal(repeat.updated,0);
  assert.equal(repeat.rendered,0);
  assert.equal(x.calls.length,3);
  assert.ok(x.calls.every(c=>c.method==='thread/list'));
  x.threads[1].name='Changed title';
  await x.run(x.call,other);
  assert.match(x.content(),/Changed title/);
});

test('a structured quotation alone brings in its thread and points to a real turn anchor', async t => {
  const x = fixture(t);
  x.threads.push({...x.thread, id:other, name:'Source'});
  const notes = [{text:'Selected text',source:{threadId:other,turnId:first}}];
  x.entries[0].item = user('# Response annotations:\n<response-annotations>' +
    JSON.stringify(notes) + '</response-annotations>\n## My request:\nContinue');
  assert.equal((await x.run(x.call,id)).updated,2);
  assert.ok(x.content().includes('[Quoted message](' + other + '.md#turn-' + first + ')'));
  assert.ok(readFileSync(join(x.out,other+'.md'),'utf8').includes('id="turn-'+first+'"'));
});

test('successful tools link to separate Markdown, failed and ambiguous outcomes stay in SQLite', async t => {
  const x=fixture(t);
  const cmd={ type:'commandExecution',id:'../../untrusted',command:'echo hello',status:'completed',exitCode:0,aggregatedOutput:'good' };
  const mcp={ type:'mcpToolCall',status:'completed',server:'fixture',tool:'run',arguments:{x:1},result:{ok:true} };
  for(const item of [cmd,{...cmd,exitCode:1},mcp,{...mcp,result:{isError:true}}]) x.entries.push({turnId:'second',item});
  await x.run();
  const links=[...x.content().matchAll(/\]\((tools\/[^)]+\.md)\)/g)];
  assert.equal(links.length,2);
  assert.doesNotMatch(x.content(),/echo hello/);
  assert.match(readFileSync(join(x.out,links[0][1]),'utf8'),/echo hello[\s\S]*good/);
  assert.match(readFileSync(join(x.out,links[1][1]),'utf8'),/"x": 1/);
  unlinkSync(join(x.out,links[0][1]));
  await x.run(null);
  assert.equal(x.data()[1].items.length,7);
  assert.equal(readdirSync(join(x.out,'tools',id)).length,2);
});
