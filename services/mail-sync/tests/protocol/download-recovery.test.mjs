import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { imapFixture, wireMime } from './fixtures.mjs';
import { fixture, owner } from '../core/helpers.mjs';
import { createImapSession } from '../../src/providers/imap.mjs';
import { createProviderRegistry } from '../../src/providers/registry.mjs';
import { createSyncEngine } from '../../src/sync/engine.mjs';

for (const mode of ['disconnect', 'short', 'short-no-size', 'short-both-missing', 'wrong-tail', 'empty-tail']) {
  test('interrupted IMAP attachment retries without committing partial bytes: ' + mode, { timeout: 15000 }, async t => {
    const { store, options } = await fixture(t);
    const { port, ca, state } = await imapFixture(t);
    const id = 'download';
    store.accounts.create(owner, { id, provider: 'imap', address: 'fixture@example.test' });
    store.credentials.set(owner, id, 'protocol', JSON.stringify({ password: 'synthetic-only', config: {
      imap: { host: 'fixture.test', port, secure: true }, smtp: { host: 'fixture.test', port: 465, secure: true },
    } }));
    const registry = createProviderRegistry({ store, sessionFactory: args => createImapSession({
      ...args, tlsOptions: { ca }, endpointResolver: async () => ({ host: '127.0.0.1', port, servername: 'fixture.test' }),
    }) });
    const engine = createSyncEngine({ store, registry });
    const sync = () => engine.syncAccount({ ownerId: owner, accountId: id });
    const dir = join(options.dataDir, owner, id);
    const files = () => {
      try { return readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    };
    try {
      assert.equal((await sync()).status, 'active');
      const checkpoint = store.checkpoints.get(owner, id, 'INBOX');
      const original = Buffer.alloc(192 * 1024 + 7);
      for (let i = 0; i < original.length; i++) original[i] = i % 251;
      const encoded = original.toString('base64').match(/.{1,76}/g).join('\r\n');
      const raw = Buffer.from(wireMime('multipart').toString().replace('AAEC/w==', encoded));
      const inbox = state.folders.get('INBOX');
      inbox.push({ uid: 1, key: 'multipart', subject: 'multipart', raw, unread: true });
      const noSize = ['short-both-missing', 'wrong-tail', 'empty-tail'].includes(mode);
      state.omitInventorySize = mode === 'short' || noSize;
      state.omitDownloadSize = mode === 'short-no-size' || noSize;
      state.interrupt = mode;
      const interrupted = await sync();
      assert.equal(state.interruptedAt, mode.endsWith('-tail') ? raw.length - 1 : 65536);
      assert.equal(interrupted.status, 'error');
      assert.deepEqual(store.checkpoints.get(owner, id, 'INBOX'), checkpoint);
      assert.deepEqual(store.messages.list(owner).items, []);
      assert.deepEqual(files(), []);
      assert.equal((await sync()).status, 'active');
      const [item] = store.messages.list(owner).items;
      const detail = store.messages.get(owner, item.ref);
      assert.match(detail.text, /Original body/);
      const [attachment] = detail.attachments;
      assert.deepEqual(await store.attachments.read(owner, item.ref, attachment.id), original);
      const probes = state.commands.filter(line => /BODY\.PEEK\[\]<\d+\.2>/i.test(line));
      assert.equal(probes.length, noSize ? 2 : 0);
      assert.deepEqual(files(), [attachment.id]);
      assert.equal((await sync()).status, 'active');
      assert.equal(store.messages.list(owner).items.length, 1);
      assert.deepEqual(files(), [attachment.id]);
      inbox.length = 0;
      assert.equal((await sync()).status, 'active');
      assert.deepEqual(store.messages.list(owner).items, []);
      assert.deepEqual(files(), []);
    } finally { await registry.close(); }
  });
}
