// The mention outbox (spec part 5): one row per comment to send, in the shelf's own database, so a mention survives a
// restart and goes once. The store calls migrateMentions(db) with its other migrations; nothing here touches its
// tables. A row's id also names the owner-services envelope, so a send retried after a lost answer is a replay there.
import type { DatabaseSync } from "node:sqlite";
import { ulid } from "./ulid.ts";

/** owner-services counts at most 10 handles per write (MENTIONS_PER_WRITE), so a tag call with more makes more comments. */
export const HANDLES_PER_COMMENT = 10;
/** The saved title goes into the comment cut to this many characters, and only as a quoted, marked title. */
export const TITLE_CAP = 80;
/** The tagger's own note goes into the comment cut to this many characters. */
export const NOTE_CAP = 280;

export type OutboxState = "queued" | "sent" | "failed";

export interface OutboxRow {
  id: string;
  itemId: string;
  itemTitle: string | null;
  handles: string[];
  taggedBy: string;
  note: string | null;
  idemKey: string;
  /** The owner-services ticket this row was first sent to; its retries go there too. */
  ticket: string | null;
  state: OutboxState;
  attempts: number;
  /** Which envelope id this row sends under; moves on only when owner-services kept a failed receipt for the last one. */
  envelopeSeq: number;
  nextAt: number;
  lastErrorCode: string | null;
  createdAt: string;
  sentAt: string | null;
}

export function migrateMentions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mention_outbox (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      item_title TEXT,
      handles TEXT NOT NULL,
      tagged_by TEXT NOT NULL,
      note TEXT,
      idem_key TEXT NOT NULL UNIQUE,
      ticket TEXT,
      state TEXT NOT NULL CHECK (state IN ('queued', 'sent', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      envelope_seq INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      last_error_code TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS mention_outbox_due ON mention_outbox (state, next_at);
  `);
  // A table made before rows went out as comments (APP-24's first version) has no ticket column.
  const cols = db.prepare("PRAGMA table_info(mention_outbox)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "ticket")) db.exec("ALTER TABLE mention_outbox ADD COLUMN ticket TEXT");
}

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HANDLE = /^[a-z][a-z0-9-]{1,31}$/;
const IDEM = /^[A-Za-z0-9._:-]{1,120}$/;

/** Cuts text to max characters (code points), adding an ellipsis when it was longer. */
export function cap(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

export interface EnqueueInput {
  itemId: string;
  /** The item's saved title (third-party words); stored cut to TITLE_CAP and only ever quoted. */
  itemTitle?: string | undefined;
  /** Known handles only: the caller has already set unknown ones aside (known.ts). */
  handles: readonly string[];
  taggedBy: string;
  note?: string | undefined;
  /** One per tag call (or save with for). The same key again adds nothing. Letters, digits and . _ : - only. */
  idemKey: string;
}

export interface EnqueueResult {
  /** The rows for this call, new or already there. */
  ids: string[];
  /** false when the idempotency key was seen before and nothing new was queued. */
  created: boolean;
}

/** Queues the comments for one tag call: one row per HANDLES_PER_COMMENT handles, deduped on idemKey. */
export function enqueue(db: DatabaseSync, input: EnqueueInput, now: number = Date.now()): EnqueueResult {
  if (!ULID.test(input.itemId)) throw new Error("itemId is not a ULID");
  if (!HANDLE.test(input.taggedBy)) throw new Error("taggedBy is not a handle");
  if (!IDEM.test(input.idemKey)) throw new Error("idemKey must be 1 to 120 letters, digits or . _ : -");
  const handles = [...new Set(input.handles)];
  for (const h of handles) if (!HANDLE.test(h)) throw new Error("a handle is not a handle");
  if (!handles.length) return { ids: [], created: false };

  const keys = chunk(handles, HANDLES_PER_COMMENT).map((part, i) => ({ part, key: i === 0 ? input.idemKey : `${input.idemKey}#${i + 1}` }));
  const prior = db.prepare("SELECT id FROM mention_outbox WHERE idem_key = ?").get(input.idemKey) as { id: string } | undefined;
  if (prior) {
    const ids = keys.flatMap(({ key }) => {
      const r = db.prepare("SELECT id FROM mention_outbox WHERE idem_key = ?").get(key) as { id: string } | undefined;
      return r ? [r.id] : [];
    });
    return { ids, created: false };
  }

  const title = input.itemTitle?.trim() ? cap(input.itemTitle.trim(), TITLE_CAP) : null;
  const note = input.note?.trim() ? cap(input.note.trim(), NOTE_CAP) : null;
  const at = new Date(now).toISOString();
  const insert = db.prepare(`INSERT INTO mention_outbox (id, item_id, item_title, handles, tagged_by, note, idem_key, state, attempts, envelope_seq, next_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?)`);
  const ids: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { part, key } of keys) {
      const id = ulid(now);
      insert.run(id, input.itemId, title, JSON.stringify(part), input.taggedBy, note, key, now, at);
      ids.push(id);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { ids, created: true };
}

interface RawRow {
  id: string; item_id: string; item_title: string | null; handles: string; tagged_by: string; note: string | null;
  idem_key: string; ticket: string | null; state: OutboxState; attempts: number; envelope_seq: number; next_at: number;
  last_error_code: string | null; created_at: string; sent_at: string | null;
}

export function toRow(r: RawRow): OutboxRow {
  return {
    id: r.id, itemId: r.item_id, itemTitle: r.item_title, handles: JSON.parse(r.handles) as string[], taggedBy: r.tagged_by,
    note: r.note, idemKey: r.idem_key, ticket: r.ticket ?? null, state: r.state, attempts: Number(r.attempts), envelopeSeq: Number(r.envelope_seq),
    nextAt: Number(r.next_at), lastErrorCode: r.last_error_code, createdAt: r.created_at, sentAt: r.sent_at,
  };
}

export function getRow(db: DatabaseSync, id: string): OutboxRow | undefined {
  const r = db.prepare("SELECT * FROM mention_outbox WHERE id = ?").get(id) as RawRow | undefined;
  return r ? toRow(r) : undefined;
}

export function listRows(db: DatabaseSync): OutboxRow[] {
  return (db.prepare("SELECT * FROM mention_outbox ORDER BY rowid").all() as unknown as RawRow[]).map(toRow);
}

/** Rows due now, oldest first. */
export function dueRows(db: DatabaseSync, now: number, limit: number): OutboxRow[] {
  return (db.prepare("SELECT * FROM mention_outbox WHERE state = 'queued' AND next_at <= ? ORDER BY next_at, rowid LIMIT ?").all(now, limit) as unknown as RawRow[]).map(toRow);
}

/**
 * Claims a due row for one send by moving its next_at past the lease, only if nobody moved it first. A process that
 * dies mid-send leaves the row to come due again after the lease, and it resends under the same envelope id.
 */
export function claim(db: DatabaseSync, row: OutboxRow, leaseUntil: number): boolean {
  const r = db.prepare("UPDATE mention_outbox SET next_at = ? WHERE id = ? AND state = 'queued' AND next_at = ?").run(leaseUntil, row.id, row.nextAt);
  return Number(r.changes) === 1;
}

export function markSent(db: DatabaseSync, id: string, attempts: number, now: number): void {
  db.prepare("UPDATE mention_outbox SET state = 'sent', attempts = ?, last_error_code = NULL, sent_at = ? WHERE id = ?").run(attempts, new Date(now).toISOString(), id);
}

export function markRetry(db: DatabaseSync, id: string, attempts: number, nextAt: number, errorCode: string, envelopeSeq: number): void {
  db.prepare("UPDATE mention_outbox SET attempts = ?, next_at = ?, last_error_code = ?, envelope_seq = ? WHERE id = ?").run(attempts, nextAt, errorCode, envelopeSeq, id);
}

/** Pins the ticket a row's first send went to, so its retries go to the same one under the same envelope. */
export function pinTicket(db: DatabaseSync, id: string, ticket: string): void {
  db.prepare("UPDATE mention_outbox SET ticket = ? WHERE id = ? AND ticket IS NULL").run(ticket, id);
}

/** Leaves a row queued without spending an attempt (nothing was tried: no tag ticket is set). */
export function markWait(db: DatabaseSync, id: string, nextAt: number, errorCode: string): void {
  db.prepare("UPDATE mention_outbox SET next_at = ?, last_error_code = ? WHERE id = ?").run(nextAt, errorCode, id);
}

export function markFailed(db: DatabaseSync, id: string, attempts: number, errorCode: string): void {
  db.prepare("UPDATE mention_outbox SET state = 'failed', attempts = ?, last_error_code = ? WHERE id = ?").run(attempts, errorCode, id);
}

function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
