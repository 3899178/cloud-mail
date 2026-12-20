import { createSession } from '../../../mail-vue/src/auth/session-core.mjs';
import { createNativeDeviceBridge } from '../../../mail-vue/src/auth/native-device.mjs';
import { createOwnerSession } from '../../../mail-vue/src/auth/owner-session.mjs';
import Kv from '../../src/const/kv-const';
import jwt from '../../src/utils/jwt-utils';
import { it, expect } from 'vitest';
import worker from '../../src/index';
import app from '../../src/hono/webs';
import { fixture, auth, env } from '../fixture';
import feedMigration from '../../migrations/0001_unified_feed.sql?raw';
import { encodeSourceRef } from '../../../shared/unified-mail/index.mjs';

const origin = 'https://mail.example.test';
const invite = 'tenant-test-invite';
const password = 'test-only-password';

function request(path, { method = 'GET', body, headers = {} } = {}) {
  return app.request(origin + path, {
    method, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env);
}

function connectSyncFixture() {
  env.MAIL_SYNC_URL = 'https://tenant-fixture.example.test';
  env.MAIL_SYNC = { fetch: signed => {
    const url = new URL(signed.url);
    return fetch(new Request(`http://127.0.0.1:${env.TEST_SYNC_PORT}${url.pathname}${url.search}`, signed));
  } };
}

it('joins invitation and cookie login to a real sync service for five isolated tenants and 50 synthetic accounts', async () => {
  await fixture();
  await env.db.exec(feedMigration.replace(/^--.*$/gm, ''));
  connectSyncFixture();
  await env.db.prepare("INSERT INTO reg_key(code,count,role_id,expire_time) VALUES(?,5,1,'2099-01-01 00:00:00')").bind(invite).run();
  const register = (email, code) => request('/register', { method: 'POST', body: { email, password, code } });
  expect((await (await register('without-invite@example.test')).json()).code).not.toBe(200);

  const sessions = [];
  for (let id = 3; id <= 7; id++) {
    const email = `tenant-${id}@example.test`;
    expect((await (await register(email, invite)).json()).code).toBe(200);
    const login = await (await request('/login', { method: 'POST', body: { email, password } })).json();
    expect(login.code).toBe(200);
    const exchanged = await request('/session/exchange', { method: 'POST', headers: { Authorization: `Bearer ${login.data.token}` } });
    const cookie = exchanged.headers.get('Set-Cookie');
    expect(cookie).toMatch(/^__Host-cloud-mail=/);
    expect(cookie).toMatch(/; Secure/i);
    expect(cookie).toMatch(/; HttpOnly/i);
    const headers = { Cookie: cookie.split(';')[0], 'X-CSRF-Token': (await exchanged.json()).data.csrfToken };
    expect((await (await request('/session', { headers })).json()).data.userId).toBe(id);
    sessions.push({ id, headers });
    const alias = await env.db.prepare('SELECT account_id FROM account WHERE user_id=?').bind(id).first();
    await env.db.prepare('INSERT INTO email(user_id,account_id,subject,text,create_time) VALUES(?,?,?,?,?)')
      .bind(id, alias.account_id, `Local mail ${id}`, `Synthetic private body tenant-${id}`, '2026-10-27 09:00:00').run();
  }
  expect((await (await register('over-invite@example.test', invite)).json()).code).not.toBe(200);
  expect((await env.db.prepare('SELECT count FROM reg_key WHERE code=?').bind(invite).first()).count).toBe(0);

  for (const { id, headers } of sessions) {
    const other = id === 7 ? 3 : id + 1;
    const address = `tenant-${id}-10@example.test`;
    const body = { provider: 'imap', address, credentials: {
      authType: 'password', user: address, password: 'fixture-mailbox-secret',
      config: {
        imap: { host: 'imap.example.test', port: 993, secure: true },
        smtp: { host: 'smtp.example.test', port: 465, secure: true },
      },
    } };
    const wrongCsrf = { ...headers, 'X-CSRF-Token': sessions.find(user => user.id === other).headers['X-CSRF-Token'] };
    expect((await request('/external/accounts', { method: 'POST', headers: wrongCsrf, body })).status).toBe(403);
    const created = await request('/external/accounts', { method: 'POST', headers, body });
    expect(created.status).toBe(201);
    expect(await created.text()).not.toContain('fixture-mailbox-secret');
    const accounts = await (await request(`/external/accounts?ownerId=${other}`, { headers: { ...headers, 'X-Owner-Id': String(other) } })).json();
    expect(accounts.data.accounts).toHaveLength(10);
    expect(accounts.data.accounts.map(account => account.address).sort()).toEqual(
      Array.from({ length: 10 }, (_, slot) => `tenant-${id}-${slot + 1}@example.test`).sort(),
    );

    const search = '/unified/messages?searchField=body&search=tenant-';
    const feed = await (await request(search + id, { headers })).json();
    expect(feed.data.incomplete).toBe(false);
    expect(feed.data.items.map(item => item.subject).sort()).toEqual([`Local mail ${id}`, `Test mail ${id} slot 1`, `Test mail ${id} slot 2`]);
    expect((await (await request(search + other, { headers })).json()).data.items).toEqual([]);

    await env.db.prepare('UPDATE email SET unread=1 WHERE user_id=?').bind(id).run();
    const unread = (await (await request(search + id + '&readState=unread', { headers })).json()).data;
    expect(unread.incomplete).toBe(false);
    expect(unread.readState).toBe('unread');
    expect(unread.items.map(item => item.subject).sort()).toEqual([`Test mail ${id} slot 1`, `Test mail ${id} slot 2`]);

    const sharedRef = encodeSourceRef({ source: 'external', accountId: 'shared-account', id: 'shared-message' });
    const detail = await (await request('/unified/messages/' + sharedRef, { headers })).json();
    expect(detail.data.message.text).toBe(`Synthetic private body tenant-${id} slot-1`);
    const attachment = detail.data.message.attachments[0];
    const stream = await request(`/unified/messages/${sharedRef}/attachments/${attachment.id}`, { headers });
    expect(stream.headers.get('X-Cloud-Mail-Attachment-Size')).toBe(String(attachment.size));
    expect(stream.status).toBe(200);
    expect(await stream.text()).toBe(`test attachment tenant-${id} slot-1`);
  }

  const [one, two] = sessions;
  const prefs = '/external/accounts/shared-account/preferences';
  const changes = { alias:'收件提醒', group:'校园', pinned:true, revision:0 };
  const writePrefs = (headers, body=changes, path=prefs) => request(path, { method:'PUT', headers, body });
  expect((await writePrefs({...one.headers, 'X-CSRF-Token':two.headers['X-CSRF-Token']})).status).toBe(403);
  expect((await writePrefs(two.headers, changes, '/external/accounts/tenant-' + one.id + '-account-2/preferences')).status).toBe(404);
  expect((await writePrefs(one.headers, { ...changes, ownerId:two.id })).status).toBe(400);
  const updated = await writePrefs(one.headers);
  expect(updated.status).toBe(200);
  expect((await updated.json()).data.preferences).toEqual({ ...changes, revision:1 });
  expect((await writePrefs(one.headers)).status).toBe(409);
  for (const { id, headers } of sessions) {
    const {accounts:list,features} = (await (await request('/external/accounts', { headers })).json()).data;
    expect(features).toEqual({unreadFilter:true,sendLookup:true,verifyReplacement:true,preferences:true});
    const shared = list.find(a=>a.id==='shared-account');
    expect(shared.preferences.alias).toBe(id===one.id ? changes.alias : '');
    expect(shared.address).toBe('tenant-' + id + '-1@example.test');
  }
  // This pre-seeded account has no credentials. It exercises durable failed
  // operations without contacting a mail provider or sending a real email.
  const attempt = {source:'external', accountId:'shared-account', requestId:'same-attempt', kind:'send',
    message:{to:['recipient@example.test'],text:'synthetic'}};
  const submit = body => request('/unified/messages/send',{method:'POST',headers:one.headers,body});
  const first = await (await submit(attempt)).json();
  expect(first.data.operation.state).toBe('failed');
  const lookup = '/external/accounts/shared-account/requests/same-attempt';
  expect((await (await request(lookup,{headers:one.headers})).json()).data.operation.id).toBe(first.data.operation.id);
  expect((await request(lookup,{headers:two.headers})).status).toBe(404);
  expect((await (await submit(attempt)).json()).data.operation.id).toBe(first.data.operation.id);
  expect((await submit({...attempt,message:{...attempt.message,text:'different'}})).status).toBe(409);
  expect((await submit({...attempt,message:{...attempt.message,text:'猫'.repeat(22000)}})).status).toBe(413);
  const privateRef = encodeSourceRef({ source: 'external', accountId: `tenant-${one.id}-account-2`, id: 'shared-message' });
  const path = '/unified/messages/' + privateRef;
  const owned = await (await request(path, { headers: one.headers })).json();
  expect((await request(path, { headers: two.headers })).status).toBe(404);
  expect((await request(path + '/attachments/' + owned.data.message.attachments[0].id, { headers: two.headers })).status).toBe(404);
  expect((await request(path + '/trash', { method: 'POST', headers: two.headers })).status).toBe(404);
  expect((await request(path, { headers: one.headers })).status).toBe(200);
  expect((await request('/logout', { method: 'DELETE', headers: one.headers })).status).toBe(200);
  expect((await request('/external/accounts', { headers: one.headers })).status).toBe(401);
  expect((await request('/external/accounts', { headers: two.headers })).status).toBe(200);
});

it('binds Android notification access to the owner, device and web session', async () => {
  await fixture();
  connectSyncFixture();
  async function browser(id) {
    const bearer = `Bearer ${await auth(id)}`;
    const exchanged = await request('/session/exchange', { method: 'POST', headers: { Authorization: bearer } });
    const cookie = exchanged.headers.get('Set-Cookie').split(';')[0];
    return { Cookie: cookie, 'X-CSRF-Token': (await exchanged.json()).data.csrfToken };
  }
  const owner = await browser(1);
  const other = await browser(2);
  const verifier = '08135aab8bde8c3c16d1f48b746e25452cc785c724f677f409';
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const enrollPath = '/devices/enrollments';
  const exchangePath = '/devices/exchange';
  const enrollment = { label: 'Honor phone', challenge, ownerId: '2' };
  await env.db.prepare("INSERT INTO email(user_id,account_id,type,subject) VALUES(1,1,0,'pre-enrollment mail')").run();
  const enroll = headers => request(enrollPath, { method: 'POST', headers, body: enrollment });
  expect((await enroll({ Cookie: owner.Cookie })).status).toBe(403);
  const created = await enroll(owner);
  expect(created.status).toBe(201);
  expect(created.headers.get('Cache-Control')).toBe('no-store');
  const { code } = (await created.json()).data;
  const exchange = (code, verifier) => request(exchangePath, { method: 'POST', body: { code, verifier } });
  expect((await exchange(code, 'x'.repeat(43))).status).toBe(401);
  const exchanged = await exchange(code, verifier);
  expect(exchanged.status).toBe(201);
  expect((await exchange(code, verifier)).status).toBe(401);
  const { id, token, cursor } = (await exchanged.json()).data;
  const authorization = { Authorization: `Bearer ${token}` };
  expect((await request('/external/accounts', { headers: authorization })).status).toBe(401);
  expect((await request('/session', { headers: authorization })).status).toBe(401);
  expect((await request('/devices/' + id, { method: 'DELETE', headers: other })).status).toBe(404);
  const list = await (await request('/devices', { headers: owner })).json();
  expect(list.data.devices.map(device => device.id)).toContain(id);
  expect(JSON.stringify(list)).not.toContain(token);

  // Match the Android client, which has no browser cookie or Origin header.
  const poll = (checkpoint = cursor) => worker.fetch(new Request(origin + '/api/devices/notifications', {
    method: 'POST', headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cursor: checkpoint }),
  }), env, {});
  const baseline = await poll();
  expect(baseline.status).toBe(200);
  expect((await baseline.json()).data).toEqual({ unread: 0, cursor });
  expect(cursor.local).toBeGreaterThan(0);
  expect(cursor.external).toBeGreaterThan(0);
  const rewound = await request('/devices/notifications', {
    method: 'POST', body: { cursor: { local: 0, external: 0 } }, headers: authorization,
  });
  expect((await rewound.json()).data).toEqual({ unread: 0, cursor });
  await env.db.prepare("INSERT INTO email(user_id,account_id,type,subject) VALUES(1,1,0,'private mail'),(2,2,0,'another owner'),(1,1,1,'sent mail')").run();
  expect((await fetch('http://127.0.0.1:' + env.TEST_SYNC_PORT + '/__fixture/mixed-arrivals', { method: 'POST' })).status).toBe(204);
  const fresh = await poll();
  expect(fresh.status).toBe(200);
  const counts = (await fresh.json()).data;
  expect(Object.keys(counts).sort()).toEqual(['cursor', 'unread']);
  expect(counts.unread).toBe(3);
  expect(counts.cursor.local).toBeGreaterThan(cursor.local);
  expect(counts.cursor.external).toBeGreaterThan(cursor.external);
  expect((await (await poll()).json()).data).toEqual(counts);
  expect((await (await poll(counts.cursor)).json()).data).toEqual({ unread: 0, cursor: counts.cursor });
  expect((await request('/devices/' + id, { method: 'DELETE', headers: owner })).status).toBe(200);
  expect((await poll()).status).toBe(401);

  const secondCode = (await (await enroll(owner)).json()).data.code;
  const second = (await (await exchange(secondCode, verifier)).json()).data;
  // Keep a second browser session for the same owner, with its own phone.
  const sessionKey = Kv.AUTH_INFO + '1';
  const info = await env.kv.get(sessionKey, { type: 'json' });
  const siblingToken = crypto.randomUUID();
  info.tokens.push(siblingToken);
  await env.kv.put(sessionKey, JSON.stringify(info));
  const siblingBearer = await jwt.generateToken({ env }, { userId: 1, token: siblingToken });
  const siblingExchange = await request('/session/exchange', {
    method: 'POST', headers: { Authorization: 'Bearer ' + siblingBearer },
  });
  const sibling = {
    Cookie: siblingExchange.headers.get('Set-Cookie').split(';')[0],
    'X-CSRF-Token': (await siblingExchange.json()).data.csrfToken,
  };
  const siblingCode = (await (await enroll(sibling)).json()).data.code;
  const siblingDevice = (await (await exchange(siblingCode, verifier)).json()).data;
  const outstanding = (await (await enroll(owner)).json()).data.code;
  const signedOut = await request('/logout', { method: 'DELETE', headers: owner });
  expect(signedOut.status).toBe(200);
  const afterLogout = await request('/devices/notifications', {
    method: 'POST', body: { cursor: second.cursor }, headers: { Authorization: `Bearer ${second.token}` },
  });
  expect(afterLogout.status).toBe(401);
  const remaining = (await (await request('/devices', { headers: sibling })).json()).data.devices;
  expect(remaining.filter(device => !device.revokedAt).map(device => device.id)).toEqual([siblingDevice.id]);
  // Even when the web store returns its pre-logout snapshot, the service
  // must reject both the earlier device and an unclaimed enrollment.
  await env.kv.put(sessionKey, JSON.stringify(info));
  expect((await exchange(outstanding, verifier)).status).toBe(401);
  expect((await enroll(owner)).status).toBe(401);
  const nativePoll = device => request('/devices/notifications', {
    method: 'POST', body: { cursor: device.cursor }, headers: { Authorization: 'Bearer ' + device.token },
  });
  expect((await nativePoll(second)).status).toBe(401);
  expect((await nativePoll(siblingDevice)).status).toBe(200);
  expect((await request('/devices', { headers: other })).status).toBe(200);

  // A failed cleanup call must not keep a browser authenticated.
  env.MAIL_SYNC = { fetch: async () => { throw new Error('fixture unavailable'); } };
  const offlineLogout = await request('/logout', { method: 'DELETE', headers: sibling });
  expect((await offlineLogout.json()).code).toBe(200);
  expect(offlineLogout.headers.get('Set-Cookie')).toContain('Max-Age=0');
  expect((await request('/session', { headers: sibling })).status).toBe(401);
  connectSyncFixture();
  expect((await nativePoll(siblingDevice)).status).toBe(401);
});

it('keeps native polling across a profile outage and stops it after the cookie session ends', async () => {
  await fixture();
  connectSyncFixture();
  // Only the browser cookie jar and Android message transport are simulated.
  let cookie;
  const sent = [];
  const fetcher = async (path, init) => {
    const headers = new Headers(init.headers);
    headers.set('Origin', origin);
    if (cookie) headers.set('Cookie', cookie);
    const response = await worker.fetch(new Request(origin + path, { ...init, headers }), env, {});
    const set = response.headers.get('Set-Cookie');
    if (set) cookie = set.split(';')[0];
    return response;
  };
  const session = createSession({
    storage: { getItem: () => null, removeItem() {} }, base: '/api', fetcher,
    onInvalidated: () => bridge.invalidate(),
  });
  const bridge = createNativeDeviceBridge({ session, fetcher, send: message => sent.push(message) });
  const owner = createOwnerSession({
    session, router: {}, userStore: { $reset() {} }, accountStore: { $reset() {} }, caches: [], routesFor: () => [],
  });
  await auth(2);
  const info = await env.kv.get(Kv.AUTH_INFO + '2', { type: 'json' });
  const token = crypto.randomUUID();
  info.tokens = [token];
  await env.kv.put(Kv.AUTH_INFO + '2', JSON.stringify(info));
  await session.adopt('Bearer ' + await jwt.generateToken({ env }, { userId: 2, token }));
  expect(sent.splice(0)).toEqual([{ type: 'invalidate' }]);
  const verifier = 'v'.repeat(43);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const bind = () => bridge.handle(JSON.stringify({ type: 'challenge', id: 'test-phone', challenge }));
  await bind();
  expect(sent).toEqual([{ type: 'exchange', id: 'test-phone', code: expect.any(String) }]);
  const { code } = sent.shift();
  const exchange = await request('/devices/exchange', { method: 'POST', body: { code, verifier } });
  expect(exchange.status).toBe(201);
  const device = (await exchange.json()).data;
  const poll = () => worker.fetch(new Request(origin + '/api/devices/notifications', {
    method: 'POST', headers: { Authorization: 'Bearer ' + device.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cursor: device.cursor }),
  }), env, {});
  await expect(owner.load(async () => { throw { response: { status: 503 } }; })).rejects.toBeDefined();
  expect(session.authenticated).toBe(false);
  expect(sent).toEqual([]);
  expect((await poll()).status).toBe(200);
  await session.bootstrap();
  expect(session.authenticated).toBe(true);
  expect(sent).toEqual([]);
  // End the session elsewhere. The stale WebView first learns about it on the next bind.
  const logout = await request('/logout', { method: 'DELETE', headers: { Cookie: cookie, 'X-CSRF-Token': session.csrfToken } });
  expect(logout.status).toBe(200);
  await bind();
  expect(sent).toEqual([{ type: 'invalidate' }]);
  expect(session.authenticated).toBe(false);
  expect((await poll()).status).toBe(401);
});

it('suspends background access after a site ban and restores only the intended owner', async () => {
  await fixture();
  connectSyncFixture();
  const admin = {Authorization:'Bearer '+await auth(1)};
  const member = {Authorization:'Bearer '+await auth(2)};
  const ctx = {...env, admin:'u1@example.test', MAIL_SYNC:env.MAIL_SYNC, MAIL_SYNC_URL:env.MAIL_SYNC_URL};
  const change = (status,headers=admin) => app.request(origin+'/user/setStatus',{
    method:'PUT', headers:{...headers,Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({status,userId:2,ownerId:1})
  },ctx).then(r=>r.json());
  expect((await change(1,member)).code).toBe(403);
  const calls=[];
  const actual=env.MAIL_SYNC.fetch;
  ctx.MAIL_SYNC={fetch:async signed=>{
    calls.push(new URL(signed.url).pathname);
    return actual(signed);
  }};
  const retry = (headers=admin) => app.request(origin+'/user/retryOwnerSync',{
    method:'POST',headers:{...headers,Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({ownerId:1,suspended:false})
  },ctx).then(r=>r.json());
  const list = () => app.request(origin+'/user/list?num=1&size=10',{headers:admin},ctx).then(r=>r.json());
  const online=ctx.MAIL_SYNC;
  ctx.MAIL_SYNC={fetch:async()=>{ throw Error('simulated outage'); }};
  expect(await change(1)).toMatchObject({code:200,data:{syncPending:true}});
  expect((await request('/external/accounts',{headers:member})).status).toBe(401);
  const waiting=(await list()).data;
  expect(waiting.ownerSync.pending).toBe(1);
  expect(waiting.list.find(row=>row.userId===2).ownerSyncPending).toBe(true);
  expect(waiting.list.find(row=>row.userId===1).ownerSyncPending).toBe(false);
  expect(waiting.list.some(row=>'password' in row || 'salt' in row)).toBe(false);
  ctx.MAIL_SYNC=online;
  const outsider = {Authorization:'Bearer '+await auth(1)};
  const nonAdmin = {...ctx,admin:'other@example.test'};
  expect((await (await app.request(origin+'/user/retryOwnerSync',{method:'POST',headers:outsider},nonAdmin)).json()).code).toBe(403);
  const login=await request('/session/exchange',{method:'POST',headers:outsider});
  const cookie=login.headers.get('Set-Cookie').split(';')[0];
  expect((await retry({Cookie:cookie})).code).toBe(403);
  expect(calls).toEqual([]);
  expect(await retry({Cookie:cookie,'X-CSRF-Token':(await login.json()).data.csrfToken})).toMatchObject({code:200,data:{pending:0}});
  expect(calls).toEqual(['/v1/owner/state']);
  expect((await request('/external/accounts',{headers:outsider})).status).toBe(200);
  // Check the sync service separately from the site's own login denial.
  const {syncRequest}=await import('../../src/service/sync-gateway');
  const probe=()=>syncRequest({env:ctx},{ownerId:'2',method:'GET',path:'/v1/accounts'});
  await expect(probe()).rejects.toMatchObject({code:'UNAUTHORIZED'});
  expect((await change(0,outsider)).data).toBeNull();
  expect((await probe()).status).toBe(200);
  expect((await list()).data.ownerSync.pending).toBe(0);
  expect((await request('/external/accounts',{headers:{Authorization:'Bearer '+await auth(2)}})).status).toBe(200);
});
