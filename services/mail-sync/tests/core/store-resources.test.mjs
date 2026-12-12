import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture, account, ingest, mail } from './helpers.mjs';

test('owned prepared statements bound native compilations across interleaved tenants, rollback and reopen', async t => {
  const original = DatabaseSync.prototype.prepare; let compilations = 0;
  DatabaseSync.prototype.prepare = function(sql) { compilations++; return original.call(this, sql); };
  t.after(() => { DatabaseSync.prototype.prepare = original; });
  const { store, options } = await fixture(t);
  for (const who of ['alpha', 'beta']) account(store, who, 'shared');
  for (let n = 0; n < 2000; n++) {
    const who = n % 2 ? 'alpha' : 'beta';
    ingest(store, who, 'shared', [mail(`m-${n}`, n)], `cursor-${n}`);
    store.credentials.set(who, 'shared', 'password', who);
    assert.equal(store.credentials.get(who, 'shared', 'password'), who);
  }
  assert.throws(() => ingest(store, 'alpha', 'shared', [mail('rolled-back'), { ...mail('bad'), unread: 'bad' }], 'bad'));
  assert.equal(store.checkpoints.get('alpha', 'shared', 'Archive').cursor, 'cursor-1999');
  assert.equal(store.messages.list('alpha').items.length, 50);
  assert.ok(store.messages.list('beta').items.every(m => m.receivedAt % 2 === 0));
  assert.equal(store.assertions.consume('alpha', 'nonce', options.clock() + 10000), true);
  assert.equal(store.assertions.consume('alpha', 'nonce', options.clock() + 10000), false);
  assert.equal(store.assertions.consume('beta', 'nonce', options.clock() + 10000), true);
  const db = new DatabaseSync(options.dbPath);
  db.exec("CREATE TRIGGER reject_fixture BEFORE INSERT ON messages WHEN NEW.source_id='native-error' BEGIN SELECT RAISE(ABORT,'fixture native error'); END;");
  assert.throws(() => ingest(store, 'alpha', 'shared', [mail('native-prefix'), mail('native-error')], 'native-error'), /fixture native error/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE source_id IN ('rolled-back','native-prefix')").get().n, 0);
  ingest(store, 'beta', 'shared', [mail('after-native-error', 2002)], 'native-recovered');
  assert.equal(store.checkpoints.get('alpha', 'shared', 'Archive').cursor, 'cursor-1999');
  assert.equal(store.checkpoints.get('beta', 'shared', 'Archive').cursor, 'native-recovered');
  db.close();
  t.diagnostic(`native compilations=${compilations} across 2000 interleaved writes plus native error/rollback/reuse`);
  assert.ok(compilations < 64, `native prepare count ${compilations} must stay bounded`);
  store.close(); assert.throws(() => store.accounts.list('alpha')); store.close();
  const { openStore } = await import('../../src/core/store.mjs'); const reopened = openStore(options);
  try { assert.equal(reopened.credentials.get('beta', 'shared', 'password'), 'beta'); assert.equal(reopened.checkpoints.get('alpha', 'shared', 'Archive').cursor, 'cursor-1999'); } finally { reopened.close(); }
});

test('unchanged complete catalog sweep performs no source_catalog writes and changed sweep deletes exact locations', async t => {
  const { store, options } = await fixture(t); account(store, 'alpha', 'shared');
  const db = new DatabaseSync(options.dbPath);
  db.exec(`CREATE TABLE audit(op TEXT); CREATE TRIGGER catalog_insert AFTER INSERT ON source_catalog BEGIN INSERT INTO audit VALUES('insert'); END; CREATE TRIGGER catalog_delete AFTER DELETE ON source_catalog BEGIN INSERT INTO audit VALUES('delete'); END; CREATE TRIGGER catalog_update AFTER UPDATE ON source_catalog BEGIN INSERT INTO audit VALUES('update'); END;`);
  const c = n => ({ folder: 'Archive', uidValidity: '1', remoteId: String(n), sourceId: `s-${n}`, fingerprint: `f-${n}`, receivedAt: n, unread: true, admitted: false });
  const commit = catalog => store.sources.commit('alpha', 'shared', { catalog, expectedFolders: ['Archive'], checkpoints: [{ folder: 'Archive', uidValidity: '1', cursor: 'cursor', baselineAt: 1 }] });
  commit([c(1), c(2)]); db.exec('DELETE FROM audit');
  commit([c(1), c(2)]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audit').get().n, 0);
  commit([{ ...c(2), unread: false }, c(3)]);
  assert.deepEqual(db.prepare('SELECT op FROM audit ORDER BY op').all().map(r => r.op), ['delete', 'insert', 'update']);
  assert.deepEqual(store.sources.catalog('alpha', 'shared').map(c => [c.remoteId, c.unread]), [['2', false], ['3', true]]);
  db.close();
});

test('unchanged 10k history needs one catalog read per commit and none for empty pruning', async t => {
  const { store } = await fixture(t);
  account(store, 'alpha', 'shared');
  const catalog = Array.from({ length: 10000 }, (_, n) => ({
    folder: 'Archive', uidValidity: '1', remoteId: String(n + 1), sourceId: 's-' + n,
    fingerprint: 'f-' + n, receivedAt: n, admitted: false, unread: false,
  }));
  const cycle = () => {
    const id = store.sources.commit('alpha', 'shared', { catalog, expectedFolders: ['Archive'],
      checkpoints: [{ folder: 'Archive', uidValidity: '1', cursor: 'cursor', baselineAt: 1 }] });
    store.sources.prune('alpha', 'shared', id);
  };
  cycle();
  const prepare = DatabaseSync.prototype.prepare;
  // The store caches prepared statements. Count actual executions on cached handles.
  const db = new DatabaseSync(':memory:');
  const proto = Object.getPrototypeOf(prepare.call(db, 'SELECT 1'));
  db.close();
  const all = proto.all;
  let reads = 0;
  proto.all = function (...args) {
    if (/FROM source_catalog\b/i.test(this.sourceSQL)) reads++;
    return all.apply(this, args);
  };
  t.after(() => { proto.all = all; });
  const start = performance.now();
  for (let i = 0; i < 5; i++) cycle();
  t.diagnostic('5 unchanged 10k commits + prune: ' + Math.round(performance.now() - start) + ' ms, reads=' + reads);
  assert.equal(reads, 5);
  assert.deepEqual(store.sources.pendingSweeps('alpha', 'shared'), []);
  assert.equal(store.sources.catalog('alpha', 'shared').length, 10000);
});

test('delayed pruning distinguishes replacement, restored, historical and journal-only identities across tenants', async t => {
  const { store } = await fixture(t);
  const ids = ['replaced', 'restored', 'historical', 'partial', 'replacement', 'unrelated'];
  for (const who of ['alpha', 'beta']) {
    account(store, who, 'shared');
    ingest(store, who, 'shared', ids.map(id => ({ ...mail(id), subject: id })));
  }
  const row = (sourceId, remoteId, admitted = true) => ({
    folder: 'Archive', uidValidity: '1', remoteId, sourceId, fingerprint: sourceId,
    receivedAt: 1000, admitted, unread: true,
  });
  const commit = catalog => store.sources.commit('alpha', 'shared', { catalog, expectedFolders: ['Archive'],
    checkpoints: [{ folder: 'Archive', uidValidity: '1', cursor: 'cursor', baselineAt: 1 }] });
  const prune = id => store.sources.prune('alpha', 'shared', id);
  const historical = row('historical', '3', false);
  prune(commit([row('replaced', '1'), row('restored', '2'), historical]));
  store.sources.journal('alpha', 'shared', row('partial', '4'));
  store.sources.journal('alpha', 'shared', row('historical', '5'));
  const delayed = commit([row('replacement', '1'), historical]);
  prune(commit([row('replacement', '1'), row('restored', '6'), historical]));
  prune(delayed);
  const subjects = who => store.messages.list(who).items.map(m => m.subject).sort();
  assert.deepEqual(subjects('alpha'), ['historical', 'replacement', 'restored', 'unrelated']);
  assert.deepEqual(subjects('beta'), [...ids].sort());
  assert.throws(() => prune(delayed), { code: 'INCOMPLETE_SWEEP' });
});

test('catalog byte limit includes separators, multibyte characters and JSON escaping before a checkpoint advances', async t => {
  const { store } = await fixture(t);
  account(store, 'alpha', 'shared');
  const catalog = Array.from({ length: 1024 }, (_, i) => ({
    folder: 'Archive', uidValidity: '1', remoteId: String(i), sourceId: 's-' + i,
    fingerprint: '邮件"\\', messageId: '', receivedAt: i, admitted: false, unread: true,
  }));
  let remaining = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(catalog));
  for (const row of catalog) {
    row.messageId = 'x'.repeat(Math.min(8191, remaining));
    remaining -= row.messageId.length;
  }
  assert.equal(remaining, 0);
  const commit = cursor => store.sources.commit('alpha', 'shared', { catalog, expectedFolders: ['Archive'],
    checkpoints: [{ folder: 'Archive', uidValidity: '1', cursor, baselineAt: 1 }] });
  const id = commit('exact');
  catalog[0].messageId += 'x';
  assert.throws(() => commit('over'), { code: 'CAPACITY_EXCEEDED' });
  assert.equal(store.checkpoints.get('alpha', 'shared', 'Archive').cursor, 'exact');
  assert.deepEqual(store.sources.pendingSweeps('alpha', 'shared'), [id]);
});

test('preparing a catalog snapshots its values without advancing state and permits one commit', async t => {
  const { store } = await fixture(t);
  account(store, 'alpha', 'shared');
  const row = { folder: 'Archive', uidValidity: '1', remoteId: '1', sourceId: 'saved',
    fingerprint: 'fingerprint', admitted: false, unread: false, receivedAt: 123 };
  const checkpoint = { folder: 'Archive', uidValidity: '1', cursor: 'saved', baselineAt: 1 };
  const apply = store.sources.prepareCommit('alpha', 'shared', {
    catalog: [row], checkpoints: [checkpoint], expectedFolders: ['Archive'],
  });
  assert.deepEqual(store.sources.catalog('alpha', 'shared'), []);
  assert.equal(store.checkpoints.get('alpha', 'shared', 'Archive'), null);
  assert.deepEqual(store.sources.pendingSweeps('alpha', 'shared'), []);
  checkpoint.cursor = 'changed';
  row.sourceId = 'changed';
  const id = apply();
  assert.equal(store.sources.catalog('alpha', 'shared')[0].sourceId, 'saved');
  assert.equal(store.checkpoints.get('alpha', 'shared', 'Archive').cursor, 'saved');
  assert.throws(apply, { code: 'INCOMPLETE_SWEEP' });
  assert.deepEqual(store.sources.pendingSweeps('alpha', 'shared'), [id]);
});

test('prune checks only admitted source IDs when a deleted message shares a folder with 10k historical rows', async t => {
  const { store } = await fixture(t);
  account(store, 'alpha', 'shared');
  ingest(store, 'alpha', 'shared', [mail('gone'), mail('kept')]);
  const row = (id, admitted) => ({
    folder: 'Archive', uidValidity: '1', remoteId: id, sourceId: id,
    fingerprint: id, admitted, receivedAt: 123, unread: false,
  });
  const history = Array.from({ length: 10000 }, (_, i) => row('history-' + i, false));
  const commit = rows => store.sources.commit('alpha', 'shared', {
    catalog: history.concat(rows), expectedFolders: ['Archive'],
    checkpoints: [{ folder: 'Archive', uidValidity: '1', cursor: '1', baselineAt: 1 }],
  });
  store.sources.prune('alpha', 'shared', commit([row('gone', true), row('kept', true)]));
  const pending = commit([row('kept', true)]);
  const db = new DatabaseSync(':memory:');
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  db.close();
  const all = proto.all;
  let readRows = 0;
  proto.all = function (...args) {
    const rows = all.apply(this, args);
    if (/FROM source_catalog\b/i.test(this.sourceSQL)) readRows += rows.length;
    return rows;
  };
  try { store.sources.prune('alpha', 'shared', pending); }
  finally { proto.all = all; }
  assert.equal(readRows, 1);
  assert.equal(store.messages.list('alpha').items.length, 1);
  assert.equal(store.sources.catalog('alpha', 'shared').length, 10001);
});
