import assert from 'node:assert/strict';
import test from 'node:test';
import { createSession } from '../src/auth/session-core.mjs';
import { createNativeDeviceBridge } from '../src/auth/native-device.mjs';

const challenge = { type: 'challenge', id: 'local-request', challenge: 'a'.repeat(43) };
function fixture(fetcher) {
  const sent = [];
  const session = createSession({
    storage: { getItem: () => null, removeItem() {} },
    fetcher,
    base: '/api',
    onInvalidated: () => native.invalidate(),
  });
  session.authenticated = true;
  session.csrfToken = 'current-csrf';
  const native = createNativeDeviceBridge({ session, fetcher, send: message => sent.push(message) });
  return { session, native, sent };
}

test('native challenge uses the current web session and sends only the signed enrollment code', async () => {
  const { native, sent } = fixture(async (path, options) => {
    assert.equal(path, '/api/devices/enrollments');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers['X-CSRF-Token'], 'current-csrf');
    assert.deepEqual(JSON.parse(options.body), { label: 'Cloud Mail Android', challenge: 'a'.repeat(43) });
    return Response.json({ code: 200, data: { code: 'signed-one-time-code' } }, { status: 201 });
  });
  await native.handle(JSON.stringify(challenge));
  assert.deepEqual(sent, [{ type: 'exchange', id: 'local-request', code: 'signed-one-time-code' }]);
});

test('logout invalidates the device before an in-flight web enrollment can complete', async () => {
  let release;
  const { session, native, sent } = fixture(() => new Promise(resolve => { release = resolve; }));
  const pending = native.handle(JSON.stringify(challenge));
  session.reset();
  release(Response.json({ code: 200, data: { code: 'stale-binding' } }, { status: 201 }));
  await pending;
  assert.deepEqual(sent, [{ type: 'invalidate' }]);
});

test('invalid messages and an expired web session cannot create an enrollment', async () => {
  const { session, native, sent } = fixture(() => assert.fail('unexpected enrollment'));
  session.authenticated = false;
  await native.handle(JSON.stringify({ type: 'challenge', id: 'untrusted', challenge: '<invalid>' }));
  await native.handle(JSON.stringify(challenge));
  assert.deepEqual(sent, [{ type: 'reject', id: 'local-request', error: 'LOGIN_REQUIRED' }]);
});

test('an empty HTTP 401 at startup or device enrollment invalidates the device before parsing JSON', async () => {
  for (const route of ['bootstrap', 'enroll']) {
    const { session, native, sent } = fixture(async () => new Response(null, { status: 401 }));
    if (route === 'bootstrap') await session.bootstrap();
    else await native.handle(JSON.stringify(challenge));
    assert.equal(session.authenticated, false);
    assert.equal(session.csrfToken, null);
    assert.deepEqual(sent, [{ type: 'invalidate' }]);
  }
});

test('a stale 401 arriving after another owner signs in cannot revoke that owner', async () => {
  for (const route of ['bootstrap', 'enroll']) {
    let finish;
    const { session, native, sent } = fixture(async url => {
      if (url.endsWith('/session/exchange')) return Response.json({ code: 200, data: { csrfToken: 'new' } });
      return new Promise(resolve => { finish = resolve; });
    });
    const pending = (route === 'bootstrap' ? session.bootstrap() : native.handle(JSON.stringify(challenge))).catch(e => e);
    await session.adopt('new-test-session');
    finish(new Response(null, { status: 401 }));
    await pending;
    assert.equal(session.authenticated, true);
    assert.equal(session.csrfToken, 'new');
    assert.deepEqual(sent, [{ type: 'invalidate' }]);
  }
});

test('temporary profile fetch errors clear private web state but do not unbind the phone', async () => {
  const { createOwnerSession } = await import('../src/auth/owner-session.mjs');
  for (const failure of [{ code: 'ERR_NETWORK' }, { code: 'ECONNABORTED' }, { response: { status: 503 } }, { response: { status: 401 } }]) {
    const { session, sent } = fixture(async () => Response.json({ code: 200, data: { csrfToken: 'restored' } }));
    const userStore = { user: {}, $reset() { this.user = {}; } };
    const cache = { $reset() { this.body = null; } };
    const owner = createOwnerSession({
      session, router: {}, userStore, accountStore: { $reset() {} }, caches: [cache], routesFor: () => [],
    });
    const old = session.lease();
    await assert.rejects(owner.load(async () => {
      cache.body = 'private';
      throw failure;
    }));
    assert.equal(cache.body, null);
    assert.equal(old.current(), false);
    assert.equal(session.authenticated, false);
    assert.equal(session.csrfToken, null);
    assert.deepEqual(sent, failure.response?.status === 401 ? [{ type: 'invalidate' }] : []);
    await session.bootstrap();
    assert.equal(session.csrfToken, 'restored');
  }
});

test('logout clears web caches and invalidates the device even when legacy storage is unavailable', () => {
  const sent = [];
  const session = createSession({
    storage: { removeItem() { throw new Error('storage inaccessible'); } },
    onInvalidated: () => sent.push('device'),
  });
  session.onReset = () => sent.push('cache');
  session.reset();
  assert.deepEqual(sent, ['device', 'cache']);
});
