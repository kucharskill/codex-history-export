import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

test('ten independent CLI processes wait and finish after an owner is killed', {timeout: 30000}, async t => {
  mkdirSync('.tmp', {recursive:true});
  const dir=mkdtempSync(resolve('.tmp','concurrency-'));
  const root=process.platform==='win32' ? join(dir,'codex-history','Data')
    : process.platform==='darwin' ? join(dir,'Library','Application Support','codex-history')
    : join(dir,'codex-history');
  const processes=[];
  function start(args) {
    const child=spawn(process.execPath,args,{
      windowsHide:true,stdio:['ignore','pipe','pipe'],
      env:{...process.env,HOME:dir,USERPROFILE:dir,XDG_DATA_HOME:dir,LOCALAPPDATA:dir},
    });
    processes.push(child);
    return child;
  }
  t.after(async()=>{
    for(const c of processes) if(c.exitCode===null && !c.signalCode) c.kill('SIGKILL');
    await Promise.all(processes.map(c=>c.exitCode===null && !c.signalCode ? once(c,'exit') : undefined));
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  });
  const owner=start(['--input-type=module','-e',`
    import {locked} from './modules/store.js';
    await locked(process.argv[1],async()=>{
      console.log('locked');
      await new Promise(resolve=>setTimeout(resolve,20000));
    });`,root]);
  await once(owner.stdout,'data');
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
    assert.equal(JSON.parse(output).root,join(root,'exports'));
  }
  const db=new DatabaseSync(join(root,'history.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok'); }
  finally { db.close(); }
});
