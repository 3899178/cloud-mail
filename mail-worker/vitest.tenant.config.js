import { mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

const port = Number(process.env.CLOUD_MAIL_TEST_SYNC_PORT);
const key = process.env.CLOUD_MAIL_TEST_SYNC_KEY;
if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/.test(key ?? '')) {
  throw new Error('Start the loopback sync fixture with npm run test:tenant-integration.');
}

export default mergeConfig(base, {
  test: {
    include: ['test/integration/tenant.scenario.js'],
    testTimeout: 25000,
    poolOptions: { workers: { miniflare: { bindings: { TEST_SYNC_PORT: port, MAIL_SYNC_GATEWAY_KEY: key } } } },
  },
});
