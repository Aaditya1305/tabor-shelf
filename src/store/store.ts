// The shelf store (spec part 2). Dedupe, visibility and access are properties of this layer: every write checks the
// actor's scopes here, and every read path (get, recent, word, meaning and hybrid search) selects its rows through one
// filter, readFilter(), so no caller can leak a private or tossed item to a non-owner key or save one link twice.
import { DIGEST_FIELDS, validDigest, validTimes, digestWords, digestChunks, type Digest, type DigestInput, type DigestEdit, type DigestClaim, type DigestJob } from "./digest.ts";
import { THIRD_PARTY_RULE } from "../tools/third-party.ts";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createHash } from "node:crypto";
import { bundleMediaRefs, imageMime, localMediaId, MEDIA_BYTES, MEDIA_PER_HOUR, type MediaRef } from "./media.ts";
import type { ShelfFile, ShelfItem, Saver, Tag, ItemState, ItemKind, ItemType, Topic, Classifiers, Visibility, ShelfReviewResult, ShelfBoard, ShelfBoardProposal, BoardRef, ProposalState } from "../generated/types.ts";
import { vocabulary } from "../generated/contract.ts";
import { migrate } from "./migrations.ts";
import { pageDocError, pageImages, type WorkerPage, type PageRecord, type StoredPageDoc } from "./page-doc.ts";
import { normalizeUrl, urlKeyOf, baseHost, UrlError } from "./normalize.ts";
import { ulid } from "./ulid.ts";
import { hashKey, newKey, sameHash, isValidScope, importScope, KEY_PATTERN, KEY_NAME_PATTERN, SOURCE_PATTERN } from "./keys.ts";
import { cosine, fromBlob, toBlob, type Embedder } from "./embedder.ts";

const HANDLE_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
export const RRF_K = 60;
/** Enrichment failures an item may have before it stays failed; retryable reasons come due again after a backoff. */
const ENRICH_ATTEMPTS = 3;
export const ENRICH_BACKOFF_MS = [5 * 60_000, 30 * 60_000] as const;
const ENRICH_RETRYABLE: ReadonlySet<string> = new Set(["fetch-timeout", "model-error", "embed-error"]);
const ALL_STATES: readonly ItemState[] = ["suggested", "kept", "tossed"];
const DEFAULT_STATES: readonly ItemState[] = ["suggested", "kept"];
const SYSTEM = "(system)";
const CLI = "(cli)";

type ShelfErrorCode = "forbidden" | "not-found" | "invalid" | "invalid-url" | "denied-host" | "needs-resolve" | "no-embedder" | "conflict" | "too-big" | "rate-limited" | "files-off" | "unsupported-type" | "storage-full" | "file-storage";
export class ShelfError extends Error {
  readonly code: ShelfErrorCode;
  constructor(code: ShelfErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Who is calling. Only authenticate() makes one; the store refuses any other object. */
export interface Actor {
  readonly keyName: string;
  readonly handle: string;
  readonly scopes: readonly string[];
}

export interface ShelfConfig {
  /** A file path, or ":memory:". Default env TABOR_DB. */
  path?: string;
  /** The owner's handle. Default "owner". */
  ownerHandle?: string;
  /** "direct": a non-owner's new save lands kept. "suggest" (default): suggested. Default env TABOR_AGENT_SAVES. */
  agentSaves?: "suggest" | "direct";
  /** Hosts the save refuses (and their subdomains). Default env TABOR_DENY_HOSTS, comma-separated. */
  denyHosts?: readonly string[];
  embedder?: Embedder;
  now?: () => Date;
}

export interface SaveInput {
  url?: string;
  text?: string;
  note?: string;
  for?: string[];
  tags?: string[];
  /** A short slug for where the save came from (x-bookmarks). */
  source?: string;
  /** Record the save as the owner's (an import). Needs a shelf:import:<source> scope, source and importRun. */
  onBehalfOf?: string;
  /** An import run from startImport(), so rollbackImport() can undo this save. */
  importRun?: string;
  /** Who recorded it on someone's behalf, when not the caller (rare; normally set from the key). */
  via?: string;
}

type SaveOutcome = "created" | "added-saver" | "already-saved";
/** item is absent (hidden: true) when the link is already on the shelf but this key may not see it (private or tossed). */
export interface SaveResult {
  outcome: SaveOutcome;
  item?: ShelfItem;
  hidden?: true;
}
type SaveManyResult = ({ ok: true } & SaveResult) | { ok: false; error: { code: ShelfErrorCode; message: string } };

export interface Filters {
  kind?: ItemKind;
  type?: ItemType;
  topic?: Topic;
  /** The platform or host (classifiers.source or the link's host), or a saver's source slug. */
  source?: string;
  savedBy?: string;
  notSavedBy?: string;
  for?: string;
  taggedTo?: string;
  state?: readonly ItemState[];
  since?: string;
  until?: string;
  /** Only items filed in this board: its id, or a current board's name (ignoring case). A board the key may not see is not-found. */
  board?: string;
}

interface SearchInput extends Filters {
  q: string;
  mode?: "hybrid" | "word" | "meaning";
  limit?: number;
}
interface SearchHit {
  item: ShelfItem;
  score: number;
  /** The matching words in context, from the word index (word and hybrid modes). */
  snippet?: string;
}
interface SearchResult {
  mode: "hybrid" | "word" | "meaning";
  hits: SearchHit[];
  /** How many visible items matched, before the limit. */
  total: number;
  /** Set when hybrid ran without an embedder and fell back to words. */
  meaningUnavailable?: true;
}

interface EnrichmentPatch {
  state: "pending" | "done" | "failed";
  title?: string;
  description?: string;
  classifiers?: Classifiers;
  model?: string;
  error?: string;
}

interface KeyInfo {
  name: string;
  handle: string;
  scopes: string[];
  createdAt: string;
  revokedAt?: string;
}

/** One key's use, for the owner (shelf_keys). Never a key or its hash. */
interface KeyUsage {
  name: string;
  handle: string;
  scopes: string[];
  createdAt: string;
  revoked: boolean;
  lastUsedAt: string | null;
  callsLast7d: number;
  /** Distinct pieces of work (citations.work_key) this key cited in the last 7 days; 0 without a citations table. */
  citedWorkLast7d: number;
}

/** One proposed board: a name, an intention and the items to file in it on approval. */
interface ProposedBoardInput {
  name: string;
  intention: string;
  itemIds: string[];
}

/** What a file or unfile did: the board, the items that moved, and the ones skipped with why. */
interface BoardFiling {
  board: BoardRef;
  changed: string[];
  skipped: Array<{ id: string; reason: string }>;
}

/** A page (APP-72): an agent's written report. Title 1 to 200 characters on one line, body Markdown up to 100,000
 * characters, an optional ticket key, and up to 3 https image URLs the body may show. */
interface PageInput {
  title: string;
  body: string;
  ticket?: string;
  images?: string[];
}
const PAGE_TITLE_MAX = 200;
export const PAGE_BODY_MAX = 100_000;
const PAGE_IMAGES_MAX = 3;
const TICKET_PATTERN = /^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/;
/** An image a page may show: https only, no login, none of the characters that would end a CSP source or an attribute. */
const PAGE_IMAGE_PATTERN = /^https:\/\/[^\s;,'"]+$/;

const BOARDS_MAX = 20;
const PROPOSAL_REFS_MAX = 2000;
const PROPOSAL_STATES: readonly ProposalState[] = ["pending", "approved", "rejected", "superseded"];

type Row = Record<string, unknown>;
type Where = { sql: string; params: SQLInputValue[] };

const TOPICS = new Set<string>(vocabulary.topics.map((t) => t.slug));
const TYPES = new Set<string>(vocabulary.types.map((t) => t.slug));

export class Shelf {
  readonly db: DatabaseSync;
  readonly ownerHandle: string;
  private readonly agentSaves: "suggest" | "direct";
  private readonly denyHosts: string[];
  private readonly embedder: Embedder | undefined;
  private readonly now: () => Date;
  private readonly actors = new WeakSet<Actor>();
  /** Vectors by model, then item seq: loaded from the vectors table on first use, kept current by setVector. */
  private readonly vectors = new Map<string, Map<number, Float32Array>>();

  constructor(config: ShelfConfig = {}) {
    const env = process.env;
    this.db = new DatabaseSync(config.path ?? env.TABOR_DB ?? ":memory:");
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    migrate(this.db);
    this.ownerHandle = config.ownerHandle ?? "owner";
    this.agentSaves = config.agentSaves ?? (env.TABOR_AGENT_SAVES === "direct" ? "direct" : "suggest");
    this.denyHosts = (config.denyHosts ?? (env.TABOR_DENY_HOSTS ?? "").split(",")).map((h) => h.trim().toLowerCase()).filter(Boolean);
    this.embedder = config.embedder;
    this.now = config.now ?? (() => new Date());
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- keys

  /** Mints a key and returns it: the only time it exists outside the caller. Only its SHA-256 is stored. */
  mintKey(input: { name: string; handle: string; scopes: string[] }): string {
    if (!KEY_NAME_PATTERN.test(input.name)) throw new ShelfError("invalid", "key name: lowercase letters, digits and hyphens");
    if (!HANDLE_PATTERN.test(input.handle)) throw new ShelfError("invalid", "handle: 2 to 32 lowercase letters, digits or hyphens");
    const scopes = [...new Set(input.scopes)];
    if (scopes.length === 0 || !scopes.every(isValidScope)) throw new ShelfError("invalid", "scopes: shelf:read, shelf:write, shelf:owner, shelf:enrich, shelf:digest, shelf:curate, shelf:page or shelf:import:<source>");
    if (scopes.includes("shelf:owner") && input.handle !== this.ownerHandle) throw new ShelfError("invalid", "only the owner's handle may hold shelf:owner");
    if (this.db.prepare("SELECT 1 FROM keys WHERE name = ?").get(input.name)) throw new ShelfError("invalid", "a key with that name exists");
    const key = newKey();
    this.db.prepare("INSERT INTO keys (name, handle, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.name, input.handle, hashKey(key), scopes.join(" "), this.iso());
    this.audit("keys.mint", CLI, null);
    return key;
  }

  /** Every key's name, handle, scopes and dates. Never a key or its hash. */
  listKeys(): KeyInfo[] {
    const rows = this.db.prepare("SELECT name, handle, scopes, created_at, revoked_at FROM keys ORDER BY created_at, name").all() as Row[];
    return rows.map((r) => ({
      name: r.name as string,
      handle: r.handle as string,
      scopes: (r.scopes as string).split(" "),
      createdAt: r.created_at as string,
      ...(r.revoked_at ? { revokedAt: r.revoked_at as string } : {}),
    }));
  }

  /**
   * Every key with its use, for the owner: name, handle, scopes, createdAt, revoked, the newest audit row's time
   * (lastUsedAt, null when none), its audit rows in the last 7 days, and the distinct pieces of work it cited in the
   * last 7 days (citedWorkLast7d, from the citations table that src/server/citations.ts makes; 0 when this db has none).
   * Read-only SQL over keys, audit and citations; never a key or its hash. Owner only.
   */
  keyUsage(actor: Actor): KeyUsage[] {
    return this.call("keys.usage", actor, null, () => {
      this.requireOwner(actor);
      const since = new Date(this.now().getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const cites = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'citations'").get();
      const cited = cites ? "(SELECT COUNT(DISTINCT c.work_key) FROM citations c WHERE c.key_name = k.name AND c.at >= ?)" : "0";
      const rows = this.db.prepare(`
        SELECT k.name, k.handle, k.scopes, k.created_at, k.revoked_at,
               (SELECT MAX(a.at) FROM audit a WHERE a.key_name = k.name) AS last_used_at,
               (SELECT COUNT(*) FROM audit a WHERE a.key_name = k.name AND a.at >= ?) AS calls_7d,
               ${cited} AS cited_7d
        FROM keys k ORDER BY k.created_at, k.name`).all(...(cites ? [since, since] : [since])) as Row[];
      return rows.map((r) => ({
        name: r.name as string,
        handle: r.handle as string,
        scopes: (r.scopes as string).split(" "),
        createdAt: r.created_at as string,
        revoked: r.revoked_at !== null && r.revoked_at !== undefined,
        lastUsedAt: (r.last_used_at as string | null) ?? null,
        callsLast7d: Number(r.calls_7d),
        citedWorkLast7d: Number(r.cited_7d),
      }));
    });
  }

  revokeKey(name: string): boolean {
    const res = this.db.prepare("UPDATE keys SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(this.iso(), name);
    // A revoked key ends its page sessions at once (spec part 7).
    this.db.prepare("DELETE FROM page_sessions WHERE key_name = ?").run(name);
    this.audit("keys.revoke", CLI, null);
    return Number(res.changes) > 0;
  }

  /** The actor for a presented key, or null. Compares SHA-256 hashes in constant time against every live key. */
  authenticate(key: string): Actor | null {
    const presented = hashKey(typeof key === "string" ? key : "");
    const rows = this.db.prepare("SELECT name, handle, hash, scopes FROM keys WHERE revoked_at IS NULL").all() as Row[];
    let found: Row | undefined;
    for (const r of rows) if (sameHash(r.hash as string, presented) && !found) found = r;
    if (!found || !KEY_PATTERN.test(key)) return null;
    const actor: Actor = Object.freeze({ keyName: found.name as string, handle: found.handle as string, scopes: Object.freeze((found.scopes as string).split(" ")) });
    this.actors.add(actor);
    return actor;
  }

  /**
   * The owner actor for a stored key name, for his page's sessions (spec part 7), which keep the key's name and never
   * the key. Null unless that key is live, holds shelf:owner and is the owner's handle: a revoked key makes no actor.
   */
  ownerActorFor(keyName: string): Actor | null {
    const actor = this.actorFor(keyName);
    return actor && this.isOwner(actor) ? actor : null;
  }

  /** Reconstitute a live key identity from a server-side hashed capability row, never from a caller's key name. */
  actorFor(keyName: string): Actor | null {
    if (typeof keyName !== "string" || !KEY_NAME_PATTERN.test(keyName)) return null;
    const r = this.db.prepare("SELECT name, handle, scopes FROM keys WHERE name = ? AND revoked_at IS NULL").get(keyName) as Row | undefined;
    if (!r) return null;
    const actor: Actor = Object.freeze({ keyName: r.name as string, handle: r.handle as string, scopes: Object.freeze((r.scopes as string).split(" ")) });
    this.actors.add(actor);
    return actor;
  }

  fileWrite(actor: Actor, id: string): void {
    this.requireWrite(actor);
    if (!this.get({ actor, id }) || !this.db.prepare("SELECT 1 FROM items WHERE id=?").get(id)) throw new ShelfError("not-found", "item: not found");
  }

  fileRefs(id: string): ShelfFile[] {
    return (this.db.prepare("SELECT id,mime,bytes,added_by,added_at FROM item_files WHERE item_id=? ORDER BY added_at,id").all(id) as unknown as Omit<ShelfFile, "url">[])
      .map(r => ({ ...r, url: `/f/${r.id}` }));
  }

  // ---------------------------------------------------------------- access

  /** Sets (or with level null, removes) one principal's access to a scope. Owner only. */
  setAccess(actor: Actor, scope: string, principal: string, level: "read" | "write" | null): void {
    this.call("access.set", actor, null, () => {
      this.requireOwner(actor);
      if (!/^(shelf|board:[A-Za-z0-9-]+)$/.test(scope) || !/^(key|handle):[a-z][a-z0-9-]{1,63}$/.test(principal)) throw new ShelfError("invalid", "scope or principal");
      if (level === null) this.db.prepare("DELETE FROM access WHERE scope = ? AND principal = ?").run(scope, principal);
      else this.db.prepare("INSERT INTO access (scope, principal, level) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET level = excluded.level").run(scope, principal, level);
    });
  }

  /** What this actor may do under a scope: the owner writes; with no access rows every key reads (and writes with a
   * write scope); with rows, only the keys and handles listed. Always capped by the key's scopes. */
  accessLevel(actor: Actor, scope = "shelf"): "none" | "read" | "write" {
    this.check(actor);
    if (this.isOwner(actor)) return "write";
    const canWrite = actor.scopes.includes("shelf:write");
    const canRead = canWrite || actor.scopes.includes("shelf:read");
    const rows = this.db.prepare("SELECT principal, level FROM access WHERE scope = ?").all(scope) as Row[];
    let granted: "none" | "read" | "write" = "write";
    if (rows.length > 0) {
      const mine = rows.filter((r) => r.principal === `key:${actor.keyName}` || r.principal === `handle:${actor.handle}`);
      granted = mine.some((r) => r.level === "write") ? "write" : mine.length > 0 ? "read" : "none";
    }
    if (granted === "write" && canWrite) return "write";
    if (granted !== "none" && canRead) return "read";
    return "none";
  }

  // ---------------------------------------------------------------- writes

  save(input: SaveInput & { actor: Actor }): SaveResult {
    const { actor, ...rest } = input;
    return this.call("save", actor, null, (setItem) => this.tx(() => {
      const r = this.saveOne(actor, rest);
      setItem(r.itemId);
      return r.result;
    }));
  }

  /** Up to 100 saves in one transaction, each with its own outcome; one refused save doesn't stop the others. */
  saveMany(input: { actor: Actor; items: SaveInput[] }): SaveManyResult[] {
    const { actor, items } = input;
    try {
      this.check(actor);
      if (!Array.isArray(items) || items.length < 1 || items.length > 100) throw new ShelfError("invalid", "1 to 100 items");
    } catch (e) {
      this.audit("save-many", this.keyNameOf(actor), null, false);
      throw e;
    }
    return this.tx(() => items.map((item, i) => {
      const sp = `save_many_${i}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        const r = this.saveOne(actor, item);
        this.db.exec(`RELEASE ${sp}`);
        this.audit("save-many", actor.keyName, r.itemId);
        return { ok: true as const, ...r.result };
      } catch (e) {
        this.db.exec(`ROLLBACK TO ${sp}`);
        this.db.exec(`RELEASE ${sp}`);
        this.audit("save-many", actor.keyName, null, false);
        if (e instanceof ShelfError) return { ok: false as const, error: { code: e.code, message: e.message } };
        throw e;
      }
    }));
  }

  /** Starts an import run for a source; saves that name it can be rolled back together. */
  startImport(input: { actor: Actor; source: string }): string {
    return this.call("import.start", input.actor, null, () => {
      this.requireWrite(input.actor);
      if (!SOURCE_PATTERN.test(input.source)) throw new ShelfError("invalid", "source: a short lowercase slug");
      const id = ulid(this.now().getTime());
      this.db.prepare("INSERT INTO import_runs (id, source, key_name, started_at) VALUES (?, ?, ?, ?)").run(id, input.source, input.actor.keyName, this.iso());
      return id;
    });
  }

  /** Removes the savers (and tags) an import run added, and every item left with no saver. Another saver's entry on
   * the same item stays, and so does the item. The owner or the key that ran it may roll back. */
  rollbackImport(input: { actor: Actor; runId: string }): { removedItems: number; removedSavers: number } {
    return this.call("import.rollback", input.actor, null, () => this.tx(() => {
      const run = this.db.prepare("SELECT key_name, rolled_back_at FROM import_runs WHERE id = ?").get(input.runId) as Row | undefined;
      if (!run) throw new ShelfError("not-found", "no such import run");
      if (!this.isOwner(input.actor) && run.key_name !== input.actor.keyName) throw new ShelfError("forbidden", "only the owner or the key that ran the import");
      const touched = (this.db.prepare("SELECT DISTINCT item_seq FROM savers WHERE import_run = ? UNION SELECT DISTINCT item_seq FROM tags WHERE import_run = ?").all(input.runId, input.runId) as Row[]).map((r) => r.item_seq as number);
      const removedSavers = Number(this.db.prepare("DELETE FROM savers WHERE import_run = ?").run(input.runId).changes);
      this.db.prepare("DELETE FROM tags WHERE import_run = ?").run(input.runId);
      let removedItems = 0;
      for (const seq of touched) {
        const left = this.db.prepare("SELECT COUNT(*) AS n FROM savers WHERE item_seq = ?").get(seq) as Row;
        if (Number(left.n) === 0) {
          this.db.prepare("DELETE FROM items WHERE seq = ?").run(seq);
          this.db.prepare("DELETE FROM items_fts WHERE rowid = ?").run(seq);
          for (const m of this.vectors.values()) m.delete(seq);
          removedItems++;
        } else {
          this.db.prepare("UPDATE items SET updated_at = ? WHERE seq = ?").run(this.iso(), seq);
          this.reindex(seq);
        }
      }
      this.db.prepare("UPDATE import_runs SET rolled_back_at = ? WHERE id = ?").run(this.iso(), input.runId);
      return { removedItems, removedSavers };
    }));
  }

  /** Tags an item to handles. One tag per handle per item: a handle already tagged is left as it is. */
  tag(input: { actor: Actor; id: string; handles: string[]; note?: string }): { item: ShelfItem; added: string[] } {
    return this.call("tag", input.actor, input.id, () => this.tx(() => {
      this.requireWrite(input.actor);
      const handles = this.handles(input.handles, "handles", 1);
      const note = this.note(input.note);
      const seq = this.visibleSeq(input.actor, input.id);
      const added: string[] = [];
      for (const h of handles) {
        const res = this.db.prepare("INSERT INTO tags (item_seq, handle, by, at, note) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").run(seq, h, input.actor.handle, this.iso(), note ?? null);
        if (Number(res.changes) > 0) added.push(h);
      }
      if (added.length) {
        this.db.prepare("UPDATE items SET updated_at = ? WHERE seq = ?").run(this.iso(), seq);
        this.reindex(seq);
      }
      return { item: this.hydrateOne(seq, input.actor), added };
    }));
  }

  /** Owner only: keep or toss up to 100 items. Keep works on tossed items too, so a toss is recoverable. */
  review(input: { actor: Actor; ids: string[]; action: "keep" | "toss" }): ShelfReviewResult {
    const { actor, ids, action } = input;
    try {
      this.requireOwner(actor);
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100) throw new ShelfError("invalid", "1 to 100 ids");
      if (action !== "keep" && action !== "toss") throw new ShelfError("invalid", "action: keep or toss");
    } catch (e) {
      this.audit("review", this.keyNameOf(actor), null, false);
      throw e;
    }
    const target: ItemState = action === "keep" ? "kept" : "tossed";
    return this.tx(() => {
      const result: ShelfReviewResult = { updated: [], skipped: [] };
      const at = this.iso();
      for (const id of ids) {
        const row = this.db.prepare("SELECT seq, state FROM items WHERE id = ?").get(id) as Row | undefined;
        if (!row) {
          result.skipped.push({ id, reason: "not-found" });
          this.audit("review", actor.keyName, null, false);
          continue;
        }
        if (row.state === target) {
          result.skipped.push({ id, reason: `already-${target}` });
        } else {
          this.db.prepare("UPDATE items SET state = ?, review_by = ?, review_at = ?, updated_at = ? WHERE seq = ?").run(target, actor.handle, at, at, row.seq as number);
          result.updated.push({ id, state: target });
        }
        this.audit("review", actor.keyName, id);
      }
      return result;
    });
  }

  /** Owner only: mark an item private or shared again. */
  setVisibility(input: { actor: Actor; id: string; visibility: Visibility }): { item: ShelfItem; changed: boolean } {
    return this.call("set-visibility", input.actor, input.id, () => {
      this.requireOwner(input.actor);
      if (input.visibility !== "shared" && input.visibility !== "private") throw new ShelfError("invalid", "visibility: shared or private");
      const row = this.db.prepare("SELECT seq, visibility FROM items WHERE id = ?").get(input.id) as Row | undefined;
      if (!row) throw new ShelfError("not-found", "no such item");
      const changed = row.visibility !== input.visibility;
      if (changed) this.db.prepare("UPDATE items SET visibility = ?, updated_at = ? WHERE seq = ?").run(input.visibility, this.iso(), row.seq as number);
      return { item: this.hydrateOne(row.seq as number, input.actor), changed };
    });
  }

  // ---------------------------------------------------------------- reads (all through readFilter)

  /** One item, or null when there is none this key may see. */
  get(input: { actor: Actor; id: string }): ShelfItem | null {
    return this.call("get", input.actor, input.id, () => {
      // A page by its id, through the pages' own filter; a page-only key reads nothing else.
      if (this.db.prepare("SELECT 1 FROM pages WHERE id = ?").get(String(input.id))) {
        const w = this.pageFilter(input.actor, {});
        const row = this.db.prepare(`SELECT p.seq FROM pages p WHERE p.id = ? AND ${w.sql}`).get(String(input.id), ...w.params) as Row | undefined;
        return row ? this.hydratePages([row.seq as number])[0] ?? null : null;
      }
      if (!this.readsShelf(input.actor) && this.pageRead(input.actor) === "own") return null;
      const f = this.readFilter(input.actor, { state: ALL_STATES }, true);
      const row = this.db.prepare(`SELECT i.seq FROM items i WHERE i.id = ? AND ${f.sql}`).get(input.id, ...f.params) as Row | undefined;
      return row ? this.hydrateOne(row.seq as number, input.actor) : null;
    });
  }

  /** The newest items this key may see, newest first. */
  recent(input: Filters & { actor: Actor; limit?: number }): { items: ShelfItem[]; total: number } {
    const { actor, limit, ...filters } = input;
    return this.call("recent", actor, null, () => {
      if (filters.kind === "page") return this.recentPages(actor, filters, this.limit(limit, 20));
      const f = this.readFilter(actor, filters);
      const n = this.limit(limit, 20);
      const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM items i WHERE ${f.sql}`).get(...f.params) as Row).n);
      const seqs = (this.db.prepare(`SELECT i.seq FROM items i WHERE ${f.sql} ORDER BY i.created_at DESC, i.seq DESC LIMIT ?`).all(...f.params, n) as Row[]).map((r) => r.seq as number);
      return { items: this.hydrate(seqs, actor), total };
    });
  }

  /** Word (FTS5 bm25), meaning (cosine over stored vectors) or hybrid (reciprocal rank fusion, k = 60) search. */
  async search(input: SearchInput & { actor: Actor }): Promise<SearchResult> {
    const { actor, q, mode = "hybrid", limit, ...filters } = input;
    this.check(actor);
    let queryVec: Float32Array | undefined;
    if (mode !== "word" && this.embedder && typeof q === "string" && q.trim()) {
      queryVec = (await this.embedder.embed([q]))[0];
    }
    return this.call("search", actor, null, () => {
      if (typeof q !== "string" || !q.trim() || q.length > 500) throw new ShelfError("invalid", "q: 1 to 500 characters");
      if (!["hybrid", "word", "meaning"].includes(mode)) throw new ShelfError("invalid", "mode: hybrid, word or meaning");
      if (mode === "meaning" && !this.embedder) throw new ShelfError("no-embedder", "meaning search needs an embedder");
      const n = this.limit(limit, 10);
      if (filters.kind === "page") return this.searchPages(actor, q, mode, filters, n);
      const f = this.readFilter(actor, filters);
      const depth = 200;
      const word = mode === "meaning" ? [] : this.wordRanks(q, f, depth);
      const meaning = mode === "word" || !queryVec ? [] : this.meaningRanks(queryVec, f, depth);
      let ranked: Array<{ seq: number; score: number }>;
      if (mode === "word") ranked = word;
      else if (mode === "meaning") ranked = meaning;
      else {
        const fused = new Map<number, number>();
        for (const list of [word, meaning]) list.forEach((h, i) => fused.set(h.seq, (fused.get(h.seq) ?? 0) + 1 / (RRF_K + i + 1)));
        ranked = [...fused].map(([seq, score]) => ({ seq, score })).sort((a, b) => b.score - a.score || b.seq - a.seq);
      }
      const top = ranked.slice(0, n);
      const items = new Map(this.hydrate(top.map((h) => h.seq), actor).map((it) => [it.id, it]));
      const ids = this.idsBySeq(top.map((h) => h.seq));
      const snippets = new Map(word.map((w) => [w.seq, w.snippet]));
      const hits: SearchHit[] = top.map((h) => {
        const snippet = snippets.get(h.seq);
        return { item: items.get(ids.get(h.seq)!)!, score: h.score, ...(snippet ? { snippet } : {}) };
      });
      return { mode, hits, total: ranked.length, ...(mode === "hybrid" && !this.embedder ? { meaningUnavailable: true as const } : {}) };
    });
  }

  // ---------------------------------------------------------------- pages (APP-72)

  /**
   * Saves a page: an agent's written report, kept apart from the items (its own table and word index), so no item path
   * reaches it. The owner, a key holding shelf:page, or any key that may write saves one. It is private by default,
   * which for a page means not public: the owner, keys that read the shelf, and the key that saved it see it.
   */
  savePage(input: PageInput & { actor: Actor; id?: string; mediaBases?: readonly string[] }): ShelfItem {
    const { actor } = input;
    return this.call(input.id ? "page.republish" : "page.save", actor, input.id ?? null, (setItem) => this.tx(() => {
      this.check(actor);
      if (!this.savesPages(actor)) throw new ShelfError("forbidden", "this key can't save pages (shelf:page)");
      const len = (v: string) => [...v].length;
      const { title, body, ticket, images } = input;
      if (typeof title !== "string" || !title.trim() || len(title) > PAGE_TITLE_MAX || /[\u0000-\u001f\u007f]/.test(title)) {
        throw new ShelfError("invalid", `title: 1 to ${PAGE_TITLE_MAX} characters on one line`);
      }
      if (typeof body !== "string" || !body.trim() || len(body) > PAGE_BODY_MAX) throw new ShelfError("invalid", `body: 1 to ${PAGE_BODY_MAX.toLocaleString("en-US")} characters`);
      if (ticket !== undefined && (typeof ticket !== "string" || !TICKET_PATTERN.test(ticket))) throw new ShelfError("invalid", "ticket: a ticket key such as APP-289");
      const imgs = images ?? [];
      if (!Array.isArray(imgs) || imgs.length > PAGE_IMAGES_MAX) throw new ShelfError("invalid", `images: at most ${PAGE_IMAGES_MAX}`);
      for (const u of imgs) {
        let ok = typeof u === "string" && u.length <= 2048 && PAGE_IMAGE_PATTERN.test(u);
        if (ok) {
          try {
            const url = new URL(u);
            ok = url.protocol === "https:" && !url.username && !url.password;
          } catch {
            ok = false;
          }
        }
        if (!ok) throw new ShelfError("invalid", "images: https URLs only");
      }
      if (new Set(imgs).size !== imgs.length) throw new ShelfError("invalid", "images: a URL appears twice");
      this.checkPageMedia(actor, imgs.map((url, i) => ({ url, block: `images/${i}` })), input.mediaBases);
      const { id, seq } = this.writePage(actor, {
        title, body, ticket, images: imgs, type: "report", answer: body.slice(0, 400), provider: "other", doc: null,
      }, input.id);
      setItem(id);
      return this.hydratePages([seq])[0]!;
    }));
  }

  /** Accepts exactly the tagged worker contract. No body text is ever used as instructions. */
  saveTypedPage(input: { actor: Actor; page: unknown; id?: string; mediaBases?: readonly string[] }): PageRecord {
    return this.call(input.id ? "page.republish" : "page.save", input.actor, input.id ?? null, (setItem) => this.tx(() => {
      if (!this.savesPages(input.actor)) throw new ShelfError("forbidden", "this key can't save pages (shelf:page)");
      const error = pageDocError(input.page);
      if (error) throw new ShelfError("invalid", error);
      const page = input.page as WorkerPage;
      const refs: MediaRef[] = page.type === "research"
        ? (page.body.figures ?? []).map((f, i) => ({ url: f.image, block: `body/figures/${i}/image` }))
        : page.type === "concept" && typeof page.body.figure.image === "string"
          ? [{ url: page.body.figure.image, block: "body/figure/image" }] : page.type === "prototype" ? bundleMediaRefs(page.body.bundle) : [];
      this.checkPageMedia(input.actor, refs, input.mediaBases);
      const doc = structuredClone(page);
      let bundle: string | undefined;
      if (doc.type === "prototype") {
        bundle = doc.body.bundle;
        Reflect.deleteProperty(doc.body, "bundle");
      }
      const { id } = this.writePage(input.actor, {
        title: page.title, body: page.answer, ticket: page.ticket, images: pageImages(page).filter((u) => u !== "bundle-image"),
        type: page.type, answer: page.answer, provider: page.provider, doc: JSON.stringify(doc.body),
      }, input.id, bundle);
      setItem(id);
      return this.getPage({ actor: input.actor, id })!;
    }));
  }

  /** Every successful upload (including a duplicate) counts, with the window surviving a restart. */
  uploadMedia(input: { actor: Actor; bytes: Uint8Array; contentType?: string }): { id: string } {
    return this.tx(() => this.call("media.upload", input.actor, null, (setItem) => {
      if (!this.savesPages(input.actor)) throw new ShelfError("forbidden", "this key can't upload page figures (shelf:page)");
      if (input.bytes.byteLength > MEDIA_BYTES) throw new ShelfError("too-big", "image: at most 2 MB");
      const mime = imageMime(input.bytes);
      if (!mime) throw new ShelfError("invalid", "image: PNG, JPEG, WebP or GIF bytes only");
      if (input.contentType !== undefined && input.contentType.split(";")[0]!.trim().toLowerCase() !== mime) {
        throw new ShelfError("invalid", "image: Content-Type disagrees with the bytes");
      }
      const since = new Date(this.now().getTime() - 3_600_000).toISOString();
      const count = this.db.prepare("SELECT count(*) AS n FROM audit WHERE op='media.upload' AND ok=1 AND key_name=? AND at>?").get(input.actor.keyName, since) as { n: number };
      if (count.n >= MEDIA_PER_HOUR) throw new ShelfError("rate-limited", "image: at most 30 uploads an hour per key");
      const sha = createHash("sha256").update(input.bytes).digest("hex");
      const old = this.db.prepare("SELECT id FROM page_media WHERE key_name=? AND sha256=?").get(input.actor.keyName, sha) as { id: string } | undefined;
      const id = old?.id ?? ulid(this.now().getTime());
      if (!old) this.db.prepare("INSERT INTO page_media(id,key_name,mime,bytes,sha256,size,created_at) VALUES(?,?,?,?,?,?,?)")
        .run(id, input.actor.keyName, mime, input.bytes, sha, input.bytes.byteLength, this.iso());
      setItem(id);
      return { id };
    }));
  }

  /** The owner session route enforces session access; Bearer access always requires the uploading key. */
  getMedia(input: { actor: Actor; id: string; ownerSession?: boolean }): { mime: string; bytes: Uint8Array } | null {
    this.check(input.actor);
    const row = this.db.prepare("SELECT key_name,mime,bytes FROM page_media WHERE id=?").get(input.id) as { key_name: string; mime: string; bytes: Uint8Array } | undefined;
    return row && (row.key_name === input.actor.keyName || (input.ownerSession && this.isOwner(input.actor))) ? { mime: row.mime, bytes: row.bytes } : null;
  }

  private checkPageMedia(actor: Actor, refs: MediaRef[], bases: readonly string[] = process.env.TABOR_PUBLIC_URL ? [process.env.TABOR_PUBLIC_URL] : []): void {
    for (const ref of refs) {
      const id = localMediaId(ref.url, bases);
      if (id === null) continue;
      const row = this.db.prepare("SELECT key_name FROM page_media WHERE id=?").get(id) as { key_name: string } | undefined;
      if (!row || row.key_name !== actor.keyName) throw new ShelfError("invalid", `${ref.block}: shelf media must belong to the saving key`);
    }
  }

  /** Caller owns the transaction; replacement never changes the original key, URL or publication time. */
  private writePage(actor: Actor, p: {
    title: string; body: string; ticket: string | undefined; images: string[];
    type: PageRecord["type"]; answer: string; provider: string; doc: string | null;
  }, existingId?: string, bundle?: string): { id: string; seq: number } {
    const at = this.iso();
    const id = existingId ?? ulid(this.now().getTime());
    let seq: number;
    if (existingId !== undefined) {
      const old = this.db.prepare("SELECT seq, key_name FROM pages WHERE id = ?").get(id) as Row | undefined;
      if (!old) throw new ShelfError("not-found", "page: not found");
      if (old.key_name !== actor.keyName) throw new ShelfError("forbidden", "page: only the saving key may republish");
      seq = Number(old.seq);
      this.db.prepare(`UPDATE pages SET title=?, body=?, ticket=?, images=?, type=?, answer=?, provider=?, doc=?,
        version=version+1, updated_at=? WHERE id=?`).run(p.title, p.body, p.ticket ?? null, JSON.stringify(p.images), p.type, p.answer, p.provider, p.doc, at, id);
      this.db.prepare("DELETE FROM pages_fts WHERE rowid=?").run(seq);
      this.db.prepare("DELETE FROM page_bundles WHERE page_id=?").run(id);
    } else {
      seq = Number(this.db.prepare(`INSERT INTO pages
        (id,title,body,ticket,images,by,key_name,visibility,created_at,type,answer,provider,doc,version,updated_at)
        VALUES (?,?,?,?,?,?,?,'private',?,?,?,?,?,1,?)`).run(id, p.title, p.body, p.ticket ?? null, JSON.stringify(p.images), actor.handle, actor.keyName,
          at, p.type, p.answer, p.provider, p.doc, at).lastInsertRowid);
    }
    if (bundle !== undefined) this.db.prepare("INSERT INTO page_bundles (page_id, html) VALUES (?,?)").run(id, bundle);
    // Index typed content for explicit page search, never the executable bundle.
    this.db.prepare("INSERT INTO pages_fts (rowid,title,body,ticket) VALUES (?,?,?,?)").run(seq, p.title, p.doc ? `${p.answer}\n${p.doc}` : p.body, p.ticket ?? "");
    return { id, seq };
  }

  /** The store's common page filter protects metadata and bundle reads too. */
  getPage(input: { actor: Actor; id: string; summaries?: boolean }): PageRecord | null {
    const w = this.pageFilter(input.actor, {}, input.summaries);
    const row = this.db.prepare(`SELECT p.id,p.type,p.title,p.answer,p.provider,p.ticket,p.doc,p.version,p.created_at,p.updated_at,p.visibility
      FROM pages p WHERE p.id=? AND ${w.sql}`).get(input.id, ...w.params) as Row | undefined;
    return row ? this.pageRecord(row) : null;
  }

  listPages(input: { actor: Actor; ticket: string; summaries?: boolean }): PageRecord[] {
    const w = this.pageFilter(input.actor, {}, input.summaries);
    if (!TICKET_PATTERN.test(input.ticket)) throw new ShelfError("invalid", "ticket: a ticket key is required");
    // Never select the report Markdown or prototype HTML for a summary list.
    // The typed doc (never a report's Markdown or a prototype's HTML) is read for derived summary fields such as providers.
    return (this.db.prepare(`SELECT p.id,p.type,p.title,p.answer,p.provider,p.ticket,p.doc,p.version,p.created_at,p.updated_at,p.visibility
      FROM pages p WHERE p.ticket=? AND ${w.sql} ORDER BY p.created_at DESC,p.seq DESC`).all(input.ticket, ...w.params) as Row[]).map((r) => this.pageRecord(r));
  }

  pageBundle(input: { actor: Actor; id: string }): string | null {
    const page = this.getPage(input);
    if (!page || page.type !== "prototype") return null;
    return (this.db.prepare("SELECT html FROM page_bundles WHERE page_id=?").get(input.id) as { html: string } | undefined)?.html ?? null;
  }

  private pageRecord(r: Row): PageRecord {
    return {
      id: r.id as string, type: r.type as PageRecord["type"], title: r.title as string,
      answer: (r.answer as string) || "Report", provider: r.provider as PageRecord["provider"],
      ...(r.ticket ? { ticket: r.ticket as string } : {}),
      doc: r.doc ? { type: r.type, title: r.title, answer: r.answer, provider: r.provider,
        ...(r.ticket ? { ticket: r.ticket } : {}), body: JSON.parse(r.doc as string) } as StoredPageDoc : null, version: Number(r.version),
      publishedAt: r.created_at as string, updatedAt: (r.updated_at ?? r.created_at) as string,
      visibility: r.visibility as Visibility,
    };
  }

  /** Whether a key may save pages: the owner, a key holding shelf:page, or a key that may write to the shelf. */
  savesPages(actor: Actor): boolean {
    this.check(actor);
    return this.isOwner(actor) || actor.scopes.includes("shelf:page") || this.accessLevel(actor) === "write";
  }

  /** Which pages a key reads: all (the owner, and any key that reads the shelf), only its own (a shelf:page key), or none. */
  pageRead(actor: Actor): "all" | "own" | "none" {
    this.check(actor);
    if (this.readsShelf(actor)) return "all";
    return actor.scopes.includes("shelf:page") ? "own" : "none";
  }

  /** A key holding shelf:pages:read: page summaries only (GET /v1/pages/<id> and ?ticket=), for the Hive's server. */
  private readsPageSummaries(actor: Actor): boolean {
    return actor.scopes.includes("shelf:pages:read");
  }

  /** The owner, or a key with shelf:read or shelf:write that the access table lets read. */
  private readsShelf(actor: Actor): boolean {
    if (this.isOwner(actor)) return true;
    return (actor.scopes.includes("shelf:read") || actor.scopes.includes("shelf:write")) && this.accessLevel(actor) !== "none";
  }

  /**
   * The pages' read filter: a WHERE fragment over pages aliased `p`. A shelf:page key sees only the pages its own key
   * saved. A page has no type, topic, source, audience, tags or boards, so those filters match none; its state is kept.
   */
  private pageFilter(actor: Actor, filters: Filters, summaries = false): Where {
    // shelf:pages:read (the Hive's server key, APP-291) reads every page's summary through the two summary routes only:
    // never a body, a bundle, an item, or a page through shelf_get.
    const read = summaries && this.pageRead(actor) === "none" && this.readsPageSummaries(actor) ? "all" : this.pageRead(actor);
    if (read === "none") throw new ShelfError("forbidden", "this key can't read pages");
    const parts: string[] = [];
    const params: SQLInputValue[] = [];
    const add = (sql: string, ...p: SQLInputValue[]) => {
      parts.push(sql);
      params.push(...p);
    };
    add("1");
    if (read === "own") add("p.key_name = ?", actor.keyName);
    if (filters.state !== undefined) {
      if (!Array.isArray(filters.state) || filters.state.length < 1 || !filters.state.every((s) => ALL_STATES.includes(s))) throw new ShelfError("invalid", "state: suggested, kept or tossed");
      if (!filters.state.includes("kept")) add("0");
    }
    for (const [name, v] of [["savedBy", filters.savedBy], ["notSavedBy", filters.notSavedBy], ["for", filters.for], ["taggedTo", filters.taggedTo]] as const) {
      if (v !== undefined && !HANDLE_PATTERN.test(v)) throw new ShelfError("invalid", name);
    }
    if (filters.savedBy !== undefined) add("p.by = ?", filters.savedBy);
    if (filters.notSavedBy !== undefined) add("p.by <> ?", filters.notSavedBy);
    if (filters.type !== undefined || filters.topic !== undefined || filters.source !== undefined || filters.for !== undefined || filters.taggedTo !== undefined || filters.board !== undefined) add("0");
    if (filters.since !== undefined) add("p.created_at >= ?", this.bound(filters.since, false));
    if (filters.until !== undefined) add(/^\d{4}-\d{2}-\d{2}$/.test(filters.until) ? "p.created_at < ?" : "p.created_at <= ?", this.bound(filters.until, true));
    return { sql: parts.join(" AND "), params };
  }

  private recentPages(actor: Actor, filters: Filters, n: number): { items: ShelfItem[]; total: number } {
    const w = this.pageFilter(actor, filters);
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM pages p WHERE ${w.sql}`).get(...w.params) as Row).n);
    const seqs = (this.db.prepare(`SELECT p.seq FROM pages p WHERE ${w.sql} ORDER BY p.created_at DESC, p.seq DESC LIMIT ?`).all(...w.params, n) as Row[]).map((r) => r.seq as number);
    return { items: this.hydratePages(seqs), total };
  }

  /** Pages by their words (title, body, ticket). They have no vectors: meaning finds none, and hybrid ranks by words. */
  private searchPages(actor: Actor, q: string, mode: SearchResult["mode"], filters: Filters, n: number): SearchResult {
    const w = this.pageFilter(actor, filters);
    const tokens = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
    if (mode === "meaning" || tokens.length === 0) return { mode, hits: [], total: 0 };
    const rows = this.db.prepare(`SELECT f.rowid AS seq, bm25(pages_fts) AS rank, snippet(pages_fts, -1, '[', ']', '…', 12) AS snip
      FROM pages_fts f JOIN pages p ON p.seq = f.rowid WHERE pages_fts MATCH ? AND ${w.sql} ORDER BY rank LIMIT 200`)
      .all(tokens.map((t) => `"${t}"`).join(" OR "), ...w.params) as Row[];
    const top = rows.slice(0, n);
    const items = new Map(this.hydratePages(top.map((r) => r.seq as number)).map((it, i) => [top[i]!.seq as number, it]));
    const hits: SearchHit[] = top.map((r, i) => ({
      item: items.get(r.seq as number)!,
      score: mode === "hybrid" ? 1 / (RRF_K + i + 1) : -(r.rank as number),
      ...(r.snip ? { snippet: r.snip as string } : {}),
    }));
    return { mode, hits, total: rows.length };
  }

  /** Contract items for page seqs, in the order given. */
  private hydratePages(seqs: number[]): ShelfItem[] {
    if (seqs.length === 0) return [];
    const rows = new Map((this.db.prepare(`SELECT * FROM pages WHERE seq IN (${seqs.map(() => "?").join(",")})`).all(...seqs) as Row[]).map((r) => [r.seq as number, r]));
    return seqs.flatMap((seq) => {
      const r = rows.get(seq);
      if (!r) return [];
      const images = JSON.parse(r.images as string) as string[];
      const item: ShelfItem = {
        id: r.id as string,
        kind: "page",
        state: "kept",
        title: r.title as string,
        body: r.body as string,
        ...(r.ticket ? { ticket: r.ticket as string } : {}),
        ...(images.length ? { images } : {}),
        savers: [{ by: r.by as string, at: r.created_at as string, for: [] }],
        visibility: r.visibility as Visibility,
        enrichment: { state: "none" },
        tags: [],
        createdAt: r.created_at as string,
        updatedAt: (r.updated_at ?? r.created_at) as string,
      };
      return [item];
    });
  }

  // ---------------------------------------------------------------- boards and the janitor (spec part 10)

  /**
   * The janitor proposes a fresh board set (shelf:curate, or the owner). Immutable once made: a change is a new proposal,
   * which supersedes any older pending one. Every item id must be one this key can see; nothing is filed until the owner
   * approves.
   */
  proposeBoardSet(input: { actor: Actor; boards: ProposedBoardInput[]; note?: string }): { proposal: ShelfBoardProposal; superseded: string[] } {
    const { actor } = input;
    return this.call("board.propose", actor, null, () => this.tx(() => {
      this.requireCurate(actor);
      const boards = input.boards;
      if (!Array.isArray(boards) || boards.length < 1 || boards.length > BOARDS_MAX) throw new ShelfError("invalid", `boards: 1 to ${BOARDS_MAX}`);
      const names = new Set<string>();
      let refs = 0;
      for (const [i, b] of boards.entries()) {
        if (!b || typeof b !== "object") throw new ShelfError("invalid", `boards[${i}]`);
        this.boardName(b.name, `boards[${i}].name`);
        if (names.has(b.name.toLowerCase())) throw new ShelfError("invalid", `boards[${i}].name: two boards share a name`);
        names.add(b.name.toLowerCase());
        this.intention(b.intention, `boards[${i}].intention`);
        if (!Array.isArray(b.itemIds) || !b.itemIds.every((id) => typeof id === "string" && ULID_PATTERN.test(id))) throw new ShelfError("invalid", `boards[${i}].itemIds: item ids`);
        if (new Set(b.itemIds).size !== b.itemIds.length) throw new ShelfError("invalid", `boards[${i}].itemIds: an id appears twice`);
        refs += b.itemIds.length;
      }
      if (refs > PROPOSAL_REFS_MAX) throw new ShelfError("invalid", `at most ${PROPOSAL_REFS_MAX} item ids in all`);
      if (input.note !== undefined && (typeof input.note !== "string" || input.note.length < 1 || input.note.length > 1000)) throw new ShelfError("invalid", "note: 1 to 1000 characters");
      const all = [...new Set(boards.flatMap((b) => b.itemIds))];
      const visible = this.visibleIds(actor, all, ALL_STATES);
      const hidden = all.find((id) => !visible.has(id));
      if (hidden) throw new ShelfError("not-found", `item ${hidden} isn't one this key can see`);

      const at = this.iso();
      const version = Number((this.db.prepare("SELECT COALESCE(MAX(version), 0) + 1 AS v FROM proposals").get() as Row).v);
      const id = ulid(this.now().getTime());
      const seq = Number(this.db.prepare("INSERT INTO proposals (id, version, created_at, created_by, key_name, note) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, version, at, actor.handle, actor.keyName, input.note ?? null).lastInsertRowid);
      const ins = this.db.prepare("INSERT INTO proposal_boards (proposal_seq, position, name, intention, item_ids) VALUES (?, ?, ?, ?, ?)");
      boards.forEach((b, i) => ins.run(seq, i, b.name, b.intention, JSON.stringify(b.itemIds)));
      this.boardEvent("propose", actor, { proposalId: id });
      const superseded = this.supersedePending(actor, seq, at);
      return { proposal: this.proposalOut(actor, seq), superseded };
    }));
  }

  /** One proposal, for the owner or a curate key; null when there is none. */
  getProposal(input: { actor: Actor; id: string }): ShelfBoardProposal | null {
    return this.call("proposal.get", input.actor, null, () => {
      this.requireCurate(input.actor);
      const row = this.db.prepare("SELECT seq FROM proposals WHERE id = ?").get(String(input.id)) as Row | undefined;
      return row ? this.proposalOut(input.actor, row.seq as number) : null;
    });
  }

  /** Proposals newest first, for the owner or a curate key. */
  listProposals(input: { actor: Actor; state?: readonly ProposalState[]; limit?: number }): ShelfBoardProposal[] {
    return this.call("proposal.list", input.actor, null, () => {
      this.requireCurate(input.actor);
      const states = input.state ?? PROPOSAL_STATES;
      if (!Array.isArray(states) || states.length < 1 || !states.every((s) => PROPOSAL_STATES.includes(s))) throw new ShelfError("invalid", "state: pending, approved, rejected or superseded");
      const n = this.limit(input.limit, 10);
      const rows = this.db.prepare(`SELECT seq FROM proposals WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY version DESC LIMIT ?`).all(...states, n) as Row[];
      return rows.map((r) => this.proposalOut(input.actor, r.seq as number));
    });
  }

  /**
   * Owner only: approves a pending proposal. Its boards become the current set, with their items filed (by the proposer);
   * the set they replace is archived with its filings, never deleted; any other pending proposal is superseded. A board
   * whose name (ignoring case) matches one being archived keeps that board's access, so a restriction is never lost.
   */
  approveProposal(input: { actor: Actor; id: string }): { proposal: ShelfBoardProposal; boards: ShelfBoard[]; archived: number; missingItems: number } {
    const { actor } = input;
    return this.call("proposal.approve", actor, null, () => this.tx(() => {
      this.requireOwner(actor);
      const p = this.pendingProposal(input.id);
      const at = this.iso();
      const generation = Number((this.db.prepare("SELECT COALESCE(MAX(generation), 0) + 1 AS g FROM boards").get() as Row).g);
      // The set being replaced: its access by name, then archived.
      const old = this.db.prepare("SELECT id, name, access_mode FROM boards WHERE archived_at IS NULL").all() as Row[];
      const accessByName = new Map(old.map((b) => [(b.name as string).toLowerCase(), {
        mode: b.access_mode as "open" | "restricted",
        handles: (this.db.prepare("SELECT handle FROM board_access WHERE board_id = ? ORDER BY handle").all(b.id as string) as Row[]).map((r) => r.handle as string),
      }]));
      this.db.prepare("UPDATE boards SET archived_at = ? WHERE archived_at IS NULL").run(at);
      for (const b of old) this.boardEvent("archive", actor, { proposalId: p.id as string, boardId: b.id as string });

      const rows = this.db.prepare("SELECT position, name, intention, item_ids FROM proposal_boards WHERE proposal_seq = ? ORDER BY position").all(p.seq as number) as Row[];
      const insBoard = this.db.prepare(`INSERT INTO boards (id, generation, proposal_id, position, name, intention, created_at, created_by, approved_by, access_mode)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insItem = this.db.prepare("INSERT INTO board_items (board_id, item_seq, filed_by, filed_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
      const seqOf = this.db.prepare("SELECT seq FROM items WHERE id = ?");
      let missingItems = 0;
      const made: string[] = [];
      for (const r of rows) {
        const boardId = ulid(this.now().getTime());
        const access = accessByName.get((r.name as string).toLowerCase()) ?? { mode: "open" as const, handles: [] };
        insBoard.run(boardId, generation, p.id as string, r.position as number, r.name as string, r.intention as string, at, p.created_by as string, actor.handle, access.mode);
        for (const h of access.handles) this.db.prepare("INSERT INTO board_access (board_id, handle) VALUES (?, ?)").run(boardId, h);
        for (const itemId of JSON.parse(r.item_ids as string) as string[]) {
          const item = seqOf.get(itemId) as Row | undefined;
          if (!item) {
            missingItems++;
            continue;
          }
          insItem.run(boardId, item.seq as number, p.created_by as string, at);
        }
        made.push(boardId);
        this.boardEvent("create", actor, { proposalId: p.id as string, boardId });
      }
      this.db.prepare("UPDATE proposals SET state = 'approved', decided_by = ?, decided_at = ?, generation = ? WHERE seq = ?").run(actor.handle, at, generation, p.seq as number);
      this.boardEvent("approve", actor, { proposalId: p.id as string });
      this.supersedePending(actor, p.seq as number, at);
      const boards = made.map((id) => this.boardOut(actor, this.db.prepare("SELECT * FROM boards WHERE id = ?").get(id) as Row));
      return { proposal: this.proposalOut(actor, p.seq as number), boards, archived: old.length, missingItems };
    }));
  }

  /** Owner only: rejects a pending proposal. Nothing else changes. */
  rejectProposal(input: { actor: Actor; id: string }): { proposal: ShelfBoardProposal } {
    const { actor } = input;
    return this.call("proposal.reject", actor, null, () => this.tx(() => {
      this.requireOwner(actor);
      const p = this.pendingProposal(input.id);
      this.db.prepare("UPDATE proposals SET state = 'rejected', decided_by = ?, decided_at = ? WHERE seq = ?").run(actor.handle, this.iso(), p.seq as number);
      this.boardEvent("reject", actor, { proposalId: p.id as string });
      return { proposal: this.proposalOut(actor, p.seq as number) };
    }));
  }

  /** Files items into one current board (shelf:curate, or the owner). Idempotent; only items this key can see. */
  fileItems(input: { actor: Actor; board: string; itemIds: string[] }): BoardFiling {
    return this.filing("file", input);
  }

  /** Takes items out of one current board (shelf:curate, or the owner). Idempotent; the items themselves are untouched. */
  unfileItems(input: { actor: Actor; board: string; itemIds: string[] }): BoardFiling {
    return this.filing("unfile", input);
  }

  /** The boards this key may see: the current set in its order, then (owner, includeArchived) earlier sets, newest first. */
  listBoards(input: { actor: Actor; includeArchived?: boolean }): ShelfBoard[] {
    const { actor } = input;
    return this.call("boards.list", actor, null, () => {
      this.readFilter(actor, {});
      const archived = input.includeArchived === true && this.isOwner(actor);
      const rows = this.db.prepare(`SELECT * FROM boards ${archived ? "" : "WHERE archived_at IS NULL"} ORDER BY archived_at IS NOT NULL, generation DESC, position`).all() as Row[];
      return rows.filter((r) => this.boardVisible(actor, r)).map((r) => this.boardOut(actor, r));
    });
  }

  /** One board and its items, newest first, through the read filter. */
  boardItems(input: { actor: Actor; board: string; state?: readonly ItemState[]; limit?: number }): { board: ShelfBoard; items: ShelfItem[]; total: number } {
    const { actor } = input;
    return this.call("board.items", actor, null, () => {
      const row = this.boardRow(actor, input.board);
      const f = this.readFilter(actor, { ...(input.state ? { state: input.state } : {}), board: row.id as string });
      const n = this.limit(input.limit, 20);
      const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM items i WHERE ${f.sql}`).get(...f.params) as Row).n);
      const seqs = (this.db.prepare(`SELECT i.seq FROM items i WHERE ${f.sql} ORDER BY i.created_at DESC, i.seq DESC LIMIT ?`).all(...f.params, n) as Row[]).map((r) => r.seq as number);
      return { board: this.boardOut(actor, row), items: this.hydrate(seqs, actor), total };
    });
  }

  /** Owner only: opens a current board to every reading key, or restricts it to named handles (empty: the owner alone). */
  setBoardAccess(input: { actor: Actor; board: string; mode: "open" | "restricted"; handles?: string[] }): { board: ShelfBoard; changed: boolean } {
    const { actor } = input;
    return this.call("board.access", actor, null, () => this.tx(() => {
      this.requireOwner(actor);
      if (input.mode !== "open" && input.mode !== "restricted") throw new ShelfError("invalid", "mode: open or restricted");
      const handles = [...this.handles(input.handles ?? [], "handles", 0)].sort();
      if (input.mode === "open" && handles.length) throw new ShelfError("invalid", "an open board lists no handles");
      const row = this.boardRow(actor, input.board);
      if (row.archived_at) throw new ShelfError("invalid", "an archived board's access can't change");
      const before = (this.db.prepare("SELECT handle FROM board_access WHERE board_id = ? ORDER BY handle").all(row.id as string) as Row[]).map((r) => r.handle as string);
      const changed = row.access_mode !== input.mode || before.join(" ") !== handles.join(" ");
      if (changed) {
        this.db.prepare("UPDATE boards SET access_mode = ? WHERE id = ?").run(input.mode, row.id as string);
        this.db.prepare("DELETE FROM board_access WHERE board_id = ?").run(row.id as string);
        for (const h of handles) this.db.prepare("INSERT INTO board_access (board_id, handle) VALUES (?, ?)").run(row.id as string, h);
        this.boardEvent("access", actor, { boardId: row.id as string });
      }
      return { board: this.boardOut(actor, this.db.prepare("SELECT * FROM boards WHERE id = ?").get(row.id as string) as Row), changed };
    }));
  }

  /** For his page: each proposed board's first few items he may see (suggested or kept), in the proposal's order. */
  proposalExamples(input: { actor: Actor; id: string; perBoard?: number }): ShelfItem[][] {
    const { actor } = input;
    return this.call("proposal.examples", actor, null, () => {
      this.requireCurate(actor);
      const p = this.db.prepare("SELECT seq FROM proposals WHERE id = ?").get(String(input.id)) as Row | undefined;
      if (!p) throw new ShelfError("not-found", "no such proposal");
      const per = this.limit(input.perBoard, 3, 10);
      const rows = this.db.prepare("SELECT item_ids FROM proposal_boards WHERE proposal_seq = ? ORDER BY position").all(p.seq as number) as Row[];
      return rows.map((r) => {
        const ids = JSON.parse(r.item_ids as string) as string[];
        const visible = this.visibleIds(actor, ids, DEFAULT_STATES);
        const pick = ids.filter((id) => visible.has(id)).slice(0, per);
        if (!pick.length) return [];
        const bySeq = this.db.prepare(`SELECT seq, id FROM items WHERE id IN (${pick.map(() => "?").join(",")})`).all(...pick) as Row[];
        const seqOf = new Map(bySeq.map((x) => [x.id as string, x.seq as number]));
        return this.hydrate(pick.map((id) => seqOf.get(id)!).filter((x) => x !== undefined), actor);
      });
    });
  }

  // ---------------------------------------------------------------- digest stage (APP-68)

  /** Same worker pattern as enrichment: pending takes a visibility lease, then put or fail acknowledges it. */
  claimDigests(actor: Actor, limit = 1, leaseMinutes = 15): DigestClaim[] {
    return this.call("digest.claim", actor, null, () => this.tx(() => {
      this.requireDigest(actor);
      this.limit(limit, 1, 10);
      this.limit(leaseMinutes, 15, 60);
      this.syncDigestQueue();
      const rows = this.db.prepare(`SELECT i.seq, i.id, i.url, j.attempts FROM digest_jobs j JOIN items i ON i.seq = j.item_seq
        WHERE j.state = 'pending' AND i.visibility = 'shared' AND i.state <> 'tossed' ORDER BY i.seq LIMIT ?`).all(limit) as Row[];
      return rows.map((r) => {
        const lease = ulid(this.now().getTime());
        const expires = new Date(this.now().getTime() + leaseMinutes * 60_000).toISOString();
        const attempt = Number(r.attempts) + 1;
        this.db.prepare(`UPDATE digest_jobs SET state = 'leased', attempts = ?, lease = ?, lease_key = ?, lease_expires_at = ? WHERE item_seq = ?`)
          .run(attempt, lease, actor.keyName, expires, r.seq as number);
        return { id: r.id as string, url: r.url as string, lease, leaseExpiresAt: expires, attempt };
      });
    }));
  }

  async putDigest(actor: Actor, id: string, input: unknown): Promise<Digest> {
    this.requireDigest(actor);
    if (!validDigest("digest-put", input)) throw new ShelfError("invalid", "digest put does not match the contract");
    const { lease, digest } = input as { lease: string; digest: DigestInput };
    const seq = this.digestLease(actor, id, lease);
    const before = this.digestAt(seq);
    if (before && digest.digestVersion < before.data.digestVersion) throw new ShelfError("conflict", "digestVersion is older than the stored digest");
    const data = structuredClone(digest);
    for (const field of before?.lockedFields ?? []) Object.assign(data, { [field]: before!.data[field] });
    if (!validTimes(data)) throw new ShelfError("invalid", "digest times must be ordered seconds within the video");
    const vec = await this.digestEmbedding(data);
    return this.call("digest.put", actor, id, () => this.tx(() => {
      this.digestLease(actor, id, lease); // recheck after embedding: expiry, revoke, fail or another worker wins
      if (JSON.stringify(this.digestAt(seq)) !== JSON.stringify(before)) throw new ShelfError("conflict", "digest changed while embedding; retry");
      const record: Digest = { itemId: id, data, lockedFields: before?.lockedFields ?? [], updatedAt: this.iso(), failureReason: null, thirdParty: { fields: DIGEST_FIELDS.map((f) => `data.${f}`) as [string, ...string[]], rule: THIRD_PARTY_RULE } };
      this.writeDigest(seq, record, vec);
      this.db.prepare(`UPDATE digest_jobs SET state = 'done', lease = NULL, lease_key = NULL, lease_expires_at = NULL, failure_reason = NULL WHERE item_seq = ?`).run(seq);
      return record;
    }));
  }

  failDigest(actor: Actor, id: string, input: unknown): DigestJob {
    return this.call("digest.fail", actor, id, () => this.tx(() => {
      this.requireDigest(actor);
      if (!validDigest("digest-fail", input)) throw new ShelfError("invalid", "failure needs a lease and a safe failureReason code");
      const b = input as { lease: string; failureReason: string };
      const seq = this.digestLease(actor, id, b.lease);
      this.db.prepare(`UPDATE digest_jobs SET state = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
        failure_reason = ?, lease = NULL, lease_key = NULL, lease_expires_at = NULL WHERE item_seq = ?`).run(b.failureReason, seq);
      this.db.prepare("UPDATE digests SET record = json_set(record, '$.failureReason', ?) WHERE item_seq = ?").run(b.failureReason, seq);
      return this.digestJobAt(seq, id)!;
    }));
  }

  /** Owner corrections lock each supplied field; neither put nor edit writes to savers or tags. */
  async editDigest(actor: Actor, id: string, patch: unknown): Promise<Digest> {
    this.requireOwner(actor);
    if (!validDigest("digest-edit", patch)) throw new ShelfError("invalid", "digest edit does not match the contract");
    const seq = this.visibleSeq(actor, id);
    const before = this.digestAt(seq);
    if (!before) throw new ShelfError("not-found", "no digest for this item");
    const changes = patch as DigestEdit;
    const record: Digest = { ...before, data: { ...before.data, ...changes },
      lockedFields: [...new Set([...before.lockedFields, ...Object.keys(changes) as Digest["lockedFields"]])], updatedAt: this.iso() };
    if (!validTimes(record.data)) throw new ShelfError("invalid", "digest times must be ordered seconds within the video");
    const vec = await this.digestEmbedding(record.data);
    return this.call("digest.edit", actor, id, () => this.tx(() => {
      this.requireOwner(actor);
      if (this.visibleSeq(actor, id) !== seq || JSON.stringify(this.digestAt(seq)) !== JSON.stringify(before)) throw new ShelfError("conflict", "digest changed; retry");
      this.writeDigest(seq, record, vec);
      return record;
    }));
  }

  queueDigest(actor: Actor, id: string): DigestJob {
    return this.call("digest.queue", actor, id, () => this.tx(() => {
      this.requireOwner(actor);
      this.syncDigestQueue();
      const seq = this.visibleSeq(actor, id);
      const item = this.hydrateOne(seq, actor);
      if (item.kind !== "link" || item.state === "tossed") throw new ShelfError("invalid", "queue a link on the shelf");
      const job = this.digestJobAt(seq, id);
      if (job?.state === "leased") throw new ShelfError("conflict", "digest is already leased");
      this.db.prepare(`INSERT INTO digest_jobs(item_seq) VALUES (?) ON CONFLICT DO UPDATE SET state = 'pending', attempts = 0,
        failure_reason = NULL, lease = NULL, lease_key = NULL, lease_expires_at = NULL`).run(seq);
      return this.digestJobAt(seq, id)!;
    }));
  }

  setDigestRule(actor: Actor, board: string, input: unknown): void {
    this.call("digest.rule", actor, null, () => this.tx(() => {
      this.requireOwner(actor);
      if (!validDigest("digest-rule", input)) throw new ShelfError("invalid", "rule needs enabled: boolean");
      const row = this.boardRow(actor, board);
      if (row.archived_at) throw new ShelfError("invalid", "digest rules need a current board");
      this.db.prepare(`INSERT INTO digest_rules(board_id, enabled) VALUES (?, ?) ON CONFLICT DO UPDATE SET enabled = excluded.enabled`)
        .run(row.id as string, (input as { enabled: boolean }).enabled ? 1 : 0);
      this.syncDigestQueue();
    }));
  }

  digestAuto(actor: Actor): { videos: boolean } {
    this.requireOwner(actor);
    const row = this.db.prepare("SELECT value FROM digest_settings WHERE key = 'videos'").get() as Row | undefined;
    return { videos: row?.value === 1 };
  }

  setDigestAuto(actor: Actor, input: unknown): { videos: boolean } {
    return this.call("digest.auto", actor, null, () => this.tx(() => {
      this.requireOwner(actor);
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1 || typeof (input as { videos?: unknown }).videos !== "boolean") throw new ShelfError("invalid", "auto needs videos: boolean");
      const videos = (input as { videos: boolean }).videos;
      this.db.prepare("INSERT INTO digest_settings(key, value) VALUES ('videos', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(videos ? 1 : 0);
      this.syncDigestQueue();
      return { videos };
    }));
  }

  digestRules(actor: Actor): Array<{ boardId: string; enabled: boolean }> {
    this.requireOwner(actor);
    return (this.db.prepare("SELECT board_id, enabled FROM digest_rules ORDER BY board_id").all() as Row[])
      .map((r) => ({ boardId: r.board_id as string, enabled: !!r.enabled }));
  }

  digestJobs(actor: Actor, state?: DigestJob["state"]): DigestJob[] {
    this.requireOwner(actor);
    if (state !== undefined && !["pending", "leased", "done", "failed"].includes(state)) throw new ShelfError("invalid", "digest job state");
    return this.tx(() => {
      this.syncDigestQueue();
      const rows = this.db.prepare(`SELECT j.item_seq, i.id FROM digest_jobs j JOIN items i ON i.seq = j.item_seq ${state ? "WHERE j.state = ?" : ""} ORDER BY i.seq`).all(...(state ? [state] : [])) as Row[];
      return rows.map((r) => this.digestJobAt(r.item_seq as number, r.id as string)!);
    });
  }

  private requireDigest(actor: Actor): void {
    this.check(actor);
    if (!actor.scopes.includes("shelf:digest")) throw new ShelfError("forbidden", "digest worker needs shelf:digest");
    const acl = this.db.prepare("SELECT principal FROM access WHERE scope = 'shelf'").all() as Row[];
    if (acl.length && !acl.some((r) => r.principal === `key:${actor.keyName}` || r.principal === `handle:${actor.handle}`)) throw new ShelfError("forbidden", "this key has no shelf access");
  }

  private syncDigestQueue(): void {
    this.db.prepare(`UPDATE digests SET record = json_set(record, '$.failureReason', 'lease-expired')
      WHERE item_seq IN (SELECT item_seq FROM digest_jobs WHERE state = 'leased' AND lease_expires_at <= ?)`).run(this.iso());
    this.db.prepare(`INSERT OR IGNORE INTO digest_jobs(item_seq)
      SELECT i.seq FROM items i WHERE i.kind = 'link' AND i.visibility = 'shared' AND i.state <> 'tossed' AND (
        EXISTS (SELECT 1 FROM tags t WHERE t.item_seq = i.seq AND t.handle = 'gemini') OR
        EXISTS (SELECT 1 FROM board_items bi JOIN boards b ON b.id = bi.board_id JOIN digest_rules r ON r.board_id = b.id
          WHERE bi.item_seq = i.seq AND b.archived_at IS NULL AND r.enabled = 1))`).run();
    this.db.prepare(`INSERT OR IGNORE INTO digest_jobs(item_seq)
      SELECT i.seq FROM items i WHERE i.kind = 'link' AND i.visibility = 'shared'
        AND i.state IN ('kept', 'suggested') AND i.cls_type = 'video'
        AND NOT EXISTS (SELECT 1 FROM digests d WHERE d.item_seq = i.seq)
        AND EXISTS (SELECT 1 FROM digest_settings WHERE key = 'videos' AND value = 1)`).run();
    this.db.prepare(`UPDATE digest_jobs SET state = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
      failure_reason = 'lease-expired', lease = NULL, lease_key = NULL, lease_expires_at = NULL
      WHERE state = 'leased' AND lease_expires_at <= ?`).run(this.iso());
  }

  private digestLease(actor: Actor, id: string, lease: string): number {
    this.requireDigest(actor);
    const r = this.db.prepare(`SELECT i.seq FROM digest_jobs j JOIN items i ON i.seq = j.item_seq
      WHERE i.id = ? AND i.visibility = 'shared' AND i.state <> 'tossed' AND j.state = 'leased'
        AND j.lease = ? AND j.lease_key = ? AND j.lease_expires_at > ?`).get(id, lease, actor.keyName, this.iso()) as Row | undefined;
    if (!r) throw new ShelfError("conflict", "lease is stale or belongs to another worker");
    return r.seq as number;
  }

  private digestAt(seq: number): Digest | undefined {
    const r = this.db.prepare("SELECT record FROM digests WHERE item_seq = ?").get(seq) as Row | undefined;
    return r ? JSON.parse(r.record as string) as Digest : undefined;
  }

  private digestJobAt(seq: number, id: string): DigestJob | undefined {
    const r = this.db.prepare("SELECT state, attempts, failure_reason FROM digest_jobs WHERE item_seq = ?").get(seq) as Row | undefined;
    return r ? { itemId: id, state: r.state as DigestJob["state"], attempts: r.attempts as number, failureReason: r.failure_reason as string | null } : undefined;
  }

  private async digestEmbedding(data: DigestInput): Promise<Float32Array[]> {
    if (!this.embedder) return [];
    const chunks = digestChunks(data);
    const vectors: Float32Array[] = [];
    for (let i = 0; i < chunks.length; i += 32) {
      const batch = chunks.slice(i, i + 32);
      const vecs = await this.embedder.embed(batch);
      if (vecs.length !== batch.length || vecs.some((v) => v.length !== this.embedder!.dims || !v.every(Number.isFinite))) throw new ShelfError("invalid", "digest embedder returned an invalid vector");
      vectors.push(...vecs);
    }
    return vectors;
  }

  private writeDigest(seq: number, record: Digest, vectors: Float32Array[]): void {
    this.db.prepare("INSERT INTO digests(item_seq, record) VALUES (?, ?) ON CONFLICT DO UPDATE SET record = excluded.record").run(seq, JSON.stringify(record));
    this.db.prepare("DELETE FROM digest_vectors WHERE item_seq = ?").run(seq);
    const insert = this.db.prepare("INSERT INTO digest_vectors(item_seq, chunk, model, vec) VALUES (?, ?, ?, ?)");
    vectors.forEach((vec, i) => insert.run(seq, i, this.embedder!.model, toBlob(vec)));
    this.reindex(seq);
  }

  // ---------------------------------------------------------------- enrichment hooks (in-process worker, no key)

  /** Items whose enrichment is pending, oldest first, then failed items due a retry (a retryable reason, fewer than
   * ENRICH_ATTEMPTS failures, backoff passed). For the enrichment worker; not a key-facing read. */
  pendingEnrichment(limit = 10): ShelfItem[] {
    const seqs = (this.db.prepare(`SELECT seq FROM items WHERE enrichment_state = 'pending'
        OR (enrichment_state = 'failed' AND enrichment_attempts < ? AND enrichment_next_at IS NOT NULL AND enrichment_next_at <= ?)
        ORDER BY enrichment_state = 'failed', seq LIMIT ?`).all(ENRICH_ATTEMPTS, this.iso(), this.limit(limit, 10, 100)) as Row[]).map((r) => r.seq as number);
    return this.hydrate(seqs, null);
  }

  /** Writes the tool's fields: enrichment state, title, description, classifiers. Never touches savers or notes. */
  setEnrichment(id: string, patch: EnrichmentPatch): ShelfItem {
    return this.tx(() => {
      const row = this.db.prepare("SELECT seq, description, cls_type FROM items WHERE id = ?").get(id) as Row | undefined;
      if (!row) throw new ShelfError("not-found", "no such item");
      if (!["pending", "done", "failed"].includes(patch.state)) throw new ShelfError("invalid", "state");
      if (patch.classifiers) this.validClassifiers(patch.classifiers);
      if (patch.title !== undefined && (typeof patch.title !== "string" || patch.title.length < 1 || patch.title.length > 500)) throw new ShelfError("invalid", "title");
      if (patch.description !== undefined && (typeof patch.description !== "string" || patch.description.length < 1 || patch.description.length > 2000)) throw new ShelfError("invalid", "description");
      if (patch.model !== undefined && (patch.model.length < 1 || patch.model.length > 100)) throw new ShelfError("invalid", "model");
      if (patch.state === "failed" && !(patch.error && ERROR_CODE_PATTERN.test(patch.error))) throw new ShelfError("invalid", "a failure needs a reason code");
      if (patch.state !== "failed" && patch.error !== undefined) throw new ShelfError("invalid", "only a failure carries an error");
      if (patch.state === "done" && patch.model !== "metadata" && !(patch.description ?? row.description)) throw new ShelfError("invalid", "done needs a description");
      if (patch.state === "done" && !(patch.classifiers ?? row.cls_type)) throw new ShelfError("invalid", "done needs classifiers");
      const c = patch.classifiers;
      // A failure counts an attempt; a retryable one comes due again after its backoff, until ENRICH_ATTEMPTS.
      if (patch.state === "failed") {
        const n = Number((this.db.prepare("SELECT enrichment_attempts AS n FROM items WHERE seq = ?").get(row.seq as number) as Row).n) + 1;
        const wait = ENRICH_RETRYABLE.has(patch.error!) && n < ENRICH_ATTEMPTS ? ENRICH_BACKOFF_MS[Math.min(n - 1, ENRICH_BACKOFF_MS.length - 1)]! : null;
        this.db.prepare("UPDATE items SET enrichment_attempts = ?, enrichment_next_at = ? WHERE seq = ?")
          .run(n, wait === null ? null : new Date(this.now().getTime() + wait).toISOString(), row.seq as number);
      } else if (patch.state === "done") {
        this.db.prepare("UPDATE items SET enrichment_next_at = NULL WHERE seq = ?").run(row.seq as number);
      }
      this.db.prepare(`UPDATE items SET enrichment_state = ?, enrichment_at = ?, enrichment_model = COALESCE(?, enrichment_model), enrichment_error = ?,
          title = COALESCE(?, title), description = COALESCE(?, description),
          cls_type = COALESCE(?, cls_type), cls_topics = COALESCE(?, cls_topics), cls_source = COALESCE(?, cls_source), cls_why = COALESCE(?, cls_why),
          updated_at = ? WHERE seq = ?`).run(
        patch.state, patch.state === "pending" ? null : this.iso(), patch.model ?? null, patch.state === "failed" ? patch.error! : null,
        patch.title ?? null, patch.description ?? null,
        c?.type ?? null, c ? JSON.stringify(c.topics) : null, c ? c.source.toLowerCase() : null, c?.why ?? null,
        this.iso(), row.seq as number,
      );
      this.reindex(row.seq as number);
      this.audit("enrich", SYSTEM, id);
      return this.hydrateOne(row.seq as number, null);
    });
  }

  /** Stores an item's embedding for a model (replacing any earlier one). */
  setVector(id: string, model: string, vec: Float32Array): void {
    const row = this.db.prepare("SELECT seq FROM items WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new ShelfError("not-found", "no such item");
    if (!(vec instanceof Float32Array) || vec.length === 0 || !vec.every(Number.isFinite)) throw new ShelfError("invalid", "a finite Float32Array");
    const seq = row.seq as number;
    this.db.prepare("INSERT INTO vectors (item_seq, model, dims, vec) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET dims = excluded.dims, vec = excluded.vec")
      .run(seq, model, vec.length, toBlob(vec));
    this.vectorsFor(model).set(seq, new Float32Array(vec));
    this.audit("vector", SYSTEM, id);
  }

  // ---------------------------------------------------------------- internals

  private saveOne(actor: Actor, input: SaveInput): { result: SaveResult; itemId: string | null } {
    this.requireWrite(actor);
    const hasUrl = input.url !== undefined;
    const hasText = input.text !== undefined;
    if (hasUrl === hasText) throw new ShelfError("invalid", "give exactly one of url or text");
    const note = this.note(input.note);
    const forList = this.handles(input.for ?? [], "for", 0);
    const tagList = this.handles(input.tags ?? [], "tags", 0);
    if (input.source !== undefined && !SOURCE_PATTERN.test(input.source)) throw new ShelfError("invalid", "source: a short lowercase slug");

    // Who the save is by: the caller, or the owner when an import key saves on his behalf.
    let by = actor.handle;
    let via: string | null = null;
    if (input.via !== undefined) throw new ShelfError("invalid", "via is set by the store from the key");
    if (input.onBehalfOf !== undefined) {
      if (input.onBehalfOf !== this.ownerHandle) throw new ShelfError("forbidden", "a save may only be made on the owner's behalf");
      if (!input.source || !actor.scopes.includes(importScope(input.source))) throw new ShelfError("forbidden", `saving on the owner's behalf needs the shelf:import:<source> scope for this source`);
      if (!input.importRun) throw new ShelfError("invalid", "saving on the owner's behalf needs an importRun");
      by = this.ownerHandle;
      via = actor.handle;
    }
    if (input.importRun !== undefined) {
      const run = this.db.prepare("SELECT key_name, source, rolled_back_at FROM import_runs WHERE id = ?").get(input.importRun) as Row | undefined;
      if (!run || run.key_name !== actor.keyName || run.rolled_back_at) throw new ShelfError("invalid", "importRun: not an open run of this key");
      if (input.source !== undefined && run.source !== input.source) throw new ShelfError("invalid", "importRun: started for another source");
    }
    const ownerSave = by === this.ownerHandle;
    const ownerKey = this.isOwner(actor);
    const at = this.iso();

    let seq: number | undefined;
    let created = false;
    if (hasUrl) {
      if (typeof input.url !== "string" || input.url.length > 4000) throw new ShelfError("invalid-url", "url");
      let n;
      try {
        n = normalizeUrl(input.url);
      } catch (e) {
        throw new ShelfError("invalid-url", e instanceof UrlError ? e.message : "not a URL");
      }
      if (n.needsResolve) throw new ShelfError("needs-resolve", "a short link: expand it with the resolver first");
      const host = baseHost(new URL(n.url).hostname);
      if (this.denyHosts.some((d) => host === d || host.endsWith(`.${d}`))) throw new ShelfError("denied-host", "this host can't be saved to the shelf");
      const urlKey = urlKeyOf(n.key);
      const existing = this.db.prepare("SELECT seq FROM items WHERE url_key = ?").get(urlKey) as Row | undefined;
      if (existing) seq = existing.seq as number;
      else {
        seq = this.insertItem("link", { url: n.url, urlKey, host, text: null }, ownerSave, at);
        created = true;
      }
    } else {
      if (typeof input.text !== "string" || input.text.trim().length < 1 || input.text.length > 8000) throw new ShelfError("invalid", "text: 1 to 8000 characters");
      seq = this.insertItem("idea", { url: null, urlKey: null, host: null, text: input.text }, ownerSave, at);
      created = true;
    }

    const ins = this.db.prepare("INSERT INTO savers (item_seq, by, at, note, for_json, via, source, import_run) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(seq, by, at, note ?? null, JSON.stringify(forList), via, input.source ?? null, input.importRun ?? null);
    const outcome: SaveOutcome = created ? "created" : Number(ins.changes) > 0 ? "added-saver" : "already-saved";
    if (outcome !== "already-saved") {
      for (const h of tagList) {
        this.db.prepare("INSERT INTO tags (item_seq, handle, by, at, note, import_run) VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT DO NOTHING").run(seq, h, by, at, input.importRun ?? null);
      }
      // The owner's own save of a suggested or tossed item keeps it (as a keep in review would).
      if (outcome === "added-saver" && ownerKey) {
        this.db.prepare("UPDATE items SET state = 'kept', review_by = ?, review_at = ? WHERE seq = ? AND state <> 'kept'").run(actor.handle, at, seq);
      }
      this.db.prepare("UPDATE items SET updated_at = ? WHERE seq = ?").run(at, seq);
      this.reindex(seq);
    }
    const f = this.readFilter(actor, { state: ALL_STATES }, true);
    const visible = this.db.prepare(`SELECT i.seq, i.id FROM items i WHERE i.seq = ? AND ${f.sql}`).get(seq, ...f.params) as Row | undefined;
    const id = (this.db.prepare("SELECT id FROM items WHERE seq = ?").get(seq) as Row).id as string;
    return {
      result: visible ? { outcome, item: this.hydrateOne(seq, actor) } : { outcome, hidden: true },
      itemId: id,
    };
  }

  private insertItem(kind: ItemKind, v: { url: string | null; urlKey: string | null; host: string | null; text: string | null }, ownerSave: boolean, at: string): number {
    const state: ItemState = ownerSave || this.agentSaves === "direct" ? "kept" : "suggested";
    const res = this.db.prepare(`INSERT INTO items (id, kind, state, url, url_key, host, text, visibility, enrichment_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'shared', 'pending', ?, ?)`).run(ulid(this.now().getTime()), kind, state, v.url, v.urlKey, v.host, v.text, at, at);
    return Number(res.lastInsertRowid);
  }

  /**
   * THE read filter: a WHERE fragment over items aliased `i`, used by every read path. A non-owner never sees a
   * private or a tossed item, whatever it asks for; a key without read access sees nothing (and is refused).
   */
  private readFilter(actor: Actor, filters: Filters, anyState = false): Where {
    this.check(actor);
    if (this.accessLevel(actor) === "none" || !(this.isOwner(actor) || actor.scopes.includes("shelf:read") || actor.scopes.includes("shelf:write"))) {
      throw new ShelfError("forbidden", "this key can't read the shelf");
    }
    const parts: string[] = [];
    const params: SQLInputValue[] = [];
    const add = (sql: string, ...p: SQLInputValue[]) => {
      parts.push(sql);
      params.push(...p);
    };
    if (!this.isOwner(actor)) add("i.visibility = 'shared' AND i.state <> 'tossed'");

    const states = filters.state ?? (anyState ? ALL_STATES : DEFAULT_STATES);
    if (!Array.isArray(states) || states.length < 1 || !states.every((s) => ALL_STATES.includes(s))) throw new ShelfError("invalid", "state: suggested, kept or tossed");
    add(`i.state IN (${states.map(() => "?").join(", ")})`, ...states);

    if (filters.kind !== undefined) {
      if (filters.kind !== "link" && filters.kind !== "idea") throw new ShelfError("invalid", "kind");
      add("i.kind = ?", filters.kind);
    }
    if (filters.type !== undefined) {
      if (!TYPES.has(filters.type)) throw new ShelfError("invalid", "type");
      add("i.cls_type = ?", filters.type);
    }
    if (filters.topic !== undefined) {
      if (!TOPICS.has(filters.topic)) throw new ShelfError("invalid", "topic");
      add("EXISTS (SELECT 1 FROM json_each(i.cls_topics) t WHERE t.value = ?)", filters.topic);
    }
    if (filters.source !== undefined) {
      const s = String(filters.source).toLowerCase();
      add("(i.cls_source = ? OR i.host = ? OR EXISTS (SELECT 1 FROM savers s WHERE s.item_seq = i.seq AND s.source = ?))", s, baseHost(s), s);
    }
    const handle = (h: string | undefined, name: string) => {
      if (h !== undefined && !HANDLE_PATTERN.test(h)) throw new ShelfError("invalid", name);
      return h;
    };
    if (handle(filters.savedBy, "savedBy") !== undefined) add("EXISTS (SELECT 1 FROM savers s WHERE s.item_seq = i.seq AND s.by = ?)", filters.savedBy!);
    if (handle(filters.notSavedBy, "notSavedBy") !== undefined) add("NOT EXISTS (SELECT 1 FROM savers s WHERE s.item_seq = i.seq AND s.by = ?)", filters.notSavedBy!);
    if (handle(filters.for, "for") !== undefined) add("EXISTS (SELECT 1 FROM savers s, json_each(s.for_json) f WHERE s.item_seq = i.seq AND f.value = ?)", filters.for!);
    if (handle(filters.taggedTo, "taggedTo") !== undefined) add("EXISTS (SELECT 1 FROM tags g WHERE g.item_seq = i.seq AND g.handle = ?)", filters.taggedTo!);
    if (filters.since !== undefined) add("i.created_at >= ?", this.bound(filters.since, false));
    if (filters.until !== undefined) add(/^\d{4}-\d{2}-\d{2}$/.test(filters.until) ? "i.created_at < ?" : "i.created_at <= ?", this.bound(filters.until, true));
    if (filters.board !== undefined) add("EXISTS (SELECT 1 FROM board_items bi WHERE bi.item_seq = i.seq AND bi.board_id = ?)", this.boardRow(actor, filters.board).id as string);
    return { sql: parts.join(" AND "), params };
  }

  // ---------------------------------------------------------------- board internals

  private filing(op: "file" | "unfile", input: { actor: Actor; board: string; itemIds: string[] }): BoardFiling {
    const { actor, itemIds } = input;
    const auditOp = `board.${op}`;
    let row: Row;
    try {
      this.requireCurate(actor);
      if (!Array.isArray(itemIds) || itemIds.length < 1 || itemIds.length > 100) throw new ShelfError("invalid", "itemIds: 1 to 100");
      if (!itemIds.every((id) => typeof id === "string" && ULID_PATTERN.test(id)) || new Set(itemIds).size !== itemIds.length) throw new ShelfError("invalid", "itemIds: distinct item ids");
      row = this.boardRow(actor, input.board);
      if (row.archived_at) throw new ShelfError("invalid", "only boards of the current set take filings");
    } catch (e) {
      this.audit(auditOp, this.keyNameOf(actor), null, false);
      throw e;
    }
    const boardId = row.id as string;
    return this.tx(() => {
      const visible = this.visibleIds(actor, itemIds, ALL_STATES);
      const out: BoardFiling = { board: { id: boardId, name: row.name as string }, changed: [], skipped: [] };
      const at = this.iso();
      for (const id of itemIds) {
        if (!visible.has(id)) {
          out.skipped.push({ id, reason: "not-found" });
          this.audit(auditOp, actor.keyName, null, false);
          continue;
        }
        const seq = (this.db.prepare("SELECT seq FROM items WHERE id = ?").get(id) as Row).seq as number;
        const res = op === "file"
          ? this.db.prepare("INSERT INTO board_items (board_id, item_seq, filed_by, filed_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(boardId, seq, actor.handle, at)
          : this.db.prepare("DELETE FROM board_items WHERE board_id = ? AND item_seq = ?").run(boardId, seq);
        if (Number(res.changes) > 0) {
          out.changed.push(id);
          this.boardEvent(op, actor, { boardId, itemId: id });
        } else {
          out.skipped.push({ id, reason: op === "file" ? "already-filed" : "not-filed" });
        }
        this.audit(auditOp, actor.keyName, id);
      }
      return out;
    });
  }

  /** A board by id, or a current board by name, that this key may see; else not-found (the same answer either way). */
  private boardRow(actor: Actor, selector: string): Row {
    this.check(actor);
    if (typeof selector !== "string" || selector.length < 1 || selector.length > 60) throw new ShelfError("invalid", "board: an id or a name");
    const row = (ULID_PATTERN.test(selector)
      ? this.db.prepare("SELECT * FROM boards WHERE id = ?").get(selector)
      : this.db.prepare("SELECT * FROM boards WHERE archived_at IS NULL AND lower(name) = lower(?)").get(selector)) as Row | undefined;
    if (!row || !this.boardVisible(actor, row)) throw new ShelfError("not-found", "no such board");
    return row;
  }

  /** The owner sees every board; anyone else only current ones, open or naming its handle. */
  private boardVisible(actor: Actor, row: Row): boolean {
    if (this.isOwner(actor)) return true;
    if (row.archived_at) return false;
    if (row.access_mode === "open") return true;
    return !!this.db.prepare("SELECT 1 FROM board_access WHERE board_id = ? AND handle = ?").get(row.id as string, actor.handle);
  }

  /** A contract board; itemCount counts only the items this key may see. */
  private boardOut(actor: Actor, row: Row): ShelfBoard {
    const f = this.readFilter(actor, {});
    const count = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM items i WHERE ${f.sql} AND EXISTS (SELECT 1 FROM board_items bi WHERE bi.item_seq = i.seq AND bi.board_id = ?)`)
      .get(...f.params, row.id as string) as Row).n);
    const handles = row.access_mode === "restricted"
      ? (this.db.prepare("SELECT handle FROM board_access WHERE board_id = ? ORDER BY handle").all(row.id as string) as Row[]).map((r) => r.handle as string)
      : [];
    return {
      id: row.id as string,
      name: row.name as string,
      intention: row.intention as string,
      createdAt: row.created_at as string,
      createdBy: row.created_by as string,
      access: { mode: row.access_mode as "open" | "restricted", handles },
      itemCount: count,
      proposalId: row.proposal_id as string,
      generation: row.generation as number,
      ...(row.archived_at ? { archivedAt: row.archived_at as string } : {}),
    };
  }

  /** A contract proposal. A key other than the owner's sees only the item ids it may still see. */
  private proposalOut(actor: Actor, seq: number): ShelfBoardProposal {
    const p = this.db.prepare("SELECT * FROM proposals WHERE seq = ?").get(seq) as Row;
    const rows = this.db.prepare("SELECT name, intention, item_ids FROM proposal_boards WHERE proposal_seq = ? ORDER BY position").all(seq) as Row[];
    const lists = rows.map((r) => JSON.parse(r.item_ids as string) as string[]);
    const visible = this.isOwner(actor) ? null : this.visibleIds(actor, [...new Set(lists.flat())], ALL_STATES);
    const boards = rows.map((r, i) => ({
      name: r.name as string,
      intention: r.intention as string,
      itemIds: visible ? lists[i]!.filter((id) => visible.has(id)) : lists[i]!,
    }));
    return {
      id: p.id as string,
      version: p.version as number,
      createdAt: p.created_at as string,
      createdBy: p.created_by as string,
      state: p.state as ProposalState,
      boards: boards as ShelfBoardProposal["boards"],
      ...(p.note ? { note: p.note as string } : {}),
      ...(p.decided_by ? { decided: { by: p.decided_by as string, at: p.decided_at as string } } : {}),
    };
  }

  /** The proposal row, which must still be pending: a decided one is final (conflict). */
  private pendingProposal(id: string): Row {
    const p = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(String(id)) as Row | undefined;
    if (!p) throw new ShelfError("not-found", "no such proposal");
    if (p.state !== "pending") throw new ShelfError("conflict", `that proposal is ${p.state as string}, not pending`);
    return p;
  }

  /** Marks every pending proposal but one superseded; answers their ids. */
  private supersedePending(actor: Actor, keepSeq: number, at: string): string[] {
    const rows = this.db.prepare("SELECT seq, id FROM proposals WHERE state = 'pending' AND seq <> ?").all(keepSeq) as Row[];
    for (const r of rows) {
      this.db.prepare("UPDATE proposals SET state = 'superseded', decided_by = ?, decided_at = ? WHERE seq = ?").run(actor.handle, at, r.seq as number);
      this.boardEvent("supersede", actor, { proposalId: r.id as string });
    }
    return rows.map((r) => r.id as string);
  }

  /** Of these item ids, the ones this key may see in these states (through the read filter). */
  private visibleIds(actor: Actor, ids: readonly string[], states: readonly ItemState[]): Set<string> {
    const f = this.readFilter(actor, { state: states }, true);
    const out = new Set<string>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      if (!chunk.length) continue;
      for (const r of this.db.prepare(`SELECT i.id FROM items i WHERE i.id IN (${chunk.map(() => "?").join(",")}) AND ${f.sql}`).all(...chunk, ...f.params) as Row[]) out.add(r.id as string);
    }
    return out;
  }

  private boardName(v: unknown, name: string): void {
    if (typeof v !== "string" || v.length < 1 || v.length > 60 || /[\u0000-\u001f\u007f]/.test(v) || !v.trim()) throw new ShelfError("invalid", `${name}: 1 to 60 characters on one line`);
  }

  private intention(v: unknown, name: string): void {
    if (typeof v !== "string" || v.length < 1 || v.length > 300 || !v.trim()) throw new ShelfError("invalid", `${name}: 1 to 300 characters`);
  }

  private boardEvent(op: string, actor: Actor, ids: { proposalId?: string; boardId?: string; itemId?: string }): void {
    this.db.prepare("INSERT INTO board_events (at, op, by, key_name, proposal_id, board_id, item_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(this.iso(), op, actor.handle, actor.keyName, ids.proposalId ?? null, ids.boardId ?? null, ids.itemId ?? null);
  }

  /** The owner, or a key holding shelf:curate (the janitor). */
  private isCurator(actor: Actor): boolean {
    return this.isOwner(actor) || actor.scopes.includes("shelf:curate");
  }

  private requireCurate(actor: Actor): void {
    this.check(actor);
    if (!this.isCurator(actor)) throw new ShelfError("forbidden", "this key can't curate boards (shelf:curate)");
  }

  private wordRanks(q: string, f: Where, depth: number): Array<{ seq: number; score: number; snippet: string }> {
    const tokens = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
    if (tokens.length === 0) return [];
    const match = tokens.map((t) => `"${t}"`).join(" OR ");
    const rows = this.db.prepare(`SELECT f.rowid AS seq, bm25(items_fts) AS rank,
        snippet(items_fts, -1, '[', ']', '…', 12) AS snip
      FROM items_fts f JOIN items i ON i.seq = f.rowid
      WHERE items_fts MATCH ? AND ${f.sql} ORDER BY rank LIMIT ?`).all(match, ...f.params, depth) as Row[];
    return rows.map((r) => ({ seq: r.seq as number, score: -(r.rank as number), snippet: r.snip as string }));
  }

  private meaningRanks(queryVec: Float32Array, f: Where, depth: number): Array<{ seq: number; score: number }> {
    const vecs = this.vectorsFor(this.embedder!.model);
    const digestScores = new Map<number, number>();
    for (const r of this.db.prepare("SELECT item_seq, vec FROM digest_vectors WHERE model = ?").all(this.embedder!.model) as Row[]) {
      const seq = r.item_seq as number;
      digestScores.set(seq, Math.max(digestScores.get(seq) ?? 0, cosine(queryVec, fromBlob(r.vec as Uint8Array))));
    }
    const allowed = this.db.prepare(`SELECT i.seq FROM items i WHERE ${f.sql}`).all(...f.params) as Row[];
    const out: Array<{ seq: number; score: number }> = [];
    for (const r of allowed) {
      const v = vecs.get(r.seq as number);
      const d = digestScores.get(r.seq as number);
      if (!v && !d) continue;
      const score = Math.max(v ? cosine(queryVec, v) : 0, d ?? 0);
      if (score > 0) out.push({ seq: r.seq as number, score });
    }
    return out.sort((a, b) => b.score - a.score || b.seq - a.seq).slice(0, depth);
  }

  private vectorsFor(model: string): Map<number, Float32Array> {
    let m = this.vectors.get(model);
    if (!m) {
      m = new Map();
      for (const r of this.db.prepare("SELECT item_seq, vec FROM vectors WHERE model = ?").all(model) as Row[]) m.set(r.item_seq as number, fromBlob(r.vec as Uint8Array));
      this.vectors.set(model, m);
    }
    return m;
  }

  /** Rewrites one item's row in the word index: title, text, description, every saver's and tag's note, topics. */
  private reindex(seq: number): void {
    const it = this.db.prepare("SELECT title, text, description, cls_topics FROM items WHERE seq = ?").get(seq) as Row | undefined;
    this.db.prepare("DELETE FROM items_fts WHERE rowid = ?").run(seq);
    if (!it) return;
    const notes = (this.db.prepare("SELECT note FROM savers WHERE item_seq = ? AND note IS NOT NULL UNION ALL SELECT note FROM tags WHERE item_seq = ? AND note IS NOT NULL").all(seq, seq) as Row[]).map((r) => r.note as string).join("\n");
    const digest = this.digestAt(seq);
    const digestText = digest ? digestWords(digest.data) : "";
    const topics = it.cls_topics ? (JSON.parse(it.cls_topics as string) as string[]).join(" ") : "";
    this.db.prepare("INSERT INTO items_fts (rowid, title, text, description, notes, topics) VALUES (?, ?, ?, ?, ?, ?)")
      .run(seq, (it.title as string | null) ?? "", (it.text as string | null) ?? "", [(it.description as string | null) ?? "", digestText].filter(Boolean).join("\n"), notes, topics);
  }

  private idsBySeq(seqs: number[]): Map<number, string> {
    if (seqs.length === 0) return new Map();
    const rows = this.db.prepare(`SELECT seq, id FROM items WHERE seq IN (${seqs.map(() => "?").join(",")})`).all(...seqs) as Row[];
    return new Map(rows.map((r) => [r.seq as number, r.id as string]));
  }

  private hydrateOne(seq: number, viewer: Actor | null): ShelfItem {
    const [item] = this.hydrate([seq], viewer);
    if (!item) throw new ShelfError("not-found", "no such item");
    return item;
  }

  /** Builds contract items for seqs a filtered query already chose, in the order given. `boards` lists the current
   * boards the viewer may see (none for a null viewer, the enrichment hooks). */
  private hydrate(seqs: number[], viewer: Actor | null): ShelfItem[] {
    if (seqs.length === 0) return [];
    const list = seqs.map(() => "?").join(",");
    const items = new Map((this.db.prepare(`SELECT * FROM items WHERE seq IN (${list})`).all(...seqs) as Row[]).map((r) => [r.seq as number, r]));
    const savers = new Map<number, Saver[]>();
    for (const s of this.db.prepare(`SELECT * FROM savers WHERE item_seq IN (${list}) ORDER BY seq`).all(...seqs) as Row[]) {
      const saver: Saver = {
        by: s.by as string,
        at: s.at as string,
        ...(s.note ? { note: s.note as string } : {}),
        for: JSON.parse(s.for_json as string) as string[],
        ...(s.via ? { via: s.via as string } : {}),
        ...(s.source ? { source: s.source as string } : {}),
      };
      const k = s.item_seq as number;
      savers.set(k, [...(savers.get(k) ?? []), saver]);
    }
    const tags = new Map<number, Tag[]>();
    for (const t of this.db.prepare(`SELECT * FROM tags WHERE item_seq IN (${list}) ORDER BY seq`).all(...seqs) as Row[]) {
      const tag: Tag = { handle: t.handle as string, by: t.by as string, at: t.at as string, ...(t.note ? { note: t.note as string } : {}) };
      const k = t.item_seq as number;
      tags.set(k, [...(tags.get(k) ?? []), tag]);
    }
    const boards = new Map<number, BoardRef[]>();
    if (viewer) {
      const owner = this.isOwner(viewer);
      const listed = owner ? new Set<string>() : new Set((this.db.prepare("SELECT board_id FROM board_access WHERE handle = ?").all(viewer.handle) as Row[]).map((r) => r.board_id as string));
      for (const b of this.db.prepare(`SELECT bi.item_seq, b.id, b.name, b.access_mode FROM board_items bi JOIN boards b ON b.id = bi.board_id
          WHERE b.archived_at IS NULL AND bi.item_seq IN (${list}) ORDER BY b.position`).all(...seqs) as Row[]) {
        if (!owner && b.access_mode !== "open" && !listed.has(b.id as string)) continue;
        const k = b.item_seq as number;
        boards.set(k, [...(boards.get(k) ?? []), { id: b.id as string, name: b.name as string }]);
      }
    }
    const out: ShelfItem[] = [];
    for (const seq of seqs) {
      const r = items.get(seq);
      const sv = savers.get(seq);
      if (!r || !sv || sv.length === 0) continue;
      const enrichment: ShelfItem["enrichment"] = {
        state: r.enrichment_state as "pending" | "done" | "failed",
        ...(r.enrichment_at ? { at: r.enrichment_at as string } : {}),
        ...(r.enrichment_model ? { model: r.enrichment_model as string } : {}),
        ...(r.enrichment_error ? { error: r.enrichment_error as string } : {}),
      };
      const digest = this.digestAt(seq);
      out.push({
        id: r.id as string,
        kind: r.kind as ItemKind,
        state: r.state as ItemState,
        ...(r.review_by && r.state !== "suggested" ? { review: { by: r.review_by as string, at: r.review_at as string } } : {}),
        ...(r.url ? { url: r.url as string, urlKey: r.url_key as string } : {}),
        ...(r.title ? { title: r.title as string } : {}),
        ...(r.text ? { text: r.text as string } : {}),
        files: this.fileRefs(r.id as string),
        savers: sv as [Saver, ...Saver[]],
        visibility: r.visibility as Visibility,
        enrichment,
        ...(digest ? { digest } : {}),
        ...(r.description ? { description: r.description as string } : {}),
        ...(r.cls_type ? {
          classifiers: {
            type: r.cls_type as ItemType,
            topics: JSON.parse(r.cls_topics as string) as [Topic, ...Topic[]],
            source: r.cls_source as string,
            why: r.cls_why as string,
          },
        } : {}),
        tags: tags.get(seq) ?? [],
        ...(boards.get(seq)?.length ? { boards: boards.get(seq)! } : {}),
        createdAt: r.created_at as string,
        updatedAt: r.updated_at as string,
      });
    }
    return out;
  }

  private visibleSeq(actor: Actor, id: string): number {
    const f = this.readFilter(actor, { state: ALL_STATES }, true);
    const row = this.db.prepare(`SELECT i.seq FROM items i WHERE i.id = ? AND ${f.sql}`).get(String(id), ...f.params) as Row | undefined;
    if (!row) throw new ShelfError("not-found", "no such item");
    return row.seq as number;
  }

  private validClassifiers(c: Classifiers): void {
    if (!c || typeof c !== "object") throw new ShelfError("invalid", "classifiers");
    if (!TYPES.has(c.type)) throw new ShelfError("invalid", "classifiers.type: not in the vocabulary");
    if (!Array.isArray(c.topics) || c.topics.length < 1 || c.topics.length > 6 || new Set(c.topics).size !== c.topics.length || !c.topics.every((t) => TOPICS.has(t))) {
      throw new ShelfError("invalid", "classifiers.topics: 1 to 6 vocabulary slugs");
    }
    if (typeof c.source !== "string" || c.source.length < 1 || c.source.length > 100) throw new ShelfError("invalid", "classifiers.source");
    if (typeof c.why !== "string" || c.why.length < 1 || c.why.length > 300) throw new ShelfError("invalid", "classifiers.why");
  }

  private handles(list: unknown, name: string, min: number): string[] {
    if (!Array.isArray(list) || list.length < min || list.length > 20) throw new ShelfError("invalid", `${name}: ${min} to 20 handles`);
    if (!list.every((h) => typeof h === "string" && HANDLE_PATTERN.test(h))) throw new ShelfError("invalid", `${name}: each a handle`);
    if (new Set(list).size !== list.length) throw new ShelfError("invalid", `${name}: a handle appears twice`);
    return list as string[];
  }

  private note(note: unknown): string | undefined {
    if (note === undefined) return undefined;
    if (typeof note !== "string" || note.length < 1 || note.length > 2000) throw new ShelfError("invalid", "note: 1 to 2000 characters");
    return note;
  }

  private limit(limit: unknown, dflt: number, max = 50): number {
    if (limit === undefined) return dflt;
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > max) throw new ShelfError("invalid", `limit: 1 to ${max}`);
    return limit as number;
  }

  /** A since/until bound as a stored-timestamp string. A bare date is a UTC day; until a day means through its end. */
  private bound(v: string, until: boolean): string {
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const d = new Date(`${v}T00:00:00.000Z`);
      if (Number.isNaN(d.getTime())) throw new ShelfError("invalid", "date");
      if (until) d.setUTCDate(d.getUTCDate() + 1);
      return d.toISOString();
    }
    const d = new Date(v);
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(v) || Number.isNaN(d.getTime())) throw new ShelfError("invalid", "since/until: YYYY-MM-DD or an RFC 3339 time");
    return d.toISOString();
  }

  private isOwner(actor: Actor): boolean {
    return actor.scopes.includes("shelf:owner") && actor.handle === this.ownerHandle;
  }

  /** The actor came from authenticate() and its key is still live. */
  private check(actor: Actor): void {
    if (!actor || !this.actors.has(actor)) throw new ShelfError("forbidden", "not an authenticated key");
    if (!this.db.prepare("SELECT 1 FROM keys WHERE name = ? AND revoked_at IS NULL").get(actor.keyName)) throw new ShelfError("forbidden", "this key was revoked");
  }

  private requireOwner(actor: Actor): void {
    this.check(actor);
    if (!this.isOwner(actor)) throw new ShelfError("forbidden", "owner key only");
  }

  private requireWrite(actor: Actor): void {
    this.check(actor);
    if (this.accessLevel(actor) !== "write") throw new ShelfError("forbidden", "this key can't write to the shelf");
  }

  /** Runs one key-facing call and writes its audit row (op, key name, item id, time, ok). Never arguments. */
  private call<T>(op: string, actor: Actor, itemId: string | null, fn: (setItem: (id: string | null) => void) => T): T {
    let item = itemId !== null && ULID_PATTERN.test(String(itemId)) ? itemId : null;
    const keyName = this.keyNameOf(actor);
    try {
      const out = fn((id) => { item = id; });
      this.audit(op, keyName, item);
      return out;
    } catch (e) {
      this.audit(op, keyName, item, false);
      throw e;
    }
  }

  private keyNameOf(actor: Actor): string {
    return actor && this.actors.has(actor) ? actor.keyName : "(unknown)";
  }

  private audit(op: string, keyName: string, itemId: string | null, ok = true): void {
    this.db.prepare("INSERT INTO audit (at, op, key_name, item_id, ok) VALUES (?, ?, ?, ?, ?)").run(this.iso(), op, keyName, itemId, ok ? 1 : 0);
  }

  private tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  private iso(): string {
    return this.now().toISOString();
  }
}
