import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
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

// A downgraded scheduler only sees accounts.status. Exercise its exact query
// on a separate SQLite connection, without using the new store's owner filter.
const legacySchedule = db => db.prepare("SELECT owner_id,id,status FROM accounts WHERE status IN ('active','connecting','error') ORDER BY owner_id,id").all();
async function legacyFixture(t) {
  let db;
  // Close the observer before the shared fixture removes the database on Windows.
  t.after(()=>db?.close());
  const f=await fixture(t);
  db=new DatabaseSync(f.options.dbPath);
  return {...f,db};
}

test('legacy scheduling stays stopped, then restores only the affected mailboxes and original errors',async t=>{
  const {store:s,options,db}=await legacyFixture(t);
  for (const who of [owner,'other']) {
    for (const [status,code] of [['active'],['connecting'],['pending'],['error','RATE_LIMITED'],
      ['paused'],['needs-auth','AUTH_REQUIRED'],['paused','STORAGE_FULL']]) {
      const id=code || status;
      account(s,who,id);
      s.accounts.setStatus(who,id,status,code);
    }
  }
  const original=s.accounts.list(owner);
  const unaffected=s.accounts.list('other');
  const suspend={revision:1,suspended:true};
  s.owners.apply(owner,suspend);
  assert.deepEqual(legacySchedule(db).map(a=>a.owner_id),['other','other','other']);
  assert.ok(s.accounts.list(owner).every(a=>a.status==='paused'));
  assert.throws(()=>s.accounts.setStatus(owner,'active','pending'));
  assert.throws(()=>account(s,owner,'late'));
  assert.deepEqual(s.accounts.list('other'),unaffected);
  s.owners.apply(owner,suspend);
  s.owners.apply(owner,{...suspend,revision:2});
  assert.throws(()=>s.owners.apply(owner,{revision:1,suspended:false}),{code:'CONFLICT'});
  assert.equal(legacySchedule(db).length,3);
  s.close();
  const next=openStore(options);
  try {
    assert.equal(legacySchedule(db).length,3);
    next.owners.apply(owner,{revision:3,suspended:false});
    assert.deepEqual(next.accounts.list(owner),original);
    assert.deepEqual(next.accounts.list('other'),unaffected);
    next.accounts.setStatus(owner,'active','paused');
    next.owners.apply(owner,{revision:4,suspended:true});
    next.owners.apply(owner,{revision:5,suspended:false});
    assert.equal(next.accounts.get(owner,'active').status,'paused');
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1);
  } finally { next.close(); }
});

test('opening a pre-guard database backfills suspension before any old scheduler can read it again',async t=>{
  const {store:s,options,db}=await legacyFixture(t);
  account(s); s.accounts.setStatus(owner,'acc-1','active');
  account(s,owner,'manual'); s.accounts.setStatus(owner,'manual','paused');
  s.close();
  db.prepare('INSERT INTO owner_state(owner_id,revision,suspended) VALUES(?,4,1)').run(owner);
  assert.equal(legacySchedule(db).length,1);
  const next=openStore(options);
  try {
    assert.equal(legacySchedule(db).length,0);
    next.owners.apply(owner,{revision:5,suspended:false});
    assert.equal(next.accounts.get(owner,'acc-1').status,'active');
    assert.equal(next.accounts.get(owner,'manual').status,'paused');
  } finally { next.close(); }
});

test('a failed compatibility pause rolls back the owner decision and keeps the change retryable',async t=>{
  const {store:s,db}=await legacyFixture(t);
  account(s); s.accounts.setStatus(owner,'acc-1','active');
  db.exec("CREATE TRIGGER simulate_failure BEFORE UPDATE OF status ON accounts BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  const suspend={revision:1,suspended:true};
  assert.throws(()=>s.owners.apply(owner,suspend),/synthetic/);
  assert.equal(s.owners.suspended(owner),false);
  assert.equal(s.accounts.get(owner,'acc-1').status,'active');
  db.exec('DROP TRIGGER simulate_failure');
  s.owners.apply(owner,suspend);
  assert.equal(legacySchedule(db).length,0);
  s.owners.apply(owner,{revision:2,suspended:false});
  assert.equal(s.accounts.get(owner,'acc-1').status,'active');
});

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
