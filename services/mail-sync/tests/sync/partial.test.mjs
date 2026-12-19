import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {fixture,account,owner} from '../core/helpers.mjs';
import {openStore} from '../../src/core/store.mjs';
import {createSyncEngine} from '../../src/sync/engine.mjs';

for (const oversized of [false,true]) test(oversized?'oversized B':'control with normal B',async t=>{
  const f=await fixture(t);
  let store=f.store, ids=[], calls=[];
  const a=account(store);
  const registry={open:async()=>({
    folders:async()=>[{id:'INBOX',kind:'inbox'}],
    snapshot:async()=>({uidValidity:'1',cursor:ids.join('')||'start',
      messages:ids.map(key=>({id:String(key.charCodeAt(0)),key,receivedAt:a.createdAt+key.charCodeAt(0),unread:true}))}),
    fetch:async(folder,{key})=>{
      calls.push(key);
      if(key==='C')return Readable.from([Buffer.from('Subject: C\r\nContent-Type: multipart/mixed; boundary=a\r\n\r\n--a\r\nContent-Disposition: attachment; filename=c.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nAAEC/w==\r\n--a--\r\n')]);
      const body=oversized && key==='B'?'x'.repeat(78).concat('\r\n').repeat(28000):'ok';
      return Readable.from([Buffer.from('From: sender@example.test\r\nSubject: '+key+'\r\nContent-Type: text/plain\r\n\r\n'+body)]);
    },
    close:async()=>{}
  })};
  let offline=false;
  const open=registry.open;
  registry.open=async()=>{if(offline)throw Error('network');return open()};
  async function inspect(step){
    f.tick(1000);
    calls=[];
    const result=await createSyncEngine({store,registry}).syncAccount({ownerId:owner,accountId:a.id});
    const visible=store.messages.list(owner).items.map(m=>m.subject).sort();
    if(oversized && ['first','retry','reopen'].includes(step)){
      assert.deepEqual(visible,['A','C']);
      assert.equal(result.health.pendingMessageCount,1);
      assert.equal(result.health.lastSuccessAt,a.createdAt+1000);
      assert.equal(result.health.phase,'partial');
      assert.equal(calls.join(''),step==='first'?'ABC':'');
    }else if(offline){
      assert.equal(result.health.failureCount,1);
      assert.equal(result.health.pendingMessageCount,Number(oversized));
    }else{
      assert.equal(result.health.lastSuccessAt,f.options.clock());
      assert.equal(result.health.pendingMessageCount,0);
    }
    if(ids.includes('C')){
      const mail=store.messages.list(owner).items.find(m=>m.subject==='C');
      const files=store.attachments.list(owner,mail.ref);
      assert.equal(files.length,1);
      assert.equal(files[0].size,4);
    }
    return visible;
  }
  await inspect('baseline');
  ids=['A','B','C'];
  const first=await inspect('first');
  if(!oversized) assert.deepEqual(first,['A','B','C']);
  await inspect('retry');
  store.close();
  store=openStore(f.options);
  try{
    const reopened=await inspect('reopen');
    if(!oversized) assert.deepEqual(reopened,['A','B','C']);
    offline=true;
    await inspect('offline');
    offline=false;
    ids=['A','C'];
    assert.deepEqual(await inspect('without B'),['A','C']);
  }finally{store.close()}
});

test('retry due time survives restart, remains tenant scoped and resets on success',async t=>{
  const f=await fixture(t);
  const a=account(f.store);
  account(f.store,'other',a.id);
  f.store.accounts.beginSync(owner,a.id);
  const failed=f.store.accounts.finishSync(owner,a.id,'error','PROVIDER_TIMEOUT');
  assert.equal(f.store.accounts.list('other')[0].health,undefined);
  assert.ok(failed.health.nextRetryAt>=f.options.clock()+30000);
  f.store.close();
  const store=openStore(f.options);
  try{
    assert.deepEqual(store.accounts.scheduled(),[]);
    f.tick(failed.health.nextRetryAt-f.options.clock());
    assert.equal(store.accounts.scheduled().length,1);
    store.accounts.beginSync(owner,a.id);
    const success=store.accounts.finishSync(owner,a.id,'active');
    assert.equal(success.health.nextRetryAt,null);
    assert.equal(success.health.failureCount,0);
    store.accounts.remove(owner,a.id);
    assert.equal(account(store).health,undefined);
  }finally{store.close()}
});

test('manual retry rechecks skipped content, survives moves and never commits a failed inventory',async t=>{
  const {store,tick}=await fixture(t);
  const a=account(store);
  const options={ownerId:owner,accountId:a.id};
  let folder='INBOX',large=true,calls=0,valid=true;
  const engine=createSyncEngine({store,registry:{open:async()=>({
    folders:async()=>[{id:'INBOX',kind:'inbox'},{id:'Archive',kind:'archive'}],
    snapshot:async id=>({uidValidity:'1',cursor:folder,messages:id===folder?[{
      id:folder==='INBOX'?'1':'37',fingerprint:'same',receivedAt:a.createdAt+1,unread:true
    }]:[]}),
    fetch:async()=>{
      calls++;
      return Readable.from([Buffer.from('Subject: Original\r\n\r\n'+(large?'a'.repeat(78).concat('\r\n').repeat(28000):'recovered'))]);
    },
    validateSnapshot:async()=>valid,
    close:async()=>{}
  })}});
  assert.equal((await engine.syncAccount(options)).health.pendingMessageCount,1);
  folder='Archive';
  tick(30000);
  assert.equal((await engine.syncAccount({...options,scheduled:true})).health.pendingMessageCount,1);
  assert.equal(calls,1);
  valid=false;
  folder='INBOX';
  const failed=await engine.syncAccount({...options,retryOversized:true});
  assert.equal(calls,2);
  assert.equal(failed.health.pendingMessageCount,1);
  assert.equal(store.checkpoints.get(owner,a.id,'Archive').cursor,'Archive');
  assert.equal(failed.health.lastSuccessAt,null);
  large=false;
  valid=true;
  const success=await engine.syncAccount({...options,retryOversized:true});
  assert.equal(success.health.pendingMessageCount,0);
  assert.equal(success.status,'active');
  assert.equal(calls,3);
  assert.equal(store.messages.list(owner).items.length,1);
});
