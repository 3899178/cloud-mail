import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, rmdirSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, account, ingest, owner, foundation } from './helpers.mjs';

test('attachment bytes roundtrip only through the owning message and generated path', async t => {
  const { store } = await fixture(t); account(store); ingest(store);
  const ref = store.messages.list(owner).items[0].ref;
  const a = await store.attachments.put(owner, ref, { filename: '../../invoice.txt', contentType: 'text/plain', chunks: [Buffer.from('invoice')] });
  assert.equal((await store.attachments.read(owner, ref, a.id)).toString(), 'invoice');
  assert.equal(a.size, 7); assert.equal(a.sha256, '52d6e3de4fa0dcc29946695f93940c3e7f26f30e1e39f4b1a49ad98839112786');
  assert.throws(() => store.attachments.list('user-b', ref), { code: 'NOT_FOUND' });
  await assert.rejects(store.attachments.read('user-b', ref, a.id), { code: 'NOT_FOUND' });
  await assert.rejects(store.attachments.read(owner, ref, '../secret'), { code: 'INVALID_INPUT' });
});
test('attachment directory symlinks are refused even if they point inside dataDir', async t => {
  const { store, options } = await fixture(t); account(store); ingest(store);
  const target = join(options.dataDir, 'somewhere'); mkdirSync(target);
  symlinkSync(target, join(options.dataDir, owner), process.platform === 'win32' ? 'junction' : 'dir');
  const ref = store.messages.list(owner).items[0].ref;
  await assert.rejects(store.attachments.put(owner, ref, { filename: 'test', contentType: 'text/plain', chunks: ['private'] }), { code: 'UNSAFE_PATH' });
});
test('oversized attachment streams leave no downloadable partial data', async t => {
  const { store, options } = await fixture(t); account(store); ingest(store);
  const ref = store.messages.list(owner).items[0].ref;
  async function* chunks() { for (let i = 0; i < 26; i++) yield Buffer.alloc(1024 * 1024); }
  await assert.rejects(store.attachments.put(owner, ref, { filename: 'large', contentType: 'application/octet-stream', chunks: chunks() }), { code: 'PAYLOAD_TOO_LARGE' });
  assert.deepEqual(store.attachments.list(owner, ref), []);
  assert.deepEqual(readdirSync(join(options.dataDir, owner, 'acc-1')), []);
});
test('attachment path directory junction substitution is rejected', async t => {
  const { store, options } = await fixture(t); account(store); ingest(store);
  const ref = store.messages.list(owner).items[0].ref;
  const a = await store.attachments.put(owner, ref, { filename: 'a', contentType: 'text/plain', chunks: ['invoice'] });
  const path = join(options.dataDir, owner, 'acc-1', a.id); const target = join(options.dataDir, 'other-file');
  unlinkSync(path); mkdirSync(target);
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.attachments.read(owner, ref, a.id), { code: 'UNSAFE_PATH' });
});
test('attachment final-file symlink substitution cannot read another file', async t => {
  const { store, options } = await fixture(t); account(store); ingest(store);
  const ref = store.messages.list(owner).items[0].ref;
  const a = await store.attachments.put(owner, ref, { filename: 'a', contentType: 'text/plain', chunks: ['invoice'] });
  const path = join(options.dataDir, owner, 'acc-1', a.id); const target = join(options.dataDir, 'other-file');
  writeFileSync(target, 'private'); unlinkSync(path);
  try { symlinkSync(target, path, 'file'); }
  catch (e) {
    if (process.platform === 'win32' && e.code === 'EPERM') { t.skip('Windows token lacks file-symlink privilege; run this case on Linux CI'); return; }
    throw e;
  }
  await assert.rejects(store.attachments.read(owner, ref, a.id), { code: 'UNSAFE_PATH' });
});
test('bounded parser queue runs one task at a time and rejects excess queued work', async () => {
  const { createWorkLimits } = await foundation('core/limits');
  assert.equal(typeof createWorkLimits, 'function', 'bounded work queues must exist');
  const limits = createWorkLimits({ maxQueued: 1 });
  let release; const gate = new Promise(resolve => release = resolve); let active = 0; let peak = 0;
  const task = async () => { active++; peak = Math.max(active, peak); await gate; active--; return 'parsed'; };
  const first = limits.parse(task); const second = limits.parse(task);
  await assert.rejects(limits.parse(task), { code: 'BUSY' });
  release(); assert.deepEqual(await Promise.all([first, second]), ['parsed', 'parsed']); assert.equal(peak, 1);
});
test('connection recovery runs at most two concurrent tasks', async () => {
  const { createWorkLimits } = await foundation('core/limits');
  assert.equal(typeof createWorkLimits, 'function', 'bounded reconnect queue must exist');
  const limits = createWorkLimits(); let release; const gate = new Promise(resolve => release = resolve); let count = 0;
  const jobs = [1, 2, 3].map(() => limits.reconnect(async () => { count++; await gate; return count; }));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(count, 2); release(); await Promise.all(jobs); assert.equal(count, 3);
});

test('two slow authenticated request bodies cannot occupy the MIME parser slot', async () => {
  const { createWorkLimits } = await foundation('core/limits');
  const limits = createWorkLimits({ maxQueued: 0 }); let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const pending = [limits.request(() => blocked), limits.request(() => blocked)];
  try {
    await assert.rejects(limits.request(async () => {}), { code: 'BUSY' });
    assert.equal(await limits.parse(async () => 'mime-progress'), 'mime-progress');
  } finally { release(); await Promise.all(pending); }
});

test('restart removes only the interrupted attachment, retaining committed bytes and unrelated files', async t => {
  const { store, options } = await fixture(t);
  account(store); ingest(store);
  const ref = store.messages.list(owner).items[0].ref;
  const dir = join(options.dataDir, owner, 'acc-1');
  const saved = await store.attachments.put(owner, ref, { filename: 'saved', contentType: 'text/plain', chunks: ['complete'] });
  const unrelated = '12345678-1234-4123-8123-123456789012';
  writeFileSync(join(dir, unrelated), 'unrelated');
  const moduleUrl = new URL('../../src/core/store.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openStore } from ${JSON.stringify(moduleUrl)}
    const [dbPath, dataDir, who, ref] = process.argv.slice(1);
    const db = openStore({ dbPath, dataDir, masterKey: new Uint8Array(32).fill(7) });
    async function* chunks() {
      yield 'incomplete';
      process.exit(29);
    }
    await db.attachments.put(who, ref, { filename: 'partial', contentType: 'text/plain', chunks: chunks() });
  `, options.dbPath, options.dataDir, owner, ref], { timeout: 15000, windowsHide: true });
  assert.equal(child.status, 29, child.stderr?.toString());
  assert.equal(readdirSync(dir).length, 3);
  const { openStore } = await foundation('core/store');
  const reopened = openStore(options);
  try {
    reopened.attachments.cleanupStages('user-b', 'acc-1');
    assert.equal(readdirSync(dir).length, 3);
    // A failed cleanup must not consume the journal entry or follow an unexpected path.
    const partial = readdirSync(dir).find(name => name !== saved.id && name !== unrelated);
    const path = join(dir, partial);
    renameSync(path, path + '.held');
    mkdirSync(path);
    assert.throws(() => reopened.attachments.cleanupStages(owner, 'acc-1'), { code: 'UNSAFE_PATH' });
    rmdirSync(path);
    renameSync(path + '.held', path);
    const { createSyncEngine } = await foundation('sync/engine');
    let filesAtConnect;
    const engine = createSyncEngine({ store: reopened, registry: {
      async open() { filesAtConnect = readdirSync(dir).sort(); throw new Error('offline') },
    } });
    const result = await engine.syncAccount({ ownerId: owner, accountId: 'acc-1' });
    assert.equal(result.status, 'error');
    assert.deepEqual(filesAtConnect, [saved.id, unrelated].sort());
    reopened.attachments.cleanupStages(owner, 'acc-1');
    assert.deepEqual(readdirSync(dir).sort(), [saved.id, unrelated].sort());
    assert.equal((await reopened.attachments.read(owner, ref, saved.id)).toString(), 'complete');
    assert.deepEqual(reopened.attachments.list(owner, ref), [saved]);
  } finally { reopened.close() }
});

test('queued cancellation immediately frees capacity and preserves FIFO for other accounts', async () => {
  const { createWorkLimits } = await foundation('core/limits');
  const limits = createWorkLimits({ maxQueued: 2 });
  const gate = Promise.withResolvers();
  const calls = [];
  const busy = limits.parse(() => gate.promise);
  const controller = new AbortController();
  const cancelled = limits.parse(() => calls.push('cancelled'), controller.signal);
  const denied = assert.rejects(cancelled, { code: 'BUSY' });
  const next = limits.parse(() => calls.push('next'));
  controller.abort();
  const last = limits.parse(() => calls.push('last'));
  gate.resolve();
  await Promise.all([busy, denied, next, last]);
  assert.deepEqual(calls, ['next', 'last']);
  await assert.rejects(limits.parse(() => assert.fail('already aborted'), controller.signal), { code: 'BUSY' });
});
