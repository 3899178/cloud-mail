import { createRequire } from 'node:module';
import { imapFixture, smtpFixture, wireMime } from '../../../services/mail-sync/tests/protocol/fixtures.mjs';
import { createProviderRegistry } from '../../../services/mail-sync/src/providers/registry.mjs';
import { createImapSession } from '../../../services/mail-sync/src/providers/imap.mjs';

const { simpleParser } = createRequire(new URL('../../../services/mail-sync/package.json', import.meta.url))('mailparser');
const sample = (uid, key) => ({
  uid, key, subject: key, unread: true, internalDate: '01-Jan-2001 00:00:00 +0000',
  raw: wireMime(key, 'Fixture body ' + key),
});

// Only the child integration runner has these local mail servers. No address,
// port or TLS option from an HTTP request can select a real provider.
export async function localProviders(cleanup) {
  const context = { after: fn => cleanup.push(fn) };
  const boxes = new Map();
  for (const name of ['alpha', 'bravo', 'charlie']) {
    const imap = await imapFixture(context);
    const smtp = await smtpFixture(context);
    imap.state.folders.get('INBOX').push(sample(1, 'historical-' + name));
    boxes.set(name, { imap, smtp, rotated: false });
  }
  const registry = store => createProviderRegistry({
    store,
    async sessionFactory(options) {
      const name = options.account.address.split('@')[0];
      const box = boxes.get(name);
      if (!box || options.account.address !== name + '@example.test') throw new Error('Unexpected fixture account');
      // Charlie's provider can revoke its first app password. Exercise real
      // authentication failures over TLS without exposing a credential to HTTP.
      if (name === 'charlie') {
        const { pass } = await options.auth();
        const accepted = pass === (box.rotated ? 'rotated-test-only' : 'local-test-only');
        box.imap.state.authFailure = !accepted && pass !== 'imap-only-test';
        box.smtp.state.authFailure = !accepted;
      }
      return createImapSession({
        ...options, tlsOptions: { ca: box.imap.ca },
        endpointResolver: async endpoint => {
          const protocol = endpoint.host === name + '.imap.example.test' ? 'imap'
            : endpoint.host === name + '.smtp.example.test' ? 'smtp' : null;
          if (!protocol) throw new Error('Unexpected fixture endpoint');
          return { host: '127.0.0.1', port: box[protocol].port, servername: 'fixture.test' };
        },
      });
    },
  });
  async function control(path) {
    const [, , name, action] = path.split('/');
    const box = boxes.get(name);
    if (!box) return new Response(null, { status: 404 });
    const { folders } = box.imap.state;
    const state = box.smtp.state;
    switch (action) {
      case 'rotate':
        box.rotated = true;
        break;
      case 'arrive-later':
        folders.get('INBOX').push(sample(3, name + '-Later'));
        break;
      case 'arrive':
        for (const folder of ['INBOX', 'Rules', 'Archive', 'Junk', 'Trash', 'Drafts', 'Sent']) {
          folders.get(folder).push(sample(folder === 'Trash' ? 1 : 2, name + '-' + folder));
        }
        break;
      case 'mark-unread':
        folders.get('Rules')[0].unread = true;
        break;
      case 'disconnect-after-data':
        state.uncertain = true;
        break;
      case 'inspect':
        return Response.json({
          connections: box.imap.state.connections,
          ruleUnread: folders.get('Rules')[0]?.unread,
          trash: folders.get('Trash').map(row => row.key),
          deliveries: await Promise.all(state.received.map(async raw => {
            const mail = await simpleParser(raw);
            return {
              from: mail.from.value[0].address, to: mail.to.value.map(entry => entry.address),
              subject: mail.subject, inReplyTo: mail.inReplyTo,
              files: mail.attachments.map(file => ({ name: file.filename, bytes: [...file.content] })),
            };
          })),
        });
      default: return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 204 });
  }
  return { registry, control };
}
