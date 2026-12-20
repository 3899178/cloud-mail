import { createHash } from 'node:crypto';
import { encodeSourceRef, fail } from '../../../../shared/unified-mail/index.mjs';
import { createWorkLimits } from '../core/limits.mjs';
import { providerCode } from '../providers/errors.mjs';
import { parseMime } from './mime.mjs';
import { createAccountLifecycle } from '../core/lifecycle.mjs';

const normal = new Set(['normal', 'inbox', 'archive', 'rule']);
const location = c => JSON.stringify([c.folder, c.uidValidity, c.remoteId]);
const digest = value => createHash('sha256').update(value).digest('hex');
export function createSyncEngine({ store, registry, limits = createWorkLimits(), lifecycle = createAccountLifecycle({ store }) }) {
  const running = new Map(); const controllers = new Map();
  async function synchronize({ ownerId, accountId, signal, lease, scheduled, retryOversized = false }) {
    const account = store.accounts.get(ownerId, accountId);
    if (account.status === 'paused') return account;
    // The reconnect queue can outlive a login. Preserve explicit binding and
    // reauthorization checks while refusing stale background work.
    if (scheduled && !['active', 'connecting', 'error'].includes(account.status)) return account;
    if (!store.accounts.beginSync(ownerId, accountId, { scheduled })) return account;
    let session;
    try {
      signal?.throwIfAborted();
      lease.check();
      store.attachments.cleanupStages(ownerId, accountId);
      session = await registry.open({ ownerId, account, signal });
      lease.check();
      const folders = (await session.folders()).filter(f => normal.has(f.kind));
      if (folders.length > 200) fail('CAPACITY_EXCEEDED');
      if (!folders.length || new Set(folders.map(f => f.id)).size !== folders.length) fail('SYNC_FAILED');
      const snapshots = []; const current = []; let metadataBytes = 0;
      const committed = store.sources.catalog(ownerId, accountId);
      const previous = store.sources.identities(ownerId, accountId, committed);
      const byFolder = new Map();
      for (const row of committed) {
        if (!byFolder.has(row.folder)) byFolder.set(row.folder, []);
        byFolder.get(row.folder).push(row);
      }
      const stable = new Map();
      const completedIds = new Set();
      for (const row of previous) {
        if (row.stableId) stable.set(row.stableId, row);
        if (row.admitted) completedIds.add(row.sourceId);
      }
      const receivedStableIds = new Set(stable.keys());
      const checkpoints = new Map();
      for (const folder of folders) {
        signal?.throwIfAborted();
        const checkpoint = store.checkpoints.get(ownerId, accountId, folder.id);
        checkpoints.set(folder.id, checkpoint);
        const snapshot = await session.snapshot(folder.id, { checkpoint, catalog: byFolder.get(folder.id) || [], receivedStableIds, baselineAt: account.createdAt, signal });
        if (!Array.isArray(snapshot.messages)) fail('SYNC_FAILED');
        if (snapshot.messages.length + current.length > 20000) fail('CAPACITY_EXCEEDED');
        snapshots.push({ folder, snapshot });
        for (const m of snapshot.messages) current.push({ folder: folder.id, uidValidity: String(snapshot.uidValidity), remoteId: String(m.id), fingerprint: m.fingerprint ?? `${m.key || ''}:${m.receivedAt}`, stableId: m.stableId, messageId: m.messageId, receivedAt: m.receivedAt, unread: m.unread, metadata: m });
        metadataBytes += Buffer.byteLength(JSON.stringify(snapshot.messages));
        if (metadataBytes > 8 * 1024 * 1024) fail('CAPACITY_EXCEEDED');
      }
      // Use one location key per row for both duplicate detection and matching.
      const currentLocations = new Map();
      for (const row of current) currentLocations.set(location(row), row);
      if (currentLocations.size !== current.length) fail('SYNC_FAILED');
      const previousLocations = new Map();
      const fingerprintGroups = new Map();
      for (const row of previous) {
        const key = location(row);
        if (currentLocations.has(key)) {
          previousLocations.set(key, row);
          continue;
        }
        // Only disappeared rows are eligible for a one-to-one move. Keep
        // separate queues to reject ambiguous moves across the bind boundary.
        let group = fingerprintGroups.get(row.fingerprint);
        if (!group) {
          group = { admitted: new Set(), historical: new Set() };
          fingerprintGroups.set(row.fingerprint, group);
        }
        (row.admitted ? group.admitted : group.historical).add(row);
      }
      const hasBaseline = Boolean(store.sources.baseline(ownerId, accountId));
      const historicalStableIds = new Set(current.filter(c => c.stableId && c.metadata.historical === true).map(c => c.stableId));
      for (const [key, c] of currentLocations) {
        let match = previousLocations.get(key);
        if (!match && c.stableId) match = stable.get(c.stableId);
        if (!match && c.fingerprint) {
          const group = fingerprintGroups.get(c.fingerprint);
          if (group) {
            if (group.admitted.size && group.historical.size) fail('RESYNC_REQUIRED');
            match = (group.admitted.size ? group.admitted : group.historical).values().next().value;
          }
        }
        if (match) {
          const group = fingerprintGroups.get(match.fingerprint);
          if (group) (match.admitted ? group.admitted : group.historical).delete(match);
          c.sourceId = match.sourceId; c.admitted = match.admitted; c.receivedAt = match.receivedAt;
        } else {
          const checkpoint = checkpoints.get(c.folder);
          const reset = checkpoint && checkpoint.uidValidity !== c.uidValidity;
          if ((reset || (!checkpoint && hasBaseline)) && c.receivedAt < account.createdAt) fail('RESYNC_REQUIRED');
          c.admitted = checkpoint ? c.metadata.historical !== true && !historicalStableIds.has(c.stableId) : c.receivedAt >= account.createdAt;
          c.sourceId = c.stableId ? `s_${digest(c.stableId)}` : `i_${digest(key)}`;
        }
      }
      const commit = store.sources.prepareCommit(ownerId, accountId, {
        catalog: current,
        expectedFolders: folders.map(f => f.id),
        checkpoints: snapshots.map(({ folder, snapshot }) => ({
          folder: folder.id, cursor: String(snapshot.cursor), uidValidity: String(snapshot.uidValidity),
          baselineAt: account.createdAt, auditAt: snapshot.auditAt,
        })),
      });
      const hydrated = new Set();
      const skipped = store.sources.oversized(ownerId, accountId);
      const oversized = new Map();
      for (const c of current.filter(c => c.admitted)) {
        signal?.throwIfAborted();
        const ref = encodeSourceRef({ source: 'external', accountId, id: c.sourceId });
        let ready = false;
        try { ready = completedIds.has(c.sourceId) && store.sources.ready(ownerId, ref); } catch (e) { if (e.code !== 'NOT_FOUND') throw e; }
        if (ready || hydrated.has(ref)) continue;
        if (oversized.has(c.sourceId)) continue;
        if (!retryOversized && skipped.has(c.sourceId) && skipped.get(c.sourceId) === c.fingerprint) {
          oversized.set(c.sourceId, c.fingerprint);
          continue;
        }
        // Keep download and MIME parsing serialized. Once staged, the files
        // belong to this account and can be persisted outside the parser slot.
        const parsed = await limits.parse(async () => {
          lease.check();
          const stream = await session.fetch(c.folder, { ...c.metadata, uidValidity: c.uidValidity });
          try {
            return await parseMime(stream, { signal, stage: chunks => store.attachments.stage(ownerId, accountId, chunks) });
          } catch (error) {
            lease.check();
            if (error.code !== 'PAYLOAD_TOO_LARGE') throw error;
            oversized.set(c.sourceId, c.fingerprint);
            return null;
          }
        }, lease.signal);
        if (!parsed) continue;
        try {
          lease.check();
          // Identity is durable BEFORE content: failed-sweep moves/deletes remain reconcilable.
          store.sources.journal(ownerId, accountId, c);
          // Retain the previous durable checkpoint until ALL messages/attachments/folders finish.
          const checkpoint = checkpoints.get(c.folder) || { cursor: '' };
          store.messages.ingest(ownerId, accountId, { folder: c.folder, folderKind: folders.find(f => f.id === c.folder).kind, checkpoint, advanceCheckpoint: false, messages: [{ ...parsed, sourceId: c.sourceId, receivedAt: c.receivedAt, unread: c.unread }] });
          store.sources.clearContent(ownerId, ref);
          for (const a of parsed.attachments) await store.attachments.put(ownerId, ref, { filename: a.filename, contentType: a.contentType, chunks: a.staged.chunks() });
          lease.check();
          store.sources.complete(ownerId, ref);
          hydrated.add(ref);
        } finally { await parsed.cleanup(); }
      }
      // Real adapters revalidate inventories to refuse deletion after a mid-sweep folder change.
      for (const { folder, snapshot } of snapshots) if (session.validateSnapshot && !await session.validateSnapshot(folder.id, snapshot)) fail('SYNC_FAILED');
      const finalFolders = (await session.folders()).filter(f => normal.has(f.kind)).map(f => f.id).sort();
      if (JSON.stringify(finalFolders) !== JSON.stringify(folders.map(f => f.id).sort())) fail('SYNC_FAILED');
      lease.check();
      commit(oversized);
      for (const pending of store.sources.pendingSweeps(ownerId, accountId)) store.sources.prune(ownerId, accountId, pending);
      if (store.accounts.get(ownerId, accountId).status === 'paused') return store.accounts.get(ownerId, accountId);
      return store.accounts.finishSync(ownerId, accountId, oversized.size ? 'partial' : 'active');
    } catch (error) {
      const code = providerCode(error);
      const latest = store.accounts.get(ownerId, accountId); if (latest.status === 'paused') return latest;
      if (!lease.current()) return latest;
      return store.accounts.finishSync(ownerId, accountId, code === 'AUTH_REQUIRED' ? 'needs-auth' : ['STORAGE_FULL', 'RESYNC_REQUIRED', 'CAPACITY_EXCEEDED'].includes(code) ? 'paused' : 'error', code);
    } finally { await session?.close().catch(() => {}); }
  }
  return {
    syncAccount(options) {
      const key = JSON.stringify([options.ownerId, options.accountId]);
      if (running.has(key)) return running.get(key);
      const controller = new AbortController(); controllers.set(key, controller);
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      let work;
      try {
        work = lifecycle.run(options.ownerId, options.accountId, lease => limits.reconnect(
          () => synchronize({ ...options, signal: lease.signal, lease }), lease.signal
        ), { signal, allowPaused: true });
      }
      catch (error) { controllers.delete(key); return Promise.reject(error); }
      const promise = work.finally(() => { running.delete(key); controllers.delete(key); });
      running.set(key, promise); return promise;
    },
    async stopAccount(ownerId, accountId) { const key = JSON.stringify([ownerId, accountId]); controllers.get(key)?.abort(); await running.get(key); },
  };
}
