import { randomUUID } from 'node:crypto';
import { fail, encodeSourceRef, identifier } from '../../../../shared/unified-mail/index.mjs';
import { text, integer } from './validation.mjs';

export function createReconciliation({ run, all, get, transaction, accountRow, messageRow, attachments }) {
  const refFor = (accountId, sourceId) => encodeSourceRef({ source: 'external', accountId, id: sourceId });
  return {
    baseline(who, accountId) { accountRow(who, accountId); return get('SELECT baseline_at AS baselineAt FROM sync_baselines WHERE owner_id=? AND account_id=?', who, accountId) || null; },
    catalog(who, accountId) {
      accountRow(who, accountId);
      return all('SELECT value FROM source_catalog WHERE owner_id=? AND account_id=? ORDER BY location', who, accountId).map(r => JSON.parse(r.value));
    },
    identities(who, accountId, catalog = this.catalog(who, accountId)) {
      accountRow(who, accountId);
      const partial = all('SELECT value FROM hydration_journal WHERE owner_id=? AND account_id=? ORDER BY source_id', who, accountId).map(r => JSON.parse(r.value));
      const committedIds = new Set(catalog.map(c => c.sourceId));
      return [...catalog, ...partial.filter(p => !committedIds.has(p.sourceId))];
    },
    journal(who, accountId, c) {
      accountRow(who, accountId); text(c.sourceId, 512); text(c.folder, 1024); text(c.uidValidity, 128); text(c.remoteId, 512); text(c.fingerprint, 2048, true); integer(c.receivedAt);
      if (c.admitted !== true || typeof c.unread !== 'boolean') fail('INVALID_INPUT');
      if (c.stableId !== undefined) text(c.stableId, 512); if (c.messageId !== undefined) text(c.messageId, 8192, true);
      const value = JSON.stringify({ folder: c.folder, uidValidity: c.uidValidity, remoteId: c.remoteId, sourceId: c.sourceId, fingerprint: c.fingerprint, stableId: c.stableId, messageId: c.messageId, admitted: true, unread: c.unread, receivedAt: c.receivedAt });
      const size = get('SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(value AS BLOB))),0) AS bytes FROM hydration_journal WHERE owner_id=? AND account_id=?', who, accountId);
      if (size.count >= 20000 || size.bytes + Buffer.byteLength(value) > 8 * 1024 * 1024) fail('CAPACITY_EXCEEDED');
      run('INSERT INTO hydration_journal VALUES(?,?,?,?) ON CONFLICT(owner_id,account_id,source_id) DO UPDATE SET value=excluded.value', who, accountId, c.sourceId, value);
    },
    oversized(who, accountId) {
      accountRow(who, accountId);
      return new Map(all('SELECT source_id,fingerprint FROM oversized_messages WHERE owner_id=? AND account_id=?', who, accountId)
        .map(row => [row.source_id, row.fingerprint]));
    },
    ready(who, ref) {
      messageRow(who, ref);
      return Boolean(get('SELECT 1 FROM message_ready WHERE owner_id=? AND ref=?', who, ref));
    },
    complete(who, ref) { messageRow(who, ref); run('INSERT INTO message_ready VALUES(?,?) ON CONFLICT DO NOTHING', who, ref); },
    clearContent(who, ref) { messageRow(who, ref); attachments.removeMessageFiles(who, ref); run('DELETE FROM message_ready WHERE owner_id=? AND ref=?', who, ref); },
    commit(who, accountId, input) {
      return this.prepareCommit(who, accountId, input)();
    },
    prepareCommit(who, accountId, { catalog, checkpoints, expectedFolders }) {
      accountRow(who, accountId);
      if (!Array.isArray(catalog) || catalog.length > 20000 || !Array.isArray(checkpoints) || checkpoints.length > 200 || !Array.isArray(expectedFolders) || !expectedFolders.length) fail('INVALID_INPUT');
      const expected = new Set(expectedFolders.map(f => text(f, 1024)));
      if (expected.size !== expectedFolders.length || checkpoints.length !== expected.size || new Set(checkpoints.map(c => c.folder)).size !== expected.size || checkpoints.some(c => !expected.has(c.folder))) fail('INCOMPLETE_SWEEP');
      // Account for the array brackets and commas without building a second full JSON string.
      let bytes = 2 + Math.max(0, catalog.length - 1);
      const present = new Set();
      const clean = catalog.map(c => {
        text(c.folder, 1024); text(c.uidValidity, 128); text(c.remoteId, 512); text(c.sourceId, 512); text(c.fingerprint, 2048, true);
        if (!expected.has(c.folder)) fail('INCOMPLETE_SWEEP');
        if (c.stableId !== undefined) text(c.stableId, 512);
        if (typeof c.admitted !== 'boolean' || typeof c.unread !== 'boolean') fail('INVALID_INPUT');
        integer(c.receivedAt);
        if (c.messageId !== undefined) text(c.messageId, 8192, true);
        const value = JSON.stringify({ folder: c.folder, uidValidity: c.uidValidity, remoteId: c.remoteId, sourceId: c.sourceId, fingerprint: c.fingerprint, stableId: c.stableId, messageId: c.messageId, admitted: c.admitted, unread: c.unread, receivedAt: c.receivedAt });
        bytes += Buffer.byteLength(value);
        if (bytes > 8 * 1024 * 1024) fail('CAPACITY_EXCEEDED');
        if (c.admitted) present.add(c.sourceId);
        return { location: JSON.stringify([c.folder, c.uidValidity, c.remoteId]), value, sourceId: c.sourceId, admitted: c.admitted, folder: c.folder, unread: c.unread };
      });
      // Freeze the validated rows before fetching bodies. Persist them only
      // after all attachments and the final inventory checks have succeeded.
      const savedCheckpoints = checkpoints.map(c => ({ ...c }));
      let applied = false;
      return (oversized) => {
        if (applied) fail('INCOMPLETE_SWEEP');
        applied = true;
        const sweepId = randomUUID();
        transaction(() => {
          if (oversized) {
            const old = this.oversized(who, accountId);
            for (const id of old.keys()) {
              if (!oversized.has(id)) run('DELETE FROM oversized_messages WHERE owner_id=? AND account_id=? AND source_id=?', who, accountId, id);
            }
            for (const [id, fingerprint] of oversized) {
              if (!present.has(id)) fail('INCOMPLETE_SWEEP');
              if (old.get(id) !== fingerprint) run('INSERT OR REPLACE INTO oversized_messages VALUES(?,?,?,?)', who, accountId, id, fingerprint);
            }
          }
          const previous = new Map();
          for (const row of all('SELECT location,value FROM source_catalog WHERE owner_id=? AND account_id=?', who, accountId)) {
            previous.set(row.location, row.value);
          }
          const partial = new Set(all('SELECT source_id FROM hydration_journal WHERE owner_id=? AND account_id=?', who, accountId).map(r => r.source_id));
          const deleted = new Set();
          // Committed identities override incomplete hydration, including historical entries.
          function considerOld({ sourceId, admitted }) {
            partial.delete(sourceId);
            if (admitted && !present.has(sourceId)) deleted.add(refFor(accountId, sourceId));
          }
          for (const c of clean) {
            const { location, value } = c;
            const old = previous.get(location);
            const changed = old !== value;
            if (old !== undefined) considerOld(changed ? JSON.parse(old) : c);
            previous.delete(location);
            if (changed) run('INSERT INTO source_catalog VALUES(?,?,?,?) ON CONFLICT(owner_id,account_id,location) DO UPDATE SET value=excluded.value', who, accountId, location, value);
            if (c.admitted) run('UPDATE messages SET unread=?,folder=? WHERE owner_id=? AND ref=? AND (unread<>? OR folder<>?)', Number(c.unread), c.folder, who, refFor(accountId, c.sourceId), Number(c.unread), c.folder);
          }
          for (const [location, value] of previous) {
            considerOld(JSON.parse(value));
            run('DELETE FROM source_catalog WHERE owner_id=? AND account_id=? AND location=?', who, accountId, location);
          }
          for (const id of partial) if (!present.has(id)) deleted.add(refFor(accountId, id));
          for (const c of savedCheckpoints) {
            text(c.folder, 1024); text(c.cursor, 8192, true); text(c.uidValidity, 128); integer(c.baselineAt);
            if (c.auditAt !== undefined) integer(c.auditAt);
            run('INSERT INTO checkpoints VALUES(?,?,?,?) ON CONFLICT(owner_id,account_id,folder) DO UPDATE SET value=excluded.value', who, accountId, c.folder, JSON.stringify({ cursor: c.cursor, uidValidity: c.uidValidity, baselineAt: c.baselineAt, ...(c.auditAt !== undefined ? { auditAt: c.auditAt } : {}) }));
          }
          run('INSERT INTO completed_sweeps VALUES(?,?,?,?)', who, accountId, sweepId, JSON.stringify([...deleted]));
          run('INSERT INTO sync_baselines VALUES(?,?,?) ON CONFLICT DO NOTHING', who, accountId, accountRow(who, accountId).created_at);
          run('DELETE FROM hydration_journal WHERE owner_id=? AND account_id=?', who, accountId);
        });
        return sweepId;
      };
    },
    // Exact completed-sweep capability gates explicitly captured tenant-owned deletion targets.
    prune(who, accountId, sweepId) {
      accountRow(who, accountId); identifier(sweepId);
      const sweep = get('SELECT targets FROM completed_sweeps WHERE owner_id=? AND account_id=? AND id=?', who, accountId, sweepId);
      if (!sweep) fail('INCOMPLETE_SWEEP');
      const targets = JSON.parse(sweep.targets);
      // Recheck current membership for delayed sweeps, without materializing
      // the entire pre-binding history or its message metadata in JS.
      const present = new Set();
      if (targets.length) {
        const active = all(`SELECT json_extract(value, '$.sourceId') AS sourceId FROM source_catalog
          WHERE owner_id=? AND account_id=? AND json_extract(value, '$.admitted')=1`, who, accountId);
        for (const row of active) present.add(refFor(accountId, row.sourceId));
      }
      for (const ref of targets) {
        if (present.has(ref)) continue;
        const row = get('SELECT account_id FROM messages WHERE owner_id=? AND ref=?', who, ref);
        if (!row) continue;
        if (row.account_id !== accountId) fail('NOT_FOUND');
        attachments.removeMessageFiles(who, ref);
        run('DELETE FROM messages WHERE owner_id=? AND account_id=? AND ref=?', who, accountId, ref);
      }
      run('DELETE FROM completed_sweeps WHERE owner_id=? AND account_id=? AND id=?', who, accountId, sweepId);
    },
    pendingSweeps(who, accountId) { accountRow(who, accountId); return all('SELECT id FROM completed_sweeps WHERE owner_id=? AND account_id=?', who, accountId).map(r => r.id); },
    update(who, ref, { unread }) { messageRow(who, ref); if (typeof unread !== 'boolean') fail('INVALID_INPUT'); run('UPDATE messages SET unread=? WHERE owner_id=? AND ref=?', Number(unread), who, ref); },
  };
}
