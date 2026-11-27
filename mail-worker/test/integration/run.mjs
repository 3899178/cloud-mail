import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyncApp } from '../../../services/mail-sync/src/app.mjs';
import { openStore } from '../../../services/mail-sync/src/core/store.mjs';

const workerDir = fileURLToPath(new URL('../../', import.meta.url));
const workerRequire = createRequire(import.meta.url);
const vitest = join(dirname(workerRequire.resolve('vitest/package.json')), 'vitest.mjs');
const syncRequire = createRequire(new URL('../../../services/mail-sync/package.json', import.meta.url));
const { serve } = syncRequire('@hono/node-server');
const tempRoot = await realpath(tmpdir());
const directory = await mkdtemp(join(tempRoot, 'cloud-mail-tenant-test-'));
const gatewayKey = randomBytes(32);
let store;
let app;
let server;
try {
  store = openStore({ dbPath: join(directory, 'mail.sqlite'), dataDir: join(directory, 'attachments'), masterKey: randomBytes(32) });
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
      };
      store.messages.ingest(owner, id, { folder: 'INBOX', checkpoint: { cursor: 'fixture' }, messages: [message] });
      const { ref } = store.messages.list(owner, { accountId: id }).items[0];
      await store.attachments.put(owner, ref, { filename: 'test.txt', contentType: 'text/plain', chunks: [Buffer.from(`test attachment tenant-${tenant} slot-${slot}`)] });
    }
  }

  // Keep providers and scheduler offline. The actual sync API verifies signed requests and reads SQLite.
  app = createSyncApp({ store, gatewayKey });
  const address = await new Promise((resolve, reject) => {
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, resolve);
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
  if (server?.listening) {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  try {
    try { await app?.services.close(); }
    finally { store?.close(); }
  } finally {
    if (dirname(directory) !== tempRoot || !basename(directory).startsWith('cloud-mail-tenant-test-') || await realpath(directory) !== directory) {
      throw new Error('Unexpected fixture directory. Refusing recursive cleanup.');
    }
    await rm(directory, { recursive: true, force: true });
  }
}
