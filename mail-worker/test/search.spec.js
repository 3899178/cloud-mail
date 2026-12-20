import { beforeEach,it,expect } from 'vitest';
import app from '../src/hono/webs';
import { fixture,auth,env } from './fixture';
import migration from '../migrations/0001_unified_feed.sql?raw';
import reader from '../migrations/0004_reader_body.sql?raw';
let token;
beforeEach(async()=>{await fixture();token=await auth();await env.db.exec(migration.replace(/^--.*$/gm,''));await env.db.exec(reader.replace(/^--.*$/gm,''));});
const req=(query='')=>app.request('https://mail.example.test/unified/messages?'+query,{headers:{Authorization:token}},env);
async function insert(id, values={}){
 const v={user:1,account:1,subject:'ordinary',sender:'sender@test',name:'Sender',text:'plain',html:'',deleted:0,...values};
 await env.db.prepare('INSERT INTO email(email_id,user_id,account_id,subject,send_email,name,text,content,is_del,create_time) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id,v.user,v.account,v.subject,v.sender,v.name,v.text,v.html,v.deleted,'2026-01-01 00:00:00').run();
}
it('searches local subject, sender and text/HTML body with original visibility and owner checks',async()=>{
 await insert(1,{subject:'学费 receipt'});await insert(2,{name:'学费办公室'});await insert(3,{text:'学费到账'});await insert(4,{text:'',html:'<p>学费到账</p>'});await insert(5);
 await insert(6,{user:2,account:2,subject:'学费'});await insert(7,{subject:'学费',deleted:1});
 for(const [field,count] of [['all',4],['subject',1],['sender',1],['body',2]]){
  const r=await req(new URLSearchParams({source:'cloud-mail',search:' 学费 ',searchField:field}));expect(r.status).toBe(200);expect((await r.json()).data.items).toHaveLength(count);
 }
});
it('matches HTML text, not markup or hidden MIME alternatives, across an existing local mailbox',async()=>{
 const html='<head><style>.privatecode{}</style></head><p>学<strong>费</strong>&nbsp;A&amp;B</p><a href="https://privatecode.test">查看</a><!--privatecode-->';
 await insert(1,{subject:'real hit',html,text:'alternativeonly'});
 await insert(2,{subject:'hidden',html:'<a title="学费">next</a>'});
 const find=async (search,searchField='body')=>{
  const response=await req(new URLSearchParams({source:'cloud-mail',search,searchField}));
  expect(response.status).toBe(200);
  return (await response.json()).data.items.map(i=>i.subject);
 };
 expect(await find('学费')).toEqual(['real hit']);
 expect(await find('学费 A&B')).toEqual(['real hit']);
 expect(await find('privatecode','all')).toEqual([]);
 expect(await find('alternativeonly')).toEqual([]);
 expect((await env.db.prepare('SELECT content FROM email WHERE email_id=1').first()).content).toBe(html);
 await env.db.prepare("UPDATE email SET content='<b>替换内容</b>' WHERE email_id=1").run();
 expect(await find('学费')).toEqual([]);
 expect(await find('替换内容')).toEqual(['real hit']);
});
it('backfills older HTML in batches and invalidates stale generations on updates and deletes',async()=>{
 await env.db.exec('DROP TRIGGER reader_insert_v1;DROP TRIGGER reader_update_v1;DROP TRIGGER reader_delete_v1;DROP TABLE unified_reader_v1;');
 for(let i=1;i<=26;i++)await insert(i,{html:'<p>报<i>名</i></p>'});
 await insert(27,{user:2,account:2,html:'<p>报名</p>'});
 await env.db.exec(reader.replace(/^--.*$/gm,''));
 await env.db.exec(reader.replace(/^--.*$/gm,''));
 const q=new URLSearchParams({source:'cloud-mail',search:'报名',searchField:'body'});
 const initial=await req(q);
 expect(initial.status).toBe(503);
 expect((await initial.json()).error.code).toBe('BODY_INDEX_PENDING');
 expect((await req('source=cloud-mail&search=ordinary&searchField=subject')).status).toBe(200);
 const next=await req(q);
 expect((await next.json()).data.items).toHaveLength(26);
 const read=id=>env.db.prepare('SELECT * FROM unified_reader_v1 WHERE email_id=?').bind(id).first();
 expect(await read(27)).toBeNull();
 const old=await read(1);
 await env.db.prepare("UPDATE email SET content='<p>已修改</p>' WHERE email_id=1").run();
 await env.db.prepare("UPDATE unified_reader_v1 SET visible='stale' WHERE email_id=1 AND revision=?").bind(old.revision).run();
 expect((await read(1)).visible).toBeNull();
 await env.db.prepare('UPDATE email SET is_del=1 WHERE email_id=2').run();
 expect((await read(2)).visible).toBeNull();
 await env.db.prepare('DELETE FROM email WHERE email_id=3').run();
 expect(await read(3)).toBeNull();
 expect((await (await req(q)).json()).data.items).toHaveLength(23);
});
it('rejects unconfirmed legacy HTML search and forwards a pending external index without an empty success',async()=>{
 env.MAIL_SYNC_GATEWAY_KEY='07'.repeat(32);env.MAIL_SYNC_URL='https://sync.example.test';
 env.MAIL_SYNC={fetch:async()=>Response.json({items:[],nextCursor:null})};
 const q='search=invoice&searchField=body';
 expect((await (await req(q)).json()).data.incomplete).toBe(true);
 expect((await req(q+'&source=external')).status).toBe(503);
 env.MAIL_SYNC={fetch:async()=>Response.json({error:{code:'BODY_INDEX_PENDING'}},{status:503})};
 const pending=await req(q);
 expect(pending.status).toBe(503);
 expect((await pending.json()).error.code).toBe('BODY_INDEX_PENDING');
});
it('filters local attachments by owner, account and mail before paging and never duplicates a message',async()=>{
 const rows=Array.from({length:55},(_,i)=>env.db.prepare("INSERT INTO email(email_id,user_id,account_id,subject,create_time) VALUES(?,1,1,'recent','2026-02-01 00:00:00')").bind(10+i));
 await env.db.batch(rows);
 for(let i=1;i<=5;i++)await insert(i,{subject:'mail '+i,html:'<b>收</b>据'});
 await env.db.prepare('UPDATE email SET unread=1 WHERE email_id=3').run();
 for(const [id,user,account] of [[1,1,1],[1,1,1],[2,1,1],[3,1,1],[4,2,1],[5,1,2]]){
  await env.db.prepare("INSERT INTO attachments(email_id,user_id,account_id,key) VALUES(?,?,?,'fixture')").bind(id,user,account).run();
 }
 const query='source=cloud-mail&attachments=with';
 const filtered=(await (await req(query)).json()).data;
 expect(filtered.attachments).toBe('with');
 expect(filtered.items.map(item=>item.subject).sort()).toEqual(['mail 1','mail 2','mail 3']);
 expect(filtered.items.every(item=>item.hasAttachments===true)).toBe(true);
 const combined=query+'&limit=1&readState=unread&searchField=body&search='+encodeURIComponent('收据');
 const first=(await (await req(combined)).json()).data;
 expect(first.nextCursor).toBeTruthy();
 const last=(await (await req(combined+'&cursor='+encodeURIComponent(first.nextCursor))).json()).data;
 expect(last.nextCursor).toBeNull();
 expect([...first.items,...last.items].map(item=>item.subject).sort()).toEqual(['mail 1','mail 2']);
 expect((await req('source=cloud-mail&attachments=typo')).status).toBe(400);
 expect((await (await req('source=cloud-mail&limit=1')).json()).data.items[0].hasAttachments).toBe(false);
});
it('treats ignored or contradicted attachment filtering as unavailable, including on empty pages',async()=>{
 env.MAIL_SYNC_GATEWAY_KEY='07'.repeat(32);env.MAIL_SYNC_URL='https://sync.example.test';
 for(const reply of [{items:[]},{attachments:'with',items:[{hasAttachments:false}]}]){
  env.MAIL_SYNC={fetch:async()=>Response.json(reply)};
  expect((await req('source=external&attachments=with')).status).toBe(503);
  const mixed=(await (await req('attachments=with')).json()).data;
  expect(mixed.incomplete).toBe(true);expect(mixed.nextCursor).toBeNull();
 }
});
it('uses literal wildcard/quote terms and rejects invalid input before a broad listing',async()=>{
 await insert(1,{subject:'10%_! receipt'});await insert(2,{subject:'10000 receipt'});
 const r=await req(new URLSearchParams({source:'cloud-mail',search:'10%_!',searchField:'subject'}));expect((await r.json()).data.items).toHaveLength(1);
 for(const query of [{search:'x'.repeat(201)},{search:'a\nb'},{search:'x',searchField:'not-a-field'}]){
  const response=await req(new URLSearchParams({source:'cloud-mail',...query}));expect(response.status).toBe(400);expect((await response.json()).error.code).toBe('INVALID_INPUT');
 }
});
it('forwards normalized search with account scope to the signed external request',async()=>{
 env.MAIL_SYNC_GATEWAY_KEY='07'.repeat(32);env.MAIL_SYNC_URL='https://sync.example.test';let captured;
 env.MAIL_SYNC={fetch:async request=>{captured=new URL(request.url);return Response.json({items:[],nextCursor:null,bodySearch:'reader-v1'});}};
 const r=await req(new URLSearchParams({source:'external',accountId:'acc-1',search:' 中文 ',searchField:'body'}));expect(r.status).toBe(200);
 expect(captured.searchParams.get('search')).toBe('中文');expect(captured.searchParams.get('searchField')).toBe('body');expect(captured.searchParams.get('accountId')).toBe('acc-1');
});
it('returns only matching local rows as incomplete during external outage, without continuation',async()=>{
 await insert(1,{subject:'needle'});await insert(2,{subject:'unrelated'});
 env.MAIL_SYNC_GATEWAY_KEY='07'.repeat(32);env.MAIL_SYNC_URL='https://sync.example.test';env.MAIL_SYNC={fetch:async()=>{throw Error('fixture unavailable');}};
 const r=await req('search=needle&searchField=subject');expect(r.status).toBe(200);const d=(await r.json()).data;
 expect(d.items).toHaveLength(1);expect(d.incomplete).toBe(true);expect(d.nextCursor).toBeNull();
});
it('searches beyond the newest fifty rows with stable selected-account pagination',async()=>{
 for(let i=1;i<=58;i++)await insert(i,{subject:i<=6?'needle':'unrelated'});
 await insert(59,{user:2,account:2,subject:'needle'});
 const items=[];let cursor;
 do {
  const q=new URLSearchParams({source:'cloud-mail',accountId:'1',search:'needle',searchField:'subject',limit:'2'});if(cursor)q.set('cursor',cursor);
  const r=await req(q);expect(r.status).toBe(200);const d=(await r.json()).data;items.push(...d.items);cursor=d.nextCursor;
 }while(cursor);
 expect(items).toHaveLength(6);expect(new Set(items.map(m=>m.ref)).size).toBe(6);
 const denied=await req('source=cloud-mail&accountId=2&search=needle');expect((await denied.json()).data.items).toEqual([]);
});

it('filters local zero as unread, rejects invalid states and detects old sync services',async()=>{
 await insert(1);await insert(2);await insert(3,{user:2,account:2})
 await env.db.prepare('UPDATE email SET unread=CASE WHEN email_id=2 THEN 1 ELSE 0 END').run()
 const r=await req('source=cloud-mail&readState=unread')
 const result=(await r.json()).data
 expect(result.items.map(i=>i.unread)).toEqual([true])
 expect(result.readState).toBe('unread')
 expect((await req('readState=no')).status).toBe(400)
 env.MAIL_SYNC_GATEWAY_KEY='07'.repeat(32);env.MAIL_SYNC_URL='https://sync.example.test'
 env.MAIL_SYNC={fetch:async()=>Response.json({items:[],nextCursor:null})}
 const mixed=(await (await req('readState=unread')).json()).data
 expect(mixed.incomplete).toBe(true)
 expect(mixed.nextCursor).toBeNull()
 expect(mixed.items.map(i=>i.source)).toEqual(['cloud-mail'])
 expect((await req('source=external&readState=unread')).status).not.toBe(200)
})
