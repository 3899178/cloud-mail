import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, account, owner } from '../core/helpers.mjs';
test('pooled provider leases serialize per account and abort closes the active connection', async t => {
  const { store } = await fixture(t); const a = account(store);
  store.credentials.set(owner, a.id, 'protocol', JSON.stringify({ password: 'fixture', config: { imap: { host: 'mail.test', port: 993, secure: true }, smtp: { host: 'mail.test', port: 465, secure: true } } }));
  const { createProviderRegistry } = await import('../../src/providers/registry.mjs'); let connections = 0; let closed = 0;
  const registry = createProviderRegistry({ store, sessionFactory: async () => { connections++; let usable = true; return { usable: () => usable, close: async () => { usable = false; closed++; } }; } }); t.after(() => registry.close());
  const controller = new AbortController(); const first = await registry.open({ ownerId: owner, account: a, signal: controller.signal });
  let acquired = false; const second = registry.open({ ownerId: owner, account: a }).then(s => { acquired = true; return s; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(acquired, false);
  controller.abort(); await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, 1, 'abort closes the active transport');
  await first.close(); await (await second).close(); assert.equal(connections, 2);
});

test('idle provider connections stay bounded while 50 accounts retain durable state', async t => {
  const { store } = await fixture(t); const { createProviderRegistry } = await import('../../src/providers/registry.mjs');
  let active=0, peak=0;
  const registry=createProviderRegistry({store,sessionFactory:async()=>{ active++;peak=Math.max(peak,active);let closed=false;return {usable:()=>!closed,close:async()=>{if(!closed){closed=true;active--;}}}; }});t.after(()=>registry.close());
  for(let i=0;i<50;i++) {
    const a=store.accounts.create(owner,{id:`pool-${i}`,provider:'imap',address:'fixture@example.test'});
    store.credentials.set(owner,a.id,'protocol',JSON.stringify({password:'fixture',config:{imap:{host:'fixture.test',port:993,secure:true},smtp:{host:'fixture.test',port:465,secure:true}}}));
    const lease=await registry.open({ownerId:owner,account:a});await lease.close();
    assert.ok(active<=2, `idle connections ${active} exceed bound`);
  }
  assert.ok(peak<=3);assert.equal(store.accounts.list(owner).length,50);
});

test('cancelling 50 in-flight opens closes late transports before another lease can use them', async t => {
  const { createProviderRegistry } = await import('../../src/providers/registry.mjs');
  let active = 0, created = 0, acquired = 0;
  let controller;
  const registry = createProviderRegistry({ adapters: { imap: async ({ signal }) => {
    active++;
    created++;
    const transport = { usable: () => true, acquire() { acquired++; }, async close() { active--; } };
    if (signal) controller.abort();
    return transport;
  } } });
  t.after(() => registry.close());
  for (let i = 0; i < 50; i++) {
    controller = new AbortController();
    await assert.rejects(registry.open({ ownerId: 'u' + (i % 5), account: { id: 'a' + Math.floor(i / 5), provider: 'imap' },
      signal: controller.signal }), { name: 'AbortError' });
  }
  assert.equal(active, 0);
  assert.equal(acquired, 0);
  const fresh = await registry.open({ ownerId: 'u0', account: { id: 'a0', provider: 'imap' } });
  assert.equal(created, 51);
  await fresh.close();
});

test('failed acquisition holds the next lease until cleanup settles, even if close fails', async t => {
  const { createProviderRegistry } = await import('../../src/providers/registry.mjs');
  const cleaning = Promise.withResolvers(), release = Promise.withResolvers();
  const pair = { ownerId: owner, account: { id: 'a', provider: 'imap' } };
  let attempts = 0;
  const registry = createProviderRegistry({ adapters: { imap: async () => {
    if (++attempts > 1) return { usable: () => true, async close() {} };
    return {
      usable: () => true,
      acquire() { throw new Error('acquire failed'); },
      async close() {
        cleaning.resolve();
        await release.promise;
        throw new Error('close failed');
      },
    };
  } } });
  t.after(() => registry.close());
  const failed = assert.rejects(registry.open(pair), /acquire failed/);
  await cleaning.promise;
  const next = registry.open(pair);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  release.resolve();
  await failed;
  await (await next).close();
  assert.equal(attempts, 2);
});

test('a cancelled waiter does not remove a reusable connection from idle accounting', async t => {
  const { createProviderRegistry } = await import('../../src/providers/registry.mjs');
  let active = 0;
  const registry = createProviderRegistry({ adapters: { imap: async () => {
    active++;
    return { usable: () => true, async close() { active--; } };
  } } });
  t.after(() => registry.close());
  for (let i = 0; i < 5; i++) {
    const pair = { ownerId: owner, account: { id: 'a' + i, provider: 'imap' } };
    const first = await registry.open(pair);
    const controller = new AbortController();
    const waiting = registry.open({ ...pair, signal: controller.signal });
    controller.abort();
    await first.close();
    await assert.rejects(waiting, { name: 'AbortError' });
  }
  assert.equal(active, 2);
});
