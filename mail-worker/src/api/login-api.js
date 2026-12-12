import app from '../hono/hono';
import { revokeSessionDevices } from '../service/device-session';
import loginService from '../service/login-service';
import result from '../model/result';
import userContext from '../security/user-context';
import { clearSession } from '../security/session';

app.post('/login', async (c) => {
	const token = await loginService.login(c, await c.req.json());
	return c.json(result.ok({ token: token }));
});

app.post('/register', async (c) => {
	const jwt = await loginService.register(c, await c.req.json());
	return c.json(result.ok(jwt));
});

app.delete('/logout', async (c) => {
	await loginService.logout(c, userContext.getUserId(c));
	clearSession(c);
	await revokeSessionDevices(c);
	return c.json(result.ok());
});

