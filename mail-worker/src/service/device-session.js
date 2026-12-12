import { boundedBody, jsonBytes, syncRequest } from './sync-gateway';

const encoder = new TextEncoder();
export async function sha256(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function revokeSessionDevices(c) {
  const token = c.get('authClaims')?.token;
  if (!token || !c.env.MAIL_SYNC_URL) return;
  // Web logout already invalidated the session in KV. Bound the additional
  // service cleanup so that an unavailable sync host cannot prevent logout.
  try {
    const sessionHash = await sha256(token);
    const response = await syncRequest(c, {
      method: 'POST', path: '/v1/devices/revoke-session',
      body: jsonBytes({ sessionHash }), timeoutMs: 2000,
    });
    await boundedBody(response, 4096);
  } catch {
    // A device poll still has to pass the independent web session check.
  }
}
