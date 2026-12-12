import { clearPermissionRoutes, installPermissionRoutes } from './permission-routes.mjs';
export function createOwnerSession({
  session,
  router,
  userStore,
  accountStore,
  caches,
  routesFor
}) {
  const clear = () => {
    clearPermissionRoutes(router);
    for (const store of [userStore, accountStore, ...caches]) store.$reset();
  };
  session.onReset = clear;
  return {
    async load(loadUser) {
      const lease = session.advance();
      clear();
      try {
        const user = await loadUser();
        lease.assertCurrent();
        if (!user?.email || !user.account || !Array.isArray(user.permKeys)) throw new Error('USER_UNAVAILABLE');
        userStore.user = user;
        accountStore.currentAccountId = user.account.accountId;
        accountStore.currentAccount = user.account;
        installPermissionRoutes(router, routesFor(user.permKeys));
        return user;
      } catch (error) {
        if (lease.current()) {
          // A failed profile request cannot populate this view. Only a confirmed
          // sign-out or invalid session should also remove device access.
          const status = error?.response?.status ?? error?.code;
          const transient = ['ERR_NETWORK', 'ECONNABORTED', 'ETIMEDOUT'].includes(status) ||
            status === 408 || status === 429 || (Number.isInteger(status) && status >= 500 && status < 600);
          session.reset({ preserveDevice: transient });
        }
        throw error;
      }
    }
  };
}
