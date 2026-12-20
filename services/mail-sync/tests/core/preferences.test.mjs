import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, account, owner, ingest } from './helpers.mjs';
import { openStore } from '../../src/core/store.mjs';

const initial = { alias: '', group: '', pinned: false, revision: 0 };
const preference = { alias: '  教务  ', group: ' 校园 ', pinned: true, revision: 0 };

test('external mailbox preferences are per owner, persist across restart, and end at unlink', async t => {
  const { store, options } = await fixture(t);
  const { id } = account(store);
  account(store, 'other', id);
  ingest(store);
  store.credentials.set(owner, id, 'protocol', 'unchanged');
  const before = store.accounts.setStatus(owner, id, 'paused');
  assert.deepEqual(before.preferences, initial);
  const saved = store.accounts.savePreferences(owner, id, preference);
  assert.deepEqual(saved, { alias: '教务', group: '校园', pinned: true, revision: 1 });
  assert.deepEqual(store.accounts.get(owner, id), { ...before, preferences: saved });
  assert.deepEqual(store.accounts.get('other', id).preferences, initial);
  assert.throws(() => store.accounts.savePreferences('stranger', id, preference), { code:'NOT_FOUND' });
  assert.equal(store.credentials.get(owner, id, 'protocol'), 'unchanged');
  assert.deepEqual(store.checkpoints.get(owner, id, 'Archive'), { cursor: 'event-1' });
  store.close();
  const reopened = openStore(options);
  try {
    assert.deepEqual(reopened.accounts.list(owner)[0].preferences, saved);
    assert.throws(() => reopened.accounts.savePreferences(owner, id, preference), { code:'CONFLICT' });
    assert.deepEqual(reopened.accounts.savePreferences(owner, id, { ...initial, revision: 1 }), { ...initial, revision: 2 });
    reopened.accounts.savePreferences(owner, id, { ...preference, revision: 2 });
    reopened.accounts.remove(owner, id);
    assert.deepEqual(account(reopened, owner, id).preferences, initial);
  } finally { reopened.close(); }
});

test('preference validation rejects invalid types, controls, long labels and unrelated fields without writes', async t => {
  const { store } = await fixture(t);
  const { id } = account(store);
  for (const invalid of [null, [], {}, { ...preference, ownerId:'other' }, { ...preference, address:'other@example.test' },
    { ...preference, group:'\n' }, { ...preference, group:'a\u202eb' }, { ...preference, group:'界'.repeat(25) },
    { ...preference, alias:'界'.repeat(41) }, { ...preference, alias:'\ud800' }, { ...preference, revision:-1 },
    { ...preference, group:null }, { ...preference, pinned:1 }]) {
    assert.throws(() => store.accounts.savePreferences(owner, id, invalid), { code:'INVALID_INPUT' });
  }
  assert.deepEqual(store.accounts.get(owner, id).preferences, initial);
});
