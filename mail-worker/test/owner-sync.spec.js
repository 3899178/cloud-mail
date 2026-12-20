import {beforeEach,it,expect} from 'vitest';
import {env,fixture,auth} from './fixture';
import worker from '../src/index';
import app from '../src/hono/webs';
import {flushOwnerSync,ownerSyncStatus} from '../src/service/owner-sync';
import migration from '../migrations/0003_owner_sync.sql?raw';

let context;
const setStatus = status => env.db.prepare('UPDATE user SET status=? WHERE user_id=2').bind(status).run();
const row = () => env.db.prepare('SELECT revision,suspended,pending FROM owner_sync WHERE owner_id=2').first();
beforeEach(async()=>{
  await fixture();
  context={env:{...env,MAIL_SYNC_URL:'https://sync.example.test',MAIL_SYNC_GATEWAY_KEY:'04'.repeat(32),
    MAIL_SYNC:{fetch:async req=>Response.json(await req.json())}}};
});

it('keeps the newest decision pending if an older acknowledgement arrives late',async()=>{
  await setStatus(1);
  const old={...context.env,MAIL_SYNC:{fetch:async req=>{
    await setStatus(0);
    return Response.json(await req.json());
  }}};
  expect(await flushOwnerSync({env:old})).toMatchObject({syncPending:true});
  expect(await row()).toEqual({revision:2,suspended:0,pending:1});
  expect(await flushOwnerSync(context)).toBeNull();
  expect((await row()).pending).toBe(0);
});

it('retries partial failures and never trusts an acknowledgement for a different state',async()=>{
  await setStatus(1);
  for(const response of [new Response(null,{status:503}),Response.json({suspended:false,revision:1}),
    Response.json({suspended:true,revision:2}),new Response('not json')]){
    const failed={env:{...context.env,MAIL_SYNC:{fetch:async()=>response}}};
    expect(await flushOwnerSync(failed)).toMatchObject({syncPending:true});
    expect((await row()).pending).toBe(1);
  }
  expect(await flushOwnerSync(context)).toBeNull();
  expect((await row()).pending).toBe(0);
});

it('retains a tombstone after hard deletion and does not resume a restored banned owner',async()=>{
  await setStatus(1);
  await env.db.exec('UPDATE user SET is_del=1 WHERE user_id=2; UPDATE user SET is_del=0 WHERE user_id=2;');
  expect(await row()).toEqual({revision:3,suspended:1,pending:1});
  await env.db.exec('DELETE FROM user WHERE user_id=2;');
  await env.db.exec(migration.replace(/^--.*$/gm,''));
  expect(await row()).toEqual({revision:4,suspended:1,pending:1});
  expect(await flushOwnerSync(context)).toBeNull();
  expect((await row()).pending).toBe(0);
});

it('respects the owner pilot and never widens a malformed configuration',async()=>{
  await setStatus(1);
  context.env.MAIL_SYNC_ALLOWED_OWNER_IDS='1';
  expect((await ownerSyncStatus(context.env)).pending).toBe(0);
  await flushOwnerSync(context,[2]);
  expect((await row()).pending).toBe(1);
  context.env.MAIL_SYNC_ALLOWED_OWNER_IDS='1,';
  expect(await ownerSyncStatus(context.env)).toEqual({unavailable:true});
  expect(await flushOwnerSync(context)).toMatchObject({syncPending:true});
  expect((await row()).pending).toBe(1);
  context.env.MAIL_SYNC_ALLOWED_OWNER_IDS='2';
  expect(await flushOwnerSync(context)).toBeNull();
  expect((await row()).pending).toBe(0);
});

it('reports a missing migration instead of confirming delivery',async()=>{
  await env.db.exec('DROP TABLE owner_sync');
  expect(await flushOwnerSync(context)).toEqual({syncPending:true,unavailable:true});
  expect(await ownerSyncStatus(context.env)).toEqual({unavailable:true});
});

it('limits one retry batch to five and still marks a pending user on a later page',async()=>{
  for(let id=2;id<=10;id++) {
    await env.db.prepare('INSERT INTO owner_sync(owner_id,suspended) VALUES(?,1)').bind(id).run();
  }
  const page=[{userId:1},{userId:10}];
  expect(await ownerSyncStatus(context.env,page)).toEqual({pending:5,more:true});
  expect(page.map(row=>row.ownerSyncPending)).toEqual([false,true]);
  expect(await flushOwnerSync(context)).toEqual({syncPending:true});
  expect(await ownerSyncStatus(context.env)).toEqual({pending:4,more:false});
  expect(await flushOwnerSync(context)).toBeNull();
  expect(await ownerSyncStatus(context.env)).toEqual({pending:0,more:false});
});

it('uses the scheduler to replay a failed suspension even without a request context',async()=>{
  await setStatus(1);
  const jobs=[];
  await worker.scheduled({cron:'*/30 * * * *'},context.env,{waitUntil:job=>jobs.push(job)});
  expect(jobs).toHaveLength(1);
  await Promise.all(jobs);
  expect(await row()).toEqual({revision:1,suspended:1,pending:0});
});

it('reports self-deletion, restoration and permanent deletion without trusting a body owner',async()=>{
  const site={...context.env,admin:'u1@example.test'};
  const seen=[];
  site.MAIL_SYNC={fetch:async req=>{
    const value=await req.json();
    seen.push(value);
    return Response.json(value);
  }};
  const invoke=async(path,method,body,who=1,expected={code:200,data:null})=>{
    const response=await app.request('https://mail.example.test'+path,{
      method,headers:{Authorization:await auth(who),'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined
    },site);
    expect(await response.json()).toMatchObject(expected);
  };
  await invoke('/my/delete','DELETE',{ownerId:1},2,{code:403});
  expect(await row()).toBeNull();
  await env.db.exec("INSERT INTO perm(perm_id,name,perm_key,type) VALUES(1,'self-delete','my:delete',2); INSERT INTO role_perm(role_id,perm_id) VALUES(1,1);");
  await invoke('/my/delete','DELETE',{ownerId:1},2);
  expect(await row()).toEqual({revision:1,suspended:1,pending:0});
  await invoke('/user/restore','PUT',{userId:2,type:0});
  expect(await row()).toEqual({revision:2,suspended:0,pending:0});
  await invoke('/user/delete?userIds=2','DELETE');
  expect(await row()).toEqual({revision:3,suspended:1,pending:0});
  expect(seen).toEqual([{revision:1,suspended:true},{revision:2,suspended:false},{revision:3,suspended:true}]);
});

it('rejects invalid status values and clears the login session on legacy string bans',async()=>{
  const headers={Authorization:await auth(1),'Content-Type':'application/json'};
  await auth(2);
  const call=status=>app.request('https://mail.example.test/user/setStatus',{
    method:'PUT',headers,body:JSON.stringify({userId:'2',status})
  },{...context.env,admin:'u1@example.test'}).then(r=>r.json());
  expect((await call(2)).code).toBe(400);
  expect(await row()).toBeNull();
  expect((await call('1')).code).toBe(200);
  expect(await env.kv.get('auth-uid:2')).toBeNull();
  expect(await row()).toEqual({revision:1,suspended:1,pending:0});
});
