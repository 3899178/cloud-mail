import { boundedBody, jsonBytes, parseJson, syncRequest } from './sync-gateway';

// Only the D1 trigger selects the next state. A retry cannot supply a target or action.
async function pending(env, ids, page = false) {
  if (!env.MAIL_SYNC_URL) return [];
  const allowed = env.MAIL_SYNC_ALLOWED_OWNER_IDS;
  if (allowed !== undefined && (typeof allowed !== 'string' || !/^[1-9]\d*(?:,[1-9]\d*)*$/.test(allowed))) {
    throw new Error('Invalid pilot configuration');
  }
  const pilot = allowed?.split(',').map(Number);
  const targets = ids ? [...new Set(ids.map(Number))].filter(id => !pilot || pilot.includes(id)) : pilot;
  if (targets?.length === 0) return [];
  const scope = targets ? ' AND owner_id IN (SELECT value FROM json_each(?))' : '';
  const statement = env.db.prepare(`SELECT owner_id,revision,suspended FROM owner_sync
    WHERE pending=1${scope} ORDER BY attempted,owner_id LIMIT ${page ? 50 : 6}`);
  return (await (targets ? statement.bind(JSON.stringify(targets)) : statement).all()).results;
}

export async function ownerSyncStatus(env, users) {
  try {
    const rows = await pending(env);
    if (users) {
      // Avoid one D1 call per row. The first six may be off this page.
      const visible = rows.length === 6
        ? await pending(env, users.map(user => user.userId), true) : rows;
      const ids = new Set(visible.map(row => row.owner_id));
      for (const user of users) user.ownerSyncPending = ids.has(user.userId);
    }
    return { pending: Math.min(rows.length, 5), more: rows.length > 5 };
  } catch {
    return { unavailable: true };
  }
}

async function deliver(c, row) {
  const {owner_id:id,revision} = row;
  if (!Number.isSafeInteger(id) || id < 1) return false;
  const suspended = Boolean(row.suspended);
  const {meta} = await c.env.db.prepare('UPDATE owner_sync SET attempted=? WHERE owner_id=? AND revision=? AND pending=1')
    .bind(Date.now(), id, revision).run();
  if (!meta.changes) return false;
  const response = await syncRequest(c, {
    ownerId: String(id), method: 'POST', path: '/v1/owner/state', timeoutMs: 4000,
    body: jsonBytes({revision,suspended})
  });
  const ack = parseJson(await boundedBody(response, 1024));
  if (ack.revision !== revision || ack.suspended !== suspended) return false;
  // A slower response must never clear a newer suspension or restore.
  const updated = await c.env.db.prepare('UPDATE owner_sync SET pending=0 WHERE owner_id=? AND revision=?')
    .bind(id,revision).run();
  return Boolean(updated.meta.changes);
}

export async function flushOwnerSync(c, ids) {
  try {
    const rows = await pending(c.env, ids);
    if (!rows.length) return null;
    const outcomes = await Promise.allSettled(rows.slice(0,5).map(row => deliver(c,row)));
    if (rows.length > 5 || outcomes.some(r => r.status !== 'fulfilled' || !r.value)) return { syncPending: true };
    return null;
  } catch {
    // The site change already committed. Preserve local access controls even on outage.
    return { syncPending: true, unavailable: true };
  }
}
