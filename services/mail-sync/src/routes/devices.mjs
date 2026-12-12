import { fail } from '../../../../shared/unified-mail/index.mjs';

const decoder = new TextDecoder('utf-8', { fatal: true });
function input(c) {
  let value;
  try {
    value = JSON.parse(decoder.decode(c.get('body')));
  } catch {
    fail('INVALID_INPUT');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT');
  return value;
}

export function mountDeviceRoutes(app, devices) {
  app.get('/v1/devices', c => c.json({ devices: devices.list(c.get('ownerId')) }));
  app.post('/v1/devices/enrollments', c => c.json(devices.beginEnrollment(c.get('ownerId'), input(c)), 201));
  app.post('/v1/devices/exchange', c => c.json({ device: devices.exchangeEnrollment(c.get('ownerId'), input(c)) }, 201));
  app.post('/v1/devices/revoke-session', c => {
    devices.revokeSession(c.get('ownerId'), input(c).sessionHash);
    return c.json({ revoked: true });
  });
  app.delete('/v1/devices/:id', c => {
    devices.revoke(c.get('ownerId'), c.req.param('id'));
    return c.json({ revoked: true });
  });
  app.post('/v1/devices/notifications', c => {
    const { token, cursor } = input(c);
    return c.json(devices.notifications(c.get('ownerId'), token, cursor));
  });
}
