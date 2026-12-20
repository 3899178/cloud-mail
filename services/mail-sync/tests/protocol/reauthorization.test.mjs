import test from 'node:test';
import assert from 'node:assert/strict';
import { signGatewayAssertion } from '../../../../shared/unified-mail/index.mjs';
import { fixture, owner, ingest } from '../core/helpers.mjs';
import { imapFixture, smtpFixture, starttlsFixture } from './fixtures.mjs';
import { createSyncApp } from '../../src/app.mjs';
import { createProviderRegistry } from '../../src/providers/registry.mjs';
import { createImapSession } from '../../src/providers/imap.mjs';
import { createMailService } from '../../src/sync/service.mjs';

async function setup(t, sessionFactory) {
  const { store, options } = await fixture(t);
  const a = store.accounts.create(owner, { provider: 'gmail', address: 'fixture@example.test' });
  store.credentials.replaceProtocol(owner, a.id, { authType: 'oauth' }, { refreshToken: 'original' });
  store.accounts.setStatus(owner, a.id, 'active');
  ingest(store, owner, a.id);
  const registry = createProviderRegistry({ store, sessionFactory });
  const gatewayKey = new Uint8Array(32).fill(9);
  const app = createSyncApp({ store, registry, gatewayKey, clock: options.clock });
  t.after(() => app.services.close());
  const snapshot = () => ({
    account: store.accounts.get(owner, a.id),
    protocol: store.credentials.get(owner, a.id, 'protocol'),
    oauth: store.credentials.get(owner, a.id, 'oauth'),
    checkpoint: store.checkpoints.get(owner, a.id, 'Archive'),
    list: store.messages.list(owner),
  });
  async function request(action = 'credentials', config, signal, password = 'candidate-only') {
    const path = '/v1/accounts/' + a.id + '/' + action;
    const method = action === 'credentials' ? 'PUT' : 'POST';
    const body = method === 'PUT' ? JSON.stringify({ password, config }) : '';
    const token = await signGatewayAssertion({ key: gatewayKey, ownerId: owner, path, method, body, now: options.clock() });
    return app.request(path, { method, body: body || undefined, signal, headers: { 'x-gateway-assertion': token } });
  }
  return { store, app, a, snapshot, request };
}

test('password replacement checks fresh IMAP and SMTP sessions, keeps old OAuth on refusal, and never sends', async t => {
  const imap = await imapFixture(t);
  const smtp = await smtpFixture(t);
  const starttls = await starttlsFixture(t);
  const logins = [];
  const { store, a, snapshot, request, app } = await setup(t, async options => {
    logins.push(await options.auth());
    return createImapSession({ ...options, tlsOptions: { ca: imap.ca },
      endpointResolver: async ({ port }) => ({ host: '127.0.0.1', port: port === 993 ? imap.port : port === 465 ? smtp.port : starttls.port, servername: 'fixture.test' }) });
  });
  let cleared = 0;
  app.services.uploads.clearAccount = async () => { cleared++; };
  const before = snapshot();
  for (const endpoint of [imap, smtp]) {
    endpoint.state.authFailure = true;
    const response = await request();
    assert.deepEqual(await response.json(), { error: { code: 'AUTH_REQUIRED' } });
    assert.equal(response.status, 401);
    assert.deepEqual(snapshot(), before);
    assert.equal(cleared, 0);
    endpoint.state.authFailure = false;
  }
  const response = await request('credentials', {
    imap: { host: 'fixture.test', port: 993, secure: true },
    smtp: { host: 'fixture.test', port: 587, requireTLS: true },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).account.status, 'pending');
  assert.equal(cleared, 1);
  assert.equal(imap.state.connections, 3);
  assert.equal(starttls.state.tlsAuth, 1);
  assert.equal(starttls.state.plaintextAuth, 0);
  assert.deepEqual([...smtp.state.received, ...starttls.state.received], []);
  assert.ok(logins.every(v => v.user === a.address && v.pass === 'candidate-only'));
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'protocol')).password, 'candidate-only');
  assert.throws(() => store.credentials.get(owner, a.id, 'oauth'), { code: 'NOT_FOUND' });
  assert.deepEqual(store.checkpoints.get(owner, a.id, 'Archive'), before.checkpoint);
  assert.deepEqual(store.messages.list(owner), before.list);
});

test('OAuth consent alone cannot replace a working password when the mailbox rejects the new token', async t => {
  const { store, options } = await fixture(t);
  const a = store.accounts.create(owner, { provider: 'gmail', address: 'fixture@example.test' });
  const previous = JSON.stringify({ authType: 'password', password: 'original' });
  store.credentials.set(owner, a.id, 'protocol', previous);
  store.accounts.setStatus(owner, a.id, 'active');
  const clients = { gmail: { clientId: 'fixture', clientSecret: 'fixture', redirectUri: 'https://mail.example.test/callback' } };
  const attempts = [];
  let reject = true;
  const registry = createProviderRegistry({ store, sessionFactory: async ({ auth }) => {
    attempts.push(await auth());
    if (reject) throw Object.assign(new Error('candidate-secret'), { authenticationFailed: true });
    return { close: async () => {}, verifySmtp: async () => true };
  } });
  const service = createMailService({ store, clock: options.clock, registry, clients,
    oauthFetcher: async () => Response.json({ access_token: 'candidate-secret', refresh_token: 'rotated', expires_in: 3600 }) });
  t.after(() => service.close());
  const start = async () => new URL((await service.oauth.start(owner, a.id)).authorizationUrl).searchParams.get('state');
  const state = await start();
  await assert.rejects(service.oauth.complete(owner, { state, code: 'valid' }), { code: 'AUTH_REQUIRED' });
  assert.deepEqual(attempts, [{ user: a.address, accessToken: 'candidate-secret' }]);
  assert.throws(() => service.oauth.resolve(state), { code: 'UNAUTHORIZED' });
  assert.equal(store.credentials.get(owner, a.id, 'protocol'), previous);
  assert.throws(() => store.credentials.get(owner, a.id, 'oauth'), { code: 'NOT_FOUND' });
  assert.equal(store.accounts.get(owner, a.id).status, 'active');
  reject = false;
  await service.oauth.complete(owner, { state: await start(), code: 'valid' });
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'protocol')).authType, 'oauth');
  assert.equal(store.accounts.get(owner, a.id).status, 'pending');
});

test('a slower password probe cannot overwrite a later verified replacement', { timeout: 5000 }, async t => {
  const probing = Promise.withResolvers();
  const closed = [];
  const { store, a, request } = await setup(t, async ({ auth, signal }) => {
    const { pass } = await auth();
    return {
      async verifySmtp() {
        if (pass === 'older') {
          probing.resolve();
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        }
        return true;
      },
      async close() { closed.push(pass); },
    };
  });
  const older = request('credentials', undefined, undefined, 'older');
  await probing.promise;
  const newer = await request('credentials', undefined, undefined, 'newer');
  assert.equal(newer.status, 200);
  assert.equal((await older).status, 503);
  assert.deepEqual(closed, ['newer', 'older']);
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'protocol')).password, 'newer');
});

test('an intervening OAuth replacement wins over a stale password probe', async t => {
  const { store, a, request } = await setup(t, async () => ({
    async verifySmtp() {
      store.credentials.replaceProtocol(owner, a.id, { authType: 'oauth' }, { refreshToken: 'rotated' });
      return true;
    },
    async close() {},
  }));
  assert.equal((await request()).status, 503);
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'oauth')).refreshToken, 'rotated');
  assert.equal(JSON.parse(store.credentials.get(owner, a.id, 'protocol')).authType, 'oauth');
});

test('a cancelled or paused candidate cannot overwrite credentials or silently resume the mailbox', { timeout: 5000 }, async t => {
  for (const action of ['cancel', 'pause']) await t.test(action, async t => {
    const started = Promise.withResolvers();
    const gate = Promise.withResolvers();
    let closed = 0;
    const { snapshot, request } = await setup(t, async ({ signal }) => {
      started.resolve(signal);
      await gate.promise;
      return { close: async () => { closed++; }, verifySmtp: async () => {} };
    });
    const before = snapshot();
    const controller = new AbortController();
    const pending = request('credentials', undefined, controller.signal);
    const signal = await started.promise;
    const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    const pause = action === 'pause' ? request('pause') : controller.abort();
    await aborted;
    gate.resolve();
    assert.equal((await pending).status, 503);
    assert.equal(closed, 1);
    if (pause) {
      assert.equal((await pause).status, 200);
      before.account.status = 'paused';
      assert.equal((await request()).status, 409);
    }
    assert.deepEqual(snapshot(), before);
  });
});
