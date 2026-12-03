// Page sign-in sessions (spec part 7). A session id is 32 random bytes, sent only in an httpOnly cookie. Sessions live in
// the store's database (table page_sessions, migration 4), so a redeploy doesn't sign him out. A row keeps the id's
// SHA-256, never the id, and the key's name, never the key. At request time the store makes the actor from that name,
// and only while the key is live and holds shelf:owner, so a revoked key ends its sessions at once.
//
// The CSRF token is not stored: it is HMAC-SHA256 of a fixed label keyed by the raw session id, so it exists only where
// the cookie does. A copy of the database yields neither a usable cookie nor a CSRF token, and the token on the page
// reveals nothing about the id. A session lasts 30 days from sign-in (no sliding expiry); last_seen_at is written at
// most once an hour. Expired rows are swept at start, hourly (createPage) and at each sign-in.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Actor, Shelf } from "../../store/index.ts";

export const SESSION_DAYS = 30;
export const SESSION_MS = SESSION_DAYS * 86_400_000;
/** At most this many live sessions; signing in past it drops the oldest. */
export const SESSION_MAX = 20;
/** last_seen_at is refreshed at most this often. */
export const SEEN_EVERY_MS = 3_600_000;

export interface Session {
  hash: string;
  actor: Actor;
  csrf: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const csrfOf = (id: string) => createHmac("sha256", id).update("tabor-page-csrf-v1").digest("base64url");
const ID = /^[A-Za-z0-9_-]{43}$/;

/** Constant-time comparison of two strings of base64url. */
export function sameToken(a: string | undefined | null, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export const newToken = () => randomBytes(32).toString("base64url");

interface Row {
  id_hash: string;
  key_name: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
}

export class Sessions {
  private readonly shelf: Shelf;
  private readonly now: () => number;
  constructor(shelf: Shelf, now: () => number) {
    this.shelf = shelf;
    this.now = now;
    this.sweep();
  }

  private get db() {
    return this.shelf.db;
  }

  /** Opens a session for an owner actor and returns the id for the cookie: the only place the id exists. */
  open(actor: Actor): { id: string; session: Session } {
    this.sweep();
    const live = Number((this.db.prepare("SELECT COUNT(*) AS n FROM page_sessions").get() as { n: number }).n);
    if (live >= SESSION_MAX) {
      this.db.prepare("DELETE FROM page_sessions WHERE id_hash IN (SELECT id_hash FROM page_sessions ORDER BY created_at, id_hash LIMIT ?)")
        .run(live - SESSION_MAX + 1);
    }
    const id = newToken();
    const t = this.now();
    const session: Session = { hash: sha(id), actor, csrf: csrfOf(id), createdAt: t, expiresAt: t + SESSION_MS, lastSeenAt: t };
    this.db.prepare("INSERT INTO page_sessions (id_hash, key_name, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
      .run(session.hash, actor.keyName, t, session.expiresAt, t);
    return { id, session };
  }

  /** The live session for a cookie value, or null. An expired session, or one whose key is no longer a live owner key,
   *  is deleted. */
  get(id: string | undefined): Session | null {
    if (!id || !ID.test(id)) return null;
    const hash = sha(id);
    const r = this.db.prepare("SELECT id_hash, key_name, created_at, expires_at, last_seen_at FROM page_sessions WHERE id_hash = ?").get(hash) as Row | undefined;
    if (!r) return null;
    const t = this.now();
    if (r.expires_at <= t) {
      this.delete(hash);
      return null;
    }
    const actor = this.shelf.ownerActorFor(r.key_name);
    if (!actor) {
      this.delete(hash);
      return null;
    }
    let lastSeenAt = Number(r.last_seen_at);
    if (t - lastSeenAt >= SEEN_EVERY_MS) {
      this.db.prepare("UPDATE page_sessions SET last_seen_at = ? WHERE id_hash = ?").run(t, hash);
      lastSeenAt = t;
    }
    return { hash, actor, csrf: csrfOf(id), createdAt: Number(r.created_at), expiresAt: Number(r.expires_at), lastSeenAt };
  }

  close(session: Session): void {
    this.delete(session.hash);
  }

  /** Live sessions. */
  get size(): number {
    this.sweep();
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM page_sessions").get() as { n: number }).n);
  }

  /** Deletes expired rows; answers how many. */
  sweep(): number {
    return Number(this.db.prepare("DELETE FROM page_sessions WHERE expires_at <= ?").run(this.now()).changes);
  }

  private delete(hash: string): void {
    this.db.prepare("DELETE FROM page_sessions WHERE id_hash = ?").run(hash);
  }
}
