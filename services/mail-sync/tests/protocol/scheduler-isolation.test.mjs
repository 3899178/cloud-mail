import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from '../core/helpers.mjs';
import { imapFixture, wireMime } from './fixtures.mjs';
import { createMailService } from '../../src/sync/service.mjs';
import { createProviderRegistry } from '../../src/providers/registry.mjs';
import { createImapSession } from '../../src/providers/imap.mjs';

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
