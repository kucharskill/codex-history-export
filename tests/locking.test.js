import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { locked, openHistory } from '../modules/store.js';

function fixture(t) {
  mkdirSync('.tmp', {recursive:true});
  const dir=mkdtempSync(resolve('.tmp','concurrency-'));
  const root=process.platform==='win32' ? join(dir,'codex-history','Data')
    : process.platform==='darwin' ? join(dir,'Library','Application Support','codex-history')
    : join(dir,'codex-history');
  const processes=[];
  function start(args, input) {
    const child=spawn(process.execPath,args,{
      windowsHide:true,stdio:[input === undefined ? 'ignore' : 'pipe','pipe','pipe'],
      env:{...process.env,HOME:dir,USERPROFILE:dir,XDG_DATA_HOME:dir,LOCALAPPDATA:dir},
    });
    processes.push(child);
    if (input !== undefined) child.stdin.end(input);
    return child;
  }
  t.after(async()=>{
    for(const c of processes) if(c.exitCode===null && !c.signalCode) c.kill('SIGKILL');
    await Promise.all(processes.map(c=>c.exitCode===null && !c.signalCode ? once(c,'exit') : undefined));
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  async function hold(id) {
    const owner=start(['--input-type=module','-e',`
    import {locked} from './modules/store.js';
    await locked(process.argv[1],async()=>{
      console.log('locked');
      await new Promise(resolve=>setTimeout(resolve,20000));
    },process.argv[2]);`,root,...(id ? [id] : [])]);
    await once(owner.stdout,'data');
    return owner;
  }
  async function run(...args) {
    return capture(start(['cli.js', ...args]));
  }
  async function hook(input, ...args) {
    return synthetic(input, '--hook', '--follow', 'never', ...args);
  }
  async function synthetic(input, ...args) {
    // Replace only the server transport, leaving CLI parsing, locks, traversal
    // and disk writes intact. Never start a real Codex session in these tests.
    const preload = `
      import { registerHooks } from 'node:module';
      registerHooks({load(url, context, next) {
        if (!url.endsWith('/modules/server.js')) return next(url,context);
        return {format:'module', shortCircuit:true, source:\`
          export async function withServer(work) {
            let thread={id:'${id}',name:'Synthetic',forkedFromId:'${other}',updatedAt:1};
            return await work(async (method,p)=>{
              if (method==='thread/list') {
                if (process.argv.includes('--last')) {
                  const latest={id:'${other}',name:'Latest',updatedAt:2};
                  if (!p.includedThreadIds) {
                    if (p.sortKey!=='updated_at'||p.sortDirection!=='desc'||p.archived!==false) throw Error('Order');
                    if (p.cursor) return {data:[latest,thread],nextCursor:null};
                    return {data:[latest],nextCursor:'second'};
                  }
                  if (p.includedThreadIds[0]===latest.id) thread=latest;
                  else if (!process.stdout.bytesWritten) throw Error('First result was not written before the next export');
                }
                if (p.includedThreadIds?.length!==1 || p.includedThreadIds[0]!==thread.id)
                  throw Error('Unexpected request');
                return {data:[thread],nextCursor:null};
              }
              if (method==='thread/read') return {thread};
              if (method==='thread/turns/list') return {data:[],nextCursor:null};
              throw Error('Unexpected method');
            });
          }
        \`};
      }});
    `;
    return capture(start(['--disable-warning=ExperimentalWarning','--import','data:text/javascript,'+encodeURIComponent(preload),
      'cli.js',...args], input));
  }
  async function capture(child) {
    let output='', error='';
    child.stdout.setEncoding('utf8').on('data',s=>output+=s);
    child.stderr.setEncoding('utf8').on('data',s=>error+=s);
    const [code]=await once(child,'close');
    return {code, output, error};
  }
  return {root, start, hold, run, hook, synthetic};
}

test('--last selects recent chats and runs the normal incremental CLI once per ID', async t => {
  const {root,synthetic}=fixture(t);
  const run=async value=>{
    const result=await synthetic('', '--last', value, '--follow', 'never');
    assert.equal(result.code,0,result.error);
    return result.output.trimEnd().split('\n').map(line=>JSON.parse(line));
  };
  const one=await run('1');
  assert.equal(one.length,1);
  assert.ok(!('id' in one[0]));
  assert.equal(one[0].markdown,join(root,'exports','history','md',other+'.md'));
  assert.ok(!existsSync(join(root,'exports','history','md',id+'.md')));
  const all=await run('all');
  assert.deepEqual(all.map(r=>r.markdown),[one[0].markdown,join(root,'exports','history','md',id+'.md')]);
  assert.deepEqual(all.map(r=>r.rendered),[0,1]);
  assert.deepEqual((await run('100')).map(r=>r.updated),[0,0]);
});

test('--last rejects invalid and conflicting inputs before opening a backup', async t => {
  const {root,synthetic}=fixture(t);
  for (const args of [[],['0'],['-1'],['1.5'],['9007199254740992'],['1',id],['all','--hook'],
    ['1','--render'],['1','--follow','bad'],['1','--last','all']]) {
    const result=await synthetic('', '--last', ...args);
    assert.equal(result.code,1);
    assert.equal(result.output,'');
  }
  assert.ok(!existsSync(join(root,'history.sqlite')));
});

test('ten independent CLI processes wait and finish after an owner is killed', {timeout: 30000}, async t => {
  const {root, start, hold}=fixture(t);
  const owner=await hold();
  const clients=Array.from({length:10},()=>start(['cli.js','--render']));
  const results=clients.map(async c=>{
    let output='';
    c.stdout.setEncoding('utf8').on('data',s=>output+=s);
    const [code]=await once(c,'close');
    return {code, output};
  });
  await sleep(1200);
  assert.ok(readdirSync(root).every(file=>file.startsWith('process.lock.sqlite')));
  assert.ok(clients.every(c=>c.exitCode===null));
  owner.kill('SIGKILL');
  for(const {code,output} of await Promise.all(results)){
    assert.equal(code,0);
    const result=JSON.parse(output);
    assert.equal(result.root,join(root,'exports'));
    assert.equal(result.markdown,join(root,'exports','toc.md'));
    assert.ok(Number.isInteger(result.duration_ms) && result.duration_ms >= 0);
  }
  const db=new DatabaseSync(join(root,'history.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok'); }
  finally { db.close(); }
});

const id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const stop=JSON.stringify({hook_event_name:'Stop',session_id:id.toUpperCase(),last_assistant_message:'PRIVATE_TEXT'});

test('Stop reads the UUID from stdin, follows no links and emits no model context', async t=>{
  const {root,hook}=fixture(t);
  const result=await hook('\uFEFF'+stop+'\n');
  assert.deepEqual(result,{code:0,output:'',error:''});
  assert.ok(existsSync(join(root,'exports','history','md',id+'.md')));
  const db=new DatabaseSync(join(root,'history.sqlite'),{readOnly:true});
  try {
    assert.deepEqual(db.prepare('SELECT id FROM threads').all().map(row=>row.id),[id]);
    assert.equal(db.prepare('SELECT count(*) n FROM gaps').get().n,0);
  } finally {db.close();}
});

test('invalid Stop requests fail privately before creating a backup', async t=>{
  const {root,hook}=fixture(t);
  for (const input of ['', 'PRIVATE_TEXT', 'null', '{}', '[]',
    JSON.stringify({session_id:id}),stop.replace('Stop','SubagentStop'),
    stop.replace(id.toUpperCase(),'PRIVATE_TEXT'),stop.replace(id.toUpperCase(),'codex://threads/'+id),
    JSON.stringify({hook_event_name:'Stop',session_id:[id]}),JSON.stringify({hook_event_name:'Stop'})]) {
    const result=await hook(input);
    assert.equal(result.code,1);
    assert.equal(result.output,'');
    assert.doesNotMatch(result.error,/PRIVATE_TEXT|aaaaaaaa/i);
  }
  for(const args of [[other],['--thread',id],['--unknown=PRIVATE_TEXT']]) {
    const result=await hook(stop,...args);
    assert.equal(result.code,1);
    assert.equal(result.output,'');
    assert.doesNotMatch(result.error,/PRIVATE_TEXT|aaaaaaaa|bbbbbbbb/i);
  }
  assert.ok(!existsSync(root));
});

test('one Stop waits behind an active export and further events exit silently', {timeout:15000}, async t=>{
  const {root,hook,hold}=fixture(t);
  const owner=await hold(id);
  const events=[hook(stop),hook(stop)];
  const silent={code:0,output:'',error:''};
  assert.deepEqual(await Promise.race(events),silent);
  assert.equal(owner.exitCode,null);
  assert.ok(!existsSync(join(root,'history.sqlite')));
  owner.kill('SIGKILL');
  assert.deepEqual(await Promise.all(events),[silent,silent]);
  assert.ok(existsSync(join(root,'exports','history','md',id+'.md')));
  const db=new DatabaseSync(join(root,'history.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('SELECT run FROM progress').get().run,1); }
  finally {db.close();}
});

test('a queued export reopens its waiting slot before doing any work', {timeout:15000}, async t=>{
  const {root,run,hold}=fixture(t);
  const owner=await hold(other);
  // locked() reserves the thread synchronously, then waits for the global lock.
  const second=locked(root,async()=>{
    const requests=[run(id,'--render'),run(id,'--render')];
    assert.equal((await Promise.race(requests)).code,2);
    assert.ok(!existsSync(join(root,'history.sqlite')));
    return requests;
  },id);
  try {
    assert.equal((await run(id,'--render')).code,2);
  } finally { owner.kill('SIGKILL'); }
  const results=await Promise.all(await second);
  assert.deepEqual(results.map(r=>r.code).sort(),[0,2]);
});

test('CLI documents follow modes and rejects invalid values before opening the backup', async t => {
  const {run}=fixture(t);
  for (const flag of ['--help','-h']) {
    const help=await run(flag);
    assert.equal(help.code,0);
    assert.match(help.output,/--follow <always\|missing\|never>/);
    assert.match(help.output,/--hook .*Stop.*session_id/);
    assert.match(help.output,/--chronological .*oldest first/);
    assert.match(help.output,/missing +Fetch .*\(default\)/);
  }
  for (const args of [['--follow'],['--follow','invalid']]) {
    const result=await run(id,...args);
    assert.equal(result.code,1);
    assert.equal(result.output,'');
    assert.match(result.error,/--follow/);
  }
  for (const mode of ['always','missing','never']) {
    assert.equal((await run(id,'--render','--follow',mode)).code,0);
  }
});

test('each thread can queue one request behind an active export, including its own', {timeout: 15000}, async t => {
  const {root, hold, run}=fixture(t);
  const owner=await hold(id);
  function duplicate(result) {
    assert.equal(result.code,2);
    assert.equal(result.output,'');
    assert.ok(result.error.trim().split(/\r?\n/).includes( 'This conversation is currently being processed. Please try again in 30 seconds.'));
    assert.equal(owner.exitCode,null);
  }
  const same=[run(id,'--render'),run('codex://threads/'+id.toUpperCase(),'--render')];
  duplicate(await Promise.race(same));
  const clients=[run(other,'--render'),run('--thread','codex://threads/'+other+'?turnId='+id,'--render')];
  duplicate(await Promise.race(clients));
  assert.ok(!readdirSync(root).includes('history.sqlite'));
  owner.kill('SIGKILL');
  for (const pair of [same,clients]) {
    const results=await Promise.all(pair);
    assert.deepEqual(results.map(r=>r.code).sort(),[0,2]);
    assert.equal(JSON.parse(results.find(r=>r.code===0).output).markdown,null);
  }
  for (const target of [id,other]) assert.equal((await run(target,'--render')).code,0);
});

test('UUID and Codex links select the same Markdown, ambiguous or invalid inputs fail', async t => {
  const {root,run}=fixture(t);
  for (const args of [['--chronological'],[id,'--chronological','--follow','always'],
    [id,other],[id,'--thread',id],['--thread',id,'--thread',other],
    ['codex://threads/invalid'],['https://threads/'+id],['codex://threads/'+id+'/invalid']]) {
    const result=await run(...args,'--render');
    assert.equal(result.code,1);
    assert.equal(result.output,'');
  }
  mkdirSync(root,{recursive:true});
  const db=openHistory(root);
  try {
    db.prepare('INSERT INTO threads(id,metadata) VALUES(?,?)').run(id,JSON.stringify({id,name:'Sample'}));
  } finally {db.close();}
  const copy = await run('--chronological','codex://threads/'+id,'--render');
  assert.equal(copy.code,0,copy.error);
  assert.equal(JSON.parse(copy.output).markdown,join(root,'exports','history','chronological',id+'.md'));
  assert.ok(!existsSync(join(root,'exports','history','md',id+'.md')));
  for (const args of [[id],['codex://threads/'+id.toUpperCase()],['--thread',id],
    ['codex://threads/'+id+'/turns/'+other]]) {
    const result=await run(...args,'--render');
    assert.equal(result.code,0,result.error);
    const stats=JSON.parse(result.output);
    assert.equal(stats.markdown,join(root,'exports','history','md',id+'.md'));
    assert.equal(stats.rendered,1);
    assert.equal(stats.failed,0);
  }
});
