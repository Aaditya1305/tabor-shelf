// His shelf page (spec part 7, APP-23): sign-in with the owner key only, the session cookie's flags, sign-out, CSRF
// and same-origin refusals, review with undo, keep-all's cap, the private toggle, escaping of hostile saved text, CSP,
// and pages with 0 and with 100 items. All data is synthetic (example.com URLs, made-up titles).
import assert from "node:assert/strict";
import test from "node:test";
import { createPage, COOKIE, REVIEW_MAX } from "../src/server/page/index.ts";
import { esc, safeHref } from "../src/server/page/html.ts";
import { modeBlock } from "../src/server/page/kit-css.ts";
import { SESSION_MS } from "../src/server/page/sessions.ts";
import { UNDO_MS } from "../src/server/page/pending.ts";
import { fakeEmbedder, makeShelf } from "./helpers.ts";
import { harness } from "./server-harness.ts";

const BASE = "http://localhost";

function setup(opts: { host?: string } = {}) {
  const fx = makeShelf({ embedder: fakeEmbedder() });
  fx.keys.enrich = fx.shelf.mintKey({ name: "enricher", handle: "enricher", scopes: ["shelf:enrich"] });
  fx.keys.celloRead = fx.shelf.mintKey({ name: "owner-read", handle: "owner", scopes: ["shelf:read"] });
  const clock = { t: Date.parse("2026-11-30T12:00:00Z") };
  const lines: Array<Record<string, unknown>> = [];
  const app = createPage({ shelf: fx.shelf, now: () => clock.t, timers: false, log: (l) => lines.push(l) });
  const base = opts.host ? `http://${opts.host}` : BASE;
  const origin = base;
  const req = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    return app.request(`${base}${path}`, { ...init, headers });
  };
  const cookieOf = (res: Response, name: string) => {
    for (const c of res.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c;
    return null;
  };
  /** GET /signin for its pre-token, then POST the key. Answers the response and the session cookie pair, if any. */
  const signIn = async (key: string, o: { origin?: string | null; pre?: string } = {}) => {
    const g = await req("/signin");
    const pre = /name="pre" value="([^"]+)"/.exec(await g.text())![1]!;
    const preCookie = cookieOf(g, "tabor_pre")!.split(";")[0]!;
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (o.origin !== null) headers.origin = o.origin ?? origin;
    const res = await req("/signin", { method: "POST", headers, cookie: preCookie, body: new URLSearchParams({ pre: o.pre ?? pre, key }).toString() });
    const set = cookieOf(res, COOKIE);
    return { res, set, cookie: set ? set.split(";")[0]! : null };
  };
  /** A signed-in owner: the cookie and the page's CSRF token. */
  const session = async () => {
    const s = await signIn(fx.keys.owner!);
    assert.equal(s.res.status, 303);
    const page = await req("/", { cookie: s.cookie! });
    const csrf = /<meta name="csrf" content="([^"]+)"/.exec(await page.text())![1]!;
    return { cookie: s.cookie!, csrf };
  };
  const postJson = (path: string, s: { cookie: string; csrf?: string | undefined }, body: unknown, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin, ...(s.csrf ? { "x-csrf-token": s.csrf } : {}), ...headers }, body: JSON.stringify(body) });
  const suggest = (n: number, who: "researcher" | "writer" = "researcher") =>
    Array.from({ length: n }, (_, i) => fx.shelf.save({ actor: fx[who], url: `https://example.com/synthetic/${who}-${i}` }).item!.id);
  const state = (id: string) => fx.shelf.get({ actor: fx.owner, id })!.state;
  return { ...fx, app, req, signIn, postJson, session, suggest, state, clock, lines, cookieOf };
}

test("only an owner key signs in; the cookie holds an opaque id with HttpOnly, SameSite=Strict, Path=/ and 30 days", async () => {
  const h = setup();
  const s = await h.signIn(h.keys.owner!);
  assert.equal(s.res.status, 303);
  assert.equal(s.res.headers.get("location"), "/");
  assert.ok(s.set);
  assert.match(s.set!, /HttpOnly/);
  assert.match(s.set!, /SameSite=Strict/);
  assert.match(s.set!, /Path=\//);
  assert.match(s.set!, new RegExp(`Max-Age=${SESSION_MS / 1000}`));
  assert.doesNotMatch(s.set!, /Secure/, "plain http on localhost has no Secure");
  assert.ok(!s.set!.includes(h.keys.owner!), "the cookie never holds the key");
  assert.match(s.cookie!, new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}$`));
  const page = await h.req("/", { cookie: s.cookie! });
  assert.equal(page.status, 200);
  assert.ok(!JSON.stringify(h.lines).includes("tsk_"), "the log never holds a key");

  for (const who of ["researcher", "reader", "enrich", "celloRead", "importer"]) {
    const r = await h.signIn(h.keys[who]!);
    assert.equal(r.res.status, 403, who);
    assert.equal(r.set, null, who);
    assert.match(await r.res.text(), /Only the owner key/);
  }
  const unknown = await h.signIn(`tsk_${"B".repeat(43)}`);
  assert.equal(unknown.res.status, 403);
  assert.equal(unknown.set, null);
  h.shelf.revokeKey("owner");
  assert.equal((await h.signIn(h.keys.owner!)).set, null, "a revoked owner key can't sign in");
});

test("the cookie is Secure on any host but localhost", async () => {
  const h = setup({ host: "shelf.example.com" });
  const s = await h.signIn(h.keys.owner!);
  assert.equal(s.res.status, 303);
  assert.match(s.set!, /Secure/);
});

test("sign-in refuses a missing or foreign Origin and a wrong pre-token; it is rate limited", async () => {
  const h = setup();
  assert.equal((await h.signIn(h.keys.owner!, { origin: null })).res.status, 403);
  assert.equal((await h.signIn(h.keys.owner!, { origin: "https://evil.example.net" })).res.status, 403);
  const wrong = await h.signIn(h.keys.owner!, { pre: "A".repeat(43) });
  assert.equal(wrong.res.status, 403);
  assert.equal(wrong.set, null);
  for (let i = 0; i < 10; i++) await h.signIn(`tsk_${"C".repeat(43)}`);
  const limited = await h.signIn(h.keys.owner!);
  assert.equal(limited.res.status, 429);
  assert.equal(limited.set, null);
  h.clock.t += 60_001;
  assert.equal((await h.signIn(h.keys.owner!)).res.status, 303);
});

test("no session: the page redirects to sign-in, writes answer 401; a session ends after 30 days and with its key", async () => {
  const h = setup();
  const r = await h.req("/");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/signin");
  assert.equal((await h.postJson("/review", { cookie: `${COOKIE}=${"A".repeat(43)}` }, { ids: [], action: "keep" })).status, 401);
  const s = await h.session();
  h.clock.t += SESSION_MS - 1000;
  assert.equal((await h.req("/", { cookie: s.cookie })).status, 200);
  h.clock.t += 2000;
  assert.equal((await h.req("/", { cookie: s.cookie })).headers.get("location"), "/signin");
  const s2 = await h.session();
  h.shelf.revokeKey("owner");
  const after = await h.req("/", { cookie: s2.cookie });
  assert.equal(after.headers.get("location"), "/signin", "a revoked key ends the session");
});

test("sign-out needs the CSRF token, ends the session and clears the cookie", async () => {
  const h = setup();
  const s = await h.session();
  const refused = await h.req("/signout", { method: "POST", cookie: s.cookie, headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: "csrf=wrong" });
  assert.equal(refused.status, 403);
  const out = await h.req("/signout", { method: "POST", cookie: s.cookie, headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: s.csrf }).toString() });
  assert.equal(out.status, 303);
  assert.equal(out.headers.get("location"), "/signin");
  assert.match(h.cookieOf(out, COOKIE)!, /Max-Age=0/);
  assert.equal((await h.req("/", { cookie: s.cookie })).headers.get("location"), "/signin");
});

test("CSRF: a write without a same-origin Origin, or without the session's token, is refused and changes nothing", async () => {
  const h = setup();
  const [id] = h.suggest(1);
  const s = await h.session();
  const body = { ids: [id], action: "keep" };
  const cases: Array<[string, Record<string, string>, string | undefined]> = [
    ["no token", {}, undefined],
    ["wrong token", {}, "x".repeat(43)],
    ["foreign origin", { origin: "https://evil.example.net" }, s.csrf],
    ["null origin", { origin: "null" }, s.csrf],
  ];
  for (const [why, headers, csrf] of cases) {
    const r = await h.postJson("/review", { cookie: s.cookie, csrf }, body, headers);
    assert.equal(r.status, 403, why);
  }
  const noOrigin = await h.req("/review", { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", "x-csrf-token": s.csrf }, body: JSON.stringify(body) });
  assert.equal(noOrigin.status, 403, "no Origin");
  const v = await h.postJson("/visibility", { cookie: s.cookie }, { id, visibility: "private" });
  assert.equal(v.status, 403);
  h.app.pending.flushDue();
  h.clock.t += UNDO_MS * 2;
  h.app.pending.flushDue();
  assert.equal(h.state(id!), "suggested");
  assert.equal(h.shelf.get({ actor: h.owner, id: id! })!.visibility, "shared");
});

test("page log lines carry their own time: review and undo lines have at, from the injected clock (APP-28)", async () => {
  const h = setup();
  const [a, b] = h.suggest(2);
  const s = await h.session();
  const signin = h.lines.find((l) => l.op === "signin" && l.ok === true)!;
  assert.equal(signin.at, "2026-11-30T12:00:00.000Z");

  const k = (await (await h.postJson("/review", s, { ids: [a], action: "keep" })).json()) as { token: string };
  h.clock.t += 2_000;
  await h.postJson("/review/undo", s, { token: k.token });
  const undo = h.lines.find((l) => l.op === "review-undo")!;
  assert.deepEqual(undo, { kind: "shelf_page", op: "review-undo", key: "owner", ok: true, at: "2026-11-30T12:00:02.000Z" });

  await h.postJson("/review", s, { ids: [b], action: "toss" });
  h.clock.t += UNDO_MS;
  h.app.pending.flushDue();
  const toss = h.lines.find((l) => l.op === "review-toss")!;
  assert.equal(toss.ok, true);
  assert.equal(toss.updated, 1);
  assert.equal(toss.at, new Date(Date.parse("2026-11-30T12:00:02Z") + UNDO_MS).toISOString(), "a review's time is its commit");

  await h.postJson("/review/undo", s, { token: k.token });
  const late = h.lines.filter((l) => l.op === "review-undo").at(-1)!;
  assert.equal(late.ok, false);
  assert.equal(late.reason, "too-late");
  assert.equal(typeof late.at, "string");
  for (const l of h.lines) if (String(l.kind).startsWith("shelf_page")) assert.match(String(l.at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("review: keep and toss wait 5 s for undo, then reach the store; undo cancels; too late answers 409", async () => {
  const h = setup();
  const [a, b, c] = h.suggest(3);
  const s = await h.session();

  const keep = await h.postJson("/review", s, { ids: [a], action: "keep" });
  assert.equal(keep.status, 200);
  const k = (await keep.json()) as { token: string; undoMs: number };
  assert.equal(k.undoMs, UNDO_MS);
  assert.equal(h.state(a!), "suggested", "waits for the undo window");
  const undo = await h.postJson("/review/undo", s, { token: k.token });
  assert.equal(undo.status, 200);
  h.clock.t += UNDO_MS + 1;
  h.app.pending.flushDue();
  assert.equal(h.state(a!), "suggested", "an undone keep never reaches the store");

  const toss = (await (await h.postJson("/review", s, { ids: [b], action: "toss" })).json()) as { token: string };
  h.clock.t += UNDO_MS;
  h.app.pending.flushDue();
  assert.equal(h.state(b!), "tossed");
  assert.equal((await h.postJson("/review/undo", s, { token: toss.token })).status, 409, "too late to undo");

  // Tossed is recoverable: keep from the Tossed tab.
  await h.postJson("/review", s, { ids: [b], action: "keep" });
  // Loading a page ends the undo window.
  await h.req("/", { cookie: s.cookie });
  assert.equal(h.state(b!), "kept");

  // Another session's token can't undo this one's review.
  const other = await h.session();
  const t2 = (await (await h.postJson("/review", s, { ids: [c], action: "keep" })).json()) as { token: string };
  assert.equal((await h.postJson("/review/undo", other, { token: t2.token })).status, 409);

  // Without the script: a form post commits at once and goes back.
  const [d] = h.suggest(1, "writer");
  const form = await h.req("/review", { method: "POST", cookie: s.cookie, headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: s.csrf, action: "toss", ids: d!, back: "/?tab=shelf" }).toString() });
  assert.equal(form.status, 303);
  assert.equal(form.headers.get("location"), "/?tab=shelf");
  assert.equal(h.state(d!), "tossed");
  const evil = await h.req("/review", { method: "POST", cookie: s.cookie, headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: s.csrf, action: "keep", ids: d!, back: "//evil.example.net/" }).toString() });
  assert.equal(evil.headers.get("location"), "/", "back is a local path only");
});

test("keep-all: at most 100 ids in one review; bad ids and actions are refused", async () => {
  const h = setup();
  const ids = h.suggest(REVIEW_MAX + 1);
  const s = await h.session();
  assert.equal((await h.postJson("/review", s, { ids, action: "keep" })).status, 400);
  assert.equal((await h.postJson("/review", s, { ids: [], action: "keep" })).status, 400);
  assert.equal((await h.postJson("/review", s, { ids: ["not-an-id"], action: "keep" })).status, 400);
  assert.equal((await h.postJson("/review", s, { ids: [ids[0], ids[0]], action: "keep" })).status, 400);
  assert.equal((await h.postJson("/review", s, { ids: [ids[0]], action: "delete" })).status, 400);
  const ok = await h.postJson("/review", s, { ids: ids.slice(0, REVIEW_MAX), action: "keep" });
  assert.equal(ok.status, 200);
  h.clock.t += UNDO_MS;
  h.app.pending.flushDue();
  assert.equal(ids.slice(0, REVIEW_MAX).filter((id) => h.state(id) === "kept").length, REVIEW_MAX);
  assert.equal(h.state(ids[REVIEW_MAX]!), "suggested");
});

test("the private toggle sets visibility through the store; an agent no longer sees the item", async () => {
  const h = setup();
  const [id] = h.suggest(1);
  const s = await h.session();
  const r = await h.postJson("/visibility", s, { id, visibility: "private" });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { id, visibility: "private", changed: true });
  assert.equal(h.shelf.get({ actor: h.researcher, id: id! }), null);
  const html = await (await h.req("/", { cookie: s.cookie })).text();
  assert.match(html, /aria-pressed="true"/);
  assert.match(html, /badge priv/);
  const back = await h.req("/visibility", { method: "POST", cookie: s.cookie, headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: s.csrf, id: id!, visibility: "shared" }).toString() });
  assert.equal(back.status, 303);
  assert.ok(h.shelf.get({ actor: h.researcher, id: id! }));
  assert.equal((await h.postJson("/visibility", s, { id, visibility: "public" })).status, 400);
  assert.equal((await h.postJson("/visibility", s, { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", visibility: "private" })).status, 404);
});

test("hostile saved text is escaped everywhere and marked as from the page; the CSP allows no inline script", async () => {
  const h = setup();
  const [id] = h.suggest(1);
  const hostile = `<script>alert(1)</script>"onerror="alert(2)`;
  h.shelf.setEnrichment(id!, { state: "done", title: hostile, description: `<img src=x onerror=alert(3)> ${hostile}`, classifiers: { type: "article", topics: ["design"], source: "example.com", why: `"><svg onload=alert(4)>` } });
  h.shelf.save({ actor: h.writer, url: "https://example.com/synthetic/researcher-0", note: `</textarea><script>alert(5)</script>` });
  const s = await h.session();
  const res = await h.req("/", { cookie: s.cookie });
  const html = await res.text();
  assert.ok(!html.includes("<script>alert"), "no raw script tag");
  assert.ok(!html.includes("<img src=x"), "no raw img tag");
  assert.ok(!html.includes("<svg onload"), "no raw svg tag");
  assert.ok(!html.includes(`"onerror="`), "no attribute break-out");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;&quot;onerror=&quot;alert(2)"));
  assert.match(html, /class="tp"[^>]*>from the page</);
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.ok(!/<script(?![^>]*\ssrc=)/.test(html), "every script tag has a src");
  assert.ok(!/(src|href)="https?:\/\/(?!example\.com)/.test(html.replace(/<a href="https:\/\/example\.com[^"]*" target="_blank" rel="noopener noreferrer">/g, "")), "no external requests");
  assert.match(html, /<a href="https:\/\/example\.com\/synthetic\/researcher-0" target="_blank" rel="noopener noreferrer">/);
});

test("links to saved URLs are http(s) only; esc covers the five characters and the backtick", () => {
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,x"), null);
  assert.equal(safeHref("https://user:pw@example.com/"), null);
  assert.equal(safeHref("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(esc(`<>&"'\``), "&lt;&gt;&amp;&quot;&#39;&#96;");
});

test("pages render with 0 items and with 100: counts, the first 50 rows, and keep-all for what is shown", async () => {
  const h = setup();
  const s = await h.session();
  const empty = await (await h.req("/", { cookie: s.cookie })).text();
  assert.match(empty, /Nothing to review/);
  assert.match(empty, /data-count="review">0</);
  assert.doesNotMatch(empty, /class="row"/);
  for (const tab of ["shelf", "tossed"]) assert.equal((await h.req(`/?tab=${tab}`, { cookie: s.cookie })).status, 200);

  h.suggest(100);
  const full = await (await h.req("/", { cookie: s.cookie })).text();
  assert.match(full, /data-count="review">100</);
  assert.equal(full.match(/<li class="row"/g)!.length, 50);
  assert.match(full, /Showing 50 of 100/);
  const keepAll = /<div class="batch">.*?<\/form>/s.exec(full)![0];
  assert.equal(keepAll.match(/name="ids"/g)!.length, 50);
  assert.match(keepAll, /Keep all 50/);
  assert.match(full, /<kbd>a<\/kbd>/);
});

test("tabs, search and filters: kept and tossed items sit in their tabs; a search and a saver filter narrow the list", async () => {
  const h = setup();
  const [a, b] = h.suggest(2);
  const [m] = h.suggest(1, "writer");
  h.shelf.setEnrichment(a!, { state: "done", title: "Grid layout notes", description: "Typography and grid.", classifiers: { type: "article", topics: ["design"], source: "example.com", why: "A layout reference." } });
  h.shelf.review({ actor: h.owner, ids: [a!], action: "keep" });
  h.shelf.review({ actor: h.owner, ids: [b!], action: "toss" });
  const s = await h.session();
  const shelf = await (await h.req("/?tab=shelf", { cookie: s.cookie })).text();
  assert.ok(shelf.includes(`id="i-${a}"`) && !shelf.includes(`id="i-${b}"`));
  const tossed = await (await h.req("/?tab=tossed", { cookie: s.cookie })).text();
  assert.ok(tossed.includes(`id="i-${b}"`));
  assert.match(tossed, />Restore<kbd>/);
  const found = await (await h.req("/?tab=shelf&q=typography", { cookie: s.cookie })).text();
  assert.ok(found.includes(`id="i-${a}"`));
  const bySaver = await (await h.req("/?saver=writer", { cookie: s.cookie })).text();
  assert.ok(bySaver.includes(`id="i-${m}"`) && !bySaver.includes(`id="i-${b}"`));
  const bad = await h.req("/?type=nonsense", { cookie: s.cookie });
  assert.equal(bad.status, 200);
  assert.match(await bad.text(), /didn&#39;t work/);
});

test("createApp mounts the page beside /mcp and /v1; assets are served", async () => {
  const h = harness();
  assert.equal((await h.app.request("/signin")).status, 200);
  assert.equal((await h.app.request("/")).headers.get("location"), "/signin");
  assert.equal((await h.app.request("/v1/health")).status, 200);
  const css = await h.app.request("/assets/shelf.css");
  assert.match(css.headers.get("content-type")!, /text\/css/);
  assert.match(await css.text(), /--kit-surface-canvas/);
  const js = await h.app.request("/assets/shelf.js");
  assert.match(js.headers.get("content-type")!, /javascript/);
  assert.equal((await h.app.request("/assets/../app.ts")).status, 404);
});

test("the page wears the kit (APP-64): its stylesheets are served, dark mode follows the phone, and the markup is the kit's", async () => {
  const h = harness();
  const sheet = async (name: string) => {
    const r = await h.app.request(`/assets/${name}`);
    assert.equal(r.status, 200, name);
    assert.match(r.headers.get("content-type")!, /text\/css/, name);
    return r.text();
  };
  const tokens = await sheet("tokens.css");
  assert.match(tokens, /\[data-kit-mode="cello-day"\] \{/);
  assert.match(tokens, /\[data-kit-mode="cello-dusk"\] \{/);
  // kit-mode.css carries cello-dusk's declarations, as tokens.css has them, onto cello-day's element in dark mode only.
  const mode = await sheet("kit-mode.css");
  assert.ok(mode.includes(modeBlock(tokens, "cello-dusk")));
  assert.match(mode, /@media \(prefers-color-scheme: dark\) \{\s*:root\[data-kit-mode="cello-day"\] \{\s*color-scheme: dark;\s*--kit-surface-canvas:/);
  assert.match(await sheet("kit-sdk.css"), /\[data-slot="tabs-tab"\]\[data-selected\]/);
  assert.match(await sheet("kit-button.css"), /\.kit-button\[data-size="touch"\]/);
  assert.match(await sheet("kit-field.css"), /\.kit-field__input \{/);
  // The page's own sheet copies no role values: it only uses them.
  assert.doesNotMatch(await sheet("shelf.css"), /--kit-[a-z-]+\s*:/);
  assert.throws(() => modeBlock(":root { --kit-space-2: 2px; }", "cello-dusk"), /no cello-dusk mode/);

  const p = setup();
  p.suggest(2);
  const s = await p.session();
  const html = await (await p.req("/", { cookie: s.cookie })).text();
  assert.match(html, /<html lang="en" data-kit-mode="cello-day">/);
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="\/assets\/([^"?]+)\?v=/g)].map((m) => m[1]);
  assert.deepEqual(sheets, ["tokens.css", "kit-mode.css", "kit-sdk.css", "kit-button.css", "kit-field.css", "shelf.css"]);
  // The tab bar: UI SDK tab parts, the current tab marked for sdk.css and still aria-current for assistive tech.
  assert.match(html, /<nav class="tabs" aria-label="Shelf" data-slot="tabs-list" data-orientation="horizontal">/);
  assert.equal(html.match(/<a href="[^"]*" data-slot="tabs-tab" data-orientation="horizontal"/g)!.length, 4);
  assert.match(html, /data-slot="tabs-tab" data-orientation="horizontal" aria-current="page" data-selected="">To review/);
  // Every button is a kit Button with a style and a size; keep is primary, toss secondary, sign out quiet.
  const buttons = html.match(/<button[^>]*>/g)!;
  for (const b of buttons) assert.match(b, /class="kit-button[^"]*" data-style="(primary|secondary|quiet)" data-size="touch"/, b);
  assert.match(html, /class="kit-button keep" data-style="primary" data-size="touch" aria-keyshortcuts="a">Keep<kbd>a<\/kbd>/);
  assert.match(html, /class="kit-button toss" data-style="secondary" data-size="touch" aria-keyshortcuts="x">Toss<kbd>x<\/kbd>/);
  assert.match(html, /class="kit-button keep all" data-style="primary"[^>]*>Keep all 2<kbd>A<\/kbd>/);
  assert.match(html, /class="kit-button" data-style="quiet" data-size="touch">Sign out</);
  assert.match(html, /class="kit-button toggle" data-style="secondary" data-size="touch" aria-pressed="false"><span>Private: <b>off<\/b><\/span>/);
  assert.match(html, /type="button" class="kit-button" data-style="secondary" data-size="touch" id="undo">Undo<kbd>u<\/kbd>/);
  // Search and filters are kit fields: a label tied to its control by id, the control with kit-field__input.
  for (const [id, name] of [["find-q", "q"], ["find-saver", "saver"], ["find-type", "type"], ["find-topic", "topic"], ["find-source", "source"]]) {
    assert.match(html, new RegExp(`<label class="kit-field__label sr" for="${id}">`), id);
    assert.match(html, new RegExp(`<(input|select) id="${id}" class="kit-field__input"[^>]* name="${name}"`), id);
  }
  const signin = await (await p.req("/signin")).text();
  assert.match(signin, /<label class="kit-field__label" for="key">Owner key<\/label>\s*<input id="key" class="kit-field__input" name="key" type="password"/);
  assert.match(signin, /<button type="submit" class="kit-button" data-style="primary" data-size="touch">Sign in<\/button>/);
});
