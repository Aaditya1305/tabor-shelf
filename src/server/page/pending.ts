// Review with undo (spec part 7). A keep or toss from the page waits UNDO_MS before it reaches the store, so undo is a
// cancel and the item is left exactly as it was (the store has no way back to `suggested`, and needs none). A pending
// review commits when its time is up, when he loads a page (the list he sees is then the store's), or when he signs out.
// Pending reviews live in memory, so on shutdown (SIGTERM, bin/serve.ts) shutdown() commits every one still waiting:
// a redeploy never drops a keep or toss he made. After shutdown() a new review commits at once (undo answers too-late).
// A session is rebuilt from the database on each request, so a pending review is matched to its session by hash.
import { ShelfError, type Shelf } from "../../store/index.ts";
import { newToken, type Session } from "./sessions.ts";

export const UNDO_MS = 5_000;

interface Pending {
  token: string;
  session: Session;
  ids: string[];
  action: "keep" | "toss";
  dueAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface PendingOptions {
  shelf: Shelf;
  now: () => number;
  undoMs?: number | undefined;
  /** false in tests: nothing commits on its own; flushDue() and flushSession() do it. */
  timers?: boolean | undefined;
  log: (line: Record<string, unknown>) => void;
}

export class PendingReviews {
  private readonly list = new Map<string, Pending>();
  private readonly o: PendingOptions;
  readonly undoMs: number;
  private closing = false;
  constructor(o: PendingOptions) {
    this.o = o;
    this.undoMs = o.undoMs ?? UNDO_MS;
  }

  add(session: Session, ids: string[], action: "keep" | "toss"): { token: string; undoMs: number } {
    this.flushDue();
    const token = newToken();
    const p: Pending = { token, session, ids, action, dueAt: this.o.now() + this.undoMs, timer: null };
    if (this.o.timers !== false) {
      p.timer = setTimeout(() => this.commit(p), this.undoMs);
      p.timer.unref?.();
    }
    this.list.set(token, p);
    if (this.closing) this.commit(p);
    return { token, undoMs: this.undoMs };
  }

  /** Cancels a pending review of this session. False when it already committed, or isn't this session's. */
  undo(session: Session, token: string): boolean {
    const p = this.list.get(token);
    if (!p || p.session.hash !== session.hash) return false;
    if (p.timer) clearTimeout(p.timer);
    this.list.delete(token);
    return true;
  }

  /** Commits everything this session has waiting, oldest first. */
  flushSession(session: Session): void {
    for (const p of [...this.list.values()]) if (p.session.hash === session.hash) this.commit(p);
  }

  /** Commits every waiting review, oldest first, whatever its session. Answers how many reviews it committed. */
  flushAll(): number {
    const all = [...this.list.values()];
    for (const p of all) this.commit(p);
    return all.length;
  }

  /** For shutdown: commits everything waiting and makes every later review commit at once. */
  shutdown(): number {
    this.closing = true;
    return this.flushAll();
  }

  /** Commits every review whose undo window has passed. */
  flushDue(): void {
    const t = this.o.now();
    for (const p of [...this.list.values()]) if (p.dueAt <= t) this.commit(p);
  }

  /** Ids waiting for this session (for tests and the page's counts). */
  waiting(session: Session): number {
    let n = 0;
    for (const p of this.list.values()) if (p.session.hash === session.hash) n += p.ids.length;
    return n;
  }

  private commit(p: Pending): void {
    if (!this.list.delete(p.token)) return;
    if (p.timer) clearTimeout(p.timer);
    try {
      const r = this.o.shelf.review({ actor: p.session.actor, ids: p.ids, action: p.action });
      this.o.log({ kind: "shelf_page", op: `review-${p.action}`, key: p.session.actor.keyName, ok: true, updated: r.updated.length, skipped: r.skipped.length });
    } catch (err) {
      this.o.log({ kind: "shelf_page", op: `review-${p.action}`, key: p.session.actor.keyName, ok: false, error: err instanceof ShelfError ? err.code : "internal" });
    }
  }
}
