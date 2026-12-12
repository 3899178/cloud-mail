export function createScheduler({ store, engine, clock = Date.now, intervalMs = 30000 }) {
  const due = new Map(); const lastStart = new Map(); const abort = new AbortController();
  const workers = new Set();
  // Reserve queued and running accounts across overlapping polls. One stalled
  // provider must not stop the other worker from accepting new work.
  const reserved = new Set();
  let offset = 0; let timer;
  const key = pair => JSON.stringify([pair.ownerId, pair.accountId]);

  async function drain(ready) {
    while (ready.length && !abort.signal.aborted) {
      const pair = ready.shift();
      const k = key(pair);
      const now = clock();
      lastStart.set(k, now);
      due.set(k, now + intervalMs);
      try {
        await engine.syncAccount({ ownerId: pair.ownerId, accountId: pair.accountId, signal: abort.signal });
      } catch {
        // Retry in a later fair cycle; never log provider errors.
      } finally {
        reserved.delete(k);
      }
    }
  }

  async function tick() {
    if (abort.signal.aborted || workers.size >= 2) return;
    const all = store.accounts.scheduled().filter(a => !['paused', 'needs-auth', 'pending'].includes(a.status));
    const keys = new Set(all.map(key));
    for (const k of due.keys()) {
      if (!keys.has(k)) { due.delete(k); lastStart.delete(k); }
    }
    if (!all.length) return;
    const start = offset % all.length;
    const ordered = [...all.slice(start), ...all.slice(0, start)];
    const now = clock();
    const ready = ordered.filter(a => !reserved.has(key(a)) && (due.get(key(a)) || 0) <= now);
    if (!ready.length) return;
    offset++;
    for (const pair of ready) reserved.add(key(pair));
    const started = [];
    while (workers.size < 2 && ready.length) {
      const task = drain(ready).finally(() => workers.delete(task));
      workers.add(task);
      started.push(task);
    }
    await Promise.all(started);
  }

  return {
    tick,
    wake(pair) {
      const k = key(pair);
      due.set(k, Math.max(clock(), (lastStart.get(k) || 0) + 5000));
    },
    start() {
      if (timer || abort.signal.aborted) return;
      timer = setInterval(() => { tick().catch(() => {}); }, 1000);
      timer.unref();
      tick().catch(() => {});
    },
    async close() {
      clearInterval(timer);
      abort.abort();
      await Promise.all(workers);
      reserved.clear();
    },
  };
}
