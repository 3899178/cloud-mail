import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {rollback,privatePath} from '../ops.mjs';
import {sha256} from '../gates.mjs';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';

for(const previous of ['absent','image'])for(const drift of [true,false])test(`rollback preserves exact concurrent Caddy bytes (drift=${drift}, prior=${previous})`,()=>{
 const root=mkdtempSync(join(tmpdir(),'cm-rollback-'));const caddy=join(root,'Caddyfile');const old='old.example { respond "retained" }\n',current=old+'sync.example { respond "new" }\n',changed=current+'unrelated.example { respond "concurrent" }\n';
 const image=`ghcr.io/example/mail@sha256:${'a'.repeat(64)}`;const calls=[];
 try{
  writeFileSync(caddy,current);writeFileSync(join(root,'Caddyfile.previous'),old);writeFileSync(join(root,'release.env'),'synthetic-only\n');writeFileSync(join(root,'rollout.json'),JSON.stringify({target:'preview',image,previousImage:previous==='absent'?'absent':image,caddyBefore:sha256(old),caddyAfter:sha256(current)}));
  const options={apply:true,checkPrivate:(path,options)=>privatePath(path,{...options,secure:false}),runCommand:(program,args)=>{calls.push(args);if(drift&&args.includes('validate'))writeFileSync(caddy,changed);return Buffer.from(args[0]==='run'?'OK':'')}};
  if(drift){assert.throws(()=>rollback({privateRoot:root,target:'preview',currentImage:image,caddyPath:caddy,caddyContainer:'fixture'},options),/CADDY_CHANGED_BEFORE_RENAME/);assert.equal(readFileSync(caddy,'utf8'),changed);assert(!calls.some(args=>args.includes('reload')));assert(!existsSync(caddy+'.cloud-mail-rollback'))}
  else{assert.equal(rollback({privateRoot:root,target:'preview',currentImage:image,caddyPath:caddy,caddyContainer:'fixture'},options).rolledBack,true);assert.equal(readFileSync(caddy,'utf8'),old);assert(calls.some(args=>args.includes('reload')))}
  assert(!existsSync(caddy+'.cloud-mail.lock'),'cooperating lock released on failure/success');
 }finally{rmSync(root,{recursive:true,force:true})}
});

test('the exact read-only rollback probe rejects an owner that a previous scheduler would restart',()=>{
 const root=mkdtempSync(join(tmpdir(),'cm-suspended-'));
 const file=join(root,'mail.sqlite'), caddy=join(root,'Caddyfile');
 const image=`ghcr.io/example/mail@sha256:${'a'.repeat(64)}`;
 const config={privateRoot:root,target:'preview',currentImage:image,caddyPath:caddy,caddyContainer:'fixture'};
 const db=new DatabaseSync(file);
 try {
  db.exec(`PRAGMA user_version=1;
    CREATE TABLE accounts(owner_id TEXT,status TEXT);
    INSERT INTO accounts VALUES ('one','active'),('two','active');`);
  writeFileSync(caddy,'current');
  writeFileSync(join(root,'Caddyfile.previous'),'old');
  writeFileSync(join(root,'release.env'),'original');
  writeFileSync(join(root,'rollout.json'),JSON.stringify({target:'preview',image,previousImage:image,caddyBefore:sha256('old'),caddyAfter:sha256('current')}));
  const calls=[];
  let probe;
  const options={apply:true,checkPrivate:path=>privatePath(path),runCommand:(program,args)=>{
   calls.push(args[0]);
   if(args[0]!=='run')return Buffer.alloc(0);
   assert.ok(args.includes('--read-only'));
   assert.ok(args.some(a=>a.endsWith(':/data:ro')));
   assert.equal(args.at(-1),'/data/mail.sqlite');
   probe=()=>execFileSync(process.execPath,['-e',args.at(-2),file],{stdio:['ignore','pipe','pipe']});
   return probe();
  }};
  db.exec("CREATE TABLE owner_state(owner_id TEXT,suspended INTEGER);INSERT INTO owner_state VALUES ('one',1)");
  assert.throws(()=>rollback(config,options),/ROLLBACK_WOULD_RESUME_SUSPENDED_OWNER/);
  assert.deepEqual(calls,['run']);
  assert.equal(readFileSync(join(root,'release.env'),'utf8'),'original');
  assert.equal(readFileSync(caddy,'utf8'),'current');
  assert.equal(existsSync(caddy+'.cloud-mail.lock'),false);
  db.exec("UPDATE accounts SET status='paused' WHERE owner_id='one'");
  assert.equal(probe().toString(),'OK');
  db.exec('DROP TABLE owner_state');
  assert.equal(probe().toString(),'OK');
  db.exec('PRAGMA user_version=2');
  assert.throws(probe);
 } finally {db.close();rmSync(root,{recursive:true,force:true})}
});
