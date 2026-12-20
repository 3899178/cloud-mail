import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyncApp } from '../../../services/mail-sync/src/app.mjs';
import { encodeSourceRef } from '../../../shared/unified-mail/index.mjs';
import { openStore } from '../../../services/mail-sync/src/core/store.mjs';
import { localProviders } from './mail-loopback.mjs';

const workerDir = fileURLToPath(new URL('../../', import.meta.url));
const workerRequire = createRequire(import.meta.url);
const vitest = join(dirname(workerRequire.resolve('vitest/package.json')), 'vitest.mjs');
const syncRequire = createRequire(new URL('../../../services/mail-sync/package.json', import.meta.url));
const { serve } = syncRequire('@hono/node-server');
const tempRoot = await realpath(tmpdir());
const directory = await mkdtemp(join(tempRoot, 'cloud-mail-tenant-test-'));
const gatewayKey = randomBytes(32);
const masterKey = randomBytes(32);
const open = () => openStore({
  dbPath: join(directory, 'mail.sqlite'), dataDir: join(directory, 'attachments'), masterKey: Buffer.from(masterKey),
});
let store;
let app;
let server;
const cleanup = [];
try {
  store = open();
  // The D1 fixture reserves owners 1 and 2. The scenario registers owners 3–7 through the real Worker.
  for (let tenant = 3; tenant <= 7; tenant++) {
    const owner = String(tenant);
    for (let slot = 1; slot <= 9; slot++) {
      const id = slot === 1 ? 'shared-account' : `tenant-${tenant}-account-${slot}`;
      store.accounts.create(owner, { id, provider: 'imap', address: `tenant-${tenant}-${slot}@example.test` });
      if (slot > 2) continue;
      const message = {
        sourceId: 'shared-message', receivedAt: 1793100000000, subject: `Test mail ${tenant} slot ${slot}`,
        from: 'sender@example.test', text: `Synthetic private body tenant-${tenant} slot-${slot}`, unread: true,
        html: `<p title="attrmarker">Synthetic private body tenant-${tenant} slot-${slot} 学<b>费</b>&amp;收据</p>`,
      };
      store.messages.ingest(owner, id, { folder: 'INBOX', checkpoint: { cursor: 'fixture' }, messages: [message] });
      const { ref } = store.messages.list(owner, { accountId: id }).items[0];
      await store.attachments.put(owner, ref, { filename: 'test.txt', contentType: 'text/plain', chunks: [Buffer.from(`test attachment tenant-${tenant} slot-${slot}`)] });
    }
  }

  // The test advances the real scheduler one tick at a time. The loopback
  // servers survive a service restart, just like independent mail providers.
  const providers = await localProviders(cleanup);
  const start = () => createSyncApp({ store, gatewayKey: Buffer.from(gatewayKey), registry: providers.registry(store) });
  app = start();
  const accountId = 'notification-account';
  for (const owner of ['1', '2']) {
    store.accounts.create(owner, { id: accountId, provider: 'imap', address: 'device-' + owner + '@example.test' });
  }
  function deliver(owner, id, receivedAt, unread = true) {
    store.messages.ingest(owner, accountId, {
      folder: 'Archive', checkpoint: { cursor: id },
      messages: [{ sourceId: id, subject: 'Synthetic mail', text: 'Fixture', receivedAt, unread }],
    });
    const ref = encodeSourceRef({ source: 'external', accountId, id });
    store.sources.complete(owner, ref);
    return ref;
  }
  deliver('1', 'before-enrollment', 4000);
  async function fixtureFetch(req) {
    if (req.method === 'POST' && new URL(req.url).pathname === '/__fixture/mixed-arrivals') {
      // Delayed delivery and a replay of the completion event for the same message.
      store.sources.complete('1', deliver('1', 'first', 1000));
      deliver('1', 'second', 2000);
      deliver('1', 'already-read', 3000, false);
      deliver('2', 'first', 1000);
      return new Response(null, { status: 204 });
    }
    if (req.method === 'POST' && new URL(req.url).pathname.startsWith('/__mail/')) {
      if (req.headers.get('x-fixture-key') !== gatewayKey.toString('hex')) return new Response(null, { status: 403 });
      const path = new URL(req.url).pathname;
      if (path === '/__mail/tick') {
        await app.services.scheduler.tick();
      } else if (path === '/__mail/restart') {
        await app.services.close();
        store.close();
        store = open();
        app = start();
      } else {
        return providers.control(path);
      }
      return new Response(null, { status: 204 });
    }
    return app.fetch(req);
  }
  const address = await new Promise((resolve, reject) => {
    server = serve({ fetch: fixtureFetch, hostname: '127.0.0.1', port: 0 }, resolve);
    server.once('error', reject);
  });
  process.exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vitest, 'run', '--config', 'vitest.tenant.config.js'], {
      cwd: workerDir,
      env: { ...process.env, CLOUD_MAIL_TEST_SYNC_PORT: String(address.port), CLOUD_MAIL_TEST_SYNC_KEY: gatewayKey.toString('hex') },
      stdio: 'inherit', windowsHide: true,
    });
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
} finally {
  gatewayKey.fill(0);
  masterKey.fill(0);
  if (server?.listening) {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  try {
    try { await app?.services.close(); }
    finally {
      for (const close of cleanup) close();
      store?.close();
    }
  } finally {
    if (dirname(directory) !== tempRoot || !basename(directory).startsWith('cloud-mail-tenant-test-') || await realpath(directory) !== directory) {
      throw new Error('Unexpected fixture directory. Refusing recursive cleanup.');
    }
    await rm(directory, { recursive: true, force: true });
  }
}
