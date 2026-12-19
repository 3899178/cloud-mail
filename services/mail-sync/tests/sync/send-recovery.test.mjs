import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fixture, account, owner } from '../core/helpers.mjs';
import { signGatewayAssertion } from '../../../../shared/unified-mail/index.mjs';
import { createSyncApp } from '../../src/app.mjs';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
async function setup(t, registry) {
  const f = await fixture(t); const a = account(f.store); const key = new Uint8Array(32).fill(9);
  const app = createSyncApp({ store: f.store, gatewayKey: key, clock: f.options.clock, registry });
  async function request(path, method = 'POST', body, signal) {
    const bytes = body === undefined ? '' : JSON.stringify(body);
    const token = await signGatewayAssertion({ key, ownerId: owner, path, method, body: bytes, now: f.options.clock() });
    return app.request(path, { method, signal, headers: { 'x-gateway-assertion': token }, body: bytes || undefined });
  }
  return { ...f, a, app, request };
}

import { openStore } from '../../src/core/store.mjs';
import { parseMime } from '../../src/sync/mime.mjs';

test('same request joins the original operation across races, recovery, and tenant boundaries', async t => {
  const started = deferred(), finish = deferred();
  let deliveries = 0;
  const { store, options, request, app, a } = await setup(t, {
    open: async () => ({
      send: async () => { deliveries++; started.resolve(); await finish.promise; },
      close: async () => {}
    })
  });
  const body = { requestId: 'attempt-one', accountId: a.id, kind: 'send', message: { to: ['a@test'], text: 'original' } };
  const path = '/v1/accounts/'+a.id+'/requests/'+body.requestId;
  const first = request('/v1/send', 'POST', body);
  await started.promise;
  const second = request('/v1/send', 'POST', { ...body, message: { text:'original', to:['a@test'] } });
  await turn();
  finish.resolve();
  const [one,two] = await Promise.all([first,second].map(async r => (await (await r).json()).operation));
  assert.equal(one.state,'succeeded');
  assert.equal(two.id,one.id);
  assert.equal(deliveries,1);
  assert.equal((await request('/v1/send','POST',{...body,message:{...body.message,text:'other'}})).status,409);
  assert.equal((await request('/v1/send','POST',{...body,requestId:''})).status,400);
  assert.equal((await (await request(path,'GET')).json()).operation.id,one.id);
  assert.equal(store.operations.list(owner).length,1);
  account(store,'other',a.id);
  assert.throws(()=>store.operations.byRequest('other',a.id,body.requestId),{code:'NOT_FOUND'});
  await app.services.close();
  store.close();
  const reopened=openStore(options);
  try {
    reopened.operations.recover();
    assert.equal(reopened.operations.byRequest(owner,a.id,body.requestId).state,'succeeded');
    reopened.accounts.remove(owner,a.id);
    account(reopened,owner,a.id);
    assert.throws(()=>reopened.operations.byRequest(owner,a.id,body.requestId),{code:'NOT_FOUND'});
  } finally { reopened.close(); }
});

test('a lost SMTP confirmation remains uncertain even if the client repeats the same request',async t=>{
  let sends=0;
  const {a,app,request}=await setup(t,{open:async()=>({send:async()=>{sends++;throw Error('lost')},close:async()=>{}})});
  t.after(()=>app.services.close());
  const body={requestId:'attempt-two',accountId:a.id,kind:'send',message:{to:['x@y.test']}};
  for(let n=0;n<2;n++){
    const {operation}=await (await request('/v1/send','POST',body)).json();
    assert.equal(operation.state,'uncertain');
  }
  assert.equal(sends,1);
});

test('Reply-To survives MIME ingestion and ambiguous addresses need manual review',async t=>{
  const {store}=await fixture(t);
  const a=account(store);
  const rows=[
    ['Reply-To: Alice <reply@test>', 'reply@test'],
    ['Reply-To: a@test, b@test', ''],
    ['Reply-To: a@test\r\nReply-To: b@test',''],
    ['Reply-To: invalid',''],
    ['Subject: no override',undefined]
  ];
  for(const [index,[header,expected]] of rows.entries()){
    const source=Readable.from([Buffer.from('From: sender@test\r\n'+header+'\r\n\r\nhello')]);
    const parsed=await parseMime(source,{});
    store.messages.ingest(owner,a.id,{folder:'INBOX',checkpoint:{cursor:'1'},messages:[{...parsed,sourceId:'m'+index,unread:true,receivedAt:index}]});
    const ref=store.messages.list(owner).items[0].ref;
    assert.equal(store.messages.get(owner,ref).replyTo,expected);
  }
});
