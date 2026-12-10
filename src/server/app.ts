// The shelf's HTTP server (spec part 3): Hono, like owner-services.
//   POST /mcp                  MCP over JSON-RPC (src/server/mcp.ts): bearer keys, 120 requests a minute per key,
//                              batches of up to 20, GET and DELETE answer 405 with Allow: POST.
//   POST /v1/save              his one-gesture save (the Helium extension, the iOS Shortcut): {url | text, note?, for?,
//                              tags?} -> {outcome, id?, state, message}. With ?reply=text (or Accept: text/plain) the
//                              answer is only the message line, as text/plain, and text with no url but a link in it
//                              saves the first link. CORS only for the origins in TABOR_CORS_ORIGINS.
// Shared package documentation.
//                              images?} -> 201 {id, url}. Any key the store lets save pages (shelf:page, or a write key).
//   GET  /v1/health            no key, no data: {ok, version, commit}.
//   GET  /v1/enrich/pending, POST /v1/enrich/:id, POST /v1/enrich/:id/vector
//                              the enrichment worker's hooks over HTTP, for a worker on another machine; only a key
//                              holding shelf:enrich reaches them.
// Everything, his page included, sits under the base path (TABOR_BASE_PATH, e.g. /shelf -> /shelf/mcp, /shelf/v1/save,
// /shelf/); "" serves from the root. With a base path set, a request outside it answers 404.
// The server holds no rule of its own: the store decides who may do what. Every tool call and REST call logs one line
// {kind, tool, key, ok, ms, at}; a refused request logs {kind, method, path, status, auth, ua, at}, at most 30 a minute.
// Never an argument, a body, a header value or a key.
import { storageOptions } from "../setup/config.ts";
import { ItemFiles, fileConfig, type FilesOptions } from "../store/files.ts";
import { getCookie } from "hono/cookie";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { tools as contractTools } from "../generated/contract.ts";
import { PROTOTYPE_REQUEST_BYTES, type PageRecord } from "../store/page-doc.ts";
import { MEDIA_BYTES } from "../store/media.ts";
import { normalizeUrl, ShelfError, type Actor, type Shelf } from "../store/index.ts";
import { saveOne, savePage, type MentionQueue, type ToolContext } from "../tools/index.ts";
import { thirdParty } from "../tools/third-party.ts";
import { toPending } from "./enrich-store.ts";
import { handleRpc, malformed, type RpcRequest, type RpcResponse } from "./mcp.ts";
import { RateLimit } from "./rate.ts";
import { COOKIE, checkBasePath, createPage, type Page } from "./page/index.ts";
import type { ShelfResolver } from "./resolve.ts";
import { bearerToken } from "./auth.ts";

const RATE_PER_MINUTE = 120;
const BATCH_MAX = 20;
const REFUSED_LOG_PER_MINUTE = 30;
const MCP_BODY_MAX = 1024 * 1024;
const REST_BODY_MAX = 64 * 1024;
/** A page's body is up to 100,000 characters: as JSON that is at most this many bytes (the MCP tool's own cap). */
const PAGE_BODY_BYTES = 512 * 1024;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

interface LogLine { [k: string]: unknown }

export interface ServerDeps {
  files?: FilesOptions | undefined;
  setup?: { agentKeyFile: string; storage: string; publicUrl?: string | undefined } | undefined;
  shelf: Shelf;
  version: string;
  /** The commit the image was built from (TABOR_COMMIT), answered on /v1/health. Default "unknown". */
  commit?: string | undefined;
  /** The path everything is served under ("/shelf"), or "" (the default) for the root. */
  basePath?: string | undefined;
  mentions: MentionQueue;
  resolver?: ShelfResolver | undefined;
  /** Origins /v1/save answers CORS for, exactly as written; `chrome-extension://*` allows any extension. None by default. */
  corsOrigins?: readonly string[] | undefined;
  ratePerMinute?: number | undefined;
  /** The embedder vectors must match on /v1/enrich/:id/vector (model name and dims), the one meaning search uses. */
  embedder?: { model: string; dims: number } | undefined;
  onSaved?: (() => void) | undefined;
  /** The shelf's public address, base path included (TABOR_PUBLIC_URL): a page's link starts with it. Unset, a link
   *  starts with the request's own origin and the base path. */
  publicUrl?: string | undefined;
  /** A ticket's page on the Hive with {key} for the key (TABOR_TICKET_URL), for a page's ticket link; unset, the ticket
   *  shows as text. */
  ticketUrl?: string | undefined;
  now?: (() => number) | undefined;
  log?: ((line: LogLine) => void) | undefined;
}

function authKind(header: string | undefined, known: boolean): "none" | "bearer-ok" | "bearer-unknown" | "bearer-empty" | "other-scheme" {
  if (!header) return "none";
  if (!/^Bearer(\s|$)/i.test(header)) return "other-scheme";
  if (!header.slice(6).trim()) return "bearer-empty";
  return known ? "bearer-ok" : "bearer-unknown";
}

/** Whether a request's Origin is on the allowlist: exact entries, or `chrome-extension://*` for any extension id. */
export function originAllowed(origin: string | undefined, allow: readonly string[]): boolean {
  if (!origin) return false;
  return allow.some((a) => a === origin || (a === "chrome-extension://*" && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)));
}

const errBody = (code: string, message: string) => ({ error: { code, message } });
const STATUS: Record<string, 400 | 403 | 404 | 413 | 415 | 429 | 503 | 507> = { "files-off": 503, "file-storage": 503, "unsupported-type": 415, "storage-full": 507, forbidden: 403, "not-found": 404, "no-embedder": 503, "too-big": 413, "rate-limited": 429 };

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const saveSchema = contractTools.find((t) => t.name === "shelf_save")!.inputSchema as { properties: Record<string, unknown> };
const REST_SAVE_KEYS = ["url", "text", "note", "for", "tags"] as const;
const restSaveValid = addFormats(new Ajv2020({ strict: false })).compile({
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(REST_SAVE_KEYS.map((k) => [k, saveSchema.properties[k]])),
});
/** POST /v1/pages takes exactly shelf_page_save's arguments. */
const restPageValid = addFormats(new Ajv2020({ strict: false })).compile(contractTools.find((t) => t.name === "shelf_page_save")!.inputSchema);

/** Whether a /v1/save request asks for the plain reply: `?reply=text`, or an Accept that names text/plain and not JSON.
 * The iOS Shortcut uses the query: its URL field is a text field known to survive import on iOS 27 (APP-34). */
function wantsPlain(c: Context): boolean {
  if (c.req.query("reply") === "text") return true;
  const accept = (c.req.header("accept") ?? "").toLowerCase();
  return /\btext\/plain\b/.test(accept) && !/\bapplication\/json\b/.test(accept);
}

/** The first http(s) link in a piece of shared text that normalizes as a web link, or null. Trailing punctuation that
 * reads as the sentence's (a full stop, a closing quote, a bracket with no opening one in the link) is not part of it. */
export function firstLink(text: string): string | null {
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/gi)) {
    let link = m[0];
    for (;;) {
      const t = link.replace(/[.,;:!?'\u2019\u201d\u00bb]+$/, "");
      const close = t.at(-1);
      const open = close === ")" ? "(" : close === "]" ? "[" : null;
      const trimmed = open && t.split(open).length < t.split(close!).length ? t.slice(0, -1) : t;
      if (trimmed === link) break;
      link = trimmed;
    }
    try {
      normalizeUrl(link);
      return link;
    } catch {
      continue;
    }
  }
  return null;
}

export function createApp(deps: ServerDeps): Hono & { page: Page } {
  const basePath = checkBasePath(deps.basePath);
  const root = new Hono();
  // Routes are written from the base: app.post("/mcp") answers at /shelf/mcp. They share root's router.
  const app = basePath ? root.basePath(basePath) : root;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: LogLine) => console.log(JSON.stringify(line)));
  const at = () => new Date(now()).toISOString();
  const diskDb = deps.shelf.db.location();
  const defaults = deps.files ?? (diskDb ? storageOptions(process.env, diskDb, log) : { config: fileConfig(process.env, log) });
  const files = new ItemFiles(deps.shelf, { ...defaults, now });
  const limiter = new RateLimit(deps.ratePerMinute ?? RATE_PER_MINUTE, now);
  const refusedLog = new RateLimit(REFUSED_LOG_PER_MINUTE, now);
  const cors = deps.corsOrigins ?? [];
  const clean = (v: string | undefined, max: number) => (v ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, max) || null;

  const refused = (c: Context, status: number, auth: ReturnType<typeof authKind>) => {
    if (!refusedLog.take("refused")) return;
    log({ kind: "shelf_refused", method: c.req.method, path: c.req.path.slice(0, 40), status, auth, ua: clean(c.req.header("user-agent"), 120), at: at() });
  };

  /** The caller's actor, or a 401/429 response. A refused request is logged without its key. With `plain`, the
   * refusal is one readable line as text/plain (the iOS Shortcut shows it as is). */
  const authorize = (c: Context, plain = false): Actor | Response => {
    const h = c.req.header("authorization");
    const token = bearerToken(h);
    const actor = token ? deps.shelf.authenticate(token) : null;
    if (!actor) {
      refused(c, 401, authKind(h, false));
      c.header("www-authenticate", 'Bearer realm="tabor-shelf"');
      if (plain) return c.text(token ? "Couldn't save: the key was not accepted" : "Couldn't save: no key was sent", 401);
      return c.json(errBody("unauthorized", token ? "unknown or revoked key" : "send Authorization: Bearer <key>"), 401);
    }
    if (!limiter.take(actor.keyName)) {
      refused(c, 429, "bearer-ok");
      c.header("retry-after", "60");
      if (plain) return c.text("Couldn't save: too many saves this minute, try again in a minute", 429);
      return c.json(errBody("rate-limited", `at most ${deps.ratePerMinute ?? RATE_PER_MINUTE} requests a minute`), 429);
    }
    return actor;
  };

  /** Where a page's link starts: the public address, else this request's origin and the base path. */
  const pageBase = (c: Context) => deps.publicUrl?.trim().replace(/\/+$/, "") || `${new URL(c.req.url).origin}${basePath}`;
  const mediaBases = (c: Context) => [pageBase(c), `${new URL(c.req.url).origin}${basePath}`];
  const toolContext = (actor: Actor, c: Context): ToolContext => ({
    shelf: deps.shelf, actor, mentions: deps.mentions, resolver: deps.resolver, onSaved: deps.onSaved,
    pageUrl: (id) => `${pageBase(c)}/p/${id}`,
    mediaBases: mediaBases(c),
    files, fileBase: pageBase(c),
  });

  // ---------------------------------------------------------------- MCP

  const mcpLimit = bodyLimit({ maxSize: MCP_BODY_MAX, onError: (c) => c.json(errBody("too-big", "requests are at most 1 MB"), 413) });
  app.post("/mcp", mcpLimit, async (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      refused(c, 400, "bearer-ok");
      return c.json(fail(-32700, "parse error"), 400);
    }
    const ctx = toolContext(actor, c);
    const one = (msg: unknown) => handleRpc(ctx, deps.version, msg as RpcRequest, (line) => log({ kind: "shelf_call", tool: line.tool, key: actor.keyName, ok: line.ok, ms: line.ms, at: at() }), now);
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > BATCH_MAX) {
        refused(c, 400, "bearer-ok");
        return c.json(fail(-32600, body.length ? `a batch holds at most ${BATCH_MAX} messages` : "an empty batch is not a request"), 400);
      }
      const out: RpcResponse[] = [];
      for (const m of body) {
        const r = await one(m);
        if (r) out.push(r);
      }
      return out.length ? c.json(out) : c.body(null, 202);
    }
    const r = await one(body);
    if (!r) return c.body(null, 202);
    return c.json(r, malformed(body) ? 400 : 200);
  });
  app.on(["GET", "DELETE"], "/mcp", (c) => {
    refused(c, 405, authKind(c.req.header("authorization"), false));
    c.header("allow", "POST");
    return c.json(errBody("method-not-allowed", "this MCP server answers POST only (no SSE stream)"), 405);
  });

  // ---------------------------------------------------------------- REST: health and save

  app.get("/v1/health", (c) => c.json({ ok: true, version: deps.version, commit: deps.commit || "unknown" }));

  app.use("/v1/save", async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = originAllowed(origin, cors);
    if (c.req.method === "OPTIONS") {
      if (!allowed) return c.body(null, 403);
      return c.body(null, 204, {
        "access-control-allow-origin": origin!,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
        vary: "Origin",
      });
    }
    await next();
    if (allowed) {
      c.res.headers.set("access-control-allow-origin", origin!);
      c.res.headers.append("vary", "Origin");
    }
  });

  const restLimit = bodyLimit({ maxSize: REST_BODY_MAX, onError: (c) => c.json(errBody("too-big", "requests are at most 64 KB"), 413) });
  const saveLimit = bodyLimit({
    maxSize: REST_BODY_MAX,
    onError: (c) => (wantsPlain(c) ? c.text("Couldn't save: that is too much to save at once", 413) : c.json(errBody("too-big", "requests are at most 64 KB"), 413)),
  });
  app.post("/v1/save", saveLimit, async (c) => {
    const plain = wantsPlain(c);
    // The key first, so an empty POST tests a key without saving: 401 for a bad one, 400 for a good one.
    const actor = authorize(c, plain);
    if (actor instanceof Response) return actor;
    const started = now();
    const done = (ok: boolean) => log({ kind: "shelf_call", tool: "rest_save", key: actor.keyName, ok, ms: Math.max(0, now() - started), at: at() });
    // `message` is a ready line for a notification, so a client like the iOS Shortcut shows it as is and needs no
    // comparison of its own (a text comparison imported empty on iOS 27, APP-34). In plain mode it is the whole answer.
    // JSON keeps its shape: `message` rides along with the store's refusals only, as before.
    const refuse = (code: string, message: string, line: string, status: 400 | 403 | 404 | 413 | 415 | 429 | 500 | 503 | 507, withLine = false) =>
      plain ? c.text(line.slice(0, 200), status) : c.json({ ...errBody(code, message), ...(withLine ? { message: line.slice(0, 200) } : {}) }, status);
    const raw = await c.req.text();
    let body: unknown;
    try {
      body = raw.trim() ? JSON.parse(raw) : undefined;
    } catch {
      body = undefined;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      done(false);
      return refuse("invalid", "send JSON: {url or text, note?, for?, tags?}", "Couldn't save: nothing to save came through", 400);
    }
    // An empty note, url or text, or an empty for or tags list, means none.
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (v === "" || v === null || (Array.isArray(v) && v.length === 0)) continue;
      args[k] = v;
    }
    if (!restSaveValid(args)) {
      done(false);
      const e = restSaveValid.errors?.[0];
      const message = `${e?.instancePath ? e.instancePath.slice(1) : "body"}: ${e?.message ?? "invalid"}`.slice(0, 300);
      return refuse("invalid", message, `Couldn't save: ${message}`, 400);
    }
    // In plain mode (the iOS Shortcut), shared text with a link in it saves its first link, so the Shortcut needs no
    // link detection of its own. The rest of the text is not kept; the note stays what was sent. JSON clients keep
    // text as text: a Helium 'Save idea' that mentions a link stays an idea.
    if (plain && args.url === undefined && typeof args.text === "string") {
      const link = firstLink(args.text);
      if (link) {
        args.url = link;
        delete args.text;
      }
    }
    try {
      const r = await saveOne(toolContext(actor, c), args);
      done(true);
      const item = "item" in r ? r.item : undefined;
      const message = r.outcome === "already-saved" ? "Already on your shelf" : "Saved to your shelf";
      if (plain) return c.text(message);
      return c.json({ outcome: r.outcome, ...(item ? { id: item.id } : {}), state: item?.state ?? "suggested", message });
    } catch (err) {
      done(false);
      if (err instanceof ShelfError) return refuse(err.code, err.message, `Couldn't save: ${err.message}`, STATUS[err.code] ?? 400, true);
      console.error(JSON.stringify({ kind: "shelf_save_error", error: err instanceof Error ? err.name : "unknown" }));
      return refuse("internal", "something went wrong in the shelf", "Couldn't save: something went wrong in the shelf", 500);
    }
  });

  // Item files have raw streaming bodies; the JSON body limit must never consume them.
  const fileError = (c: Context, error: unknown) => {
    if (error instanceof ShelfError) return c.json(errBody(error.code, error.message), STATUS[error.code] ?? 400);
    return c.json(errBody("file-storage", "file storage unavailable"), 503);
  };
  const fileActor = (c: Context): Actor | Response => {
    try { files.enabled(); } catch (e) { return fileError(c, e); }
    return authorize(c);
  };
  app.get("/v1/items/:id", (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try {
      const item = deps.shelf.get({ actor, id: c.req.param("id") });
      c.header("cache-control", "no-store");
      return item ? c.json(item) : c.json(errBody("not-found", "item: not found"), 404);
    } catch (e) { return fileError(c, e); }
  });
  app.post("/v1/items/:id/files", async (c) => {
    const actor = fileActor(c);
    if (actor instanceof Response) return actor;
    try { return c.json(await files.attach(actor, c.req.param("id"), c.req.raw.body), 201); }
    catch (e) { return fileError(c, e); }
  });
  app.use("/v1/items/:id/files/*", async (c, next) => {
    try { files.enabled(); } catch (e) { return fileError(c, e); }
    await next();
  });
  app.post("/v1/items/:id/files/from-url", restLimit, async (c) => {
    const actor = fileActor(c);
    if (actor instanceof Response) return actor;
    try {
      let body: unknown;
      try { body = await c.req.json(); } catch { throw new ShelfError("invalid", "send JSON: {url}"); }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "url")) throw new ShelfError("invalid", "send JSON: {url}");
      return c.json(await files.fromUrl(actor, c.req.param("id"), (body as { url: string }).url), 201);
    } catch (e) { return fileError(c, e); }
  });
  app.post("/v1/items/:id/files/upload-link", (c) => {
    const actor = fileActor(c);
    if (actor instanceof Response) return actor;
    try { c.header("cache-control", "no-store"); return c.json(files.uploadLink(actor, c.req.param("id"), pageBase(c)), 201); }
    catch (e) { return fileError(c, e); }
  });
  app.put("/v1/items/:id/files/upload/:token", async (c) => {
    try {
      const actor = files.claim(c.req.param("id"), c.req.param("token"));
      return c.json(await files.attach(actor, c.req.param("id"), c.req.raw.body), 201);
    } catch (e) { return fileError(c, e); }
  });
  app.delete("/v1/items/:id/files/:file", async (c) => {
    const actor = fileActor(c);
    if (actor instanceof Response) return actor;
    try { await files.delete(actor, c.req.param("id"), c.req.param("file")); return c.body(null, 204); }
    catch (e) { return fileError(c, e); }
  });
  app.get("/f/:id", (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    try {
      const session = page.sessions.get(getCookie(c, COOKIE));
      const token = bearerToken(c.req.header("authorization"));
      const actor = session?.actor ?? (token ? deps.shelf.authenticate(token) : null);
      const url = files.read(actor, c.req.param("id"), c.req.header("range"));
      if (url instanceof Response) return url;
      return url ? c.redirect(url, 302) : c.json(errBody("not-found", "file: not found"), 404);
    } catch (e) { return fileError(c, e); }
  });

  // ---------------------------------------------------------------- REST: pages (APP-72)

  // A comparison's summary lists its providers (page-summary providers[], contracts 0.12.1): the page's own, then each
  // option's, in order, with no repeats, at most 3. Other types leave it out.
  const providersOf = (p: PageRecord): string[] | undefined => {
    if (p.type !== "comparison" || !p.doc) return undefined;
    const options = ((p.doc as any).body?.options ?? []) as Array<{ provider?: string }>;
    const list = [p.provider, ...options.map((o) => o.provider)].filter((v): v is string => typeof v === "string");
    return [...new Set(list)].slice(0, 3);
  };
  const summary = (p: PageRecord, c: Context) => {
    const { doc: _doc, ...meta } = p;
    const providers = providersOf(p);
    return { ...meta, url: `${pageBase(c)}/p/${p.id}`, ...(p.version > 1 ? { republishedAt: p.updatedAt } : {}), ...(providers ? { providers } : {}) };
  };
  const pageError = (c: Context, err: unknown) => {
    if (err instanceof ShelfError) return c.json(errBody(err.code, err.message), STATUS[err.code] ?? 400);
    console.error(JSON.stringify({ kind: "shelf_page_error", error: err instanceof Error ? err.name : "unknown" }));
    return c.json(errBody("internal", "something went wrong in the shelf"), 500);
  };
  const pageBodyLimit = bodyLimit({ maxSize: PROTOTYPE_REQUEST_BYTES, onError: (c) => c.json(errBody("too-big", "prototype requests are at most 2.5 MB"), 413) });
  app.post("/v1/media", bodyLimit({ maxSize: MEDIA_BYTES, onError: (c) => c.json(errBody("too-big", "image: at most 2 MB"), 413) }), async (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try {
      const contentType = c.req.header("content-type");
      const { id } = deps.shelf.uploadMedia({ actor, bytes: new Uint8Array(await c.req.arrayBuffer()), ...(contentType === undefined ? {} : { contentType }) });
      return c.json({ id, url: `${pageBase(c)}/m/${id}` }, 201);
    } catch (err) {
      if (err instanceof ShelfError && err.code === "rate-limited") c.header("retry-after", "3600");
      return pageError(c, err);
    }
  });
  const publishPage = async (c: Context, id?: string) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    const started = now();
    const done = (ok: boolean) => log({ kind: "shelf_call", tool: id ? "rest_page_republish" : "rest_page", key: actor.keyName, ok, ms: Math.max(0, now() - started), at: at() });
    const raw = await c.req.text();
    let body: any;
    try { body = JSON.parse(raw); } catch { body = undefined; }
    if (Buffer.byteLength(raw) > PROTOTYPE_REQUEST_BYTES || (body?.type !== "prototype" && Buffer.byteLength(raw) > PAGE_BODY_BYTES)) {
      done(false);
      return c.json(errBody("too-big", body?.type === "prototype" ? "prototype requests are at most 2.5 MB" : "a non-prototype page request is at most 512 KB"), 413);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      done(false);
      return c.json(errBody("invalid", "page: send a JSON page document"), 400);
    }
    try {
      if (id !== undefined && !ULID.test(id)) throw new ShelfError("invalid", "id: a page id");
      if (body.type !== undefined) {
        const p = deps.shelf.saveTypedPage({ actor, page: body, mediaBases: mediaBases(c), ...(id ? { id } : {}) });
        done(true);
        return c.json(summary(p, c), id ? 200 : 201);
      }
      if (!restPageValid(body)) {
        const e = restPageValid.errors?.[0];
        throw new ShelfError("invalid", `${e?.instancePath?.slice(1) || e?.params.missingProperty || "body"}: ${e?.message ?? "invalid"}`.slice(0, 300));
      }
      if (id) {
        deps.shelf.savePage({ ...(body as unknown as Parameters<Shelf["savePage"]>[0]), actor, id, mediaBases: mediaBases(c) });
        done(true);
        return c.json(summary(deps.shelf.getPage({ actor, id })!, c));
      }
      const r = savePage(toolContext(actor, c), body as Record<string, unknown>);
      done(true);
      return c.json(r, 201);
    } catch (err) {
      done(false);
      return pageError(c, err);
    }
  };
  app.post("/v1/pages", pageBodyLimit, (c) => publishPage(c));
  app.put("/v1/pages/:id", pageBodyLimit, (c) => publishPage(c, c.req.param("id")));
  app.get("/v1/pages/:id", (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    c.header("cache-control", "no-store");
    try {
      const p = deps.shelf.getPage({ actor, id: c.req.param("id"), summaries: true });
      if (!p) return c.json(errBody("not-found", "page: not found"), 404);
      return c.json(summary(p, c));
    } catch (err) { return pageError(c, err); }
  });
  app.get("/v1/pages", (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    c.header("cache-control", "no-store");
    try {
      return c.json({ pages: deps.shelf.listPages({ actor, ticket: c.req.query("ticket") ?? "", summaries: true }).map((p) => summary(p, c)) });
    } catch (err) { return pageError(c, err); }
  });

  // ---------------------------------------------------------------- enrichment over HTTP (shelf:enrich only)

  const enrichActor = (c: Context): Actor | Response => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    if (!actor.scopes.includes("shelf:enrich")) {
      refused(c, 403, "bearer-ok");
      return c.json(errBody("forbidden", "the enrichment routes need a shelf:enrich key"), 403);
    }
    return actor;
  };
  const enrichLog = (op: string, actor: Actor, ok: boolean, started: number) => log({ kind: "shelf_enrich", op, key: actor.keyName, ok, ms: Math.max(0, now() - started), at: at() });
  const enrichError = (c: Context, err: unknown) => {
    if (err instanceof ShelfError) return c.json(errBody(err.code, err.message), STATUS[err.code] ?? 400);
    console.error(JSON.stringify({ kind: "shelf_enrich_error", error: err instanceof Error ? err.name : "unknown" }));
    return c.json(errBody("internal", "something went wrong in the shelf"), 500);
  };
  const jsonBody = async (c: Context): Promise<Record<string, unknown> | null> => {
    try {
      const b = JSON.parse(await c.req.text()) as unknown;
      return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  app.get("/v1/enrich/pending", (c) => {
    const actor = enrichActor(c);
    if (actor instanceof Response) return actor;
    const started = now();
    const q = c.req.query("limit");
    const limit = q === undefined ? 10 : Number(q);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return c.json(errBody("invalid", "limit: 1 to 50"), 400);
    try {
      const items = deps.shelf.pendingEnrichment(limit).map(toPending);
      enrichLog("pending", actor, true, started);
      return c.json({ items, thirdParty: thirdParty(["title", "notes"]) });
    } catch (err) {
      enrichLog("pending", actor, false, started);
      return enrichError(c, err);
    }
  });

  app.post("/v1/enrich/:id", restLimit, async (c) => {
    const actor = enrichActor(c);
    if (actor instanceof Response) return actor;
    const started = now();
    const id = c.req.param("id");
    const b = await jsonBody(c);
    if (!ULID.test(id) || !b) {
      enrichLog("set", actor, false, started);
      return c.json(errBody("invalid", "an item id and a JSON object"), 400);
    }
    const patch = Object.fromEntries(["state", "title", "description", "classifiers", "model", "error"].filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
    try {
      const item = deps.shelf.setEnrichment(id, patch as unknown as Parameters<Shelf["setEnrichment"]>[1]);
      enrichLog("set", actor, true, started);
      return c.json({ ok: true, state: item.enrichment.state });
    } catch (err) {
      enrichLog("set", actor, false, started);
      return enrichError(c, err);
    }
  });

  app.post("/v1/enrich/:id/vector", restLimit, async (c) => {
    const actor = enrichActor(c);
    if (actor instanceof Response) return actor;
    const started = now();
    const id = c.req.param("id");
    const b = await jsonBody(c);
    const refuse = (code: string, message: string, status: 400 | 409 | 503 = 400) => {
      enrichLog("vector", actor, false, started);
      return c.json(errBody(code, message), status);
    };
    if (!ULID.test(id) || !b) return refuse("invalid", "an item id and a JSON object");
    if (!deps.embedder) return refuse("no-embedder", "this server has no embedder to match vectors against", 503);
    if (b.model !== deps.embedder.model || b.dims !== deps.embedder.dims) return refuse("embedder-mismatch", `vectors here are ${deps.embedder.model}, ${deps.embedder.dims} dims`, 409);
    if (typeof b.vector !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.vector)) return refuse("invalid", "vector: base64 of little-endian Float32 values");
    const buf = Buffer.from(b.vector, "base64");
    if (buf.length !== deps.embedder.dims * 4) return refuse("invalid", `vector: ${deps.embedder.dims} Float32 values`);
    const vec = new Float32Array(new Uint8Array(buf).buffer);
    try {
      deps.shelf.setVector(id, deps.embedder.model, vec);
      enrichLog("vector", actor, true, started);
      return c.json({ ok: true });
    } catch (err) {
      enrichLog("vector", actor, false, started);
      return enrichError(c, err);
    }
  });

  // ---------------------------------------------------------------- digest over HTTP: enrichment's pending / put pattern
  // A digest key can only take a lease, put a digest, or fail its own lease. Owner operations remain owner-only.
  const digestActor = (c: Context): Actor | Response => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    if (!actor.scopes.includes("shelf:digest")) return c.json(errBody("forbidden", "digest routes need shelf:digest"), 403);
    return actor;
  };
  const digestError = (c: Context, err: unknown) => err instanceof ShelfError && err.code === "conflict"
    ? c.json(errBody(err.code, err.message), 409) : enrichError(c, err);
  const digestLimit = bodyLimit({ maxSize: 2_000_000, onError: (c) => c.json(errBody("too-big", "digest requests are at most 2 MB"), 413) });
  app.get("/v1/digest/pending", (c) => {
    const actor = digestActor(c);
    if (actor instanceof Response) return actor;
    try {
      const items = deps.shelf.claimDigests(actor, Number(c.req.query("limit") ?? 1), Number(c.req.query("leaseMinutes") ?? 15));
      c.header("Cache-Control", "no-store");
      return c.json({ items });
    } catch (err) { return digestError(c, err); }
  });
  app.get("/v1/digest/auto", restLimit, (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try { return c.json(deps.shelf.digestAuto(actor)); }
    catch (err) { return digestError(c, err); }
  });
  app.post("/v1/digest/auto", restLimit, async (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try { return c.json(deps.shelf.setDigestAuto(actor, await jsonBody(c))); }
    catch (err) { return digestError(c, err); }
  });
  app.post("/v1/digest/:id", digestLimit, async (c) => {
    const actor = digestActor(c);
    if (actor instanceof Response) return actor;
    try { return c.json({ digest: await deps.shelf.putDigest(actor, c.req.param("id"), await jsonBody(c)) }); }
    catch (err) { return digestError(c, err); }
  });
  app.post("/v1/digest/:id/fail", restLimit, async (c) => {
    const actor = digestActor(c);
    if (actor instanceof Response) return actor;
    try { return c.json({ job: deps.shelf.failDigest(actor, c.req.param("id"), await jsonBody(c)) }); }
    catch (err) { return digestError(c, err); }
  });
  app.get("/v1/digest/jobs", (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try { return c.json({ jobs: deps.shelf.digestJobs(actor, c.req.query("state") as Parameters<Shelf["digestJobs"]>[1]) }); }
    catch (err) { return digestError(c, err); }
  });
  app.post("/v1/digest/:id/queue", restLimit, (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try { return c.json({ job: deps.shelf.queueDigest(actor, c.req.param("id")) }); }
    catch (err) { return digestError(c, err); }
  });
  app.post("/v1/digest/:id/edit", digestLimit, async (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try { return c.json({ digest: await deps.shelf.editDigest(actor, c.req.param("id"), await jsonBody(c)) }); }
    catch (err) { return digestError(c, err); }
  });
  app.get("/v1/digest/rules", (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try { return c.json({ rules: deps.shelf.digestRules(actor) }); }
    catch (err) { return digestError(c, err); }
  });
  app.post("/v1/digest/rules/:board", restLimit, async (c) => {
    const actor = authorize(c);
    if (actor instanceof Response) return actor;
    try {
      deps.shelf.setDigestRule(actor, c.req.param("board"), await jsonBody(c));
      return c.json({ rules: deps.shelf.digestRules(actor) });
    } catch (err) { return digestError(c, err); }
  });

  // The page writes its own routes under the base path, so it mounts on root.
  const page = createPage({ setup: deps.setup, shelf: deps.shelf, now, log, basePath, ticketUrl: deps.ticketUrl, fileOrigin: files.config ? new URL(files.config.endpoint).origin : undefined });
  root.route("/", page);

  return Object.assign(root, { page });
}

const fail = (code: number, message: string) => ({ jsonrpc: "2.0" as const, id: null, error: { code, message } });
