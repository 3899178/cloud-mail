import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { decodeCursor, decodeSourceRef, encodeCursor, encodeSourceRef, fail, identifier } from '../../../../shared/unified-mail/index.mjs';
import { createVault } from './crypto.mjs';
import { schema } from './schema.mjs';
import { choice, errorCode, integer, text, mailboxPreferences } from './validation.mjs';
import { createAttachments } from './attachments.mjs';
import { createReconciliation } from './reconciliation.mjs';
import { Parser } from 'htmlparser2';
import { parseReadState, parseAttachmentFilter, parseMailSearch, mailSearchPredicate, readerText, searchesBody, bodySearchVersion } from '../../../../shared/unified-mail/search.mjs';

const accountQuery = `SELECT a.*, h.attempted,h.retry_at,h.succeeded,h.failed,h.failures,h.phase,
  p.alias,p.group_name,p.pinned,p.revision,
  (SELECT count(*) FROM oversized_messages o WHERE o.owner_id=a.owner_id AND o.account_id=a.id) AS pending
  FROM accounts a LEFT JOIN sync_health h ON h.owner_id=a.owner_id AND h.account_id=a.id
  LEFT JOIN external_account_preferences p ON p.owner_id=a.owner_id AND p.account_id=a.id`;
const preferencesDto = r => ({ alias:r.alias ?? '', group:r.group_name ?? '', pinned:r.pinned === 1, revision:r.revision ?? 0 });
const accountDto = r => ({ id: r.id, provider: r.provider, address: r.address, status: r.status, errorCode: r.error_code, createdAt: r.created_at,
  preferences: preferencesDto(r),
  ...(r.attempted == null ? {} : { health: {
    lastAttemptAt: r.attempted, nextRetryAt: r.status === 'error' ? r.retry_at : null, lastSuccessAt: r.succeeded, lastFailureAt: r.failed,
    failureCount: r.failures, phase: r.phase, pendingMessageCount: r.pending,
    reasonCode: r.phase === 'partial' ? 'PAYLOAD_TOO_LARGE' : r.error_code,
  } }),
});
const messageDto = (r, detail = false) => ({ ref: r.ref, accountId: r.account_id, source: 'external', receivedAt: r.received_at, subject: r.subject, from: r.sender, unread: Boolean(r.unread), folder: r.folder, ...(detail ? { text: r.text_body, html: r.html_body } : {}) });
const operationDto = r => ({ id: r.id, accountId: r.account_id, ref: r.ref, kind: r.kind, state: r.state, errorCode: r.error_code, createdAt: r.created_at, updatedAt: r.updated_at });
const deviceDto = r => ({ id: r.id, label: r.label, createdAt: r.created_at, expiresAt: r.expires_at, revokedAt: r.revoked_at, scopes: ['notifications'] });
const hash = token => createHash('sha256').update(token).digest('hex');
const validSessionHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const DEVICE_ENROLLMENT_TTL = 5 * 60_000;

export function openStore({ dbPath, dataDir, masterKey, clock = Date.now, diskSpace = statfsSync }) {
  if (typeof dbPath !== 'string' || typeof dataDir !== 'string' || typeof clock !== 'function') fail('INVALID_INPUT');
  const vault = createVault(masterKey);
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-8192;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 1) fail('UNSUPPORTED_SCHEMA');
    db.exec(schema);
    if (process.platform !== 'win32') chmodSync(dbPath, 0o600);
  } catch (e) { db.close(); vault.close(); throw e; }
  // Store-owned, bounded SQL-only LRU. No iterator escapes: run/get/all reset the
  // native statement before reuse, including failures; bindings are supplied anew.
  const statements = new Map();
  function prepared(sql) {
    let statement = statements.get(sql);
    if (statement) statements.delete(sql);
    else statement = db.prepare(sql);
    statements.set(sql, statement);
    if (statements.size > 128) statements.delete(statements.keys().next().value);
    return statement;
  }
  const run = (sql, ...args) => prepared(sql).run(...args);
  const get = (sql, ...args) => prepared(sql).get(...args);
  const all = (sql, ...args) => prepared(sql).all(...args);
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const owner = who => identifier(who);
  // Legacy schedulers ignore owner_state. Snapshot only non-paused mailboxes
  // so we never resume a manual or capacity-related pause. Called inside the
  // same transaction as the decision, including on a retried acknowledgement.
  function pauseForOwner(who) {
    run(`INSERT INTO owner_paused_accounts(owner_id,account_id,status,error_code)
      SELECT owner_id,id,status,error_code FROM accounts WHERE owner_id=? AND status<>'paused'
      ON CONFLICT(owner_id,account_id) DO NOTHING`, who);
    run("UPDATE accounts SET status='paused',error_code=NULL WHERE owner_id=? AND status<>'paused'", who);
  }
  // Repair decisions persisted by an earlier owner-aware build before any
  // scheduler can start. Reject startup if the snapshot cannot be committed.
  try {
    transaction(() => {
      for (const row of all('SELECT owner_id FROM owner_state WHERE suspended=1')) pauseForOwner(row.owner_id);
    });
  } catch (e) { db.close(); vault.close(); throw e; }
  const owners = {
    suspended(who) {
      owner(who);
      return get('SELECT suspended FROM owner_state WHERE owner_id=?', who)?.suspended === 1;
    },
    apply(who, { revision, suspended }) {
      owner(who);
      integer(revision, 1);
      if (typeof suspended !== 'boolean') fail('INVALID_INPUT');
      return transaction(() => {
        const prior = get('SELECT revision, suspended FROM owner_state WHERE owner_id=?', who);
        if (prior && (prior.revision > revision ||
          (prior.revision === revision && Boolean(prior.suspended) !== suspended))) fail('CONFLICT');
        run(`INSERT INTO owner_state(owner_id, revision, suspended) VALUES(?,?,?)
          ON CONFLICT(owner_id) DO UPDATE SET revision=excluded.revision, suspended=excluded.suspended`,
          who, revision, Number(suspended));
        if (suspended) {
          pauseForOwner(who);
          run('DELETE FROM oauth_states WHERE owner_id=?', who);
          run('DELETE FROM device_enrollments WHERE owner_id=?', who);
          run('UPDATE devices SET revoked_at=? WHERE owner_id=? AND revoked_at IS NULL', clock(), who);
        } else if (prior?.suspended) {
          run(`UPDATE accounts AS a SET status=p.status,error_code=p.error_code
            FROM owner_paused_accounts AS p WHERE a.owner_id=? AND a.status='paused'
            AND p.owner_id=a.owner_id AND p.account_id=a.id`, who);
          run('DELETE FROM owner_paused_accounts WHERE owner_id=?', who);
        }
        return { revision, suspended };
      });
    },
  };
  function accountRow(who, id) {
    owner(who); identifier(id);
    const row = get(accountQuery + ' WHERE a.owner_id=? AND a.id=?', who, id);
    if (!row) fail('NOT_FOUND'); return row;
  }
  function messageRow(who, ref) {
    owner(who); const parsed = decodeSourceRef(ref);
    if (parsed.source !== 'external') fail('NOT_FOUND');
    const row = get('SELECT * FROM messages WHERE owner_id=? AND ref=?', who, ref);
    if (!row) fail('NOT_FOUND'); return row;
  }
  const accounts = {
    create(who, { id = randomUUID(), provider, address }) {
      owner(who); identifier(id); choice(provider, ['imap', 'gmail', 'outlook', 'proton', 'qq', 'icloud', '163', '126', 'yeah', 'school']); text(address, 320);
      if (get('SELECT 1 FROM accounts WHERE owner_id=? AND id=?', who, id)) fail('CONFLICT');
      run('INSERT INTO accounts(owner_id,id,provider,address,created_at) VALUES(?,?,?,?,?)', who, id, provider, address, clock());
      return accountDto(accountRow(who, id));
    },
    get(who, id) { return accountDto(accountRow(who, id)); },
    list(who) { owner(who); return all(accountQuery + ' WHERE a.owner_id=? ORDER BY a.created_at,a.id', who).map(accountDto); },
    savePreferences(who, id, input) {
      const { alias, group, pinned, revision } = mailboxPreferences(input);
      return transaction(() => {
        const row = accountRow(who, id);
        if ((row.revision ?? 0) !== revision) fail('CONFLICT');
        run(`INSERT INTO external_account_preferences(owner_id,account_id,alias,group_name,pinned,revision)
          VALUES(?,?,?,?,?,?) ON CONFLICT(owner_id,account_id) DO UPDATE SET
          alias=excluded.alias,group_name=excluded.group_name,pinned=excluded.pinned,revision=excluded.revision`,
          who, id, alias, group, Number(pinned), revision + 1);
        return { alias, group, pinned, revision:revision + 1 };
      });
    },
    beginSync(who, id, { scheduled = false } = {}) {
      return transaction(() => {
        // A manual attempt may have failed after this poll was queued.
        // Check before clearing retry_at or changing the visible phase.
        if (scheduled) {
          const row = accountRow(who, id);
          if (row.status === 'error' && row.retry_at > clock()) return false;
        }
        accounts.setStatus(who, id, 'connecting');
        run(`INSERT INTO sync_health(owner_id,account_id,attempted,phase) VALUES(?,?,?,'checking')
          ON CONFLICT(owner_id,account_id) DO UPDATE SET attempted=excluded.attempted,phase='checking',retry_at=NULL`, who, id, clock());
        return true;
      });
    },
    finishSync(who, id, status, code = null) {
      return transaction(() => {
        const partial = status === 'partial';
        if (status === 'active') {
          run("UPDATE sync_health SET succeeded=?,failures=0,phase='complete' WHERE owner_id=? AND account_id=?", clock(), who, id);
        } else if (partial) {
          run("UPDATE sync_health SET failures=0,phase='partial' WHERE owner_id=? AND account_id=?", who, id);
        } else {
          const now = clock();
          const failures = accountRow(who, id).failures;
          const delay = 30000 * 2 ** Math.min(failures, 5);
          const retryAt = status === 'error' ? now + Math.min(900000, delay + Math.floor(Math.random() * 3000)) : null;
          run("UPDATE sync_health SET failed=?,retry_at=?,failures=failures+1,phase='failed' WHERE owner_id=? AND account_id=?", now, retryAt, who, id);
        }
        // Older clients must not report a partial sweep as fully synchronized.
        return accounts.setStatus(who, id, partial ? 'error' : status, partial ? 'SYNC_FAILED' : code);
      });
    },
    scheduled() {
      return all(`SELECT a.owner_id,a.id,a.status FROM accounts a
        LEFT JOIN sync_health h ON h.owner_id=a.owner_id AND h.account_id=a.id
        WHERE a.status IN ('active','connecting','error')
        AND NOT EXISTS (SELECT 1 FROM owner_state o WHERE o.owner_id=a.owner_id AND o.suspended=1)
        AND (a.status<>'error' OR h.retry_at IS NULL OR h.retry_at<=?) ORDER BY a.owner_id,a.id`, clock())
        .map(r => ({ ownerId: r.owner_id, accountId: r.id, status: r.status }));
    },
    setStatus(who, id, status, code = null) {
      accountRow(who, id); choice(status, ['pending', 'connecting', 'active', 'paused', 'needs-auth', 'error']);
      run('UPDATE accounts SET status=?,error_code=? WHERE owner_id=? AND id=?', status, errorCode(code), who, id);
      return accountDto(accountRow(who, id));
    },
    remove(who, id) {
      accountRow(who, id); attachments.removeAccountFiles(who, id);
      run('DELETE FROM accounts WHERE owner_id=? AND id=?', who, id);
    },
  };
  const credentials = {
    protocolVersion(who, id) {
      accountRow(who, id);
      const row = get("SELECT envelope FROM credentials WHERE owner_id=? AND account_id=? AND kind='protocol'", who, id);
      return row ? hash(row.envelope) : null;
    },
    replaceProtocol(who, id, protocol, token) {
      return transaction(() => {
        this.set(who, id, 'protocol', JSON.stringify(protocol));
        if (token) this.set(who, id, 'oauth', JSON.stringify(token));
        else run("DELETE FROM credentials WHERE owner_id=? AND account_id=? AND kind='oauth'", who, id);
        run('DELETE FROM oauth_states WHERE owner_id=? AND account_id=?', who, id);
        return accounts.setStatus(who, id, 'pending');
      });
    },
    set(who, id, kind, value) {
      accountRow(who, id); identifier(kind);
      const envelope = vault.seal(who, id, kind, value);
      run('INSERT INTO credentials VALUES(?,?,?,?) ON CONFLICT(owner_id,account_id,kind) DO UPDATE SET envelope=excluded.envelope', who, id, kind, envelope);
    },
    get(who, id, kind) {
      accountRow(who, id); identifier(kind);
      const r = get('SELECT envelope FROM credentials WHERE owner_id=? AND account_id=? AND kind=?', who, id, kind);
      if (!r) fail('NOT_FOUND'); return vault.open(who, id, kind, r.envelope);
    },
  };
  const checkpoints = {
    get(who, id, folder) {
      accountRow(who, id); text(folder, 1024);
      const r = get('SELECT value FROM checkpoints WHERE owner_id=? AND account_id=? AND folder=?', who, id, folder);
      return r ? JSON.parse(r.value) : null;
    },
  };
  // Fill legacy or newly arrived HTML lazily. No writes on the delivery path.
  // One body at a time so LIMIT cannot turn into a batch of 2 MiB messages.
  function prepareBodies(who, accountId) {
    const scope = accountId === undefined ? '' : ' AND m.account_id=?';
    const keys = all(`SELECT m.ref FROM messages m
      LEFT JOIN reader_body_v1 b ON b.owner_id=m.owner_id AND b.ref=m.ref
      WHERE m.owner_id=?${scope} AND m.html_body<>'' AND b.ref IS NULL LIMIT 65`,
      who, ...(accountId === undefined ? [] : [accountId]));
    if (!keys.length) return;
    // Preserve the mail store's 64 MiB reserve plus a margin for the
    // largest HTML row and its SQLite transaction. Attachments may be on
    // a different volume, so check the actual database directory.
    const space = diskSpace(dirname(dbPath));
    if (space.bavail * space.bsize < 72 * 1024 * 1024) fail('STORAGE_FULL');
    let processed = 0;
    transaction(() => {
      let bytes = 0;
      for (const {ref} of keys) {
        if (processed >= 64 || bytes >= 512 * 1024) break;
        const row = get('SELECT html_body FROM messages WHERE owner_id=? AND ref=?', who, ref);
        if (row?.html_body) {
          bytes += Buffer.byteLength(row.html_body);
          run('INSERT OR IGNORE INTO reader_body_v1 VALUES(?,?,?)', who, ref, readerText(row.html_body, Parser));
        }
        processed++;
      }
    });
    if (processed < keys.length) fail('BODY_INDEX_PENDING');
  }
  const messages = {
    ingest(who, id, { folder, folderKind = 'normal', checkpoint, messages: incoming, advanceCheckpoint = true }) {
      accountRow(who, id); text(folder, 1024); choice(folderKind, ['normal', 'inbox', 'archive', 'rule']);
      if (!Array.isArray(incoming) || incoming.length > 100 || !checkpoint || typeof checkpoint !== 'object') fail('INVALID_INPUT');
      const clean = { cursor: text(checkpoint.cursor, 8192, true) };
      if (checkpoint.uidValidity !== undefined) clean.uidValidity = text(checkpoint.uidValidity, 128);
      if (checkpoint.baselineAt !== undefined) clean.baselineAt = integer(checkpoint.baselineAt);
      return transaction(() => {
        let inserted = 0; let batchBytes = 0;
        for (const m of incoming) {
          const sourceId = text(m.sourceId, 512); const ref = encodeSourceRef({ source: 'external', accountId: id, id: sourceId });
          integer(m.receivedAt); text(m.subject ?? '', 8192, true); text(m.from ?? '', 8192, true);
          const body = text(m.text ?? '', 2 * 1024 * 1024, true); const html = text(m.html ?? '', 2 * 1024 * 1024, true);
          batchBytes += Buffer.byteLength(body) + Buffer.byteLength(html); if (batchBytes > 8 * 1024 * 1024) fail('PAYLOAD_TOO_LARGE');
          if (typeof m.unread !== 'boolean') fail('INVALID_INPUT');
          const created = Number(run('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(owner_id,account_id,source_id) DO NOTHING', who, id, ref, sourceId, m.receivedAt, m.subject ?? '', m.from ?? '', body, html, Number(m.unread), folder).changes);
          inserted += created;
          if (created && m.replyTo !== undefined) {
            run('INSERT INTO reply_addresses VALUES(?,?,?)', who, ref, text(m.replyTo, 320, true));
          }
        }
        if (advanceCheckpoint) run('INSERT INTO checkpoints VALUES(?,?,?,?) ON CONFLICT(owner_id,account_id,folder) DO UPDATE SET value=excluded.value', who, id, folder, JSON.stringify(clean));
        return { inserted, checkpoint: clean };
      });
    },
    list(who, { limit = 50, cursor, accountId, search, searchField, readState, attachments: attachmentMode } = {}) {
      owner(who); integer(limit, 1, 100);
      const query = parseMailSearch(search, searchField);
      const body = searchesBody(query);
      const filter = mailSearchPredicate(query, { subject: ['subject'], sender: ['sender'], body: ['reader_text'] });
      const after = cursor == null ? null : decodeCursor(cursor);
      const args = [who]; let where = 'owner_id=?';
      if (accountId !== undefined) { accountRow(who, accountId); where += ' AND account_id=?'; args.push(accountId); }
      const unreadOnly = parseReadState(readState) === 'unread';
      if (unreadOnly) where += ' AND unread=1';
      const withFiles = parseAttachmentFilter(attachmentMode) === 'with';
      const hasFiles = 'EXISTS(SELECT 1 FROM attachments f WHERE f.owner_id=msg.owner_id AND f.ref=msg.ref AND f.account_id=msg.account_id)';
      if (withFiles) where += ' AND ' + hasFiles;
      if (filter.sql) { where += ' AND ' + filter.sql; args.push(...filter.args); }
      if (after) { where += ' AND (received_at<? OR (received_at=? AND ref<?))'; args.push(after.receivedAt, after.receivedAt, after.ref); }
      if (body) prepareBodies(who, accountId);
      const table = body ? `(SELECT m.*, CASE WHEN m.html_body='' THEN m.text_body ELSE b.visible END AS reader_text
        FROM messages m LEFT JOIN reader_body_v1 b ON b.owner_id=m.owner_id AND b.ref=m.ref)` : 'messages';
      const rows = all(`SELECT ref,account_id,received_at,subject,sender,unread,folder,
        ${withFiles ? '1' : hasFiles} AS has_files FROM ${table} msg WHERE ${where}
        ORDER BY received_at DESC,ref DESC LIMIT ?`, ...args, limit + 1);
      const items = rows.slice(0, limit).map(r => ({...messageDto(r), hasAttachments: r.has_files === 1}));
      return {
        items, ...(body ? {bodySearch:bodySearchVersion} : {}), ...(unreadOnly ? { readState: 'unread' } : {}),
        ...(withFiles ? {attachments:'with'} : {}),
        nextCursor: rows.length > limit ? encodeCursor(items.at(-1)) : null,
      };
    },
    get(who, ref) {
      const message = messageDto(messageRow(who, ref), true);
      const reply = get('SELECT address FROM reply_addresses WHERE owner_id=? AND ref=?', who, ref);
      if (reply) message.replyTo = reply.address;
      return { ...message, attachments: attachments.list(who, ref) };
    },
  };
  const operationRow = (who, id) => {
    owner(who); identifier(id); const r = get('SELECT * FROM operations WHERE owner_id=? AND id=?', who, id);
    if (!r) fail('NOT_FOUND'); return r;
  };
  const operations = {
    byRequest(who, accountId, requestId, fingerprint) {
      owner(who); identifier(accountId); identifier(requestId);
      const row = get('SELECT operation_id, fingerprint FROM send_requests WHERE owner_id=? AND account_id=? AND request_id=?', who, accountId, requestId);
      if (!row) {
        if (fingerprint !== undefined) return null;
        fail('NOT_FOUND');
      }
      if (fingerprint !== undefined && row.fingerprint !== fingerprint) fail('CONFLICT');
      return operations.get(who, row.operation_id);
    },
    reserve(who, input, requestId, fingerprint) {
      return transaction(() => {
        const prior = operations.byRequest(who, input.accountId, requestId, fingerprint);
        if (prior) return { prior };
        const operation = operations.create(who, input);
        run('INSERT INTO send_requests VALUES(?,?,?,?,?)', who, input.accountId, requestId, operation.id, fingerprint);
        return { operation };
      });
    },
    recover() {
      run("UPDATE operations SET state=CASE WHEN kind IN ('send','reply','forward') THEN 'uncertain' ELSE 'failed' END,error_code=CASE WHEN kind IN ('send','reply','forward') THEN 'SEND_UNCERTAIN' ELSE 'SYNC_FAILED' END,updated_at=? WHERE state IN ('queued','running')", clock());
    },
    create(who, { accountId, ref = null, kind }) {
      accountRow(who, accountId); choice(kind, ['mark-read', 'mark-unread', 'delete', 'send', 'reply', 'forward']);
      if (ref !== null && messageRow(who, ref).account_id !== accountId) fail('NOT_FOUND');
      const id = randomUUID(); const now = clock();
      run('INSERT INTO operations VALUES(?,?,?,?,?,?,?,?,?)', who, id, accountId, ref, kind, 'queued', null, now, now);
      return operationDto(operationRow(who, id));
    },
    get(who, id) { return operationDto(operationRow(who, id)); },
    list(who) { owner(who); return all('SELECT * FROM operations WHERE owner_id=? ORDER BY created_at DESC,id LIMIT 100', who).map(operationDto); },
    update(who, id, { state, errorCode: code = null }) {
      const previous = operationRow(who, id); errorCode(code);
      choice(state, ['queued', 'running', 'succeeded', 'failed', 'uncertain']);
      if (state === 'queued' || !['queued', 'running'].includes(previous.state)) fail('INVALID_TRANSITION');
      run('UPDATE operations SET state=?,error_code=?,updated_at=? WHERE owner_id=? AND id=?', state, code, clock(), who, id);
      return operationDto(operationRow(who, id));
    },
  };
  function issueDevice(who, { label, ttlMs = 30 * 86400000 }) {
    owner(who); text(label, 128); integer(ttlMs, 1000, 90 * 86400000);
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const now = clock();
    const expiresAt = now + ttlMs;
    run('INSERT INTO devices VALUES(?,?,?,?,?,?,?)', who, id, label, hash(token), now, expiresAt, null);
    return { id, label, createdAt: now, expiresAt, revokedAt: null, scopes: ['notifications'], token };
  }
  function notificationSession(who, token) {
    owner(who);
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) fail('UNAUTHORIZED');
    const row = get(`SELECT session_hash,initial_cursor FROM devices d JOIN device_sessions s
      ON d.owner_id=s.owner_id AND d.id=s.device_id
      WHERE d.owner_id=? AND d.token_hash=? AND d.revoked_at IS NULL AND d.expires_at>?`, who, hash(token), clock());
    if (!row) fail('UNAUTHORIZED');
    return row;
  }
  const devices = {
    issue: issueDevice,
    beginEnrollment(who, { label, challenge, sessionHash }) {
      owner(who);
      text(label, 128);
      if (typeof challenge !== 'string' || challenge.length !== 43 ||
          Buffer.from(challenge, 'base64url').toString('base64url') !== challenge ||
          !validSessionHash(sessionHash)) {
        fail('INVALID_INPUT');
      }
      const code = randomBytes(32).toString('base64url');
      const now = clock();
      const expiresAt = now + DEVICE_ENROLLMENT_TTL;
      transaction(() => {
        if (get('SELECT 1 FROM revoked_device_sessions WHERE owner_id=? AND session_hash=? AND expires_at>?', who, sessionHash, now)) fail('UNAUTHORIZED');
        run('DELETE FROM device_enrollments WHERE expires_at<=?', now);
        run('INSERT INTO device_enrollments VALUES(?,?,?,?,?,?)', hash(code), who, label, challenge, sessionHash, expiresAt);
      });
      return { code, expiresAt };
    },
    revokeSession(who, sessionHash) {
      owner(who);
      if (!validSessionHash(sessionHash)) fail('INVALID_INPUT');
      const now = clock();
      transaction(() => {
        // A delayed enrollment can arrive after logout. Fence this session
        // for the web cookie lifetime, without retaining the original token.
        run('DELETE FROM revoked_device_sessions WHERE expires_at<=?', now);
        run('INSERT OR IGNORE INTO revoked_device_sessions VALUES(?,?,?)', who, sessionHash, now + 30 * 86400000);
        run('DELETE FROM device_enrollments WHERE owner_id=? AND session_hash=?', who, sessionHash);
        run(`UPDATE devices SET revoked_at=? WHERE owner_id=? AND revoked_at IS NULL
          AND id IN (SELECT device_id FROM device_sessions WHERE owner_id=? AND session_hash=?)`,
          now, who, who, sessionHash);
      });
    },
    exchangeEnrollment(who, { code, verifier }) {
      owner(who);
      if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code) ||
          typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        fail('UNAUTHORIZED');
      }
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      return transaction(() => {
        // An invalid verifier leaves the enrollment available to the originating app.
        const enrollment = get(`DELETE FROM device_enrollments
          WHERE owner_id=? AND code_hash=? AND challenge=? AND expires_at>?
          RETURNING label,session_hash`, who, hash(code), challenge, clock());
        if (!enrollment) fail('UNAUTHORIZED');
        const device = issueDevice(who, { label: enrollment.label });
        const { cursor } = get('SELECT COALESCE(MAX(seq),0) AS cursor FROM notification_arrivals WHERE owner_id=?', who);
        run('INSERT INTO device_sessions VALUES(?,?,?,?)', who, device.id, enrollment.session_hash, cursor);
        return { ...device, cursor };
      });
    },
    notifications(who, token, cursor) {
      integer(cursor);
      const binding = notificationSession(who, token);
      const after = Math.max(cursor, binding.initial_cursor);
      const result = get(`SELECT COALESCE(MAX(a.seq),?) AS cursor,
          COUNT(CASE WHEN m.unread=1 AND r.ref IS NOT NULL THEN 1 END) AS unread
        FROM notification_arrivals a JOIN messages m ON a.owner_id=m.owner_id AND a.ref=m.ref
        LEFT JOIN message_ready r ON a.owner_id=r.owner_id AND a.ref=r.ref
        WHERE a.owner_id=? AND a.seq>?`, after, who, after);
      return { sessionHash: binding.session_hash, ...result };
    },
    list(who) { owner(who); return all('SELECT * FROM devices WHERE owner_id=? ORDER BY created_at,id', who).map(deviceDto); },
    revoke(who, id) {
      owner(who); identifier(id);
      if (!get('SELECT 1 FROM devices WHERE owner_id=? AND id=?', who, id)) fail('NOT_FOUND');
      run('UPDATE devices SET revoked_at=? WHERE owner_id=? AND id=?', clock(), who, id);
    },
    authenticate(token) {
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) fail('UNAUTHORIZED');
      const r = get('SELECT * FROM devices WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?', hash(token), clock());
      if (!r) fail('UNAUTHORIZED'); return { ownerId: r.owner_id, ...deviceDto(r) };
    },
  };
  const assertions = {
    consume(who, nonce, expiresAt) {
      owner(who); identifier(nonce); integer(expiresAt);
      return transaction(() => {
        run('DELETE FROM assertion_nonces WHERE expires_at<=?', clock());
        return Boolean(run('INSERT INTO assertion_nonces VALUES(?,?,?) ON CONFLICT(owner_id,nonce) DO NOTHING', who, nonce, expiresAt).changes);
      });
    },
  };
  let attachments;
  try { attachments = createAttachments({ dataDir, run, all, get, messageRow, transaction }); }
  catch (e) { statements.clear(); db.close(); vault.close(); throw e; }
  let closed = false;
  const sources = createReconciliation({ run, all, get, transaction, accountRow, messageRow, attachments });
  const oauthStates = {
    create(who, accountId, value, ttlMs = 600000) {
      accountRow(who, accountId); integer(ttlMs, 1000, 600000);
      const state = randomBytes(32).toString('base64url'); const expiresAt = clock() + ttlMs;
      transaction(() => {
        run('DELETE FROM oauth_states WHERE expires_at<=? OR (owner_id=? AND account_id=?)', clock(), who, accountId);
        run('INSERT INTO oauth_states VALUES(?,?,?,?,?)', hash(state), who, accountId, expiresAt, vault.seal(who, accountId, 'oauth-state', JSON.stringify(value)));
      });
      return state;
    },
    resolve(state) {
      if (typeof state !== 'string' || !/^[\w-]{43}$/.test(state)) fail('UNAUTHORIZED');
      const row = get('SELECT owner_id,account_id FROM oauth_states WHERE state_hash=? AND expires_at>?', hash(state), clock());
      if (!row) fail('UNAUTHORIZED');
      return { ownerId: row.owner_id, accountId: row.account_id };
    },
    consume(who, state) {
      const identity = this.resolve(state); if (identity.ownerId !== who) fail('UNAUTHORIZED');
      return transaction(() => {
        const row = get('SELECT envelope FROM oauth_states WHERE state_hash=? AND owner_id=? AND expires_at>?', hash(state), who, clock());
        if (!row) fail('UNAUTHORIZED');
        run('DELETE FROM oauth_states WHERE state_hash=? AND owner_id=?', hash(state), who);
        return { ...identity, value: JSON.parse(vault.open(who, identity.accountId, 'oauth-state', row.envelope)) };
      });
    },
  };
  return { owners, accounts, credentials, messages, checkpoints, operations, devices, assertions, attachments, sources, oauthStates, close() { if (!closed) { statements.clear(); db.close(); vault.close(); closed = true; } } };
}
