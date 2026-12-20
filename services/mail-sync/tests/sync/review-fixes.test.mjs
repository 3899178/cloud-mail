import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fixture, account, owner, ingest } from '../core/helpers.mjs';
import { signGatewayAssertion } from '../../../../shared/unified-mail/index.mjs';
import { createSyncApp } from '../../src/app.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';
import { createOAuth } from '../../src/providers/oauth.mjs';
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
test('failed-sweep hydration identities survive move, UID reset, deletion and restart without duplicates', async t => {
  for (const mode of ['move', 'reset', 'delete']) await t.test(mode, async t => {
    const { store, options } = await fixture(t); const a = account(store); const time = a.createdAt + 1;
    let validity = '1'; let broken = true;
    const data = new Map([['INBOX', [{ id: '1', key: 'identical', receivedAt: time, unread: true }, { id: '2', key: 'identical', receivedAt: time, unread: true }]], ['Archive', [{ id: '3', key: 'fail', receivedAt: time, unread: true }]]]);
    const registry = { async open() { return { folders: async () => [{ id: 'INBOX', kind: 'inbox' }, { id: 'Archive', kind: 'archive' }], snapshot: async folder => ({ uidValidity: validity, cursor: 'end', messages: data.get(folder) }), fetch: async (folder, m) => { if (m.key === 'fail' && broken) throw Error('fixture failure'); return Readable.from([Buffer.from(`Message-ID: <${m.key}@example.test>\r\nSubject: ${m.key}\r\n\r\noriginal`)]); }, close: async () => {} }; } };
    await createSyncEngine({ store, registry }).syncAccount({ ownerId: owner, accountId: a.id });
    const refs = store.messages.list(owner).items.map(m => m.ref).sort(); assert.equal(refs.length, 2); assert.equal(store.checkpoints.get(owner, a.id, 'INBOX'), null);
    store.close(); const { openStore } = await import('../../src/core/store.mjs'); const reopened = openStore(options); const close = store.close; store.close = () => { reopened.close(); close(); };
    broken = false; data.set('INBOX', []); data.set('Archive', mode === 'delete' ? [] : [{ id: '9', key: 'identical', receivedAt: time, unread: true }, { id: '10', key: 'identical', receivedAt: time, unread: true }]);
    if (mode === 'reset') validity = '2';
    assert.equal((await createSyncEngine({ store: reopened, registry }).syncAccount({ ownerId: owner, accountId: a.id })).status, 'active');
    assert.deepEqual(reopened.messages.list(owner).items.map(m => m.ref).sort(), mode === 'delete' ? [] : refs);
    assert.throws(() => reopened.sources.prune(owner, a.id, 'not-a-completed-sweep'), { code: 'INCOMPLETE_SWEEP' });
  });
});
test('unbind closes admission before invalidate waits and cannot delete an admitted send ledger', async t => {
  const invalidateStarted = deferred(); const releaseInvalidate = deferred(); let sends = 0;
  const registry = { async invalidate() { invalidateStarted.resolve(); await releaseInvalidate.promise; }, async open() { return { async send() { sends++; return { accepted: true }; }, close: async () => {} }; } };
  const { a, store, request } = await setup(t, registry);
  const removing = request(`/v1/accounts/${a.id}`, 'DELETE'); await invalidateStarted.promise;
  const late = await request('/v1/send', 'POST', { accountId: a.id, kind: 'send', message: { to: ['target@example.test'], text: 'late' } });
  releaseInvalidate.resolve(); await removing;
  assert.equal(late.status, 503); assert.equal(sends, 0); assert.equal(store.accounts.list(owner).length, 0);
});
test('pause waits admitted send, blocks new sends, and preserves uncertain result before unbind', async t => {
  const sendStarted = deferred(); const finishSend = deferred(); let sends = 0;
  const registry = { async invalidate() {}, async open() { return { async send() { sends++; sendStarted.resolve(); await finishSend.promise; throw Error('acceptance unknown'); }, close: async () => {} }; } };
  const { a, store, request } = await setup(t, registry);
  const sending = request('/v1/send', 'POST', { accountId: a.id, kind: 'send', message: { to: ['target@example.test'], text: 'first' } }); await sendStarted.promise;
  let drained = false; const pause = request(`/v1/accounts/${a.id}/pause`).then(r => { drained = true; return r; });
  while (store.accounts.get(owner, a.id).status !== 'paused') await turn();
  const timeout = setTimeout(() => finishSend.resolve(), 100);
  const late = await request('/v1/send', 'POST', { accountId: a.id, kind: 'send', message: { to: ['target@example.test'], text: 'late' } });
  clearTimeout(timeout);
  const wasDrained = drained;
  finishSend.resolve(); const result = await (await sending).json(); await pause;
  assert.equal(late.status, 503); assert.equal(wasDrained, false);
  assert.equal(result.operation.state, 'uncertain'); assert.equal(store.operations.get(owner, result.operation.id).state, 'uncertain'); assert.equal(sends, 1);
});
test('unbind cannot return removed while an already submitted send is awaiting its source outcome', async t => {
  const started = deferred(); const finish = deferred();
  const registry = { async invalidate() {}, async open() { return { async send() { started.resolve(); await finish.promise; return { accepted: true }; }, close: async () => {} }; } };
  const { a, store, request } = await setup(t, registry);
  const sending = request('/v1/send', 'POST', { accountId: a.id, kind: 'send', message: { to: ['target@example.test'], text: 'submitted' } }); await started.promise;
  let removed = false; const deleting = request(`/v1/accounts/${a.id}`, 'DELETE').then(r => { removed = true; return r; });
  await turn(); await turn(); assert.equal(removed, false); assert.equal(store.accounts.get(owner, a.id).id, a.id);
  assert.equal(store.operations.list(owner)[0].state, 'running');
  const late = await request('/v1/send', 'POST', { accountId: a.id, kind: 'send', message: { to: ['target@example.test'], text: 'late' } });
  finish.resolve(); const sent = await sending; const deletion = await deleting;
  assert.equal(late.status, 503); assert.equal(sent.status, 200); assert.equal((await sent.json()).operation.state, 'succeeded'); assert.equal((await deletion.json()).removed, true);
});
test('OAuth exchange/refresh cannot write through a concurrent pause or credential transition', async t => {
  for (const mode of ['complete', 'refresh']) await t.test(mode, async t => {
    const { store, app, request } = await setup(t, { async invalidate() {} });
    const a = store.accounts.create(owner, { id: 'google-race', provider: 'gmail', address: 'google@example.test' });
    const started = deferred(); const finish = deferred();
    app.services.oauth = createOAuth({ store, lifecycle: app.services.lifecycle, clients: { gmail: { clientId: 'own-test-client', clientSecret: 'test-secret', redirectUri: 'https://mail.example.test/callback' } }, fetcher: async () => { started.resolve(); await finish.promise; return new Response(JSON.stringify({ access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 3600 })); } });
    let work;
    if (mode === 'complete') {
      const response = await request(`/v1/accounts/${a.id}/oauth/start`); const start = await response.json(); const state = new URL(start.authorizationUrl).searchParams.get('state');
      work = request('/v1/oauth/complete', 'POST', { state, code: 'test-code' });
    } else {
      store.credentials.set(owner, a.id, 'oauth', JSON.stringify({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 0 }));
      work = app.services.oauth.auth(owner, a.id).catch(error => error.code);
    }
    await started.promise; let paused = false;
    const pause = request(`/v1/accounts/${a.id}/pause`).then(r => { paused = true; return r; });
    while (store.accounts.get(owner, a.id).status !== 'paused') await turn();
    const blocked = await request(`/v1/accounts/${a.id}/credentials`, 'PUT', { authType: 'oauth' });
    const blockedStart = await request(`/v1/accounts/${a.id}/oauth/start`);
    assert.equal(blocked.status, 503); assert.equal(blockedStart.status, 503); assert.equal(paused, false);
    finish.resolve(); const result = await work; await pause;
    assert.equal(mode === 'complete' ? result.status : result, mode === 'complete' ? 503 : 'BUSY');
    assert.equal(store.accounts.get(owner, a.id).status, 'paused');
    if (mode === 'complete') assert.throws(() => store.credentials.get(owner, a.id, 'oauth'), { code: 'NOT_FOUND' });
    else assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'oauth')).accessToken, 'old-access');
  });
});
test('credential replacement closes admission during drain and only the new generation writes', async t => {
  const started = deferred(); const finish = deferred(); let sends = 0;
  const registry = { async verifyCredentials() {}, async invalidate() { started.resolve(); await finish.promise; }, async open() { sends++; return { send: async () => ({ accepted: true }), close: async () => {} }; } };
  const { a, store, request } = await setup(t, registry);
  const replacing = request(`/v1/accounts/${a.id}/credentials`, 'PUT', { password: 'new-secret', config: { imap: { host: 'mail.example.test', port: 993, secure: true }, smtp: { host: 'mail.example.test', port: 465, secure: true } } }); await started.promise;
  const late = await request('/v1/send', 'POST', { accountId: a.id, kind: 'send', message: { to: ['target@example.test'], text: 'late' } });
  finish.resolve(); assert.equal((await replacing).status, 200); assert.equal(late.status, 503); assert.equal(sends, 0);
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'protocol')).password, 'new-secret');
});
test('download is bounded/backpressured, rejects a third active transfer, and cancel releases capacity', async t => {
  const { a, store, request } = await setup(t, { async invalidate() {} }); ingest(store);
  const ref = store.messages.list(owner).items[0].ref; const bytes = Buffer.alloc(2 * 1024 * 1024, 7);
  const attachment = await store.attachments.put(owner, ref, { filename: 'file.bin', contentType: 'application/octet-stream', chunks: [bytes] });
  store.attachments.read = async () => { throw Error('whole-file read forbidden'); };
  let yielded = 0; let closed = 0; const original = store.attachments.stream;
  store.attachments.stream = (...args) => Readable.from((async function* () { try { for await (const chunk of original(...args)) { yielded++; yield chunk; } } finally { closed++; } })());
  const path = `/v1/messages/${ref}/attachments/${attachment.id}`;
  const first = await request(path, 'GET'); assert.equal(first.status, 200, 'download must use a stream');
  await turn(); assert.ok(yielded <= 3, 'unread response must not consume the whole attachment');
  const second = await request(path, 'GET'); const third = await request(path, 'GET'); assert.equal(third.status, 503);
  await first.body.cancel(); await second.body.cancel(); await turn(); assert.equal(closed, 2);
  const after = await request(path, 'GET'); const reader = after.body.getReader(); const chunks = [];
  for (;;) { const { done, value } = await reader.read(); if (done) break; assert.ok(value.byteLength <= 65536); chunks.push(value); }
  assert.deepEqual(Buffer.concat(chunks), bytes);
  const abort = new AbortController(); const disconnected = await request(path, 'GET', undefined, abort.signal); abort.abort(); await turn();
  await disconnected.body.cancel().catch(() => {}); const final = await request(path, 'GET'); assert.equal(final.status, 200); await final.body.cancel();
});

test('OAuth intent, cancellation, and failed exchange preserve an active Gmail password binding', async t => {
  const { store, app, request } = await setup(t, { async verifyCredentials() {}, async invalidate() {} });
  const a = store.accounts.create(owner, { id: 'google-active', provider: 'gmail', address: 'fixture@example.test' });
  const path = '/v1/accounts/' + a.id;
  const password = JSON.stringify({ authType: 'password', password: 'fixture-only' });
  store.credentials.set(owner, a.id, 'protocol', password);
  store.accounts.setStatus(owner, a.id, 'active');
  let success = false;
  app.services.oauth = createOAuth({
    store, lifecycle: app.services.lifecycle, verify: async () => {},
    clients: { gmail: { clientId: 'test', clientSecret: 'fixture', redirectUri: 'https://mail.example.test/callback' } },
    fetcher: async () => success
      ? Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 })
      : Response.json({ error: 'invalid_grant' }, { status: 400 }),
  });
  const check = () => {
    assert.equal(store.accounts.get(owner, a.id).status, 'active');
    assert.equal(store.credentials.get(owner, a.id, 'protocol'), password);
    assert.throws(() => store.credentials.get(owner, a.id, 'oauth'), { code: 'NOT_FOUND' });
  };
  const start = async () => {
    const result = await (await request(path + '/oauth/start')).json();
    return new URL(result.authorizationUrl).searchParams.get('state');
  };
  // Previously deployed clients send this PUT before requesting the consent URL.
  assert.equal((await request(path + '/credentials', 'PUT', { authType: 'oauth' })).status, 200);
  check();
  const cancelled = await start();
  check();
  const failed = await start();
  assert.throws(() => app.services.oauth.resolve(cancelled), { code: 'UNAUTHORIZED' });
  await assert.rejects(app.services.oauth.complete(owner, { state: failed, code: 'bad' }), { code: 'AUTH_REQUIRED' });
  check();
  const stale = await start();
  await request(path + '/credentials', 'PUT', { authType: 'password', password: 'new-fixture' });
  assert.throws(() => app.services.oauth.resolve(stale), { code: 'UNAUTHORIZED' });
  success = true;
  const state = await start();
  await app.services.oauth.complete(owner, { state, code: 'valid' });
  const protocol = JSON.parse(store.credentials.get(owner, a.id, 'protocol'));
  assert.equal(protocol.authType, 'oauth');
  assert.equal(protocol.password, undefined);
  assert.equal(protocol.config.imap.host, 'imap.gmail.com');
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'oauth')).accessToken, 'new-access');
});

test('new OAuth consent supersedes an older exchange and refresh for the same account', async t => {
  const { store, options } = await fixture(t);
  const a = store.accounts.create(owner, { provider: 'gmail', address: 'race@example.test' });
  const refresh = deferred();
  const exchange = deferred();
  const oauth = createOAuth({
    store, clock: options.clock, verify: async () => {},
    clients: { gmail: { clientId: 'test', clientSecret: 'fixture', redirectUri: 'https://mail.example.test/callback' } },
    fetcher: async (_, init) => {
      const form = new URLSearchParams(init.body);
      if (form.get('grant_type') === 'refresh_token') await refresh.promise;
      if (form.get('code') === 'old') await exchange.promise;
      const label = form.get('code') || 'late-refresh';
      return Response.json({ access_token: label, refresh_token: label, expires_in: 3600 });
    },
  });
  store.credentials.set(owner, a.id, 'oauth', JSON.stringify({ accessToken: 'old', refreshToken: 'old', expiresAt: 0 }));
  const start = async () => new URL((await oauth.start(owner, a.id)).authorizationUrl).searchParams.get('state');
  const refreshing = oauth.auth(owner, a.id);
  const older = oauth.complete(owner, { state: await start(), code: 'old' });
  await turn();
  await oauth.complete(owner, { state: await start(), code: 'current' });
  exchange.resolve();
  await assert.rejects(older, { code: 'UNAUTHORIZED' });
  refresh.resolve();
  await assert.rejects(refreshing, { code: 'BUSY' });
  assert.equal((await oauth.auth(owner, a.id)).accessToken, 'current');
});

test('pause drops queued reconnect and send before unrelated connections finish', async t => {
  let opens = 0;
  const { app, a, request, store } = await setup(t, {
    async open() { opens++; throw Error('unexpected open'); }, async invalidate() {},
  });
  const { limits, engine, actions } = app.services;
  const gate = deferred();
  const busy = [limits.reconnect(() => gate.promise), limits.reconnect(() => gate.promise)];
  const pair = { ownerId: owner, accountId: a.id };
  const pending = Promise.allSettled([
    engine.syncAccount(pair),
    actions.execute({ ...pair, kind: 'send', message: { to: ['test@example.test'] } }),
  ]);
  const pause = request('/v1/accounts/' + a.id + '/pause');
  while (store.accounts.get(owner, a.id).status !== 'paused') await turn();
  try {
    const result = await Promise.race([pause, turn().then(() => null)]);
    assert.equal(result?.status, 200);
    assert.deepEqual((await pending).map(r => r.reason?.code), ['BUSY', 'BUSY']);
    assert.deepEqual(store.operations.list(owner), []);
    assert.equal(opens, 0);
  } finally {
    gate.resolve();
    await Promise.all([...busy, pending, pause]);
    await app.services.close();
  }
});

test('unbind drops queued MIME work before another mailbox finishes parsing', async t => {
  const ready = deferred(), gate = deferred();
  let fetches = 0;
  const { app, a, request, store } = await setup(t, {
    async invalidate() {},
    async open() { return {
      folders: async () => [{ id: 'INBOX', kind: 'inbox' }],
      snapshot: async () => ({ uidValidity: '1', cursor: '1', messages: [
        { id: '1', key: 'new', receivedAt: a.createdAt + 1, unread: true },
      ] }),
      fetch: async () => { fetches++; throw Error('unexpected fetch'); },
      close: async () => {},
    }; },
  });
  const { limits, engine } = app.services;
  const parse = limits.parse;
  const busy = parse(() => gate.promise);
  limits.parse = (...args) => { ready.resolve(); return parse(...args); };
  const sync = engine.syncAccount({ ownerId: owner, accountId: a.id });
  await ready.promise;
  const remove = request('/v1/accounts/' + a.id, 'DELETE');
  try {
    const result = await Promise.race([remove, new Promise(resolve => setTimeout(resolve, 500, null))]);
    assert.equal(result?.status, 200);
    assert.equal(store.accounts.list(owner).length, 0);
    assert.equal(fetches, 0);
  } finally {
    gate.resolve();
    await Promise.all([busy, sync, remove]);
    await app.services.close();
  }
});
