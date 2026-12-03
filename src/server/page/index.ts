// His shelf page (spec part 7, APP-23): server-rendered HTML behind his owner key, mounted in createApp.
//   GET  /                    the shelf: tabs To review (suggested), Shelf (kept), Tossed; search; filters
//   GET  /signin, POST /signin  one password field; only an owner key signs in; sets the session cookie
//   POST /signout             ends the session and clears the cookie
//   POST /review              {ids (1 to 100), action: keep | toss}: waits UNDO_MS, then the store's review
//   POST /review/undo         {token}: cancels a review still waiting
//   POST /visibility          {id, visibility}: the store's setVisibility
//   POST /proposal            {id, decision: approve | reject}: the store's approveProposal or rejectProposal (part 10)
//   GET  /p/:id               a page (APP-72): an agent's report, its Markdown rendered through an allow-list
//                             (markdown.ts); signed out, sign-in comes first and then comes back here
//   GET  /assets/shelf.css, /assets/shelf.js, and the kit's stylesheets (kit-css.ts): tokens.css, kit-mode.css,
//        kit-sdk.css, kit-button.css, kit-field.css
// Every path above sits under the base path (TABOR_BASE_PATH, e.g. /shelf; "" for the root): the page's links, forms,
// redirects, assets, the script's fetches and the session cookie's Path all carry it. With a base path, the bare base
// (/shelf) redirects to the page (/shelf/).
// Every POST needs a same-origin Origin header and the session's CSRF token (form field `csrf` or header
// `x-csrf-token`); sign-in uses a pre-session token instead. The page reads and writes only through the store's own
// calls with the actor his key made, so it can't show or do what the store wouldn't. JSON in (with a JSON answer), or a
// plain form (with a 303 back), so the page works without its script.
import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { bearerToken } from "../auth.ts";
import type { ItemType, ShelfItem, Topic } from "../../generated/types.ts";
import { ShelfError, type Actor, type Filters, type Shelf } from "../../store/index.ts";
import { RateLimit } from "../rate.ts";
import { PendingReviews } from "./pending.ts";
import { KIT_CSS } from "./kit-css.ts";
import { safeHref } from "./html.ts";
import { typedPage, frameDocument, FRAME_CSP } from "./typed.ts";
import { reportPage, signinPage, shelfPage, TABS, type PageTab, type ProposalView, type Tab } from "./render.ts";
import { newToken, sameToken, Sessions, SESSION_MS, type Session } from "./sessions.ts";

export const COOKIE = "tabor_session";
const PRE_COOKIE = "tabor_pre";
export const PAGE_SIZE = 50;
export const REVIEW_MAX = 100;
/** Sign-in tries a minute, for the whole server: one owner, so a guesser is slowed for everyone. */
const SIGNIN_PER_MINUTE = 10;
const WRITES_PER_MINUTE = 300;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HANDLE = /^[a-z][a-z0-9-]{1,31}$/;
const PLATFORMS = ["x.com", "youtube.com", "github.com", "instagram.com", "threads.com", "tiktok.com", "shelf"];

import { existsSync } from 'node:fs';
import { connectLine, home } from '../../setup/config.ts';
import { join } from 'node:path';

export interface PageDeps {
  setup?: { agentKeyFile: string; storage: string; publicUrl?: string | undefined } | undefined;
  fileOrigin?: string | undefined;
  shelf: Shelf;
  now?: (() => number) | undefined;
  log?: ((line: Record<string, unknown>) => void) | undefined;
  /** How long a keep or toss waits for undo. Default 5 s. */
  undoMs?: number | undefined;
  /** false in tests: pending reviews commit only on a page load, sign-out or flush. */
  timers?: boolean | undefined;
  /** The path every route, link and cookie sits under ("/shelf"), or "" for the root. Checked by checkBasePath. */
  basePath?: string | undefined;
  /** A ticket's Hive page with {key} for the key (TABOR_TICKET_URL): a page links its ticket there; unset, it's text. */
  ticketUrl?: string | undefined;
}

/** A base path is "" (the root) or "/seg[/seg...]": a leading slash, no trailing one, plain URL-safe segments. */
export function checkBasePath(raw: string | undefined): string {
  const v = raw ?? "";
  if (v === "") return "";
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(v) || /\/\.{1,2}(\/|$)/.test(v)) {
    throw new Error("TABOR_BASE_PATH must start with / and have no trailing slash (e.g. /shelf), or be empty for the root");
  }
  return v;
}

/** The page's CSP. A page (APP-72) may also load its own listed images: each by its exact origin and path. */
const cspWith = (images: readonly string[] = [], clips: readonly string[] = []) => [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", ["img-src 'self' data:", ...images].join(" "), "connect-src 'self'",
  ["media-src 'self'", ...clips].join(" "), "font-src 'self'", "form-action 'self'", "frame-ancestors 'none'", "frame-src 'self'", "base-uri 'none'", "object-src 'none'",
].join("; ");

/** A page's image as a CSP source: its origin and path (a source can't carry a query), or null when it isn't plain https. */
export function imageSource(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    const src = `${u.origin}${u.pathname}`;
    return /^https:\/\/[^\s;,'"]+$/.test(src) ? src : null;
  } catch {
    return null;
  }
}

/** A ticket's link from the pattern (TABOR_TICKET_URL, with {key}), when the result is plain http(s); else null. */
export function ticketHref(pattern: string | undefined, ticket: string): string | null {
  if (!pattern || !pattern.includes("{key}")) return null;
  return safeHref(pattern.replace("{key}", encodeURIComponent(ticket)));
}

const ASSETS: Record<string, { body: string; type: string }> = {
  "shelf.css": { body: readFileSync(new URL("./assets/shelf.css", import.meta.url), "utf8"), type: "text/css; charset=utf-8" },
  "shelf.js": { body: readFileSync(new URL("./assets/shelf.js", import.meta.url), "utf8"), type: "text/javascript; charset=utf-8" },
  ...Object.fromEntries(["typed.css", "typed.js"].map((name) => [name, { body: readFileSync(new URL(`./assets/${name}`, import.meta.url), "utf8"), type: name.endsWith("css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8" }])),
  ...Object.fromEntries(Object.entries(KIT_CSS).map(([name, body]) => [name, { body, type: "text/css; charset=utf-8" }])),
};

const errBody = (code: string, message: string) => ({ error: { code, message } });

/** localhost, 127.x and [::1] get a cookie without Secure (plain http in local mode); every other host gets Secure. */
export function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(hostname) || hostname === "[::1]" || hostname === "::1";
}

/** The public origin the shelf is reached at (TABOR_PUBLIC_URL), when set. Behind a proxy such as Tailscale Funnel the
 *  server may see 127.0.0.1 as its host, so the page trusts this origin for the Origin check and the Secure cookie. */
export function publicOrigin(env: Record<string, string | undefined> = process.env): URL | undefined {
  const v = env.TABOR_PUBLIC_URL?.trim();
  if (!v) return undefined;
  try {
    return new URL(v);
  } catch {
    return undefined;
  }
}

/** The request's Origin names this server's own host, or the configured public origin. A missing or "null" Origin is
 *  refused. */
export function sameOrigin(c: Context, pub: URL | undefined = publicOrigin()): boolean {
  const origin = c.req.header("origin");
  if (!origin || origin === "null") return false;
  try {
    const o = new URL(origin);
    if (pub && o.origin === pub.origin) return true;
    return o.host === new URL(c.req.url).host;
  } catch {
    return false;
  }
}

/** A path on this site, under the base path, to come back to after a form, or the page itself. */
function safeBack(v: unknown, base: string): string {
  const home = `${base}/`;
  return typeof v === "string" && /^\/(?![/\\])[^\s]*$/.test(v) && v.length < 2000 && v.startsWith(home) ? v : home;
}

export type Page = Hono & { pending: PendingReviews; sessions: Sessions; shutdown: () => number };

export function createPage(deps: PageDeps): Page {
  const app = new Hono();
  const shelf = deps.shelf;
  const base = checkBasePath(deps.basePath);
  /** A path on the page under the base path: at("/signin") is "/shelf/signin"; at("/") is "/shelf/". */
  const at = (path: string) => `${base}${path}`;
  const cookiePath = base || "/";
  const now = deps.now ?? Date.now;
  const write = deps.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  // Every page line carries its own time ("at", ISO, from now()), so review speed (APP-28 proof 3) can be read from a
  // log taken without docker's --timestamps. A review line's time is its commit, UNDO_MS after his click.
  const log = (line: Record<string, unknown>) => write(typeof line.kind === "string" && line.kind.startsWith("shelf_page") ? { ...line, at: new Date(now()).toISOString() } : line);
  const sessions = new Sessions(shelf, now);
  // Expired sessions are swept at start (the constructor) and hourly.
  const sweeper = deps.timers === false ? null : setInterval(() => {
    try { sessions.sweep(); } catch { /* the store closed: shutdown is under way */ }
  }, 3_600_000);
  sweeper?.unref?.();
  const pending = new PendingReviews({ shelf, now, undoMs: deps.undoMs, timers: deps.timers, log });
  const signinFails = new RateLimit(SIGNIN_PER_MINUTE, now);
  const writes = new RateLimit(WRITES_PER_MINUTE, now);

  const secure = (c: Context) => {
    const pub = publicOrigin();
    if (pub) return pub.protocol === "https:";
    return !isLocalHost(new URL(c.req.url).hostname);
  };
  const security = (c: Context, csp = cspWith(deps.fileOrigin ? [deps.fileOrigin] : [], deps.fileOrigin ? [deps.fileOrigin] : [])) => {
    c.header("content-security-policy", csp);
    c.header("x-content-type-options", "nosniff");
    // same-origin, not no-referrer: under no-referrer browsers send `Origin: null` on form posts, which the origin check refuses.
    c.header("referrer-policy", "same-origin");
    c.header("x-frame-options", "DENY");
    c.header("cache-control", "no-store");
  };
  const html = (c: Context, body: string, status: 200 | 400 | 403 | 404 | 429 = 200) => {
    security(c);
    return c.html(body, status);
  };

  const sessionOf = (c: Context): Session | null => sessions.get(getCookie(c, COOKIE));
  app.get(at("/m/:id"), (c) => {
    const session = sessionOf(c);
    const token = bearerToken(c.req.header("authorization"));
    const actor = session?.actor ?? (token ? shelf.authenticate(token) : null);
    const media = actor ? shelf.getMedia({ actor, id: c.req.param("id")!, ownerSession: !!session }) : null;
    if (!media) return c.body(null, 404, { "cache-control": "no-store" });
    return c.body(Buffer.from(media.bytes), 200, {
      "content-type": media.mime,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, max-age=86400",
      "cross-origin-resource-policy": "same-origin",
    });
  });
  const endSession = (c: Context, s: Session | null) => {
    if (s) {
      pending.flushSession(s);
      sessions.close(s);
    }
    deleteCookie(c, COOKIE, { path: cookiePath, secure: secure(c), httpOnly: true, sameSite: "Strict" });
  };

  /** Reads a JSON or form body into plain fields; `ids` is always a list. */
  const readBody = async (c: Context): Promise<{ json: boolean; fields: Record<string, unknown> } | null> => {
    const type = c.req.header("content-type") ?? "";
    try {
      if (type.startsWith("application/json")) {
        const b = JSON.parse(await c.req.text()) as unknown;
        return b && typeof b === "object" && !Array.isArray(b) ? { json: true, fields: b as Record<string, unknown> } : null;
      }
      if (type.startsWith("application/x-www-form-urlencoded") || type.startsWith("multipart/form-data")) {
        const b = await c.req.parseBody({ all: true });
        const fields: Record<string, unknown> = { ...b };
        if (fields.ids !== undefined && !Array.isArray(fields.ids)) fields.ids = [fields.ids];
        return { json: false, fields };
      }
    } catch {
      return null;
    }
    return null;
  };

  /** A state-changing request's session, after the Origin and CSRF checks, or the refusal. */
  const guardWrite = async (c: Context): Promise<{ s: Session; json: boolean; fields: Record<string, unknown> } | Response> => {
    security(c);
    if (!sameOrigin(c)) {
      log({ kind: "shelf_page", op: "refused", path: c.req.path, reason: "origin" });
      return c.json(errBody("forbidden", "cross-origin request refused"), 403);
    }
    const s = sessionOf(c);
    if (!s) return c.json(errBody("unauthorized", "sign in first"), 401);
    const body = await readBody(c);
    if (!body) return c.json(errBody("invalid", "send JSON or a form"), 400);
    const token = c.req.header("x-csrf-token") ?? (typeof body.fields.csrf === "string" ? body.fields.csrf : undefined);
    if (!sameToken(token, s.csrf)) {
      log({ kind: "shelf_page", op: "refused", path: c.req.path, reason: "csrf" });
      return c.json(errBody("forbidden", "missing or wrong CSRF token"), 403);
    }
    if (!writes.take(s.hash)) {
      c.header("retry-after", "60");
      return c.json(errBody("rate-limited", "too many changes a minute"), 429);
    }
    return { s, ...body };
  };

  const shelfError = (c: Context, err: unknown) => {
    if (err instanceof ShelfError) return c.json(errBody(err.code, err.message), err.code === "forbidden" ? 403 : err.code === "not-found" ? 404 : err.code === "conflict" ? 409 : 400);
    log({ kind: "shelf_page_error", error: err instanceof Error ? err.name : "unknown" });
    return c.json(errBody("internal", "something went wrong in the shelf"), 500);
  };

  const pageLimit = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json(errBody("too-big", "requests are at most 64 KB"), 413) });

  // ---------------------------------------------------------------- assets

  app.get(at("/assets/:font{.+\\.woff2}"), (c) => {
    const name = c.req.param("font") ?? "";
    if (!["national-park-latin-wght-normal.woff2", "martian-mono-latin-wght-normal.woff2"].includes(name)) return c.notFound();
    c.header("content-type", "font/woff2");
    c.header("cache-control", "public, max-age=86400");
    return c.body(readFileSync(new URL(`./assets/fonts/${name}`, import.meta.url)));
  });

  app.get(at("/assets/:name"), (c) => {
    const a = ASSETS[c.req.param("name") ?? ""];
    if (!a) return c.notFound();
    c.header("content-type", a.type);
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "public, max-age=300");
    return c.body(a.body);
  });

  // ---------------------------------------------------------------- sign in and out

  // ?next= (a path on this page, such as a page's link) is where sign-in goes after; anything else goes to the shelf.
  app.get(at("/signin"), (c) => {
    const next = safeBack(c.req.query("next"), base);
    if (sessionOf(c)) return c.redirect(next, 303);
    const pre = newToken();
    setCookie(c, PRE_COOKIE, pre, { path: at("/signin"), httpOnly: true, secure: secure(c), sameSite: "Strict", maxAge: 600 });
    return html(c, signinPage({ pre, base, next }));
  });

  app.post(at("/signin"), pageLimit, async (c) => {
    let next = at("/");
    const again = (error: string, status: 400 | 403 | 429) => {
      const pre = newToken();
      setCookie(c, PRE_COOKIE, pre, { path: at("/signin"), httpOnly: true, secure: secure(c), sameSite: "Strict", maxAge: 600 });
      return html(c, signinPage({ pre, error, base, next }), status);
    };
    if (!sameOrigin(c)) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: "origin" });
      return again("That sign-in didn't come from this page. Try again.", 403);
    }
    const body = await readBody(c);
    next = safeBack(body?.fields.next, base);
    const preCookie = getCookie(c, PRE_COOKIE);
    if (!body || !preCookie || !sameToken(typeof body.fields.pre === "string" ? body.fields.pre : undefined, preCookie)) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: "csrf" });
      return again("The sign-in form expired. Try again.", 403);
    }
    if (!signinFails.take("signin-check")) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: "rate" });
      c.header("retry-after", "60");
      return again("Too many tries. Wait a minute.", 429);
    }
    const key = typeof body.fields.key === "string" ? body.fields.key.trim() : "";
    const actor: Actor | null = key ? shelf.authenticate(key) : null;
    const owner = !!actor && actor.handle === shelf.ownerHandle && actor.scopes.includes("shelf:owner");
    if (!owner) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: actor ? "not-owner" : "unknown-key" });
      return again(actor ? "Only the owner key opens the shelf page." : "That key isn't one the shelf knows.", 403);
    }
    const old = sessionOf(c);
    if (old) sessions.close(old);
    const { id } = sessions.open(actor);
    setCookie(c, COOKIE, id, { path: cookiePath, httpOnly: true, secure: secure(c), sameSite: "Strict", maxAge: Math.floor(SESSION_MS / 1000) });
    deleteCookie(c, PRE_COOKIE, { path: at("/signin"), secure: secure(c), httpOnly: true, sameSite: "Strict" });
    log({ kind: "shelf_page", op: "signin", ok: true, key: actor.keyName });
    return c.redirect(next, 303);
  });

  app.get(at("/signout"), (c) => c.redirect(sessionOf(c) ? at("/") : at("/signin"), 303));

  app.post(at("/signout"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) {
      // A signed-out browser posting sign-out just goes to sign-in.
      if (g.status === 401) return c.redirect(at("/signin"), 303);
      return g;
    }
    endSession(c, g.s);
    log({ kind: "shelf_page", op: "signout", ok: true, key: g.s.actor.keyName });
    return c.redirect(at("/signin"), 303);
  });

  // ---------------------------------------------------------------- the shelf

  // The bare base path goes to the page, so /shelf and /shelf/ both open it.
  if (base) app.get(base, (c) => c.redirect(at("/") + (new URL(c.req.url).search || ""), 308));

  app.get(at("/"), async (c) => {
    const s = sessionOf(c);
    if (!s) return c.redirect(at("/signin"), 303);
    // Loading a page ends the undo window: what he sees is the store's.
    pending.flushSession(s);
    const q = c.req.query();
    const pageTab: PageTab = q.tab === "shelf" || q.tab === "tossed" || q.tab === "boards" ? q.tab : "review";
    const tab: Tab = pageTab === "boards" ? "shelf" : pageTab;
    const text = (v: string | undefined, max: number) => (v ?? "").trim().slice(0, max);
    const filters = { saver: text(q.saver, 32), type: text(q.type, 32), topic: text(q.topic, 32), source: text(q.source, 100).toLowerCase(), board: ULID.test(text(q.board, 26)) ? text(q.board, 26) : "" };
    const search = text(q.q, 500);
    const storeFilters: Filters = {
      state: [TABS[tab].state],
      ...(filters.board ? { board: filters.board } : {}),
      ...(HANDLE.test(filters.saver) ? { savedBy: filters.saver } : {}),
      ...(filters.type ? { type: filters.type as ItemType } : {}),
      ...(filters.topic ? { topic: filters.topic as Topic } : {}),
      ...(filters.source ? { source: filters.source } : {}),
    };
    let items: ShelfItem[] = [];
    let total = 0;
    let notice: string | undefined;
    let meaningUnavailable = false;
    try {
      const count = (t: Tab) => shelf.recent({ actor: s.actor, state: [TABS[t].state], limit: 1 }).total;
      const current = shelf.listBoards({ actor: s.actor });
      const counts = { review: count("review"), shelf: count("shelf"), tossed: count("tossed"), boards: current.length };
      // The pending board set, newest, as one card on every tab (spec part 10).
      const pendingP = shelf.listProposals({ actor: s.actor, state: ["pending"], limit: 1 })[0];
      const proposal: ProposalView | undefined = pendingP
        ? { proposal: pendingP, examples: shelf.proposalExamples({ actor: s.actor, id: pendingP.id }), current: current.length }
        : undefined;
      const showArchived = q.archived === "1";
      try {
        if (pageTab === "boards") {
          // No items on the Boards tab.
        } else if (search) {
          const r = await shelf.search({ actor: s.actor, q: search, mode: "hybrid", limit: PAGE_SIZE, ...storeFilters });
          items = r.hits.map((h) => h.item);
          total = r.total;
          meaningUnavailable = !!r.meaningUnavailable;
        } else {
          const r = shelf.recent({ actor: s.actor, limit: PAGE_SIZE, ...storeFilters });
          items = r.items;
          total = r.total;
        }
      } catch (err) {
        if (!(err instanceof ShelfError) || err.code === "forbidden") throw err;
        notice = `That search or filter didn't work: ${err.message}.`;
      }
      const savers = [...new Set([shelf.ownerHandle, ...shelf.listKeys().filter((k) => !k.revokedAt && !k.scopes.every((x) => x === "shelf:enrich")).map((k) => k.handle)])].sort();
      const sources = [...new Set([...PLATFORMS, ...items.flatMap((i) => [i.classifiers?.source, ...i.savers.map((x) => x.source)]).filter((x): x is string => !!x)])].sort();
      const back = c.req.path + (new URL(c.req.url).search || "");
      const boards = pageTab === "boards" ? (showArchived ? shelf.listBoards({ actor: s.actor, includeArchived: true }) : current) : undefined;
      const boardOptions = current.map((b) => ({ id: b.id, name: b.name }));
      const flash = q.proposal === "stale" ? "That board set changed before your answer reached the shelf, so nothing was decided. Here is the newest." : undefined;
      return html(c, shelfPage({
        tab: pageTab, q: search, filters, items, total, counts, savers, sources, csrf: s.csrf, now: now(), back, base, notice: notice ?? flash, meaningUnavailable,
        boards, boardOptions, showArchived, proposal,
        firstRun: Number(shelf.db.prepare('SELECT count(*) n FROM items').get()!.n) === 0 ? (() => {
          const file = deps.setup?.agentKeyFile ?? join(home(), 'agent.key');
          return { command: existsSync(file) ? connectLine(deps.setup?.publicUrl ?? new URL(c.req.url).origin + base, file) : undefined,
            storage: deps.setup?.storage ?? 'Your shelf is ready for notes, links and media.' };
        })() : undefined,
        digestFailures: shelf.digestJobs(s.actor, "failed").map((j) => {
          const item = shelf.get({ actor: s.actor, id: j.itemId });
          return { ...j, label: item?.title ?? item?.url ?? j.itemId };
        }),
      }));
    } catch (err) {
      if (err instanceof ShelfError && err.code === "forbidden") {
        // The key was revoked since sign-in: the session ends with it.
        endSession(c, s);
        return c.redirect(at("/signin"), 303);
      }
      throw err;
    }
  });

  // ---------------------------------------------------------------- a page (APP-72)

  app.get(at("/p/:id/frame"), (c) => {
    const s = sessionOf(c);
    // No sign-in HTML is ever served as an embeddable document.
    if (!s) return c.body(null, 401);
    const id = c.req.param("id") ?? "";
    if (!ULID.test(id)) return c.notFound();
    const bundle = shelf.pageBundle({ actor: s.actor, id });
    if (bundle === null) return c.notFound();
    c.header("content-security-policy", FRAME_CSP);
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    return c.html(frameDocument(bundle));
  });

  app.get(at("/p/:id"), (c) => {
    const id = c.req.param("id") ?? "";
    const s = sessionOf(c);
    if (!s) return c.redirect(ULID.test(id) ? `${at("/signin")}?next=${encodeURIComponent(at(`/p/${id}`))}` : at("/signin"), 303);
    const missing = () => html(c, reportPage({ base, now: now(), missing: true }), 404);
    if (!ULID.test(id)) return missing();
    let item: ShelfItem | null;
    try {
      item = shelf.get({ actor: s.actor, id });
    } catch (err) {
      if (err instanceof ShelfError && err.code === "forbidden") {
        endSession(c, s);
        return c.redirect(at("/signin"), 303);
      }
      throw err;
    }
    if (!item || item.kind !== "page") return missing();
    const images = (item.images ?? []).map(imageSource).filter((x): x is string => !!x);
    const record = shelf.getPage({ actor: s.actor, id });
    const clip = record?.doc?.type === "concept" ? record.doc.body.figure.clip : undefined;
    const clipSource = typeof clip === "string" ? imageSource(clip) : null;
    security(c, cspWith(images, clipSource ? [clipSource] : []));
    if (record?.doc) return c.html(typedPage(record, base, record.ticket ? ticketHref(deps.ticketUrl, record.ticket) : null));
    return c.html(reportPage({ base, now: now(), item, ticketHref: item.ticket ? ticketHref(deps.ticketUrl, item.ticket) : null }));
  });

  // ---------------------------------------------------------------- review, undo, visibility

  app.post(at("/review"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { ids, action } = g.fields;
    if (action !== "keep" && action !== "toss") return c.json(errBody("invalid", "action: keep or toss"), 400);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > REVIEW_MAX) return c.json(errBody("invalid", `ids: 1 to ${REVIEW_MAX}`), 400);
    if (!ids.every((id) => typeof id === "string" && ULID.test(id)) || new Set(ids).size !== ids.length) return c.json(errBody("invalid", "ids: distinct item ids"), 400);
    const r = pending.add(g.s, ids as string[], action);
    if (!g.json) {
      pending.flushSession(g.s);
      return c.redirect(safeBack(g.fields.back, base), 303);
    }
    return c.json({ token: r.token, ids, action, undoMs: r.undoMs });
  });

  app.post(at("/review/undo"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const token = g.fields.token;
    if (typeof token !== "string" || !pending.undo(g.s, token)) {
      log({ kind: "shelf_page", op: "review-undo", key: g.s.actor.keyName, ok: false, reason: "too-late" });
      return c.json(errBody("too-late", "that review already reached the shelf"), 409);
    }
    log({ kind: "shelf_page", op: "review-undo", key: g.s.actor.keyName, ok: true });
    return c.json({ undone: true });
  });

  app.post(at("/visibility"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id, visibility } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return c.json(errBody("invalid", "id: an item id"), 400);
    try {
      const r = shelf.setVisibility({ actor: g.s.actor, id, visibility: visibility as "shared" | "private" });
      log({ kind: "shelf_page", op: "visibility", key: g.s.actor.keyName, ok: true });
      if (!g.json) return c.redirect(safeBack(g.fields.back, base), 303);
      return c.json({ id, visibility: r.item.visibility, changed: r.changed });
    } catch (err) {
      return shelfError(c, err);
    }
  });

  // ---------------------------------------------------------------- board set proposals (spec part 10)

  app.post(at("/proposal"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id, decision } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return c.json(errBody("invalid", "id: a proposal id"), 400);
    if (decision !== "approve" && decision !== "reject") return c.json(errBody("invalid", "decision: approve or reject"), 400);
    try {
      const r = decision === "approve" ? shelf.approveProposal({ actor: g.s.actor, id }) : { ...shelf.rejectProposal({ actor: g.s.actor, id }), boards: undefined, archived: undefined };
      log({ kind: "shelf_page", op: `proposal-${decision}`, key: g.s.actor.keyName, ok: true });
      if (!g.json) return c.redirect(safeBack(g.fields.back, base), 303);
      return c.json({ id, state: r.proposal.state, ...(r.boards ? { boards: r.boards.length, archived: r.archived } : {}) });
    } catch (err) {
      log({ kind: "shelf_page", op: `proposal-${decision}`, key: g.s.actor.keyName, ok: false, reason: err instanceof ShelfError ? err.code : "internal" });
      // A set that moved on (superseded, or decided in another tab): the form goes back to the page, which shows the newest.
      if (!g.json && err instanceof ShelfError && (err.code === "conflict" || err.code === "not-found")) {
        const back = new URL(safeBack(g.fields.back, base), "http://x");
        back.searchParams.set("proposal", "stale");
        return c.redirect(back.pathname + back.search, 303);
      }
      return shelfError(c, err);
    }
  });

  /** For SIGTERM: commits every review still waiting (and any made after) and stops the sweep. Answers how many. */
  const shutdown = () => {
    if (sweeper) clearInterval(sweeper);
    return pending.shutdown();
  };

  return Object.assign(app, { pending, sessions, shutdown });
}
