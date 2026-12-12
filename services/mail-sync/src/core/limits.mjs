import { fail, MailError } from '../../../../shared/unified-mail/index.mjs';

function queue(concurrency, maxQueued) {
  let active = 0;
  const waiting = [];
  function run(entry) {
    const { task, resolve, reject, signal, cancel } = entry;
    signal?.removeEventListener('abort', cancel);
    active++;
    Promise.resolve().then(() => {
      if (signal?.aborted) fail('BUSY');
      return task();
    }).then(resolve, reject).finally(() => {
      active--;
      if (waiting.length) run(waiting.shift());
    });
  }
  return (task, signal) => new Promise((resolve, reject) => {
    if (typeof task !== 'function') throw new TypeError('Task required');
    if (signal?.aborted || (active >= concurrency && waiting.length >= maxQueued)) fail('BUSY');
    // Cancel only queued work. Once running, its own cleanup and provider
    // result must settle before another task can use the slot.
    const entry = { task, resolve, reject, signal, cancel() {
      const index = waiting.indexOf(entry);
      if (index < 0) return;
      waiting.splice(index, 1);
      reject(new MailError('BUSY'));
    } };
    if (active < concurrency) return run(entry);
    waiting.push(entry);
    signal?.addEventListener('abort', entry.cancel, { once: true });
  });
}
export function createWorkLimits({ maxQueued = 50 } = {}) {
  if (!Number.isInteger(maxQueued) || maxQueued < 0 || maxQueued > 1000) fail('INVALID_INPUT');
  return { parse: queue(1, maxQueued), reconnect: queue(2, maxQueued), request: queue(2, maxQueued) };
}
