// Citations (shelf_cite): which piece of work (a ticket, or a page by its URL) drew on which shelf items, so the owner
// can see what his shelf fed. Its own table in the shelf's database, made by migrateCitations (run beside the store's
// and the mentions' migrations). An item is cited only when the citing key can see it, through the store's own read
// path (Shelf.get), and only by a key the store lets write; nothing here reads items any other way.
import type { DatabaseSync } from "node:sqlite";
import { ShelfError, ulid, type Actor, type Shelf } from "../store/index.ts";

export function migrateCitations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS citations (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      work_ticket TEXT,
      work_url TEXT,
      work_key TEXT NOT NULL,
      note TEXT,
      by TEXT NOT NULL,
      key_name TEXT NOT NULL,
      at TEXT NOT NULL,
      UNIQUE (item_id, work_key, key_name)
    );
    CREATE INDEX IF NOT EXISTS citations_item ON citations (item_id);
  `);
}

export interface CiteInput {
  work: { ticket?: string; url?: string };
  itemIds: string[];
  note?: string;
}
export interface CiteResult {
  recorded: number;
  skipped: Array<{ id: string; reason: "not-found" | "already-cited" }>;
}

export function recordCitations(shelf: Shelf, actor: Actor, input: CiteInput, now: () => Date = () => new Date()): CiteResult {
  if (shelf.accessLevel(actor) !== "write") throw new ShelfError("forbidden", "this key can't write to the shelf");
  const { ticket, url } = input.work ?? {};
  if (!ticket && !url) throw new ShelfError("invalid", "work needs a ticket, a url or both");
  const workKey = `${ticket ?? ""}|${url ?? ""}`;
  const out: CiteResult = { recorded: 0, skipped: [] };
  const insert = shelf.db.prepare(`INSERT INTO citations (id, item_id, work_ticket, work_url, work_key, note, by, key_name, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  for (const id of input.itemIds) {
    if (!shelf.get({ actor, id })) {
      out.skipped.push({ id, reason: "not-found" });
      continue;
    }
    const at = now();
    const r = insert.run(ulid(at.getTime()), id, ticket ?? null, url ?? null, workKey, input.note ?? null, actor.handle, actor.keyName, at.toISOString());
    if (Number(r.changes) > 0) out.recorded++;
    else out.skipped.push({ id, reason: "already-cited" });
  }
  return out;
}
