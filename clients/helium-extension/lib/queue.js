// The local retry queue: a save that couldn't reach the server waits here (chrome.storage.local) and is sent again
// with backoff. Pure functions over a plain array, so the service worker only loads, transforms and stores it.

/** Waits after the 1st, 2nd, ... failed attempt; after the last one it keeps the last wait. A save is never dropped
 * for being old: only a refusal from the server (a 4xx that retrying can't fix) takes it out. */
export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

export function backoffMs(attempts) {
  const i = Math.max(0, Math.min(BACKOFF_MS.length - 1, (attempts | 0) - 1));
  return BACKOFF_MS[i];
}

/** What makes two queued saves the same save: the link or idea and the note and for list. */
export function sameSave(a, b) {
  return JSON.stringify([a.url ?? null, a.text ?? null, a.note ?? null, a.for ?? [], a.tags ?? []]) ===
    JSON.stringify([b.url ?? null, b.text ?? null, b.note ?? null, b.for ?? [], b.tags ?? []]);
}

/** Adds a save that just failed once. The same save already waiting is left as it is. */
export function enqueue(queue, body, now, reason, makeId = () => `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`) {
  const q = Array.isArray(queue) ? queue : [];
  if (q.some((e) => sameSave(e.body, body))) return q;
  return [...q, { id: makeId(), body, attempts: 1, createdAt: now, nextAt: now + backoffMs(1), lastError: reason }];
}

/** The entries whose time has come, oldest first. `force` takes them all (a new key, the toolbar's retry). */
export function dueEntries(queue, now, force = false) {
  return (Array.isArray(queue) ? queue : []).filter((e) => force || e.nextAt <= now).sort((a, b) => a.createdAt - b.createdAt);
}

/** Records one more failed attempt on an entry and schedules the next. */
export function markFailed(queue, id, now, reason) {
  return queue.map((e) => {
    if (e.id !== id) return e;
    const attempts = e.attempts + 1;
    return { ...e, attempts, nextAt: now + backoffMs(attempts), lastError: reason };
  });
}

export function removeEntry(queue, id) {
  return queue.filter((e) => e.id !== id);
}
