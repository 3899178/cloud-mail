import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, account, ingest, owner, masterKey} from './helpers.mjs';
import {openStore} from '../../src/core/store.mjs';
import {createSyncApp} from '../../src/app.mjs';
import {signGatewayAssertion} from '../../../../shared/unified-mail/index.mjs';

function client(store, clock, registry) {
  const app = createSyncApp({store, clock, registry, gatewayKey:masterKey});
  async function request(who=owner, data, path='/v1/owner/state') {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const signature = await signGatewayAssertion({key:masterKey, ownerId:who, method, path, body:body||'', now:clock()});
    return app.request(path,{method,body,headers:{'x-gateway-assertion':signature}});
  }
  return {request,service:app.services};
}

test('owner suspension survives restart and preserves individual pauses, tenant boundaries and messages',async t=>{
  const f=await fixture(t);
  const s=f.store;
  for(const who of [owner,'other']){
    account(s,who); ingest(s,who);
    s.accounts.setStatus(who,'acc-1','active');
  }
  account(s,owner,'manual');
  s.accounts.setStatus(owner,'manual','paused');
  const first=client(s,f.options.clock);
  const device=s.devices.issue(owner,{label:'test'});
  const otherDevice=s.devices.issue('other',{label:'test'});
  const state=s.oauthStates.create(owner,'acc-1',{provider:'gmail'});
  assert.equal(s.oauthStates.resolve(state).ownerId,owner);
  const suspend={revision:2,suspended:true};
  assert.equal((await first.request(owner,{...suspend,ownerId:'other'})).status,400);
  assert.equal((await first.request(owner,suspend)).status,200);
  assert.throws(()=>s.devices.authenticate(device.token),{code:'UNAUTHORIZED'});
  assert.equal(s.devices.authenticate(otherDevice.token).ownerId,'other');
  assert.throws(()=>s.oauthStates.resolve(state),{code:'UNAUTHORIZED'});
  assert.equal((await first.request(owner,undefined,'/v1/accounts')).status,401);
  assert.equal((await first.request('other',undefined,'/v1/accounts')).status,200);
  assert.deepEqual(s.accounts.scheduled().map(a=>a.ownerId),['other']);
  await first.service.close();
  s.close();
  const reopened=openStore(f.options);
  const second=client(reopened,f.options.clock);
  try {
    assert.deepEqual(reopened.accounts.scheduled().map(a=>a.ownerId),['other']);
    assert.equal((await second.request(owner,suspend)).status,200);
    assert.equal((await second.request(owner,{revision:2,suspended:false})).status,409);
    assert.equal((await second.request(owner,{revision:1,suspended:false})).status,409);
    assert.equal((await second.request(owner,{revision:3,suspended:false})).status,200);
    assert.equal((await second.request(owner,suspend)).status,409);
    assert.equal(reopened.accounts.get(owner,'manual').status,'paused');
    assert.throws(()=>reopened.devices.authenticate(device.token),{code:'UNAUTHORIZED'});
    assert.equal(reopened.messages.list(owner).items.length,1);
    assert.equal(reopened.accounts.scheduled().length,2);
    assert.equal((await second.request(owner,undefined,'/v1/accounts')).status,200);
  }finally{await second.service.close();reopened.close()}
});

test('suspension interrupts in-flight work, closes idle sessions and rejects queued work',async t=>{
  const f=await fixture(t);
  account(f.store); f.store.accounts.setStatus(owner,'acc-1','active');
  const entered=Promise.withResolvers();
  const events=[];
  const registry={
    async open({signal}){
      entered.resolve();
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>{events.push('abort');reject(signal.reason)},{once:true}));
    },
    async invalidate(who,id){events.push([who,id])},
  };
  const {request,service}=client(f.store,f.options.clock,registry);
  t.after(()=>service.close());
  const pair={ownerId:owner,accountId:'acc-1',scheduled:true};
  const work=service.engine.syncAccount(pair);
  await entered.promise;
  assert.equal((await request(owner,{revision:1,suspended:true})).status,200);
  await work;
  assert.deepEqual(events,['abort',[owner,'acc-1']]);
  await assert.rejects(service.engine.syncAccount(pair),{code:'UNAUTHORIZED'});
  assert.equal(f.store.accounts.scheduled().length,0);
  assert.equal((await request(owner,{revision:2,suspended:false})).status,200);
  assert.equal(f.store.accounts.scheduled().length,1);
});
