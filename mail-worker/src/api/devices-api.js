import app from '../hono/hono';
import Kv from '../const/kv-const';
import constant from '../const/constant';
import result from '../model/result';
import jwt from '../utils/jwt-utils';
import { sameOrigin } from '../security/session';
import { boundedBody, jsonBytes, parseJson, proxyJson, syncRequest } from '../service/sync-gateway';
import { fail } from '../../../shared/unified-mail/index.mjs';

const ENROLLMENT = 'cloud-mail-device-enrollment';
const NOTIFICATIONS = 'cloud-mail-device-notifications';
const encoder = new TextEncoder();
const validCursor = value => Number.isSafeInteger(value) && value >= 0;
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

async function sha256(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function deviceClaims(c, token, aud) {
  if (typeof token !== 'string' || token.length > 2048) fail('UNAUTHORIZED');
  const claims = await jwt.verifyToken(c, token);
  if (!claims || claims.aud !== aud || !validKey(claims.key) ||
      typeof claims.sub !== 'string' || !/^[1-9]\d{0,15}$/.test(claims.sub) ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) {
    fail('UNAUTHORIZED');
  }
  return claims;
}

async function requireActiveSession(c, ownerId, sessionHash) {
  if (typeof sessionHash !== 'string' || !/^[0-9a-f]{64}$/.test(sessionHash)) fail('UNAUTHORIZED');
  const info = await c.env.kv.get(Kv.AUTH_INFO + ownerId, { type: 'json' });
  if (!Array.isArray(info?.tokens) || !info.tokens.length) fail('UNAUTHORIZED');
  const hashes = await Promise.all(info.tokens.map(sha256));
  if (!hashes.includes(sessionHash)) fail('UNAUTHORIZED');
  const user = await c.env.db.prepare('SELECT 1 FROM user WHERE user_id=? AND is_del=0 AND status=0').bind(ownerId).first();
  if (!user) fail('UNAUTHORIZED');
}

async function postSync(c, path, ownerId, body) {
  const response = await syncRequest(c, { path, ownerId, method: 'POST', body: jsonBytes(body) });
  return parseJson(await boundedBody(response, 4096));
}

function localNotifications(c, ownerId, after) {
  return c.env.db.prepare(`SELECT COALESCE(MAX(e.email_id),?) AS cursor,
      COUNT(CASE WHEN e.unread=0 THEN 1 END) AS unread
    FROM email e JOIN account a ON a.account_id=e.account_id
    WHERE e.user_id=? AND a.user_id=? AND e.is_del=0 AND a.is_del=0 AND e.type=0 AND e.email_id>?`)
    .bind(after, ownerId, ownerId, after).first();
}

app.get('/devices', c => proxyJson(c, '/v1/devices'));
app.post('/devices/enrollments', async c => {
  // A browser session with an accepted CSRF header creates the native grant.
  const auth = c.get('authClaims');
  if (c.req.header('Authorization') !== undefined || !auth?.csrf) fail('UNAUTHORIZED');
  const { label, challenge } = parseJson(await boundedBody(c.req.raw, 4096));
  const ownerId = String(c.get('user').userId);
  const binding = await sha256(auth.token);
  const { code, expiresAt } = await postSync(c, '/v1/devices/enrollments', ownerId, { label, challenge, sessionHash: binding });
  const signed = await jwt.generateToken(c, { aud: ENROLLMENT, sub: ownerId, key: code, binding }, 300);
  return c.json(result.ok({ code: signed, expiresAt }), 201);
});

app.post('/devices/exchange', async c => {
  sameOrigin(c);
  const { code, verifier } = parseJson(await boundedBody(c.req.raw, 4096));
  const claims = await deviceClaims(c, code, ENROLLMENT);
  await requireActiveSession(c, claims.sub, claims.binding);
  const local = await localNotifications(c, claims.sub, 0);
  const { device } = await postSync(c, '/v1/devices/exchange', claims.sub, { code: claims.key, verifier });
  const token = await jwt.generateToken(c, {
    aud: NOTIFICATIONS, sub: claims.sub, key: device.token, localFloor: local.cursor,
  }, constant.TOKEN_EXPIRE);
  return c.json(result.ok({ id: device.id, token, expiresAt: device.expiresAt, cursor: { local: local.cursor, external: device.cursor } }), 201);
});

app.post('/devices/notifications', async c => {
  sameOrigin(c);
  const authorization = c.req.header('Authorization');
  const token = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const claims = await deviceClaims(c, token, NOTIFICATIONS);
  const { cursor } = parseJson(await boundedBody(c.req.raw, 4096));
  if (!validCursor(cursor?.local) || !validCursor(cursor?.external) || !validCursor(claims.localFloor)) fail('INVALID_INPUT');
  const external = await postSync(c, '/v1/devices/notifications', claims.sub, { token: claims.key, cursor: cursor.external });
  await requireActiveSession(c, claims.sub, external.sessionHash);
  const local = await localNotifications(c, claims.sub, Math.max(cursor.local, claims.localFloor));
  return c.json(result.ok({
    unread: local.unread + external.unread,
    cursor: { local: local.cursor, external: external.cursor },
  }));
});

app.delete('/devices/:id', c => proxyJson(c, '/v1/devices/' + encodeURIComponent(c.req.param('id'))));
