// Item attachments (APP-75). Only a 12-byte signature and bounded stream chunks live in memory.
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { guardedStream, type FetchDeps } from "../enrich/fetch-meta.ts";
import { EnrichError } from "../enrich/errors.ts";
import { Shelf, ShelfError, type Actor } from "./store.ts";
import { imageMime } from "./media.ts";
import { type S3Config } from "./s3.ts";
import { checkFree, localStorage, s3Storage, type StorageDriver } from "./storage.ts";
import { ulid } from "./ulid.ts";
import type { ShelfFile } from "../generated/types.ts";

export const FILE_CAPS = { file: 500_000_000, bucket: 20_000_000_000, daily: 50 };
const ENV = ["TABOR_R2_ENDPOINT", "TABOR_R2_BUCKET", "TABOR_R2_ACCESS_KEY_ID", "TABOR_R2_SECRET_ACCESS_KEY"] as const;
export function fileConfig(env: Record<string, string | undefined>, log: (line: Record<string, unknown>) => void): S3Config | undefined {
  const missing = ENV.filter(n => !env[n]?.trim());
  if (missing.length) {
    if (missing.length !== ENV.length) log({ kind: "shelf_files_off", missing });
    return undefined;
  }
  try {
    const u = new URL(env.TABOR_R2_ENDPOINT!);
    if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error();
  } catch { log({ kind: "shelf_files_off", invalid: "TABOR_R2_ENDPOINT" }); return undefined; }
  return { endpoint: env.TABOR_R2_ENDPOINT!, bucket: env.TABOR_R2_BUCKET!, accessKeyId: env.TABOR_R2_ACCESS_KEY_ID!, secretAccessKey: env.TABOR_R2_SECRET_ACCESS_KEY!, ...(env.TABOR_R2_REGION ? { region: env.TABOR_R2_REGION } : {}) };
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function fileType(b: Uint8Array): { mime: ShelfFile["mime"]; ext: string } | null {
  const image = imageMime(b);
  if (image) return { mime: image as ShelfFile["mime"], ext: image === "image/jpeg" ? "jpg" : image.slice(6) };
  const buf = Buffer.from(b);
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    return buf.toString("ascii", 8, 12) === "qt  " ? { mime: "video/quicktime", ext: "mov" } : { mime: "video/mp4", ext: "mp4" };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { mime: "video/webm", ext: "webm" };
  return null;
}
export interface FilesOptions {
  config?: S3Config | undefined;
  driver?: StorageDriver | undefined;
  localDir?: string | undefined;
  caps?: Partial<typeof FILE_CAPS> | undefined;
  now?: (() => number) | undefined;
  source?: FetchDeps | undefined;
  storageFetch?: typeof fetch | undefined;
  /** Where an upload is spooled before its PUT: R2 refuses a PUT without Content-Length (411), so the size must be known first. */
  spoolDir?: string | undefined;
}
export class ItemFiles {
  readonly shelf: Shelf;
  readonly config: S3Config | undefined;
  readonly driver: StorageDriver | undefined;
  private readonly local: StorageDriver | undefined;
  private readonly caps: typeof FILE_CAPS;
  private readonly now: () => number;
  private readonly source: FetchDeps;
  private readonly storageFetch: typeof fetch;
  private readonly spoolDir: string;
  constructor(shelf: Shelf, options: FilesOptions = {}) {
    this.shelf = shelf; this.config = options.config;
    this.local = options.localDir ? localStorage(options.localDir) : undefined;
    this.driver = options.driver ?? (options.config ? s3Storage(options.config, options.storageFetch) : this.local);
    shelf.db.exec("CREATE TABLE IF NOT EXISTS file_storage (id TEXT PRIMARY KEY REFERENCES item_files(id) ON DELETE CASCADE, driver TEXT NOT NULL CHECK(driver IN ('local','s3')))");
    this.caps = { ...FILE_CAPS, ...options.caps }; this.now = options.now ?? Date.now; this.source = options.source ?? {}; this.storageFetch = options.storageFetch ?? fetch; this.spoolDir = options.spoolDir ?? process.env.TABOR_FILES_SPOOL ?? tmpdir();
  }
  enabled(): void { if (!this.driver) throw new ShelfError("files-off", "files are off"); }
  private transaction<T>(fn: () => T): T {
    this.shelf.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.shelf.db.exec("COMMIT"); return r; }
    catch (e) { this.shelf.db.exec("ROLLBACK"); throw e; }
  }
  private usage(): number {
    const db = this.shelf.db;
    return Number((db.prepare("SELECT coalesce(sum(bytes),0) n FROM item_files").get() as { n: number }).n)
      + Number((db.prepare("SELECT coalesce(sum(reserved),0) n FROM file_uploads").get() as { n: number }).n);
  }
  uploadLink(actor: Actor, item: string, base: string): { uploadUrl: string; expiresAt: string } {
    this.enabled(); this.shelf.fileWrite(actor, item);
    const token = randomBytes(32).toString("base64url"), expires = this.now() + 15 * 60_000;
    this.shelf.db.prepare("DELETE FROM file_upload_links WHERE expires_at<=?").run(this.now());
    this.shelf.db.prepare("INSERT INTO file_upload_links VALUES(?,?,?,?)").run(hash(token), item, actor.keyName, expires);
    return { uploadUrl: `${base}/v1/items/${item}/files/upload/${token}`, expiresAt: new Date(expires).toISOString() };
  }
  claim(item: string, token: string): Actor {
    this.enabled();
    const row = this.shelf.db.prepare("DELETE FROM file_upload_links WHERE token_hash=? AND item_id=? AND expires_at>? RETURNING key_name").get(hash(token), item, this.now()) as { key_name: string } | undefined;
    const actor = row ? this.shelf.actorFor(row.key_name) : null;
    if (!actor) throw new ShelfError("not-found", "upload link: not found or expired");
    this.shelf.fileWrite(actor, item);
    return actor;
  }
  async fromUrl(actor: Actor, item: string, url: string): Promise<ShelfFile> {
    this.enabled(); this.shelf.fileWrite(actor, item);
    if (typeof url !== "string" || url.length > 4096) throw new ShelfError("invalid", "url: a public http(s) URL");
    let response: Response;
    try { response = await guardedStream(url, this.source); }
    catch (e) { throw new ShelfError("invalid-url", e instanceof EnrichError && e.code === "fetch-blocked" ? "url: public addresses only" : "url: could not fetch file"); }
    return this.attach(actor, item, response.body, url);
  }
  async attach(actor: Actor, item: string, body: ReadableStream<Uint8Array> | null, source: string | null = null): Promise<ShelfFile> {
    this.enabled(); this.shelf.fileWrite(actor, item);
    if (!body) throw new ShelfError("unsupported-type", "file: unsupported signature");
    const db = this.shelf.db, id = ulid(this.now());
    checkFree(this.driver!, 1);
    try { this.transaction(() => {
      const day = new Date(this.now()).toISOString().slice(0,10);
      const count = (db.prepare("SELECT count(*) n FROM file_uploads WHERE key_name=? AND day=?").get(actor.keyName, day) as { n: number }).n;
      if (count >= this.caps.daily) throw new ShelfError("rate-limited", "at most 50 attaches per key per UTC day");
      if (this.usage() >= this.caps.bucket) throw new ShelfError("storage-full", "shelf storage full");
      db.prepare("INSERT INTO file_uploads(id,key_name,day) VALUES(?,?,?)").run(id, actor.keyName, day);
    }); } catch (e) { void body.cancel().catch(() => {}); throw e; }
    const reader = body.getReader();
    let key: string | undefined, bytes = 0, fault: unknown, spool: string | undefined;
    try {
      const head = Buffer.alloc(12);
      let length = 0, pending: Uint8Array | undefined;
      while (length < 12) {
        const r = await reader.read();
        if (r.done) break;
        const n = Math.min(12-length, r.value.length);
        head.set(r.value.subarray(0,n), length); length += n;
        if (n < r.value.length) pending = r.value.subarray(n);
      }
      const type = fileType(head.subarray(0,length));
      if (!type) throw new ShelfError("unsupported-type", "file: unsupported signature");
      key = `items/${item}/${id}.${type.ext}`;
      const sha = createHash("sha256"), self = this;
      async function* chunks() {
        let chunk: Uint8Array | undefined = head.subarray(0,length);
        for (;;) {
          if (chunk) for (let offset = 0; offset < chunk.length; offset += 64 * 1024) {
            const part = chunk.subarray(offset, offset + 64 * 1024);
            bytes += part.length;
            if (bytes > self.caps.file) throw new ShelfError("too-big", "file: at most 500 MB");
            self.transaction(() => {
              if (self.usage() + part.length > self.caps.bucket) throw new ShelfError("storage-full", "shelf storage full");
              db.prepare("UPDATE file_uploads SET reserved=reserved+? WHERE id=?").run(part.length, id);
            });
            checkFree(self.driver!, part.length * 2);
            sha.update(part); yield part;
          }
          if (pending) { chunk = pending; pending = undefined; }
          else { const r = await reader.read(); if (r.done) break; chunk = r.value; }
        }
      }
      // Spool to disk (bounded memory, checks run per chunk), then PUT with a known length.
      mkdirSync(this.spoolDir, { recursive: true, mode: 0o700 });
      spool = join(this.spoolDir, `tabor-upload-${id}`);
      await pipeline(Readable.from(chunks()), createWriteStream(spool, { flags: "wx", mode: 0o600 }));
      checkFree(this.driver!, bytes);
      await this.driver!.put(key, spool, type.mime, bytes);
      // Recheck visibility and the live key after the stream: revocation cannot finish an attachment.
      const live = this.shelf.actorFor(actor.keyName);
      if (!live) throw new ShelfError("forbidden", "key revoked");
      this.shelf.fileWrite(live, item);
      const added_at = new Date(this.now()).toISOString();
      this.transaction(() => {
        db.prepare("INSERT INTO item_files VALUES(?,?,?,?,?,?,?,?,?)").run(id,item,key!,type.mime,bytes,sha.digest("hex"),source,actor.handle,added_at);
        db.prepare("INSERT INTO file_storage VALUES(?,?)").run(id, this.driver!.kind);
        db.prepare("UPDATE file_uploads SET reserved=0 WHERE id=?").run(id);
      });
      return { id, mime: type.mime, bytes, url: `/f/${id}`, added_by: actor.handle, added_at };
    } catch (e) {
      // A failed/aborted PUT can leave an object with an ambiguous completion; always attempt cleanup.
      if (key) await this.driver!.del(key).catch(() => {});
      const error = fault ?? e;
      if (error instanceof ShelfError) throw error;
      throw new ShelfError("file-storage", "file storage unavailable");
    } finally {
      void reader.cancel().catch(() => {});
      if (spool) rmSync(spool, { force: true });
      db.prepare("UPDATE file_uploads SET reserved=0 WHERE id=?").run(id);
    }
  }
  private driverFor(kind: string | null): StorageDriver {
    const driver = kind === 'local' ? this.local ?? (this.driver?.kind === 'local' ? this.driver : undefined)
      : this.config ? s3Storage(this.config, this.storageFetch) : this.driver?.kind === 's3' ? this.driver : undefined;
    if (!driver) throw new ShelfError('file-storage', 'configure the storage holding this file');
    return driver;
  }
  read(actor: Actor | null, id: string, range?: string): string | Response | null {
    this.enabled();
    const row = this.shelf.db.prepare("SELECT item_id,r2_key,mime,(SELECT driver FROM file_storage WHERE id=item_files.id) driver FROM item_files WHERE id=?").get(id) as { item_id: string; r2_key: string; mime: string; driver: string | null } | undefined;
    if (!row || !actor) return null;
    try { if (!this.shelf.get({ actor, id: row.item_id })) return null; } catch { return null; }
    return this.driverFor(row.driver).read(row.r2_key, row.mime, range);
  }
  async delete(actor: Actor, item: string, id: string): Promise<void> {
    this.enabled();
    if (actor.handle !== this.shelf.ownerHandle || !actor.scopes.includes("shelf:owner") || !this.shelf.actorFor(actor.keyName)) throw new ShelfError("forbidden", "owner only");
    const row = this.shelf.db.prepare("SELECT r2_key,(SELECT driver FROM file_storage WHERE id=item_files.id) driver FROM item_files WHERE id=? AND item_id=?").get(id,item) as { r2_key: string; driver: string | null } | undefined;
    if (!row) throw new ShelfError("not-found", "file: not found");
    try { await this.driverFor(row.driver).del(row.r2_key); } catch { throw new ShelfError("file-storage", "file storage unavailable"); }
    this.shelf.db.prepare("DELETE FROM item_files WHERE id=?").run(id);
  }
}
