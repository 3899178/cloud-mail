import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, account, ingest, mail, owner } from './helpers.mjs';
import { createSyncApp } from '../../src/app.mjs';
import { signGatewayAssertion } from '../../../../shared/unified-mail/index.mjs';
import { openStore } from '../../src/core/store.mjs';
import { DatabaseSync } from 'node:sqlite';

test('attachment filter is tenant scoped, combines with unread and searches before the cursor', async t => {
  const {store}=await fixture(t);
  account(store);account(store,'other');
  ingest(store,owner,'acc-1',Array.from({length:55},(_,i)=>({...mail('plain'+i,3000),subject:'invoice'})));
  const samples=['first','second','already-read','other-owner-only'].map((id,i)=>({
    ...mail(id,2000),subject:'invoice '+id,unread:i!==2,
  }));
  ingest(store,owner,'acc-1',samples);
  ingest(store,'other','acc-1',[samples[3]]);
  const bySubject=new Map(store.messages.list(owner,{limit:100}).items.map(row=>[row.subject,row.ref]));
  for(const i of [0,0,1,2,3])await store.attachments.put(i===3?'other':owner,bySubject.get(samples[i].subject),{
    filename:'data.txt',contentType:'text/plain',chunks:[Buffer.from('sample')],
  });
  const query={attachments:'with',search:'invoice',searchField:'subject',accountId:'acc-1'};
  const all=store.messages.list(owner,query);
  assert.equal(all.attachments,'with');
  assert.equal(all.items.length,3);
  assert.ok(all.items.every(row=>row.hasAttachments===true));
  const first=store.messages.list(owner,{...query,limit:1,readState:'unread'});
  assert.ok(first.nextCursor);
  const last=store.messages.list(owner,{...query,limit:1,readState:'unread',cursor:first.nextCursor});
  assert.equal(last.nextCursor,null);
  assert.deepEqual([...first.items,...last.items].map(r=>r.subject).sort(),['invoice first','invoice second']);
  assert.equal(store.messages.list(owner,{limit:1}).items[0].hasAttachments,false);
  assert.throws(()=>store.messages.list(owner,{attachments:'maybe'}),{code:'INVALID_INPUT'});
});

test('resumes bounded body indexing after restart without crossing accounts or retaining an unbound copy', async t => {
  const {store,options}=await fixture(t);
  account(store);account(store,owner,'second');account(store,'other');
  const rows=Array.from({length:65},(_,i)=>({...mail('batch-'+i),html:'<p>前<b>台</b></p>'}));
  ingest(store,owner,'acc-1',rows);
  ingest(store,owner,'second',[{...mail('other'),html:'<p>无关</p>'}]);
  ingest(store,'other','acc-1',rows);
  store.close();
  const db=new DatabaseSync(options.dbPath);
  try { db.exec('DROP TRIGGER invalidate_reader_v1; DROP TABLE reader_body_v1'); }
  finally {db.close();}
  const query={search:'前台',searchField:'body',accountId:'acc-1',limit:100};
  const first=openStore(options);
  try {
    assert.throws(()=>first.messages.list(owner,query),{code:'BODY_INDEX_PENDING'});
    assert.equal(first.messages.list(owner,{search:'Hello',searchField:'subject',limit:100}).items.length,66);
  } finally {first.close();}
  const resumed=openStore(options);
  try {
    const page=resumed.messages.list(owner,query);
    assert.equal(page.bodySearch,'reader-v1');
    assert.equal(page.items.length,65);
    assert.equal(new Set(page.items.map(item=>item.ref)).size,65);
    resumed.accounts.remove(owner,'acc-1');
  } finally {resumed.close();}
  const inspect=new DatabaseSync(options.dbPath);
  try { assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM reader_body_v1').get().n,0); }
  finally {inspect.close();}
});

test('a low-space backfill leaves original mail and existing searches available', async t => {
  const { store, options } = await fixture(t);
  account(store);
  ingest(store);
  store.close();
  let free = 1;
  const db = openStore({...options,diskSpace:()=>({bavail:free,bsize:1024*1024})});
  try {
    const body = () => db.messages.list(owner,{search:'body',searchField:'body'});
    assert.throws(body,{code:'STORAGE_FULL'});
    const original = db.messages.list(owner,{search:'hello',searchField:'subject'}).items[0];
    assert.equal(db.messages.get(owner,original.ref).html,'<p>A body</p>');
    free = 100;
    assert.equal(body().items[0].ref,original.ref);
    free = 1;
    assert.equal(body().items[0].ref,original.ref);
  } finally {db.close();}
});

test('body search reads the displayed HTML text before paging and leaves the original intact', async t => {
  const { store } = await fixture(t);
  account(store);
  const html = '<head><style>.privatecode{}</style></head><p>学<strong>费</strong>&nbsp;A&amp;B</p><a href="https://privatecode.test">查看</a><!--privatecode-->';
  ingest(store, owner, 'acc-1', [
    ...Array.from({ length: 53 }, (_, i) => ({ ...mail('hidden-'+i, 4000), html:'<a title="学费">next</a>' })),
    { ...mail('hit', 2000), text:'alternativeonly', subject:'real hit', html },
    { ...mail('plain', 1000), text:'学费 A&B', subject:'plain hit', html:'' },
  ]);
  const find = (search, cursor) => store.messages.list(owner, { searchField:'body', search, cursor, limit:1 });
  const first = find('学费');
  assert.equal(first.items[0]?.subject, 'real hit');
  assert.ok(first.nextCursor);
  const last = find('学费',first.nextCursor);
  assert.equal(last.items[0]?.subject, 'plain hit');
  assert.equal(last.nextCursor, null);
  assert.equal(find('学费 A&B').items[0].ref, first.items[0].ref);
  assert.deepEqual(find('privatecode').items, []);
  assert.deepEqual(store.messages.list(owner,{search:'alternativeonly'}).items, []);
  assert.equal(store.messages.get(owner,first.items[0].ref).html, html);
});

test('searches subjects, senders and stored text/HTML bodies before paging, with owner/account isolation', async t => {
  const { store } = await fixture(t);
  account(store); account(store, owner, 'acc-2'); account(store, 'other');
  ingest(store, owner, 'acc-1', [
    { ...mail('subject'), subject: 'Receipt 学费', text: 'ordinary', html: '' },
    { ...mail('sender'), from: '学费办公室 <billing@test>', text: 'ordinary', html: '' },
    { ...mail('body'), subject: 'Other', text: '请查收学费收据', html: '' },
    { ...mail('html'), subject: 'Other', text: '', html: '<p>学费到账</p>' },
    { ...mail('unrelated'), subject: 'Nothing', text: 'ordinary', html: '' }
  ]);
  ingest(store, owner, 'acc-2', [{ ...mail('alias'), subject: '学费', text: '', html: '' }]);
  ingest(store, 'other', 'acc-1', [{ ...mail('private'), subject: '学费', text: '', html: '' }]);
  const find = (searchField = 'all', accountId = 'acc-1') => store.messages.list(owner, { search: ' 学费 ', searchField, accountId }).items;
  assert.equal(find().length, 4);
  assert.equal(find('subject').length, 1);
  assert.equal(find('sender').length, 1);
  assert.equal(find('body').length, 2);
  assert.equal(store.messages.list(owner, { search: '学费' }).items.length, 5);
  assert.equal(find('all', 'acc-2').length, 1);
  assert.throws(() => find('all', 'missing'), { code: 'NOT_FOUND' });
});

test('literal metacharacters and quoted SQL stay data, with ASCII case-insensitive and Chinese matching', async t => {
  const { store } = await fixture(t); account(store);
  ingest(store, owner, 'acc-1', [
    { ...mail('literal'), subject: 'Invoice 10%_! 中文', text: '', html: '' },
    { ...mail('wildcard'), subject: 'Invoice 10000 中文', text: '', html: '' },
    { ...mail('quote'), subject: "x' OR 1=1 --", text: '', html: '' }
  ]);
  assert.equal(store.messages.list(owner, { search: '10%_!', searchField: 'subject' }).items.length, 1);
  assert.equal(store.messages.list(owner, { search: "' OR 1=1 --" }).items.length, 1);
  assert.equal(store.messages.list(owner, { search: 'invoice' }).items.length, 2);
  assert.equal(store.messages.list(owner, { search: '中文' }).items.length, 2);
  assert.equal(store.messages.list(owner, { search: ' ' }).items.length, 3);
});

test('finds older matches beyond the initial page and paginates ties without duplicates', async t => {
  const { store } = await fixture(t); account(store);
  ingest(store, owner, 'acc-1', Array.from({ length: 60 }, (_, i) => ({ ...mail('new-' + i, 2000), subject: 'unrelated', text: '', html: '' })));
  ingest(store, owner, 'acc-1', Array.from({ length: 7 }, (_, i) => ({ ...mail('old-' + i, 1000), subject: 'needle', text: '', html: '' })));
  const found = []; let cursor;
  do {
    const page = store.messages.list(owner, { search: 'needle', searchField: 'subject', limit: 2, cursor });
    found.push(...page.items); cursor = page.nextCursor;
  } while (cursor);
  assert.equal(found.length, 7);
  assert.equal(new Set(found.map(m => m.ref)).size, 7);
  assert.deepEqual(found.map(m => m.ref), found.map(m => m.ref).sort().reverse());
  assert.ok(found.every(m => m.subject === 'needle' && !('text' in m)));
});

test('rejects oversized/control search strings and unknown fields instead of silently returning unfiltered mail', async t => {
  const { store } = await fixture(t); account(store); ingest(store);
  for (const search of ['x'.repeat(201), 'line\nbreak', '\0', 12, null]) {
    assert.throws(() => store.messages.list(owner, { search }), { code: 'INVALID_INPUT' });
  }
  for (const searchField of ['subject) OR 1=1', 'unknown', null]) {
    assert.throws(() => store.messages.list(owner, { search: 'hello', searchField }), { code: 'INVALID_INPUT' });
  }
});

test('authenticated message API passes search through and keeps results inside assertion owner', async t => {
  const { store, options } = await fixture(t); account(store); account(store, 'other');
  ingest(store, owner, 'acc-1', [{ ...mail('yes'), subject: 'needle' }, { ...mail('no'), subject: 'unrelated' }]);
  ingest(store, 'other', 'acc-1', [{ ...mail('private'), subject: 'needle' }]);
  const key = new Uint8Array(32).fill(19), app = createSyncApp({ store, gatewayKey: key, clock: options.clock });
  const path = '/v1/messages?search=needle&searchField=subject';
  const token = await signGatewayAssertion({ key, ownerId: owner, method: 'GET', path, now: options.clock() });
  const r = await app.request(path, { headers: { 'x-gateway-assertion': token } });
  assert.equal(r.status, 200);
  const data = await r.json(); assert.equal(data.items.length, 1); assert.equal(data.items[0].subject, 'needle');
});

test('applies unread before pagination and explicitly confirms the applied filter',async t=>{
  const {store,options}=await fixture(t);account(store);account(store,'other')
  ingest(store,owner,'acc-1',Array.from({length:52},(_,i)=>({...mail('read-'+i,3000),subject:'notice',unread:false})))
  ingest(store,owner,'acc-1',[{...mail('a',2000),subject:'notice A',unread:true},{...mail('b',1000),subject:'notice B',unread:true},{...mail('c',999),subject:'other',unread:true}])
  ingest(store,'other','acc-1',[{...mail('private'),subject:'notice private',unread:true}])
  const key=new Uint8Array(32).fill(19), app=createSyncApp({store,gatewayKey:key,clock:options.clock})
  async function get(params){
    const path='/v1/messages?search=notice&searchField=subject&limit=1&'+params
    const token=await signGatewayAssertion({key,ownerId:owner,method:'GET',path,now:options.clock()})
    return app.request(path,{headers:{'x-gateway-assertion':token}})
  }
  const first=await (await get('readState=unread')).json()
  assert.equal(first.readState,'unread')
  assert.equal(first.items[0].subject,'notice A')
  assert.ok(first.nextCursor)
  const second=await (await get('readState=unread&cursor='+encodeURIComponent(first.nextCursor))).json()
  assert.equal(second.items[0].subject,'notice B')
  assert.equal(second.nextCursor,null)
  assert.equal((await get('readState=false')).status,400)
})
