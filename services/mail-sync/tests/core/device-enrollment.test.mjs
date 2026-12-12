import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { encodeSourceRef, signGatewayAssertion } from '../../../../shared/unified-mail/index.mjs';
import { createSyncApp } from '../../src/app.mjs';
import { openStore } from '../../src/core/store.mjs';
import { account, fixture, mail, owner } from './helpers.mjs';

const other = 'user-b';
const sessionHash = createHash('sha256').update('fixture-web-session').digest('hex');
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const input = { label: 'Honor phone', challenge, sessionHash };

test('one-time device enrollment is bound to its owner, session, and PKCE S256 verifier', async t => {
  const { store, options } = await fixture(t);
  const { code, expiresAt } = store.devices.beginEnrollment(owner, input);
  assert.equal(expiresAt, options.clock() + 5 * 60_000);
  assert.deepEqual(store.devices.list(owner), []);
  assert.throws(() => store.devices.exchangeEnrollment(other, { code, verifier }), { code: 'UNAUTHORIZED' });
  assert.throws(() => store.devices.exchangeEnrollment(owner, { code, verifier: 'a'.repeat(43) }), { code: 'UNAUTHORIZED' });

  const reopened = openStore(options);
  let device;
  try {
    device = reopened.devices.exchangeEnrollment(owner, { code, verifier });
  } finally {
    reopened.close();
  }
  assert.deepEqual(device.scopes, ['notifications']);
  assert.equal(device.label, input.label);
  assert.throws(() => store.devices.exchangeEnrollment(owner, { code, verifier }), { code: 'UNAUTHORIZED' });
  assert.deepEqual(store.devices.list(owner).map(item => item.id), [device.id]);
  assert.deepEqual(store.devices.list(other), []);
  assert.deepEqual(store.devices.notifications(owner, device.token, 0), { sessionHash, unread: 0, cursor: 0 });
  assert.throws(() => store.devices.notifications(other, device.token, 0), { code: 'UNAUTHORIZED' });
  const legacy = store.devices.issue(owner, { label: 'Device without a web session' });
  assert.throws(() => store.devices.notifications(owner, legacy.token, 0), { code: 'UNAUTHORIZED' });
  const stored = Buffer.concat([readFileSync(options.dbPath), readFileSync(options.dbPath + '-wal')]);
  for (const secret of [code, verifier, device.token, 'fixture-web-session']) {
    assert.equal(stored.includes(secret), false);
  }
  assert.throws(() => store.devices.revoke(other, device.id), { code: 'NOT_FOUND' });
  store.devices.revoke(owner, device.id);
  assert.throws(() => store.devices.notifications(owner, device.token, 0), { code: 'UNAUTHORIZED' });
});

test('enrollments expire at their deadline and reject malformed challenges', async t => {
  const { store, tick } = await fixture(t);
  assert.throws(() => store.devices.beginEnrollment(owner, { ...input, challenge: verifier + '=' }), { code: 'INVALID_INPUT' });
  assert.throws(() => store.devices.beginEnrollment(owner, { ...input, sessionHash: 'raw web session' }), { code: 'INVALID_INPUT' });
  const { code } = store.devices.beginEnrollment(owner, input);
  tick(5 * 60_000);
  assert.throws(() => store.devices.exchangeEnrollment(owner, { code, verifier }), { code: 'UNAUTHORIZED' });
  assert.deepEqual(store.devices.list(owner), []);
});

test('device operations require signed gateway owner and keep session hashes out of management responses', async t => {
  const { store, options } = await fixture(t);
  const gatewayKey = new Uint8Array(32).fill(21);
  const app = createSyncApp({ store, gatewayKey, clock: options.clock });
  async function request(path, method, input, ownerId = owner) {
    const body = input === undefined ? undefined : JSON.stringify(input);
    const token = await signGatewayAssertion({ key: gatewayKey, path, method, ownerId, body, now: options.clock() });
    const response = await app.request(path, { method, body, headers: { 'x-gateway-assertion': token } });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return [response.status, await response.json()];
  }

  const enrollmentPath = '/v1/devices/enrollments';
  assert.equal((await app.request(enrollmentPath, { method: 'POST', body: JSON.stringify(input) })).status, 401);
  const [created, enrollment] = await request(enrollmentPath, 'POST', { ...input, ownerId: other });
  assert.equal(created, 201);
  const code = enrollment.code;
  const payload = { code, verifier };
  const unauthorized = [401, { error: { code: 'UNAUTHORIZED' } }];
  const exchange = '/v1/devices/exchange';
  assert.deepEqual(await request(exchange, 'POST', payload, other), unauthorized);
  const [status, body] = await request(exchange, 'POST', payload);
  assert.equal(status, 201);
  assert.deepEqual(await request(exchange, 'POST', payload), unauthorized);
  const { device } = body;
  assert.deepEqual(device.scopes, ['notifications']);
  assert.equal(JSON.stringify(body).includes(sessionHash), false);
  const [listStatus, list] = await request('/v1/devices', 'GET');
  assert.equal(listStatus, 200);
  assert.equal(JSON.stringify(list).includes(device.token), false);
  assert.equal(list.devices[0].id, device.id);
  const verify = '/v1/devices/notifications';
  const poll = { token: device.token, cursor: device.cursor };
  assert.deepEqual(await request(verify, 'POST', poll, other), unauthorized);
  assert.deepEqual(await request(verify, 'POST', poll), [200, { sessionHash, unread: 0, cursor: 0 }]);
  assert.deepEqual(await request('/v1/devices/' + device.id, 'DELETE'), [200, { revoked: true }]);
  assert.deepEqual(await request(verify, 'POST', poll), unauthorized);
  assert.equal(store.devices.list(owner).length, 1);
});

test('device notification cursor follows ready arrivals, including mail with an older Date', async t => {
  const { store } = await fixture(t);
  const ownAccount = account(store);
  account(store, other, ownAccount.id);
  function insert(who, id, receivedAt, unread = true) {
    store.messages.ingest(who, ownAccount.id, {
      folder: 'INBOX', checkpoint: { cursor: id }, messages: [{ ...mail(id, receivedAt), unread }],
    });
    return encodeSourceRef({ source: 'external', accountId: ownAccount.id, id });
  }

  const old = insert(owner, 'old', 4000);
  store.sources.complete(owner, old);
  const { code } = store.devices.beginEnrollment(owner, input);
  const device = store.devices.exchangeEnrollment(owner, { code, verifier });
  assert.ok(device.cursor > 0);
  assert.deepEqual(store.devices.notifications(owner, device.token, device.cursor), {
    sessionHash, unread: 0, cursor: device.cursor,
  });
  assert.deepEqual(store.devices.notifications(owner, device.token, 0), {
    sessionHash, unread: 0, cursor: device.cursor,
  });
  const pending = insert(owner, 'pending', 1000);
  const read = insert(owner, 'read', 2000, false);
  store.sources.complete(owner, read);
  store.sources.complete(other, insert(other, 'another-owner', 3000));
  const first = store.devices.notifications(owner, device.token, device.cursor);
  assert.equal(first.unread, 0);
  assert.ok(first.cursor > device.cursor);
  store.sources.complete(owner, pending);
  store.sources.complete(owner, pending);
  const second = store.devices.notifications(owner, device.token, first.cursor);
  assert.equal(second.unread, 1);
  assert.ok(second.cursor > first.cursor);
  assert.deepEqual(store.devices.notifications(owner, device.token, second.cursor), {
    sessionHash, unread: 0, cursor: second.cursor,
  });
  assert.throws(() => store.devices.notifications(other, device.token, second.cursor), { code: 'UNAUTHORIZED' });
  store.devices.revoke(owner, device.id);
  assert.throws(() => store.devices.notifications(owner, device.token, second.cursor), { code: 'UNAUTHORIZED' });
});

test('logout revokes only the matching owner and session, including in-flight grants across restart', async t => {
  const { store, options, tick } = await fixture(t);
  const sibling = { ...input, sessionHash: createHash('sha256').update('second-session').digest('hex') };
  function bind(who, data) {
    const { code } = store.devices.beginEnrollment(who, data);
    return store.devices.exchangeEnrollment(who, { code, verifier });
  }
  const first = bind(owner, input);
  const second = bind(owner, input);
  const retained = bind(owner, sibling);
  const foreign = bind(other, input);
  const pending = store.devices.beginEnrollment(owner, input);
  assert.throws(() => store.devices.revokeSession(owner, ''), { code: 'INVALID_INPUT' });
  store.devices.revokeSession(owner, sessionHash);
  const revokedAt = options.clock();
  tick(10);
  store.devices.revokeSession(owner, sessionHash);
  const reopened = openStore(options);
  try {
    for (const device of [first, second]) {
      assert.throws(() => reopened.devices.notifications(owner, device.token, 0), { code: 'UNAUTHORIZED' });
      assert.equal(reopened.devices.list(owner).find(row => row.id === device.id).revokedAt, revokedAt);
    }
    assert.throws(() => reopened.devices.exchangeEnrollment(owner, { code: pending.code, verifier }), { code: 'UNAUTHORIZED' });
    assert.throws(() => reopened.devices.beginEnrollment(owner, input), { code: 'UNAUTHORIZED' });
    assert.equal(reopened.devices.notifications(owner, retained.token, 0).unread, 0);
    assert.equal(reopened.devices.notifications(other, foreign.token, 0).unread, 0);
  } finally {
    reopened.close();
  }
});
