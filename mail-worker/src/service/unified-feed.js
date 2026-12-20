import { encodeSourceRef, decodeCursor, encodeCursor, fail } from '../../../shared/unified-mail/index.mjs';
import { localDto } from './unified-local';
import { syncRequest, boundedBody, parseJson } from './sync-gateway';
import { Parser } from 'htmlparser2';
import { parseReadState, parseAttachmentFilter, parseMailSearch, mailSearchPredicate, readerText, searchesBody, bodySearchVersion } from '../../../shared/unified-mail/search.mjs';
const BATCH = 200;
// Auxiliary index is operator-created. No DDL or changes to legacy mail schema here.
async function advanceIndex(db) {
  let state;
  try {
    state = await db.prepare('SELECT * FROM unified_feed_state WHERE id=1').first();
  } catch {
    fail('LOCAL_INDEX_NOT_READY');
  }
  if (!state) fail('LOCAL_INDEX_NOT_READY');
  if (!state.ready) {
    const {
      results
    } = await db.prepare('SELECT email_id FROM email WHERE email_id>? ORDER BY email_id LIMIT ?').bind(state.watermark, BATCH).all();
    if (results.length) {
      await db.batch([
        ...results.map(r => db.prepare('INSERT OR IGNORE INTO unified_feed_queue(email_id) VALUES(?)').bind(r.email_id)),
        db.prepare('UPDATE unified_feed_state SET watermark=MAX(watermark,?) WHERE id=1').bind(results.at(-1).email_id)
      ]);
    } else {
      await db.prepare('UPDATE unified_feed_state SET ready=1 WHERE id=1 AND watermark=?').bind(state.watermark).run();
    }
  }
  const {
    results
  } = await db.prepare('SELECT q.email_id,q.revision,e.account_id,e.create_time FROM unified_feed_queue q LEFT JOIN email e ON e.email_id=q.email_id ORDER BY q.email_id LIMIT ?').bind(BATCH).all();
  if (results.length) {
    const statements = [];
    for (const r of results) {
      if (r.account_id !== null) {
        const receivedAt = Date.parse(r.create_time.replace(' ', 'T') + 'Z');
        if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) fail('INVALID_INPUT');
        const ref = encodeSourceRef({
          source: 'cloud-mail',
          accountId: String(r.account_id),
          id: String(r.email_id)
        });
        // Conditional insert cannot resurrect a row deleted during an await.
        statements.push(db.prepare('INSERT INTO unified_feed_index(email_id,ref,received_at) SELECT email_id,?,? FROM email WHERE email_id=? AND account_id=? AND create_time=? ON CONFLICT(email_id) DO UPDATE SET ref=excluded.ref,received_at=excluded.received_at').bind(ref, receivedAt, r.email_id, r.account_id, r.create_time));
      } else statements.push(db.prepare('DELETE FROM unified_feed_index WHERE email_id=?').bind(r.email_id));
      statements.push(db.prepare('DELETE FROM unified_feed_queue WHERE email_id=? AND revision=?').bind(r.email_id, r.revision));
    }
    await db.batch(statements);
  }
  // A final empty backfill check avoids an unnecessary retry for small mailboxes.
  await db.prepare('UPDATE unified_feed_state SET ready=1 WHERE id=1 AND NOT EXISTS(SELECT 1 FROM email WHERE email_id>watermark)').run();
}
// Re-read readiness in the same batch as the page. Concurrent edits invalidate
// the generation, including deletes followed by re-use of an email ID.
async function prepareBodies(db, scope, args) {
  const pending = `FROM email e JOIN account a ON a.account_id=e.account_id
    LEFT JOIN unified_reader_v1 b ON b.email_id=e.email_id
    WHERE ${scope} AND e.content<>'' AND b.visible IS NULL`;
  const {results} = await db.prepare(`SELECT e.email_id,b.revision,length(CAST(e.content AS BLOB)) AS bytes ${pending} LIMIT 24`).bind(...args).all();
  const statements = [];
  let bytes = 0;
  for (const row of results) {
    if (statements.length && bytes + row.bytes > 256 * 1024) break;
    bytes += row.bytes;
    statements.push(db.prepare(`SELECT e.email_id,b.revision,e.content ${pending} AND e.email_id=? AND b.revision IS ?`)
      .bind(...args,row.email_id,row.revision));
  }
  if (statements.length) {
    const batch = await db.batch(statements);
    const writes = [];
    for (const {results:[row]} of batch) {
      if (!row) continue;
      const visible = readerText(row.content, Parser);
      writes.push(row.revision === null
        ? db.prepare('INSERT OR IGNORE INTO unified_reader_v1(email_id,visible) SELECT email_id,? FROM email WHERE email_id=?').bind(visible,row.email_id)
        : db.prepare('UPDATE unified_reader_v1 SET visible=? WHERE email_id=? AND revision=? AND visible IS NULL').bind(visible,row.email_id,row.revision));
    }
    if (writes.length) await db.batch(writes);
  }
  return db.prepare(`SELECT EXISTS(SELECT 1 ${pending}) AS pending`).bind(...args);
}
async function localPage(c, {
  limit,
  cursor,
  accountId,
  search,
  unreadOnly,
  withFiles
}) {
  const db = c.env.db;
  await advanceIndex(db);
  const owner = c.get('user').userId;
  const filters = ['e.user_id=?', 'a.user_id=?', 'e.is_del=0', 'a.is_del=0', 'e.type=0'];
  if (unreadOnly) filters.push('e.unread=0');
  // Match the same scope as localDetail without multiplying rows for multi-file mail.
  const hasFiles = 'EXISTS(SELECT 1 FROM attachments f WHERE f.email_id=e.email_id AND f.account_id=e.account_id AND f.user_id=e.user_id)';
  if (withFiles) filters.push(hasFiles);
  const args = [owner, owner];
  if (accountId) {
    filters.push('e.account_id=?');
    args.push(accountId);
  }
  const body = searchesBody(search);
  const ready = body ? await prepareBodies(db,filters.join(' AND '),args) : null;
  const filter = mailSearchPredicate(search, { subject: ['e.subject'], sender: ['e.name', 'e.send_email'], body: ['e.reader_text'] });
  if (filter.sql) { filters.push(filter.sql); args.push(...filter.args); }
  if (cursor) {
    const cur = decodeCursor(cursor);
    filters.push('(i.received_at<? OR (i.received_at=? AND i.ref COLLATE BINARY<?))');
    args.push(cur.receivedAt, cur.receivedAt, cur.ref);
  }
  // Single D1 batch snapshot checks readiness and reads authoritative ownership/visibility together.
  const table = body ? `(SELECT m.*,CASE WHEN m.content<>'' THEN b.visible ELSE m.text END AS reader_text
    FROM email m LEFT JOIN unified_reader_v1 b ON b.email_id=m.email_id)` : 'email';
  const [status,page,index] = await db.batch([
    db.prepare('SELECT ready,EXISTS(SELECT 1 FROM unified_feed_queue) AS pending FROM unified_feed_state WHERE id=1'),
    db.prepare(`SELECT e.email_id,e.account_id,e.create_time,e.subject,e.send_email,e.unread,e.type,i.ref,i.received_at,
      ${withFiles ? '1' : hasFiles} AS has_files
      FROM unified_feed_index i JOIN ${table} e ON e.email_id=i.email_id JOIN account a ON a.account_id=e.account_id
      WHERE ${filters.join(' AND ')} ORDER BY i.received_at DESC,i.ref COLLATE BINARY DESC LIMIT ?`).bind(...args,limit),
    ...(ready ? [ready] : []),
  ]);
  if (!status.results[0]?.ready || status.results[0].pending) fail('LOCAL_INDEX_NOT_READY');
  if (index?.results[0]?.pending) fail('BODY_INDEX_PENDING');
  return page.results.map(row=>({...localDto(row),hasAttachments:row.has_files===1}));
}
export async function unifiedFeed(c) {
  const q = c.req.query(),
    limit = q.limit === undefined ? 50 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('INVALID_INPUT');
  const search = parseMailSearch(q.search, q.searchField);
  const unreadOnly = parseReadState(q.readState) === 'unread';
  const withFiles = parseAttachmentFilter(q.attachments) === 'with';
  const source = q.source || 'all';
  if (!['all', 'cloud-mail', 'external'].includes(source)) fail('INVALID_INPUT');
  if (q.cursor) decodeCursor(q.cursor);
  if (q.accountId && source === 'all') fail('INVALID_INPUT');
  const local = source === 'external' ? [] : await localPage(c, {
    limit: limit + 1,
    cursor: q.cursor,
    accountId: q.accountId,
    search,
    unreadOnly,
    withFiles
  });
  let external = [],
    more = false,
    incomplete = false;
  if (source !== 'cloud-mail') try {
    const query = new URLSearchParams({
      limit: String(Math.min(limit + 1, 100))
    });
    if (unreadOnly) query.set('readState', 'unread');
    if (withFiles) query.set('attachments', 'with');
    if (q.cursor) query.set('cursor', q.cursor);
    if (q.accountId) query.set('accountId', q.accountId);
    if (search.text) { query.set('search', search.text); query.set('searchField', search.field); }
    const data = parseJson(await boundedBody(await syncRequest(c, {
      path: '/v1/messages?' + query.toString()
    }), 5 * 1024 * 1024));
    // An older sync service silently ignores unknown parameters, even on empty pages.
    if (!Array.isArray(data?.items)) fail('SYNC_UNAVAILABLE');
    if (withFiles && (data.attachments !== 'with' || data.items.some(row => row?.hasAttachments !== true))) fail('SYNC_UNAVAILABLE');
    if (unreadOnly && (data.readState !== 'unread' || data.items.some(row => row.unread !== true))) fail('SYNC_UNAVAILABLE');
    if (searchesBody(search) && data.bodySearch !== bodySearchVersion) fail('SYNC_UNAVAILABLE');
    external = data.items;
    more = !!data.nextCursor;
  } catch (error) {
    if (source === 'external' || !['SYNC_UNAVAILABLE', 'BUSY', 'PROVIDER_UNAVAILABLE', 'SYNC_FAILED'].includes(error.code)) throw error;
    incomplete = true;
  }
  const ordered = [...local, ...external].sort((a, b) => b.receivedAt - a.receivedAt || (a.ref === b.ref ? 0 : a.ref > b.ref ? -1 : 1));
  const items = ordered.slice(0, limit);
  return {
    items,
    ...(unreadOnly ? { readState: 'unread' } : {}),
    ...(withFiles ? { attachments: 'with' } : {}),
    nextCursor: !incomplete && items.length && (ordered.length > limit || more) ? encodeCursor(items.at(-1)) : null,
    incomplete,
    resetRequired: incomplete,
    sources: {
      local: source === 'external' ? 'excluded' : 'ready',
      external: source === 'cloud-mail' ? 'excluded' : incomplete ? 'unavailable' : 'ready'
    }
  };
}
