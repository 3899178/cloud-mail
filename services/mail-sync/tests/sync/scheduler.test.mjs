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

test('an idle slot takes queued mailboxes from a different poll while its provider is stalled', async t => {
  const { createScheduler } = await import('../../src/sync/scheduler.mjs');
  const accounts = Array.from({ length: 50 }, (_, i) => ({
    ownerId: 'owner-' + Math.floor(i / 10), accountId: String(i % 10), status: 'active',
  }));
  let available = 1;
  const first = Promise.withResolvers();
  const slow = Promise.withResolvers();
  const calls = [];
  let active = 0, peak = 0;
  const scheduler = createScheduler({
    clock: () => 0,
    store: { accounts: { scheduled: () => accounts.slice(0, available) } },
    engine: { async syncAccount({ ownerId, accountId }) {
      peak = Math.max(peak, ++active);
      calls.push([ownerId, accountId]);
      if (calls.length === 1) await first.promise;
      else if (calls.length === 2) await slow.promise;
      active--;
    } },
  });
  t.after(async () => { first.resolve(); slow.resolve(); await scheduler.close(); });
  const initial = scheduler.tick();
  available = 50;
  const overlapping = scheduler.tick();
  assert.equal(calls.length, 2);
  first.resolve();
  await initial;
  await scheduler.tick();
  assert.equal(calls.length, 50);
  assert.equal(active, 1);
  assert.equal(peak, 2);
  assert.equal(new Set(calls.map(pair => JSON.stringify(pair))).size, 50);
  slow.resolve();
  await overlapping;
  await scheduler.tick();
  assert.equal(calls.length, 50);
});

test('an overlapping poll drops a queued mailbox that now requires login', async t => {
  const { createScheduler } = await import('../../src/sync/scheduler.mjs');
  const accounts = ['first','slow','expired','ready'].map(accountId => ({ ownerId: 'a', accountId, status: 'active' }));
  const first = Promise.withResolvers(), slow = Promise.withResolvers();
  const calls = [];
  let count = 1;
  const scheduler = createScheduler({
    clock: () => 0,
    store: { accounts: { scheduled: () => accounts.slice(0, count).map(a => ({ ...a })) } },
    engine: { async syncAccount({ accountId }) {
      calls.push(accountId);
      if (accountId === 'first') await first.promise;
      if (accountId === 'slow') await slow.promise;
    } },
  });
  t.after(async () => { first.resolve(); slow.resolve(); await scheduler.close(); });
  const initial = scheduler.tick();
  count = accounts.length;
  const overlapping = scheduler.tick();
  accounts[2].status = 'needs-auth';
  first.resolve();
  await initial;
  await scheduler.tick();
  slow.resolve();
  await overlapping;
  assert.deepEqual(calls, ['first','slow','ready']);
  accounts[2].status = 'active';
  await scheduler.tick();
  assert.deepEqual(calls, ['first','slow','ready','expired']);
});

test('scheduled reconnect admission rechecks eligibility after waiting for a slot', async t => {
  const { fixture, account, owner } = await import('../core/helpers.mjs');
  const { createScheduler } = await import('../../src/sync/scheduler.mjs');
  const { createSyncEngine } = await import('../../src/sync/engine.mjs');
  const { store } = await fixture(t);
  const { id } = account(store);
  let attempts = 0;
  for (const status of ['needs-auth', 'pending']) {
    store.accounts.setStatus(owner, id, 'active');
    const engine = createSyncEngine({
      store,
      limits: { reconnect(task) {
        store.accounts.setStatus(owner, id, status);
        return task();
      } },
      registry: { async open() { attempts++; throw new Error('unexpected connection'); } },
    });
    const scheduler = createScheduler({ store, engine });
    await scheduler.tick();
    await scheduler.close();
    assert.equal(attempts, 0);
    assert.equal(store.accounts.get(owner, id).status, status);
  }
});

test('queued polls respect a newer manual failure until the persisted retry deadline', async t => {
  const { fixture, account, owner } = await import('../core/helpers.mjs');
  const { createScheduler } = await import('../../src/sync/scheduler.mjs');
  const { createSyncEngine } = await import('../../src/sync/engine.mjs');
  const { store, tick, options: { clock } } = await fixture(t);
  const ids = ['a','b','c','d'];
  for (const id of ids) {
    account(store, owner, id);
    store.accounts.setStatus(owner, id, 'active');
  }
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const calls = [];
  const engine = createSyncEngine({ store, registry: {
    async open({ account: { id } }) {
      calls.push(id);
      if (id === 'c') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      return {
        folders: async () => [{ id: 'INBOX', kind: 'inbox' }],
        snapshot: async () => ({ uidValidity: '1', cursor: 'empty', messages: [] }),
        close: async () => {},
      };
    },
  } });
  // Hold both scheduler workers after they release their provider slots.
  const scheduler = createScheduler({ store, clock, engine: {
    async syncAccount(pair) {
      const result = await engine.syncAccount(pair);
      if (pair.accountId === 'a' || pair.accountId === 'b') {
        entered.resolve();
        await release.promise;
      }
      return result;
    },
  } });
  t.after(async () => { release.resolve(); await scheduler.close(); });
  const batch = scheduler.tick();
  await entered.promise;
  const pair = { ownerId: owner, accountId: 'c' };
  const failed = await engine.syncAccount(pair);
  assert.equal(failed.errorCode, 'PROVIDER_TIMEOUT');
  tick(15000);
  release.resolve();
  await batch;
  assert.deepEqual(calls, ['a','b','c','d']);
  assert.deepEqual(store.accounts.get(owner, 'c'), failed);
  assert.equal(store.accounts.get(owner, 'd').health.phase, 'complete');
  tick(failed.health.nextRetryAt - clock() - 1);
  await scheduler.tick();
  assert.equal(calls.filter(id => id === 'c').length, 1);
  tick(1);
  await scheduler.tick();
  assert.equal(calls.filter(id => id === 'c').length, 2);
  assert.equal((await engine.syncAccount(pair)).health.failureCount, 3);
});
