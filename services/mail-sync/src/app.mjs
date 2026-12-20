import { Hono } from 'hono';
import { MailError, fail, gatewayJsonLimit, verifyGatewayAssertion } from '../../../shared/unified-mail/index.mjs';
import { createWorkLimits } from './core/limits.mjs';
import { createMailService } from './sync/service.mjs';
import { mountMailRoutes } from './routes/mail.mjs';
import { mountDeviceRoutes } from './routes/devices.mjs';

const statuses = { UNAUTHORIZED: 401, NOT_FOUND: 404, CONFLICT: 409, INVALID_TRANSITION: 409, BUSY: 503, PAYLOAD_TOO_LARGE: 413, INVALID_REF: 400, INVALID_CURSOR: 400, INVALID_INPUT: 400, AUTH_REQUIRED: 401, PROVIDER_UNAVAILABLE: 503, SYNC_FAILED: 502, RATE_LIMITED: 429, RESYNC_REQUIRED: 409, INCOMPLETE_SWEEP: 409, STORAGE_FULL:507, UPLOAD_EXPIRED:410, UPLOAD_CORRUPT:400 };
statuses.BODY_INDEX_PENDING = 503;
async function boundedBody(request, deadline) {
  if (!request.body) return new Uint8Array();
  if (request.signal.aborted || performance.now() >= deadline) fail('BUSY');
  const reader = request.body.getReader(); const chunks = []; let length = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  let onAbort, interrupted = false;
  const aborted = new Promise((_, reject) => { onAbort = () => { interrupted = true; reject(new MailError('BUSY')); cancel(); }; });
  const timer = setTimeout(onAbort, Math.max(0, deadline - performance.now()));
  request.signal.addEventListener('abort', onAbort, { once: true });
  if (request.signal.aborted) onAbort();
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (interrupted) fail('BUSY');
      if (done) break;
      length += value.byteLength;
      if (length > gatewayJsonLimit) { cancel(); fail('PAYLOAD_TOO_LARGE'); }
      chunks.push(value);
    }
  } finally {
    clearTimeout(timer); request.signal.removeEventListener('abort', onAbort); reader.releaseLock();
  }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
export function createSyncApp({ store, gatewayKey, clock = Date.now, registry, clients, adapters, proton }) {
  if (!(gatewayKey instanceof Uint8Array) || gatewayKey.byteLength !== 32) fail('INVALID_KEY');
  const key = new Uint8Array(gatewayKey); const app = new Hono(); const work = createWorkLimits();
  const service = createMailService({ store, clock, registry, clients, adapters, proton, limits: work }); app.services = service;
  app.onError((error, c) => {
    const code = error instanceof MailError && statuses[error.code] ? error.code : 'INTERNAL_ERROR';
    return c.json({ error: { code } }, statuses[code] ?? 500);
  });
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND' } }, 404));
  app.get('/health', c => c.json({ status: 'ok' }));
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    const token = c.req.header('x-gateway-assertion'); if (!token) fail('UNAUTHORIZED');
    const streaming = c.req.method === 'PUT' && /^\/v1\/uploads\/[A-Za-z0-9_-]+$/.test(c.req.path);
    let body = new Uint8Array();
    const url = new URL(c.req.url);
    const claims = await verifyGatewayAssertion({ key, token, method: c.req.method, path: url.pathname + url.search, clock,
      readBody: async () => {
        if (!streaming && c.req.raw.body) {
          const deadline = performance.now() + 15000;
          const request = c.req.raw;
          try {
            body = await work.request(() => boundedBody(request, deadline), request.signal);
          } catch (error) {
            // A rejected queue entry never acquires a reader to cancel its body.
            if (!request.bodyUsed) request.body.cancel().catch(() => {});
            throw error;
          }
        }
        return body;
      },
      consumeNonce: (ownerId, nonce, exp) => store.assertions.consume(ownerId, nonce, exp) });
    c.set('ownerId', claims.ownerId);
    c.set('body', body);
    if (!(c.req.method === 'POST' && c.req.path === '/v1/owner/state') &&
        store.owners.suspended(claims.ownerId)) fail('UNAUTHORIZED');
    await next();
  });
  const changingOwners = new Set();
  app.post('/v1/owner/state', async c => {
    const who = c.get('ownerId');
    let input;
    try { input = JSON.parse(new TextDecoder('utf-8', { fatal:true }).decode(c.get('body'))); }
    catch { fail('INVALID_INPUT'); }
    if (!input || Object.keys(input).sort().join(',') !== 'revision,suspended') fail('INVALID_INPUT');
    if (changingOwners.has(who)) fail('BUSY');
    changingOwners.add(who);
    try {
      if (!input.suspended && store.owners.suspended(who)) {
        // Finish any interrupted shutdown before allowing work again.
        await drain(who);
      }
      const state = store.owners.apply(who, input);
      if (state.suspended) await drain(who);
      return c.json(state);
    } finally { changingOwners.delete(who); }
  });
  async function drain(who) {
    const { accounts, transitioning } = await service.lifecycle.drainOwner(who);
    for (const account of accounts) {
      await service.registry.invalidate(who, account.id);
      if (account.provider === 'proton') await service.proton.cancel(who, account.id);
    }
    if (transitioning) fail('BUSY');
  }
  app.get('/v1/accounts', c => c.json({
    accounts: store.accounts.list(c.get('ownerId')), observedAt: clock(),
    // A pass-through gateway must not advertise these as end-to-end features.
    syncFeatures: { unreadFilter: true, attachmentFilter: true, sendLookup: true, verifyReplacement: true, preferences: true }
  }));
  app.get('/v1/accounts/:id', c => c.json({ account: store.accounts.get(c.get('ownerId'), c.req.param('id')) }));
  app.get('/v1/messages', c => {
    const limit = c.req.query('limit');
    return c.json(store.messages.list(c.get('ownerId'), {
      limit: limit === undefined ? 50 : Number(limit), cursor: c.req.query('cursor'), accountId: c.req.query('accountId'),
      search: c.req.query('search'), searchField: c.req.query('searchField'),
      readState: c.req.query('readState'), attachments: c.req.query('attachments')
    }));
  });
  app.get('/v1/messages/:ref', c => c.json({ message: store.messages.get(c.get('ownerId'), c.req.param('ref')) }));
  app.get('/v1/operations/:id', c => c.json({ operation: store.operations.get(c.get('ownerId'), c.req.param('id')) }));
  mountDeviceRoutes(app, store.devices);
  app.post('/v1/uploads', async c => {
    let input;
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(c.get('body')));
    } catch {
      fail('INVALID_INPUT');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_INPUT');
    return c.json({ upload: await service.uploads.create(c.get('ownerId'), input) }, 201);
  });
  app.put('/v1/uploads/:id', async c => {
    const upload = await service.uploads.receive(
      c.get('ownerId'), c.req.param('id'), c.req.header('x-upload-capability'), c.req.raw
    );
    return c.json({ upload });
  });
  app.delete('/v1/uploads/:id', async c => {
    await service.uploads.cancel(c.get('ownerId'), c.req.param('id'));
    return c.json({ removed: true });
  });
  mountMailRoutes(app, { store, service });
  return app;
}
