import app from '../hono/hono';
import userService from '../service/user-service';
import result from '../model/result';
import userContext from '../security/user-context';
import accountService from '../service/account-service';
import { flushOwnerSync, ownerSyncStatus } from '../service/owner-sync';

app.delete('/user/delete', async (c) => {
	const params = c.req.query();
	await userService.physicsDelete(c, params);
	return c.json(result.ok(await flushOwnerSync(c, params.userIds.split(','))));
});

app.put('/user/setPwd', async (c) => {
	await userService.setPwd(c, await c.req.json());
	return c.json(result.ok());
});

app.put('/user/setStatus', async (c) => {
	const params = await c.req.json();
	await userService.setStatus(c, params);
	return c.json(result.ok(await flushOwnerSync(c, [params.userId])));
});

app.post('/user/retryOwnerSync', async (c) => {
	await flushOwnerSync(c);
	return c.json(result.ok(await ownerSyncStatus(c.env)));
});

app.put('/user/setType', async (c) => {
	await userService.setType(c, await c.req.json());
	return c.json(result.ok());
});

app.get('/user/list', async (c) => {
	const data = await userService.list(c, c.req.query(), userContext.getUserId(c));
	if (c.env.MAIL_SYNC_URL) data.ownerSync = await ownerSyncStatus(c.env, data.list);
	return c.json(result.ok(data));
});

app.post('/user/add', async (c) => {
	await userService.add(c, await c.req.json());
	return c.json(result.ok());
});

app.put('/user/resetSendCount', async (c) => {
	await userService.resetSendCount(c, await c.req.json());
	return c.json(result.ok());
});

app.put('/user/restore', async (c) => {
	const params = await c.req.json();
	await userService.restore(c, params);
	return c.json(result.ok(await flushOwnerSync(c, [params.userId])));
});

app.get('/user/allAccount', async (c) => {
	const data = await accountService.allAccount(c, c.req.query());
	return c.json(result.ok(data));
});

app.delete('/user/deleteAccount', async (c) => {
	await accountService.physicsDelete(c, c.req.query());
	return c.json(result.ok());
});


