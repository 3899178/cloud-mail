export function createScheduler({ store, engine, clock = Date.now, intervalMs = 30000 }) {
  const due = new Map(); const lastStart = new Map(); const abort = new AbortController();
  const workers = new Set();
  const batches = new Set();
  // Reserve queued and running accounts across overlapping polls. One stalled
  // provider must not stop the other worker from accepting new work.
  const reserved = new Set();
  let offset = 0; let timer;
  const key = pair => JSON.stringify([pair.ownerId, pair.accountId]);

  async function drain(ready) {
    while (ready.length && !abort.signal.aborted) {
      const pair = ready.shift();
      if (!ready.length) batches.delete(ready);
      const k = key(pair);
      const now = clock();
      lastStart.set(k, now);
      due.set(k, now + intervalMs);
      try {
        const result = await engine.syncAccount({ ownerId: pair.ownerId, accountId: pair.accountId, scheduled: true, signal: abort.signal });
        // Skipped stale work must not push an existing retry back another interval.
        const retry = result?.health?.nextRetryAt;
        if (Number.isFinite(retry) && retry < due.get(k)) due.set(k, retry);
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
    // Queued snapshots can outlive account removal, pause or auth expiry.
    // Keep each array identity because a worker can still be draining it.
    for (const batch of batches) {
      for (let i = batch.length - 1; i >= 0; i--) {
        const k = key(batch[i]);
        if (!keys.has(k)) {
          batch.splice(i, 1);
          reserved.delete(k);
        }
      }
      if (!batch.length) batches.delete(batch);
    }
    if (!all.length) return;
    const start = offset % all.length;
    const ordered = [...all.slice(start), ...all.slice(0, start)];
    const now = clock();
    let ready = ordered.filter(a => !reserved.has(key(a)) && (due.get(key(a)) || 0) <= now);
    if (ready.length) {
      offset++;
      for (const pair of ready) reserved.add(key(pair));
      batches.add(ready);
    } else {
      // Another poll may have queued a whole batch while only one slot
      // was free. Let the returning slot help even without new arrivals.
      ready = batches.values().next().value;
      if (!ready) return;
    }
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
      batches.clear();
      reserved.clear();
    },
  };
}
