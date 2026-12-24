import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parse } from 'yaml';
import { backup } from '../modules/backup.js';
import { recentIds } from '../modules/history.js';
import { openHistory, readTurns } from '../modules/store.js';

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const archived = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const first = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const text = (value, phase = 'final_answer') => ({ type: 'agentMessage', text: value, phase });
const user = value => ({ type: 'userMessage', content: [{ type: 'text', text: value }] });
const header = (id, status = 'completed') => ({ id, status, items: [], itemsView: 'notLoaded' });

test('recent selection filters before counting and stops without fetching an extra page', async () => {
  const ids = Array.from({length:101},(_,i)=>id.slice(0,-4)+String(i).padStart(4,'0'));
  const call = async (method,p) => {
    assert.equal(method,'thread/list');
    assert.equal(p.limit,100);
    if (!p.cursor) return {data:ids.slice(0,100).map(id=>({id})),nextCursor:'more'};
    assert.equal(p.cursor,'more');
    return {data:[{id:other,ephemeral:true},{id:archived,archived:true},{id:ids[0]},{id:ids[100]}],nextCursor:'unused'};
  };
  assert.deepEqual(await recentIds(call,101),ids);
  assert.deepEqual(await recentIds(async()=>({data:[],nextCursor:null}),Infinity),[]);
});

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
    run: (rpc = call, select, follow) => backup(root, { id: select, follow, offline: !rpc, server: work => work(rpc) }),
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
  const sync = await x.run(x.call, id, 'always');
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

test('a targeted export defers unrelated template upgrades until that chat is selected', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other });
  await x.run();
  const old = x.content().replace(/template_md5:.*/, 'renderer: 3');
  writeFileSync(x.md, old);
  assert.equal((await x.run(x.call, other, 'never')).rendered, 0);
  assert.equal((await x.run(null, other)).rendered, 1);
  assert.equal(x.content(), old);
  assert.equal((await x.run(x.call, id)).rendered, 1);
  assert.match(x.content(), /template_md5:/);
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

test('a known completed turn stops header paging and preserves older turns in order', async t => {
  const x = fixture(t);
  await x.run();
  x.turns.push(header('third'));
  x.entries.push({turnId:'third', item:text('Newest')});
  x.thread.updatedAt++;
  x.calls.length=0;
  const run=await x.run(async (method,p) => {
    if (method !== 'thread/turns/list') return x.call(method,p);
    x.calls.push({method,...p});
    return {data:x.turns.slice(1).reverse(), nextCursor:'older'};
  });
  assert.equal(run.gaps,0);
  assert.equal(x.calls.filter(c=>c.method==='thread/turns/list').length,1);
  assert.deepEqual(x.data().map(h=>h.id),[first,'second','third']);
  assert.deepEqual([...new Set(x.calls.filter(c=>c.method==='thread/items/list').map(c=>c.turnId))],['third','second']);
});

test('an unfinished older turn prevents an early stop at a newer completed turn', async t => {
  const x=fixture(t);
  x.turns[0].status='inProgress';
  await x.run();
  x.turns[0].status='completed';
  x.calls.length=0;
  await x.run();
  assert.equal(x.data()[0].status,'completed');
  assert.ok(x.calls.some(c=>c.method==='thread/turns/list' && c.cursor));
});

test('pagination stops on the first overlapping page even when new turns span pages', async t => {
  const x = fixture(t);
  await x.run();
  for (const key of ['third','fourth','fifth']) {
    x.turns.push(header(key));
    x.entries.push({turnId:key,item:text(key)});
  }
  x.thread.updatedAt++;
  x.calls.length=0;
  assert.equal((await x.run()).gaps,0);
  assert.deepEqual(x.calls.filter(c=>c.method==='thread/turns/list').map(c=>c.cursor),[undefined,'1','2','3']);
  assert.deepEqual(x.data().map(h=>h.id),[first,'second','third','fourth','fifth']);
});

test('a removed tail stays in the backup when a replacement turn arrives', async t => {
  const x=fixture(t);
  await x.run();
  x.turns.pop();
  x.turns.push(header('replacement'));
  x.entries.push({turnId:'replacement',item:text('Replacement')});
  x.thread.updatedAt++;
  await x.run();
  assert.deepEqual(x.data().map(h=>[h.id,h.number]),[[first,1],['second',2],['replacement',3]]);
  assert.match(x.content(),/Replacement[\s\S]*Done[\s\S]*World/);
  assert.equal(x.gaps()[0].scope,'range');
});

test('a cited turn appearing refreshes a link, unrelated new turns do not', async t => {
  const x=fixture(t);
  const cited='eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  x.threads.push({...x.thread,id:other});
  x.entries[0].item=user('[there](codex://threads/'+other+'?turnId='+cited+')');
  await x.run();
  assert.ok(x.content().includes('[there]('+other+'.md)'));
  const append=async key=>{
    x.threads[1].updatedAt++;
    x.turns.push(header(key));
    x.entries.push({turnId:key,item:text('New reply')});
    return x.run();
  };
  assert.equal((await append('uncited')).rendered,1);
  assert.equal((await append(cited)).rendered,2);
  assert.ok(x.content().includes('[there]('+other+'.md#turn-'+cited+')'));
  assert.equal((await append('later')).rendered,1);
});

test('batched lookups isolate unavailable IDs and process the remaining pages', async t => {
  const x=fixture(t);
  const ids=Array.from({length:102},(_,i)=>i.toString(16).padStart(8,'0')+'-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  x.entries[0].item=user(ids.map(k=>'codex://threads/'+k).join(' '));
  x.threads.push({...x.thread,id:ids[0]}, {...x.thread,id:ids[1]}, {...x.thread,id:ids[101]});
  const batches=[];
  const stats=await x.run(async(m,p)=>{
    if(m==='thread/list') {
      batches.push(p.includedThreadIds.length);
      if(p.includedThreadIds.includes(ids[100])) throw Error('Unavailable');
    }
    return x.call(m,p);
  },id);
  assert.deepEqual(batches,[1,100,100,2,1,1]);
  assert.equal(stats.listed,4);
  assert.equal(stats.gaps,1);
  assert.equal(x.gaps()[0].thread,ids[100]);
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

test('chronological copy streams only the selected chat and preserves the regular cache', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other, name: 'Parent' });
  x.thread.forkedFromId = other;
  x.entries[1].item = user('[origin](codex://threads/' + other + '?turnId=' + first + ')');
  x.entries[4].item = { type: 'commandExecution', status: 'completed', exitCode: 0, command: 'echo hello' };
  await x.run();
  const before = x.content();
  const cache = () => x.inspect(db => db.prepare('SELECT * FROM render_cache ORDER BY thread').all());
  const saved = cache();
  x.turns.push(header('third'));
  x.entries.push({ turnId: 'third', item: user('After fork') });
  x.thread.updatedAt++;
  x.calls.length = 0;
  const stats = await backup(join(x.dir, 'exports'), { id, chronological: true, server: work => work(x.call) });
  assert.equal(stats.rendered, 1);
  assert.equal(stats.listed, 1);
  assert.deepEqual(x.calls.filter(c=>c.method==='thread/list').map(c=>c.includedThreadIds), [[id]]);
  const dir = join(x.dir, 'exports/history/chronological');
  const md = readFileSync(join(dir, id + '.md'), 'utf8');
  assert.match(md, /Oldest turns first[\s\S]*Hello[\s\S]*World[\s\S]*turn-second[\s\S]*Done[\s\S]*Continued from[\s\S]*turn-third[\s\S]*After fork/);
  assert.ok(md.includes('[origin](../md/' + other + '.md#turn-' + first + ')'));
  assert.ok(md.includes('[Parent](../md/' + other + '.md)'));
  assert.match(readFileSync(join(dir, md.match(/\]\((tools\/[^)]+)\)/)[1]), 'utf8'), /echo hello/);
  assert.deepEqual(readdirSync(dir).sort(), [id + '.md', 'tools']);
  assert.equal(x.content(), before);
  assert.deepEqual(cache(), saved);
  await x.run(x.call, id, 'never');
  assert.match(x.content(), /Newest turns first[\s\S]*After fork[\s\S]*Continued from[\s\S]*Done/);
});

test('local dates change once at midnight in either direction and quote numbers restart per message', async t => {
  const x = fixture(t);
  const stamp = (day, hour, minute) => new Date(2026, 11, day, hour, minute, 37).getTime() / 1000;
  x.turns[0].startedAt = stamp(22, 23, 58);
  x.turns[1].startedAt = stamp(22, 23, 59);
  x.turns.push({ ...header('third'), startedAt: stamp(23, 0, 1) });
  const note = user('# Response annotations:\n<response-annotations>[{"text":"A","annotation":"B"}]</response-annotations>');
  x.entries[1].item = note;
  x.entries.push({ turnId: 'third', item: note });
  await x.run();
  await backup(join(x.dir,'exports'), { id, chronological: true, offline: true });
  const copy = readFileSync(join(x.dir,'exports/history/chronological',id+'.md'),'utf8');
  for (const md of [x.content(), copy]) {
    assert.equal(md.match(/\*\*22\.12\.2026\*\*/g)?.length, 1);
    assert.equal(md.match(/\*\*23\.12\.2026\*\*/g)?.length, 1);
    assert.equal(md.match(/Zaznaczony fragment 1:/g)?.length, 2);
    assert.ok(md.includes('**User · 23:58:** Hello'));
    assert.doesNotMatch(md, /^## |23:58:37/m);
  }
  assert.match(copy, /23:58[\s\S]*23:59[\s\S]*23\.12\.2026[\s\S]*00:01/);
  assert.match(x.content(), /00:01[\s\S]*22\.12\.2026[\s\S]*23:59[\s\S]*23:58/);
});

test('local quotes link to saved turns and keep comments when the source is missing', async t => {
  const x = fixture(t);
  const notes = [
    { text: 'World', annotation: 'One', source: { turnId: first } },
    { text: 'World', annotation: 'Two', source: { threadId: id, turnId: first } },
    { text: 'Missing', annotation: 'Three', source: { turnId: other } },
  ];
  x.entries[1].item = user('# Response annotations:\n<response-annotations>' +
    JSON.stringify(notes) + '</response-annotations>\n## My request:\nContinue');
  await x.run(x.call, id);
  const md = x.content();
  const link = n => '**[Zaznaczony fragment ' + n + ':](#turn-' + first + ')**\n\n';
  assert.ok(md.includes('id="turn-' + first + '"'));
  assert.ok(md.includes(link(1) + '> World\n\n**Odpowiedź na zaznaczony fragment 1:**\n\nOne'));
  assert.ok(md.includes(link(2) + '> World\n\n**Odpowiedź na zaznaczony fragment 2:**\n\nTwo'));
  assert.ok(md.includes('**Zaznaczony fragment 3:**\n\n> Missing\n\n**Odpowiedź na zaznaczony fragment 3:**\n\nThree\n\nContinue'));
});

test('legacy store, scope, annotations and questionnaire rendering', async t => {
  const x = fixture(t);
  x.thread.historyMode = 'legacy';
  x.threads.push({ ...x.thread, id: other });
  x.entries[0].item = user('# Response annotations:\n<response-annotations>[{"text":"quote","annotation":"note"}]</response-annotations>\n## My request:\nBody');
  x.entries[1].item = user('<send_user_message_question_reply>[{"question":"Choose","answer":"A"}]</send_user_message_question_reply>');
  assert.equal((await x.run(x.call,id)).updated, 1);
  assert.ok(x.content().includes('> quote\n\n**Odpowiedź na zaznaczony fragment 1:**\n\nnote\n\nBody'));
  assert.match(x.content(), /> Choose\n\nA/);
  assert.doesNotMatch(x.content(), /response-annotations/);
  assert.ok(!x.calls.some(c => c.method === 'thread/items/list'));
});

test('only always restores a saved parent and follows its deeper links', async t => {
  const x = fixture(t);
  const third = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
  x.thread.forkedFromId = other;
  const parent = { ...x.thread, id:other, name:'Parent', forkedFromId:third };
  x.threads.push(parent, { ...x.thread, id:third, name:'Ancestor', forkedFromId:null });
  await x.run(x.call, other, 'never');
  const file = join(x.out, other + '.md');
  unlinkSync(file);
  parent.name = 'Renamed';
  for (const mode of [undefined, 'missing', 'never']) {
    x.calls.length = 0;
    const stats = await x.run(x.call, id, mode);
    assert.equal(stats.listed, 1);
    assert.deepEqual(x.calls.filter(c=>c.method==='thread/list').map(c=>c.includedThreadIds), [[id]]);
    assert.throws(() => readFileSync(file), { code: 'ENOENT' });
    assert.match(x.toc(), /Parent \(unavailable\)/);
    assert.ok(x.content().includes('[Parent](' + other + '.md)'));
    assert.doesNotMatch(x.toc(), /Ancestor/);
  }
  const stats = await x.run(x.call, id, 'always');
  assert.equal(stats.listed, 3);
  assert.match(readFileSync(file, 'utf8'), /# Renamed/);
  assert.ok(x.content().includes('[Renamed](' + other + '.md)'));
  assert.match(x.toc(), /Ancestor/);
});

test('targeted runs defer incoming link updates but keep the global index current', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id: other, name: 'Child', forkedFromId: id });
  await x.run();
  const file = join(x.out, other + '.md');
  const before = readFileSync(file, 'utf8');
  x.thread.name = 'New title';
  x.thread.updatedAt++;
  for (const mode of ['never', 'missing', 'always']) {
    await x.run(x.call, id, mode);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.match(x.toc(), /New title/);
    assert.match(x.toc(), /Child/);
  }
  await x.run(x.call, other, 'never');
  assert.match(readFileSync(file, 'utf8'), /Forked from \[New title\]/);
});

test('never skips unsaved citations, missing follows them and a full backup ignores follow', async t => {
  const x = fixture(t);
  x.threads.push({ ...x.thread, id:other, name:'Linked' });
  x.entries[0].item = user('[link](codex://threads/' + other + ')');
  assert.equal((await x.run(x.call,id,'never')).listed, 1);
  assert.doesNotMatch(x.toc(), /Linked/);
  assert.equal((await x.run(x.call,id,'missing')).listed, 2);
  assert.ok(x.content().includes('[link](' + other + '.md)'));
  x.threads[1].name = 'Updated';
  assert.equal((await x.run(x.call,undefined,'never')).listed, 2);
  assert.match(x.toc(), /Updated/);
});

test('follow forks and citations once, avoid cycles and never load an archived target', async t => {
  const x=fixture(t);
  x.threads.push({...x.thread,id:other,name:'Origin',forkedFromId:id},{...x.thread,id:archived});
  x.thread.forkedFromId=other;
  x.entries[0].item=user('[there](codex://threads/'+other+'?turnId='+first+') codex://threads/'+archived);
  const result=await x.run(x.call,id);
  assert.equal(result.updated,2);
  assert.equal(result.skipped,1);
  assert.deepEqual(x.calls.filter(c=>c.method==='thread/list').map(c=>c.includedThreadIds),[[id],[other,archived]]);
  assert.ok(!x.calls.some(c=>c.archived||c.threadId===archived));
  assert.ok(x.content().includes('[there]('+other+'.md#turn-'+first+')'));
  assert.ok(x.content().includes('Continued from [Origin]('+other+'.md)'));
  assert.doesNotMatch(x.content(),/codex:\/\//);
  x.calls.length=0;
  const repeat=await x.run(x.call,other,'always');
  assert.equal(repeat.updated,0);
  assert.equal(repeat.rendered,0);
  assert.equal(x.calls.length,2);
  assert.ok(x.calls.every(c=>c.method==='thread/list'));
  x.threads[1].name='Changed title';
  await x.run(x.call,other);
  assert.match(x.toc(),/Changed title/);
  assert.doesNotMatch(x.content(),/Changed title/);
  await x.run(x.call,other,'always');
  assert.match(x.content(),/Changed title/);
});

test('a structured quotation alone brings in its thread and points to a real turn anchor', async t => {
  const x = fixture(t);
  x.threads.push({...x.thread, id:other, name:'Source'});
  const notes = [{text:'Selected text',source:{threadId:other,turnId:first}}];
  x.entries[0].item = user('# Response annotations:\n<response-annotations>' +
    JSON.stringify(notes) + '</response-annotations>\n## My request:\nContinue');
  assert.equal((await x.run(x.call,id)).updated,2);
  assert.ok(x.content().includes('[Zaznaczony fragment 1:](' + other + '.md#turn-' + first + ')'));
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
  const manifest=()=>x.inspect(db=>JSON.parse(db.prepare('SELECT tools FROM render_cache WHERE thread=?').get(id).tools));
  const before=manifest();
  assert.equal(Object.keys(before).length,2);
  cmd.aggregatedOutput='changed output';
  x.thread.updatedAt++;
  assert.equal((await x.run()).rendered,1);
  const after=manifest();
  assert.equal(Object.keys(before).filter(k=>before[k]!==after[k]).length,1);
  assert.match(readFileSync(join(x.out,links[0][1]),'utf8'),/changed output/);
  unlinkSync(join(x.out,links[1][1]));
  x.thread.name='New title';
  await x.run();
  assert.match(readFileSync(join(x.out,links[1][1]),'utf8'),/"x": 1/);
  assert.deepEqual(manifest(),after);
  unlinkSync(join(x.out,links[0][1]));
  await x.run(null);
  assert.equal(x.data()[1].items.length,7);
  assert.equal(readdirSync(join(x.out,'tools',id)).length,2);
});
