// Run separately with node --max-old-space-size=96 --test tests/catalog-benchmark.mjs.
// Measures only SQLite catalog commit and pruning. No real mail or provider connections.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, account } from './core/helpers.mjs';

test('five tenants with ten accounts each retain metadata for 500,000 historical messages', async t => {
  const { store } = await fixture(t);
  const pairs = Array.from({ length: 50 }, (_, n) => ['user-' + (n % 5), 'acct-' + Math.floor(n / 5)]);
  for (const pair of pairs) account(store, ...pair);
  const catalog = Array.from({ length: 10000 }, (_, i) => ({
    folder: 'Archive', uidValidity: '1', remoteId: String(i + 1), sourceId: 's-' + i,
    fingerprint: 'f-' + i, receivedAt: i, admitted: false, unread: true,
  }));
  const input = { catalog, expectedFolders: ['Archive'],
    checkpoints: [{ folder: 'Archive', uidValidity: '1', cursor: 'cursor', baselineAt: 1 }] };
  for (const phase of ['baseline', 'sync1', 'sync2', 'sync3']) {
    const start = performance.now();
    for (const pair of pairs) {
      const id = store.sources.commit(...pair, input);
      store.sources.prune(...pair, id);
    }
    t.diagnostic(JSON.stringify({ phase, ms: Math.round(performance.now() - start), peakRssKiB: process.resourceUsage().maxRSS }));
  }
  for (const pair of pairs) {
    assert.equal(store.sources.catalog(...pair).length, 10000);
    assert.equal(store.messages.list(pair[0], { accountId: pair[1] }).items.length, 0);
    assert.deepEqual(store.sources.pendingSweeps(...pair), []);
  }
});
