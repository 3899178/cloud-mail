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
