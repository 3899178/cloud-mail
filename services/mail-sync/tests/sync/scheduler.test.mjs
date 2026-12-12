import test from 'node:test';
import assert from 'node:assert/strict';
test('scheduler rotates fairly, bounds due queue, and excludes paused/needs-auth accounts', async () => {
  const m = await import('../../src/sync/scheduler.mjs').catch(() => ({}));
  assert.equal(typeof m.createScheduler, 'function', 'fair scheduler exists');
  const calls = []; let now = 0;
  const store = { accounts: { scheduled: () => Array.from({ length: 50 }, (_, i) => ({ ownerId: `u${i % 5}`, accountId: `a${i}`, status: i === 0 ? 'paused' : i === 1 ? 'needs-auth' : 'active' })) } };
  let active = 0; let peak = 0;
  const engine = { async syncAccount(pair) { active++; peak = Math.max(peak, active); calls.push(pair.accountId); await new Promise(resolve => setImmediate(resolve)); active--; } };
  const scheduler = m.createScheduler({ store, engine, clock: () => now });
  await scheduler.tick();
  assert.equal(calls.length, 48); assert.ok(peak <= 2); assert.equal(new Set(calls).size, 48);
  await scheduler.tick(); assert.equal(calls.length, 48);
  now += 30000; await scheduler.tick(); assert.equal(calls.length, 96);
  assert.equal(calls[48], calls[1]);
});

test('a slow mailbox cannot block the next poll or IDLE wake for another tenant', async t => {
  const { createScheduler } = await import('../../src/sync/scheduler.mjs');
  let now = 0;
  const slow = { ownerId: 'slow', accountId: 'shared', status: 'active' };
  const fast = { ownerId: 'fast', accountId: 'shared', status: 'active' };
  const calls = [];
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  const scheduler = createScheduler({
    clock: () => now,
    store: { accounts: { scheduled: () => [slow, fast] } },
    engine: { async syncAccount(pair) {
      calls.push(pair.ownerId);
      if (pair.ownerId === slow.ownerId) await stalled;
    } },
  });
  const first = scheduler.tick();
  t.after(async () => { release(); await first; await scheduler.close(); });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  await turn();
  assert.deepEqual(calls, ['slow', 'fast']);
  scheduler.wake(fast);
  now = 4999;
  void scheduler.tick();
  await turn();
  assert.equal(calls.length, 2);
  now = 5000;
  void scheduler.tick();
  await turn();
  assert.deepEqual(calls, ['slow', 'fast', 'fast']);
  now = 35000;
  void scheduler.tick();
  await turn();
  assert.deepEqual(calls, ['slow', 'fast', 'fast', 'fast']);
});

test('overlapping polls reserve queued accounts and shutdown drains both workers', async () => {
  const { createScheduler } = await import('../../src/sync/scheduler.mjs');
  const accounts = [];
  const add = accountId => accounts.push({ ownerId: 'user', accountId, status: 'active' });
  const calls = [];
  const release = new Map();
  let active = 0; let peak = 0;
  const scheduler = createScheduler({
    store: { accounts: { scheduled: () => accounts } },
    clock: () => 0,
    engine: { async syncAccount({ accountId, signal }) {
      calls.push(accountId);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => {
        release.set(accountId, resolve);
        signal.addEventListener('abort', resolve, { once: true });
      });
      active--;
    } },
  });
  add('first');
  const first = scheduler.tick();
  add('waiting'); add('queued');
  const second = scheduler.tick();
  release.get('first')();
  await first;
  add('new');
  const third = scheduler.tick();
  assert.deepEqual(calls, ['first', 'waiting', 'new']);
  release.get('waiting')();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['first', 'waiting', 'new', 'queued']);
  await scheduler.close();
  await Promise.all([second, third]);
  assert.equal(active, 0);
  assert.equal(peak, 2);
  add('after-close');
  await scheduler.tick();
  assert.equal(calls.length, 4);
});
