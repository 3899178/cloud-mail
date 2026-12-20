import { fail } from '../../../../shared/unified-mail/index.mjs';
import { createImapSession, mailConfig } from './imap.mjs';
import { providerCode } from './errors.mjs';

export function createProviderRegistry({ store, oauth, adapters = {}, onChange = () => {}, sessionFactory = createImapSession }) {
  const sessions = new Map(); const tails = new Map(); const idle = new Set();
  async function invalidate(ownerId, accountId) {
    const key = JSON.stringify([ownerId, accountId]); const existing = sessions.get(key); sessions.delete(key); idle.delete(key); await existing?.close();
  }
  return {
    // A pooled connection authenticates the previous credentials, never the candidate.
    async verifyCredentials({ account, protocol, accessToken, signal }) {
      if (account.provider === 'proton') fail('INVALID_INPUT');
      const config = mailConfig(account.provider, protocol.config);
      const auth = async () => accessToken
        ? { user: account.address, accessToken }
        : { user: protocol.user || account.address, pass: protocol.password };
      let candidate;
      try {
        signal.throwIfAborted();
        candidate = await sessionFactory({ account, config, auth, signal });
        signal.throwIfAborted();
        if (!await candidate.verifySmtp(signal)) fail('SYNC_FAILED');
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) fail('BUSY');
        if (error?.code === 'INVALID_INPUT') fail('INVALID_INPUT');
        const code = providerCode(error);
        fail(['AUTH_REQUIRED', 'RATE_LIMITED'].includes(code) ? code : 'SYNC_FAILED');
      } finally {
        await candidate?.close();
      }
    },
    async open({ ownerId, account, signal }) {
      const key = JSON.stringify([ownerId, account.id]);
      const previous = tails.get(key) || Promise.resolve(); let release;
      const gate = new Promise(resolve => { release = resolve; }); tails.set(key, gate);
      await previous;
      let session;
      try {
        signal?.throwIfAborted();
        idle.delete(key);
        session = sessions.get(key);
        if (!session || !session.usable?.()) {
          await invalidate(ownerId, account.id);
          signal?.throwIfAborted();
          if (adapters[account.provider]) session = await adapters[account.provider]({ ownerId, account, signal });
          else {
            if (account.provider === 'proton') fail('PROVIDER_UNAVAILABLE');
            let stored; try { stored = JSON.parse(store.credentials.get(ownerId, account.id, 'protocol')); } catch { fail('AUTH_REQUIRED'); }
            const auth = stored.authType === 'oauth' ? () => oauth.auth(ownerId, account.id) : async () => ({ user: stored.user || account.address, pass: stored.password });
            session = await sessionFactory({ account, config: mailConfig(account.provider, stored.config), auth, signal, onChange: () => onChange({ ownerId, accountId: account.id }) });
          }
          sessions.set(key, session);
        }
        signal?.throwIfAborted();
        session.acquire?.();
        signal?.throwIfAborted();
      } catch (error) {
        // The transport may have finished connecting after cancellation.
        // Keep the next waiter behind the gate until this session is released.
        if (session && sessions.get(key) === session) {
          await invalidate(ownerId, account.id).catch(() => {});
        }
        release();
        if (tails.get(key) === gate) tails.delete(key);
        throw error;
      }
      const abort = () => { invalidate(ownerId, account.id).catch(() => {}); };
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
      let closed = false;
      return { ...session, async close() {
        if (closed) return; closed = true;
        signal?.removeEventListener('abort', abort);
        try {
          await session.idle?.();
          if (sessions.get(key) === session) idle.add(key);
          // Only idle sessions can be evicted; never close another active lease.
          while (idle.size > 2) {
            const oldest = idle.values().next().value; idle.delete(oldest);
            const old = sessions.get(oldest); sessions.delete(oldest); await old?.close();
          }
        } catch { await invalidate(ownerId, account.id); }
        finally { release(); if (tails.get(key) === gate) tails.delete(key); }
      } };
    },
    invalidate,
    async close() { await Promise.all([...sessions.values()].map(s => s.close())); sessions.clear(); idle.clear(); },
  };
}
