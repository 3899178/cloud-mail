import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../core/helpers.mjs';
import { imapFixture, wireMime } from './fixtures.mjs';
import { createMailService } from '../../src/sync/service.mjs';
import { createProviderRegistry } from '../../src/providers/registry.mjs';
import { createImapSession } from '../../src/providers/imap.mjs';

test('cancellation after TLS login disconnects the peer and resume opens a fresh IMAP session', { timeout: 15000 }, async t => {
  const { store, options } = await fixture(t);
  const server = await imapFixture(t);
  const ownerId = 'u0';
  const account = store.accounts.create(ownerId, { id: 'late', provider: 'imap', address: 'late@example.test' });
  store.credentials.set(ownerId, account.id, 'protocol', JSON.stringify({
    password: 'synthetic-only', config: {
      imap: { host: 'fixture.test', port: server.port, secure: true },
      smtp: { host: 'fixture.test', port: 465, secure: true },
    },
  }));
  const controller = new AbortController();
  const registry = createProviderRegistry({ store, sessionFactory: async args => {
    const session = await createImapSession({ ...args, clock: options.clock, tlsOptions: { ca: server.ca },
      endpointResolver: async () => ({ host: '127.0.0.1', port: server.port, servername: 'fixture.test' }) });
    if (args.signal === controller.signal) controller.abort();
    return session;
  } });
  t.after(() => registry.close());
  await assert.rejects(registry.open({ ownerId, account, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(server.state.connections, 1);
  const deadline = Date.now() + 3000;
  while (server.activeSockets() && Date.now() < deadline) await delay(10);
  assert.equal(server.activeSockets(), 0);
  const lease = await registry.open({ ownerId, account });
  try {
    assert.equal(server.state.connections, 2);
    assert.equal(server.activeSockets(), 1);
    assert.ok((await lease.folders()).some(folder => folder.id === 'INBOX'));
  } finally { await lease.close(); }
});

test('another tenant receives a new IMAP message while a connection is waiting', { timeout: 15000 }, async t => {
  const { store, options, tick } = await fixture(t);
  const slow = await imapFixture(t);
  const fast = await imapFixture(t);
  const id = 'shared';
  for (const [owner, { port }] of [['a', slow], ['b', fast]]) {
    store.accounts.create(owner, { id, address: owner + '@example.test', provider: 'imap' });
    store.credentials.set(owner, id, 'protocol', JSON.stringify({ password: 'synthetic-only', config: {
      imap: { host: 'fixture.test', port, secure: true }, smtp: { host: 'fixture.test', port: 465, secure: true },
    } }));
    store.accounts.setStatus(owner, id, 'active');
  }
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const registry = createProviderRegistry({ store, sessionFactory: async args => {
    const port = args.config.imap.port;
    if (port === slow.port) await waiting;
    return createImapSession({ ...args, clock: options.clock, tlsOptions: { ca: port === slow.port ? slow.ca : fast.ca },
      endpointResolver: async () => ({ host: '127.0.0.1', port, servername: 'fixture.test' }) });
  } });
  const service = createMailService({ store, registry, clock: options.clock });
  const first = service.scheduler.tick();
  try {
    const deadline = Date.now() + 5000;
    while ((!store.checkpoints.get('b', id, 'INBOX') || store.accounts.get('b', id).status !== 'active') && Date.now() < deadline) await delay(10);
    assert.ok(store.checkpoints.get('b', id, 'INBOX'));
    assert.equal(store.accounts.get('b', id).status, 'active');
    fast.state.folders.get('INBOX').push({ uid: 1, key: 'new', subject: 'new', raw: wireMime('new'), unread: true });
    tick(30001);
    // The engine publishes active before it releases the IMAP session.
    // Keep polling as the production timer does until that worker is free.
    const stop = new AbortController();
    const timeout = delay(5000, null, { signal: stop.signal }).then(() => assert.fail('blocked poll'));
    try {
      while (!store.messages.list('b').items.length) {
        await Promise.race([service.scheduler.tick(), timeout]);
        if (store.accounts.get('b', id).status === 'error') assert.fail('fast mailbox failed');
        await delay(10);
      }
    } finally { stop.abort(); }
    assert.equal(store.accounts.get('a', id).status, 'connecting');
    assert.equal(store.messages.list('a').items.length, 0);
    const [item] = store.messages.list('b').items;
    assert.equal(store.messages.get('b', item.ref).subject, 'new');
    release();
    await first;
    assert.equal(store.accounts.get('a', id).status, 'active');
  } finally {
    release();
    await first;
    await service.close();
  }
});

test('a freed connection delivers queued IMAP mail before another poll reconnects', { timeout: 15000 }, async t => {
  const { store, options } = await fixture(t);
  const server = await imapFixture(t);
  const first = Promise.withResolvers();
  const stalled = Promise.withResolvers();
  const id = 'shared';
  const register = owner => {
    store.accounts.create(owner, { id, address: owner + '@example.test', provider: 'imap' });
    store.credentials.set(owner, id, 'protocol', JSON.stringify({ password: 'synthetic-only', config: {
      imap: { host: 'fixture.test', port: server.port, secure: true }, smtp: { host: 'fixture.test', port: 465, secure: true },
    } }));
    store.accounts.setStatus(owner, id, 'active');
  };
  const registry = createProviderRegistry({ store, sessionFactory: async args => {
    if (args.account.address === 'a@example.test') await first.promise;
    if (args.account.address === 'b@example.test') await stalled.promise;
    return createImapSession({ ...args, clock: options.clock, tlsOptions: { ca: server.ca },
      endpointResolver: async () => ({ host: '127.0.0.1', port: server.port, servername: 'fixture.test' }) });
  } });
  const service = createMailService({ store, registry, clock: options.clock });
  try {
    register('c');
    await service.engine.syncAccount({ ownerId: 'c', accountId: id });
    assert.ok(store.checkpoints.get('c', id, 'INBOX'));
    store.accounts.setStatus('c', id, 'paused');
    register('a');
    const initial = service.scheduler.tick();
    register('b');
    store.accounts.setStatus('c', id, 'active');
    server.state.folders.get('INBOX').push({ uid: 1, key: 'queued', subject: 'queued', raw: wireMime('queued'), unread: true });
    const overlapping = service.scheduler.tick();
    first.resolve();
    await initial;
    await service.scheduler.tick();
    assert.equal(store.accounts.get('b', id).status, 'connecting');
    assert.deepEqual(store.messages.list('c').items.map(row => row.subject), ['queued']);
    stalled.resolve();
    await overlapping;
    assert.equal(store.messages.list('c').items.length, 1);
    assert.equal(store.accounts.get('b', id).status, 'active');
  } finally {
    first.resolve();
    stalled.resolve();
    await service.close();
  }
});
