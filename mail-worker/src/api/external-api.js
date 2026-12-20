import app from '../hono/hono';
import { activeOwner } from '../security/session';
import { fail } from '../../../shared/unified-mail/index.mjs';
import { proxyJson, syncRequest, jsonBytes, parseJson, boundedBody } from '../service/sync-gateway';
const base = '/external/accounts';
app.post(base, c => proxyJson(c, '/v1/accounts'));
app.get(base, async c => {
  const response = await syncRequest(c, { path: '/v1/accounts' });
  const { accounts, observedAt, syncFeatures } = parseJson(await boundedBody(response, 5 * 1024 * 1024));
  if (!Array.isArray(accounts)) fail('SYNC_UNAVAILABLE');
  // Only expose actions implemented on both sides of the gateway. Older
  // gateways pass syncFeatures through unchanged, which the UI ignores.
  const features = {
    unreadFilter: syncFeatures?.unreadFilter === true,
    attachmentFilter: syncFeatures?.attachmentFilter === true,
    sendLookup: syncFeatures?.sendLookup === true,
    verifyReplacement: syncFeatures?.verifyReplacement === true,
    preferences: syncFeatures?.preferences === true
  };
  c.header('Cache-Control', 'no-store');
  const data = { accounts, observedAt };
  if (syncFeatures) data.features = features;
  return c.json({ code: 200, message: 'success', data });
});
app.get(base + '/:id', c => proxyJson(c, '/v1/accounts/' + encodeURIComponent(c.req.param('id'))));
app.get(base + '/:id/requests/:requestId', c => proxyJson(c,
  '/v1/accounts/' + encodeURIComponent(c.req.param('id')) + '/requests/' + encodeURIComponent(c.req.param('requestId'))));
app.delete(base + '/:id', c => proxyJson(c, '/v1/accounts/' + encodeURIComponent(c.req.param('id'))));
app.put(base + '/:id/credentials', c => proxyJson(c, '/v1/accounts/' + encodeURIComponent(c.req.param('id')) + '/credentials'));
app.put(base + '/:id/preferences', c => proxyJson(c, '/v1/accounts/' + encodeURIComponent(c.req.param('id')) + '/preferences'));
for (const action of ['connect', 'pause', 'resume', 'oauth/start', 'proton/start', 'proton/complete']) app.post(base + '/:id/' + action, c => proxyJson(c, '/v1/accounts/' + encodeURIComponent(c.req.param('id')) + '/' + action));
for (const [name, provider] of [['google', 'gmail'], ['microsoft', 'outlook']]) app.get('/external/oauth/' + name + '/callback', async c => {
  const state = c.req.query('state'),
    code = c.req.query('code');
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  if (c.req.query('error')) return c.redirect('/settings?externalOAuth=cancelled', 303);
  if (!state || !code) fail('AUTH_REQUIRED');
  const resolved = await syncRequest(c, {
    path: '/v1/oauth/resolve',
    method: 'POST',
    ownerId: 'oauth-callback',
    body: jsonBytes({
      state
    })
  });
  const identity = parseJson(await boundedBody(resolved));
  if (identity.provider !== provider || !(await activeOwner(c, identity.ownerId))) fail('UNAUTHORIZED');
  let response;
  try {
    response = await syncRequest(c, {
      path: '/v1/oauth/complete',
      method: 'POST',
      ownerId: identity.ownerId,
      body: jsonBytes({ state, code })
    });
  } catch (error) {
    // Never echo the provider's URL, state, code or mailbox identity.
    if (['AUTH_REQUIRED', 'SYNC_FAILED'].includes(error.code)) return c.redirect('/settings?externalOAuth=refused', 303);
    if (['BUSY', 'SYNC_UNAVAILABLE', 'RATE_LIMITED', 'INVALID_TRANSITION'].includes(error.code)) {
      return c.redirect('/settings?externalOAuth=attention', 303);
    }
    throw error;
  }
  const data = parseJson(await boundedBody(response));
  // No tokens/state in redirect or browser storage. UI reads actual account status on return.
  return c.redirect('/settings?externalOAuth=' + encodeURIComponent(data.account?.status === 'active' ? 'active' : 'attention'), 303);
});
app.get('/external/operations', c => proxyJson(c, '/v1/operations'));
app.get('/external/operations/:id', c => proxyJson(c, '/v1/operations/' + encodeURIComponent(c.req.param('id'))));
app.post('/external/uploads', c => proxyJson(c, '/v1/uploads'));
app.delete('/external/uploads/:id', c => proxyJson(c, '/v1/uploads/' + encodeURIComponent(c.req.param('id'))));
app.put('/external/uploads/:id', async c => {
  const capability = c.req.header('x-upload-capability');
  if (!capability || capability.length > 8192) fail('UNAUTHORIZED');
  const response = await syncRequest(c, {
    path: '/v1/uploads/' + encodeURIComponent(c.req.param('id')),
    body: c.req.raw.body,
    stream: true,
    headers: {
      'x-upload-capability': capability
    }
  });
  c.header('Cache-Control', 'no-store');
  return c.json({
    code: 200,
    message: 'success',
    data: parseJson(await boundedBody(response))
  });
});
