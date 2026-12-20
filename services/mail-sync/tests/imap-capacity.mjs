// Opt-in local workload. Both TLS peers share the Node heap. The separate
// Linux acceptance suite measures the service cgroup with external providers.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, masterKey } from './core/helpers.mjs';
import { imapFixture, wireMime } from './protocol/fixtures.mjs';
import { openStore } from '../src/core/store.mjs';
import { createSyncApp } from '../src/app.mjs';
import { signGatewayAssertion } from '../../../shared/unified-mail/index.mjs';
import { createProviderRegistry } from '../src/providers/registry.mjs';
import { createImapSession } from '../src/providers/imap.mjs';

test('50 scheduled TLS IMAP accounts across restart, delivery, move and removal', async t => {
  const { store: initial, options, tick } = await fixture(t);
  const providers = new Map();
  const pairs = [];
  const oldDate = '01-Jan-2020 12:00:00 +0000';
  const historical = wireMime('old');
  const history = Array.from({ length: 10000 }, (_, i) => ({
    uid: i + 1, key: 'history-' + i, subject: 'history', raw: historical, internalDate: oldDate, unread: false,
  }));
  for (let i = 0; i < 5; i++) {
    const owner = 'u' + i;
    const provider = await imapFixture(t);
    providers.set(provider.port, provider);
    provider.state.condstore = true;
    provider.state.folders.set('Archive', history.slice());
    for (let j = 0; j < 10; j++) {
      const id = owner + '-a' + j;
      pairs.push([owner, id]);
      initial.accounts.create(owner, { id, provider: 'imap', address: id + '@example.test' });
      initial.credentials.set(owner, id, 'protocol', JSON.stringify({
        password: 'synthetic-only', config: {
          imap: { host: 'fixture.test', port: provider.port, secure: true },
          smtp: { host: 'fixture.test', port: 465, secure: true },
        },
      }));
      initial.accounts.setStatus(owner, id, 'active');
    }
  }
  let store = initial;
  let app;
  function start(gates = new Map()) {
    const registry = createProviderRegistry({ store, sessionFactory: async args => {
      const gate = gates.get(args.account.id);
      if (gate) await gate.promise;
      const port = args.config.imap.port;
      const provider = providers.get(port);
      return createImapSession({ ...args, clock: options.clock, tlsOptions: { ca: provider.ca },
        endpointResolver: async () => ({ host: '127.0.0.1', port, servername: 'fixture.test' }) });
    } });
    app = createSyncApp({ store, registry, clock: options.clock, gatewayKey: masterKey });
    return app.services;
  }
  let service = start();
  const count = field => [...providers.values()].reduce((sum, p) => sum + p.state[field], 0);
  async function cycle(phase, expectedRows) {
    tick(30001);
    const startTime = performance.now();
    const before = count('metadataRows');
    const connections = count('connections');
    await service.scheduler.tick();
    const fetched = count('metadataRows') - before;
    const opened = count('connections') - connections;
    console.log(JSON.stringify({ phase, fetched, opened, ms: Math.round(performance.now() - startTime),
      peakRssKiB: process.resourceUsage().maxRSS }));
    for (const pair of pairs) {
      const account = store.accounts.get(...pair);
      assert.equal(account.status, 'active', phase + ': ' + account.id + ' ' + account.errorCode);
    }
    assert.equal(fetched, expectedRows);
    assert.ok(opened >= 48);
  }
  const list = (owner, accountId) => store.messages.list(owner, { accountId }).items;
  try {
    await cycle('baseline', 500000);
    for (const pair of pairs) {
      assert.equal(store.sources.catalog(...pair).length, 10000);
      assert.equal(list(...pair).length, 0);
    }
    for (const [i, { state }] of [...providers.values()].entries()) {
      state.modseq++;
      for (const folder of ['Archive', 'INBOX', 'Junk', 'Sent', 'Trash', 'Drafts']) {
        const key = 'u' + i + '-' + folder;
        state.folders.get(folder).push({ uid: folder === 'Archive' ? 10001 : 1,
          key, subject: key, internalDate: oldDate, raw: wireMime(key, 'body-' + key), unread: true, modseq: state.modseq });
      }
    }
    await cycle('100 new messages with old dates', 100);
    const saved = new Map();
    const inboxFiles = new Map();
    const disk = (owner, id) => readdirSync(join(options.dataDir, owner, id)).sort();
    for (const [owner, id] of pairs) {
      const items = list(owner, id);
      assert.deepEqual(items.map(m => m.subject).sort(), [owner + '-Archive', owner + '-INBOX']);
      for (const item of items) {
        const full = store.messages.get(owner, item.ref);
        assert.ok(full.text.includes('body-' + item.subject));
        assert.equal(full.attachments.length, 1);
        const file = full.attachments[0].id;
        assert.deepEqual(await store.attachments.read(owner, item.ref, file), Buffer.from([0, 1, 2, 255]));
        const other = owner === 'u0' ? 'u1' : 'u0';
        assert.throws(() => store.messages.get(other, item.ref), { code: 'NOT_FOUND' });
        await assert.rejects(store.attachments.read(other, item.ref, file), { code: 'NOT_FOUND' });
        if (item.folder === 'Archive') saved.set(id, { ref: item.ref, file });
        if (item.folder === 'INBOX') inboxFiles.set(id, file);
      }
      assert.deepEqual(disk(owner, id), [saved.get(id).file, inboxFiles.get(id)].sort());
    }
    await service.close();
    store.close();
    store = openStore(options);
    service = start();
    await cycle('reopen SQLite and reconnect', 0);
    for (const [owner, id] of pairs) {
      assert.equal(list(owner, id).length, 2);
      assert.equal(store.messages.get(owner, saved.get(id).ref).attachments[0].id, saved.get(id).file);
    }
    for (const { state } of providers.values()) {
      const moved = state.folders.get('Archive').pop();
      state.folders.get('Rules').push({ ...moved, uid: 1, unread: false, modseq: ++state.modseq });
    }
    await cycle('move and mark read', 50);
    for (const [owner, id] of pairs) {
      const { ref, file } = saved.get(id);
      const message = store.messages.get(owner, ref);
      assert.deepEqual(disk(owner, id), [file, inboxFiles.get(id)].sort());
      assert.equal(message.folder, 'Rules');
      assert.equal(message.unread, false);
      assert.equal(message.attachments[0].id, file);
      assert.equal(list(owner, id).length, 2);
    }
    for (const { state } of providers.values()) {
      state.folders.get('Rules').length = 0;
      state.modseq++;
    }
    await cycle('source deletion', 0);
    for (const [owner, id] of pairs) {
      const { ref, file } = saved.get(id);
      assert.throws(() => store.messages.get(owner, ref), { code: 'NOT_FOUND' });
      await assert.rejects(store.attachments.read(owner, ref, file), { code: 'NOT_FOUND' });
      assert.deepEqual(list(owner, id).map(m => m.subject), [owner + '-INBOX']);
      assert.deepEqual(disk(owner, id), [inboxFiles.get(id)]);
      assert.deepEqual(await store.attachments.read(owner, list(owner, id)[0].ref, inboxFiles.get(id)), Buffer.from([0, 1, 2, 255]));
      assert.deepEqual(store.sources.pendingSweeps(owner, id), []);
    }

    // Force two overlapping polls on a cold pool. The second poll owns 49
    // accounts and its first reconnect stalls until every other inbox updates.
    await service.close();
    tick(30001);
    const first = Promise.withResolvers(), stalled = Promise.withResolvers();
    service = start(new Map([[pairs[0][1], first], [pairs[1][1], stalled]]));
    for (const [i, { state }] of [...providers.values()].entries()) {
      const key = 'u' + i + '-overlap';
      state.folders.get('INBOX').push({ uid: 2, key, subject: key, internalDate: oldDate,
        raw: wireMime(key, 'body-' + key), unread: true, modseq: ++state.modseq });
    }
    for (const pair of pairs.slice(1)) store.accounts.setStatus(...pair, 'paused');
    const started = performance.now(), before = count('metadataRows'), connections = count('connections');
    const initialPoll = service.scheduler.tick();
    try {
      for (const pair of pairs.slice(1)) store.accounts.setStatus(...pair, 'active');
      const nextPoll = service.scheduler.tick();
      first.resolve();
      await initialPoll;
      await service.scheduler.tick();
      assert.equal(store.accounts.get(...pairs[1]).status, 'connecting');
      for (const [owner, id] of pairs) {
        const received = list(owner, id).filter(m => m.subject === owner + '-overlap');
        assert.equal(received.length, id === pairs[1][1] ? 0 : 1, id);
      }
      assert.equal(count('metadataRows') - before, 49);
      assert.equal(count('connections') - connections, 49);
      const beforeReleaseMs = Math.round(performance.now() - started);
      stalled.resolve();
      await nextPoll;
      for (const [owner, id] of pairs) {
        assert.equal(store.accounts.get(owner, id).status, 'active');
        const items = list(owner, id);
        assert.deepEqual(items.map(m => m.subject).sort(), [owner + '-INBOX', owner + '-overlap']);
        const added = store.messages.get(owner, items.find(m => m.subject === owner + '-overlap').ref);
        assert.ok(added.text.includes('body-' + owner + '-overlap'));
        assert.equal(added.attachments.length, 1);
        assert.deepEqual(await store.attachments.read(owner, added.ref, added.attachments[0].id), Buffer.from([0, 1, 2, 255]));
        assert.deepEqual(disk(owner, id), [inboxFiles.get(id), added.attachments[0].id].sort());
      }
      assert.equal(count('metadataRows') - before, 50);
      assert.equal(count('connections') - connections, 50);
      console.log(JSON.stringify({ phase: 'overlapping reconnect', beforeReleaseMs,
        fetched: count('metadataRows') - before, opened: count('connections') - connections,
        ms: Math.round(performance.now() - started), peakRssKiB: process.resourceUsage().maxRSS }));
    } finally {
      first.resolve();
      stalled.resolve();
    }

    // Exercise the signed suspension boundary with live TLS provider fixtures,
    // including a restart and a manually paused mailbox in the affected tenant.
    async function changeOwner(revision, suspended) {
      const path = '/v1/owner/state', method = 'POST';
      const body = JSON.stringify({ revision, suspended });
      const token = await signGatewayAssertion({
        key: masterKey, ownerId: 'u0', method, path, body, now: options.clock(),
      });
      const response = await app.request(path, { method, body, headers: { 'x-gateway-assertion': token } });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { revision, suspended });
    }
    const manual = pairs[0];
    store.accounts.setStatus(...manual, 'paused');
    await changeOwner(1, true);
    await service.close();
    store.close();
    store = openStore(options);
    service = start();
    const blocked = providers.values().next().value.state;
    const priorConnections = blocked.connections;
    const previousRows = count('metadataRows');
    for (const [i, { state }] of [...providers.values()].entries()) {
      const key = 'u' + i + '-during-pause';
      state.folders.get('INBOX').push({ uid: 3, key, subject: key, internalDate: oldDate,
        raw: wireMime(key, 'body-' + key), unread: true, modseq: ++state.modseq });
    }
    tick(30001);
    await service.scheduler.tick();
    assert.equal(blocked.connections, priorConnections);
    assert.equal(count('metadataRows') - previousRows, 40);
    for (const [owner, id] of pairs) {
      assert.equal(list(owner, id).length, owner === 'u0' ? 2 : 3);
    }
    await changeOwner(2, false);
    await service.scheduler.tick();
    assert.equal(blocked.connections - priorConnections, 9);
    assert.equal(count('metadataRows') - previousRows, 49);
    assert.equal(store.accounts.get(...manual).status, 'paused');
    for (const [owner, id] of pairs) {
      const arrivals = list(owner, id).filter(m => m.subject === owner + '-during-pause');
      assert.equal(arrivals.length, id === manual[1] ? 0 : 1);
      if (!arrivals.length) continue;
      const full = store.messages.get(owner, arrivals[0].ref);
      assert.deepEqual(await store.attachments.read(owner, full.ref, full.attachments[0].id), Buffer.from([0, 1, 2, 255]));
    }
    console.log(JSON.stringify({ phase: 'tenant stop, restart and resume', uninterrupted: 40,
      caughtUp: 9, stillPaused: 1, peakRssKiB: process.resourceUsage().maxRSS }));
  } finally {
    await service.close();
    store.close();
  }
});
