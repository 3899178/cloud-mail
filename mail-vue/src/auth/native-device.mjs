const requestId = /^[A-Za-z0-9_-]{1,96}$/;
const s256Challenge = /^[A-Za-z0-9_-]{43}$/;

export function createNativeDeviceBridge({ session, fetcher, send }) {
  return {
    invalidate() {
      send({ type: 'invalidate' });
    },
    async handle(data) {
      if (typeof data !== 'string' || data.length > 1024) return;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.type !== 'challenge' || typeof message.id !== 'string' || !requestId.test(message.id) ||
          typeof message.challenge !== 'string' || !s256Challenge.test(message.challenge)) return;
      const { id, challenge } = message;
      if (!session.authenticated || !session.csrfToken) {
        send({ type: 'reject', id, error: 'LOGIN_REQUIRED' });
        return;
      }
      const lease = session.lease();
      try {
        const response = await fetcher('/api/devices/enrollments', {
          method: 'POST',
          credentials: 'same-origin',
          signal: lease.signal,
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
          body: JSON.stringify({ label: 'Cloud Mail Android', challenge }),
        });
        lease.assertCurrent();
        if (response.status === 401) {
          session.reset();
          return;
        }
        const payload = await response.json();
        lease.assertCurrent();
        const code = payload.data?.code;
        if (!response.ok || payload.code !== 200 || typeof code !== 'string' || !code.length || code.length > 2048) {
          throw new Error('DEVICE_ENROLLMENT_FAILED');
        }
        send({ type: 'exchange', id, code });
      } catch {
        if (lease.current()) send({ type: 'reject', id, error: 'BIND_FAILED' });
      }
    }
  };
}
