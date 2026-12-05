import { beforeEach, expect, it, vi } from 'vitest';
import app from '../src/hono/webs';
import Kv from '../src/const/kv-const';
import migration from '../migrations/0001_unified_feed.sql?raw';
import { auth, env, fixture } from './fixture';

const origin = 'https://mail.example.test';
const retainedSubject = 'Original local mail';
const originalInbox = accountId => `/email/list?accountId=${accountId}&type=0&size=10`;
const gateway = vi.fn(() => { throw new Error('fixture sync service offline'); });

function request(path, { method = 'GET', body, headers = {} } = {}) {
  return app.request(origin + path, {
    method,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, {
    ...env,
    admin: 'u1@example.test',
    MAIL_SYNC_GATEWAY_KEY: '07'.repeat(32),
    MAIL_SYNC_URL: 'https://sync.example.test',
    MAIL_SYNC: { fetch: gateway },
  });
}

async function success(response) {
  const result = await (await response).json();
  expect(result).toMatchObject({ code: 200 });
  return result.data;
}

async function browserSession(owner) {
  const response = await request('/session/exchange', {
    method: 'POST', headers: { Authorization: `Bearer ${await auth(owner)}` },
  });
  const cookie = response.headers.get('Set-Cookie');
  expect(cookie).toMatch(/^__Host-cloud-mail=/);
  const { csrfToken } = await success(response);
  return { Cookie: cookie.split(';')[0], 'X-CSRF-Token': csrfToken };
}

beforeEach(async () => {
  gateway.mockClear();
  await fixture();
  await env.db.exec(migration.replace(/^--.*$/gm, ''));
  await env.db.prepare(`
    INSERT INTO email(email_id, user_id, account_id, subject, text, unread, create_time)
    VALUES (10, 1, 1, ?, 'Retained fixture body', 0, '2026-10-27 08:00:00')
  `).bind(retainedSubject).run();
});

it('keeps the original inbox, favorites and local delivery working during a sync outage', async () => {
  const sender = await browserSession(1);
  const recipient = await browserSession(2);

  const feed = await success(request('/unified/messages', { headers: sender }));
  expect(feed).toMatchObject({ incomplete: true, resetRequired: true, nextCursor: null });
  expect(feed.items.map(item => item.subject)).toEqual([retainedSubject]);
  expect(gateway).toHaveBeenCalledTimes(1);

  const inbox = await success(request(originalInbox(1), { headers: sender }));
  expect(inbox.list).toMatchObject([{ emailId: 10, text: 'Retained fixture body', unread: 0 }]);
  await success(request('/email/read', { method: 'PUT', headers: sender, body: { emailIds: [10] } }));
  await success(request('/star/add', { method: 'POST', headers: sender, body: { emailId: 10 } }));
  const favorites = '/star/list?size=10&full=1';
  const starred = await success(request(favorites, { headers: sender }));
  expect(starred.list).toMatchObject([{ emailId: 10, isStar: 1, unread: 1 }]);
  expect((await success(request(favorites, { headers: recipient }))).list).toEqual([]);

  const subject = 'Local delivery during fixture outage';
  const text = 'Synthetic internal mail only';
  const send = await success(request('/email/send', {
    method: 'POST', headers: sender,
    body: { accountId: 1, receiveEmail: ['u2@example.test'], subject, text, content: `<p>${text}</p>` },
  }));
  const sent = await success(request('/email/list?accountId=1&type=1&size=10', { headers: sender }));
  expect(sent.list).toMatchObject([{ emailId: send[0].emailId, subject, text, type: 1 }]);
  const received = await success(request(originalInbox(2), { headers: recipient }));
  expect(received.list).toMatchObject([{ subject, text, type: 0, unread: 0 }]);
  expect(received.list[0].emailId).not.toBe(sent.list[0].emailId);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('keeps the original public API token and administrator statistics working without the sync service', async () => {
  const publicToken = 'fixture-existing-public-token';
  await env.kv.put(Kv.PUBLIC_KEY, publicToken);
  const publicQuery = {
    method: 'POST', headers: { Authorization: publicToken }, body: { type: 0, subject: retainedSubject },
  };
  const legacyRows = await success(request('/public/emailList', publicQuery));
  expect(legacyRows).toMatchObject([{ emailId: 10, subject: retainedSubject, text: 'Retained fixture body' }]);

  const admin = await browserSession(1);
  const member = await browserSession(2);
  const statisticsPath = '/analysis/echarts?timeZone=UTC';
  const statistics = await success(request(statisticsPath, { headers: admin }));
  expect(statistics.numberCount).toMatchObject({ receiveTotal: 1, sendTotal: 0, userTotal: 2, accountTotal: 2 });
  const unavailableToMember = await request(statisticsPath, { headers: member });
  expect(await unavailableToMember.json()).toMatchObject({ code: 403 });
  expect(gateway).not.toHaveBeenCalled();
});
