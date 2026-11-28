import { createSession } from './session-core.mjs';
import { createNativeDeviceBridge } from './native-device.mjs';

const native = typeof window !== 'undefined' && window === window.top ? window.CloudMailDevice : null;
const sendToDevice = message => {
  try { native?.postMessage(JSON.stringify(message)); }
  catch { /* The browser session remains usable if the native bridge closes. */ }
};
export const session = createSession({
  storage: localStorage,
  fetcher: (...args) => fetch(...args),
  base: import.meta.env.VITE_BASE_URL || '/api',
  onInvalidated: () => sendToDevice({ type: 'invalidate' }),
});

if (native) {
  const bridge = createNativeDeviceBridge({
    session,
    fetcher: (...args) => fetch(...args),
    send: sendToDevice,
  });
  window.addEventListener('message', event => {
    if (event.source === null || event.source === window) void bridge.handle(event.data);
  });
}
