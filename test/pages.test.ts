// Pages (APP-72): an agent's written report saved to the shelf, linked from a message that would run too long. The
// contract, the shelf:page scope (save pages, read only its own; no links, no one else's pages), the 100,000-character
// limit, a body rendered inert (script, onerror, javascript: links, raw HTML), pages kept out of the context pack, the
// review queue, boards, enrichment and tags, the link's shape, the page's route behind his session, and the CLI command.
// All data is synthetic (example.com hosts, made-up handles and reports).
import assert from "node:assert/strict";
import test from "node:test";
import { run, type Io } from "../bin/shelf.ts";
import { renderMarkdown } from "../src/server/page/markdown.ts";
import { imageSource, ticketHref } from "../src/server/page/index.ts";
import { withoutTitle } from "../src/server/page/render.ts";
import { PAGE_BODY_MAX } from "../src/store/index.ts";
import { assertContractItem } from "./helpers.ts";
import { assertResult, harness } from "./server-harness.ts";

const ULID = "[0-7][0-9A-HJKMNP-TV-Z]{25}";
const REPORT = `## Done

- Built the sample part on its own branch.
- Tests: **12 passing**, typecheck green.

| Check | Result |
|---|---:|
| tests | 12 |

\`\`\`sh
pnpm test
\`\`\`

See [the sample](https://example.com/sample).`;

/** A harness with a shared workers key (shelf:page only, handle workers) and a second page key. */
function setup(deps: Parameters<typeof harness>[0] = {}) {
  const h = harness(deps);
  h.keys.workers = h.shelf.mintKey({ name: "workers", handle: "workers", scopes: ["shelf:page"] });
  h.keys.workers2 = h.shelf.mintKey({ name: "workers-two", handle: "workers-two", scopes: ["shelf:page"] });
  const actor = (k: string) => h.shelf.authenticate(h.keys[k]!)!;
  const page = (who: string, over: Record<string, unknown> = {}) => h.shelf.savePage({ actor: actor(who), title: "Builder report", body: REPORT, ...over });
  return { ...h, actor, page };
}

/** Signs in on the app's page with the owner key; answers the session cookie. */
async function signIn(h: ReturnType<typeof setup>, next?: string): Promise<{ cookie: string; location: string | null }> {
  const g = await h.app.request(`http://localhost/signin${next ? `?next=${encodeURIComponent(next)}` : ""}`);
  const html = await g.text();
  const pre = /name="pre" value="([^"]+)"/.exec(html)![1]!;
  const nextField = /name="next" value="([^"]+)"/.exec(html)?.[1];
  const preCookie = g.headers.getSetCookie().find((c) => c.startsWith("tabor_pre="))!.split(";")[0]!;
  const res = await h.app.request("http://localhost/signin", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://localhost", cookie: preCookie },
    body: new URLSearchParams({ pre, key: h.keys.owner!, ...(nextField ? { next: nextField.replace(/&#39;/g, "'") } : {}) }).toString(),
  });
  assert.equal(res.status, 303);
  const set = res.headers.getSetCookie().find((c) => c.startsWith("tabor_session="))!;
  return { cookie: set.split(";")[0]!, location: res.headers.get("location") };
}

test("contract: a saved page is a valid item of kind page, private, never enriched, with no tags", () => {
  const h = setup();
  const p = h.page("workers", { ticket: "APP-289", images: ["https://img.example.com/shot-390.png"] });
  assertContractItem(p);
  assert.equal(p.kind, "page");
  assert.equal(p.state, "kept");
  assert.equal(p.visibility, "private");
  assert.deepEqual(p.enrichment, { state: "none" });
  assert.deepEqual(p.tags, []);
  assert.equal(p.ticket, "APP-289");
  assert.deepEqual(p.images, ["https://img.example.com/shot-390.png"]);
  assert.equal(p.savers[0]!.by, "workers");
  assert.equal(p.url, undefined);
  for (const bad of [
    { title: "" }, { title: "x".repeat(201) }, { title: "two\nlines" }, { body: " " }, { ticket: "app-289" },
    { images: ["http://img.example.com/a.png"] }, { images: ["https://a.example.com/1.png", "https://a.example.com/2.png", "https://a.example.com/3.png", "https://a.example.com/4.png"] },
    { images: ["https://user:pw@example.com/a.png"] }, { images: ["https://img.example.com/a.png;script-src"] },
  ]) {
    assert.throws(() => h.page("workers", bad), (e: any) => e.code === "invalid", JSON.stringify(bad).slice(0, 80));
  }
});

test("the 100,000-character limit: the store, the MCP tool and the REST route take 100,000 and refuse one more", async () => {
  const h = setup();
  assert.equal(PAGE_BODY_MAX, 100_000);
  const full = "a".repeat(PAGE_BODY_MAX);
  assert.equal(h.page("workers", { body: full }).body!.length, PAGE_BODY_MAX);
  assert.throws(() => h.page("workers", { body: `${full}a` }), (e: any) => e.code === "invalid");
  // Characters, not UTF-16 units: 100,000 emoji fit.
  assert.ok(h.page("workers", { body: "🙂".repeat(PAGE_BODY_MAX) }));

  const ok = await h.call("workers", "shelf_page_save", { title: "Long", body: full });
  assert.equal(ok.isError, false);
  const over = await h.call("workers", "shelf_page_save", { title: "Long", body: `${full}a` });
  assert.equal(over.isError, true);
  assert.equal(over.out.error.code, "invalid");

  const r1 = await h.post("/v1/pages", h.keys.workers!, { title: "Long", body: full });
  assert.equal(r1.status, 201);
  const r2 = await h.post("/v1/pages", h.keys.workers!, { title: "Long", body: `${full}a` });
  assert.equal(r2.status, 400);
  assert.equal(((await r2.json()) as any).error.code, "invalid");
});

test("scope shelf:page: saves pages and reads only its own; no links, no other key's pages, nothing else listed", async () => {
  const h = setup();
  const tools = (await h.list("workers")).map((t) => t.name).sort();
  assert.deepEqual(tools, ["shelf_get", "shelf_page_save"]);
  // No link or idea saves: the tool isn't listed, and the store refuses it outright.
  const save = await h.call("workers", "shelf_save", { url: "https://example.com/a" });
  assert.equal(save.rpcError?.code, -32602);
  assert.throws(() => h.shelf.save({ actor: h.actor("workers"), url: "https://example.com/a" }), (e: any) => e.code === "forbidden");
  assert.throws(() => h.shelf.recent({ actor: h.actor("workers") }), (e: any) => e.code === "forbidden");

  const mine = (await h.call("workers", "shelf_page_save", { title: "Mine", body: REPORT, ticket: "APP-289" })).out;
  assertResult("shelf_page_save", mine);
  const theirs = h.page("workers2");
  const groks = h.page("researcher");
  const link = h.shelf.save({ actor: h.researcher, url: "https://example.com/shared-link" }).item!;

  const got = await h.call("workers", "shelf_get", { id: mine.id });
  assert.equal(got.out.item.id, mine.id);
  assert.ok(got.out.thirdParty.fields.includes("body"), "a page's body is named as someone else's words");
  assertResult("shelf_get", got.out);
  for (const id of [theirs.id, groks.id, link.id]) {
    const r = await h.call("workers", "shelf_get", { id });
    assert.deepEqual([r.out.notFound, r.out.item], [true, undefined], id);
  }
  // Their own pages by kind, and no one else's.
  assert.deepEqual(h.shelf.recent({ actor: h.actor("workers"), kind: "page" }).items.map((i) => i.id), [mine.id]);
});

test("pages are seen by the owner and every reading key; any write key or the owner may save one; others may not", async () => {
  const h = setup();
  const p = h.page("workers");
  for (const who of ["owner", "researcher", "reader"]) {
    const r = await h.call(who, "shelf_get", { id: p.id });
    assert.equal(r.out.item?.id, p.id, who);
  }
  assert.ok(h.page("owner"));
  assert.ok(h.page("researcher"));
  assert.throws(() => h.page("reader"), (e: any) => e.code === "forbidden");
  assert.equal((await h.list("reader")).some((t) => t.name === "shelf_page_save"), false);
  assert.equal((await h.list("researcher")).some((t) => t.name === "shelf_page_save"), true);
  assert.deepEqual((await h.list("enrich")).map((t) => t.name), []);
  const r = await h.post("/v1/pages", h.keys.reader!, { title: "No", body: "no" });
  assert.equal(r.status, 403);
  const noKey = await h.post("/v1/pages", null, { title: "No", body: "no" });
  assert.equal(noKey.status, 401);
});

test("kept apart: no context pack, review queue, shelf tab, boards, enrichment, tags or plain search ever holds a page", async () => {
  const h = setup();
  h.shelf.save({ actor: h.owner, url: "https://example.com/kept-report-words", note: "builder report words" });
  h.shelf.save({ actor: h.researcher, url: "https://example.com/suggested-report" });
  const p = h.page("workers", { title: "Builder report words", body: "builder report words everywhere" });
  const owned = h.page("owner", { title: "Owner's builder report", body: "builder report words" });
  const pageIds = new Set([p.id, owned.id]);
  const none = (ids: string[], where: string) => assert.ok(!ids.some((id) => pageIds.has(id)), where);

  // shelf_context, plain and by words, for the owner and an agent.
  for (const who of ["owner", "researcher"]) {
    for (const args of [{}, { q: "builder report words" }]) {
      const c = await h.call(who, "shelf_context", args);
      none(c.out.items.map((i: any) => i.id), `context ${who} ${JSON.stringify(args)}`);
      assert.ok(c.out.items.length >= 1, "the kept link is there");
    }
  }
  // The review queue (suggested), the Shelf tab (kept), every state, and plain recent and search.
  for (const state of [["suggested"], ["kept"], ["suggested", "kept", "tossed"]] as const) {
    none(h.shelf.recent({ actor: h.owner, state: [...state], limit: 50 }).items.map((i) => i.id), `recent ${state}`);
  }
  for (const mode of ["hybrid", "word", "meaning"] as const) {
    none((await h.shelf.search({ actor: h.owner, q: "builder report words", mode })).hits.map((x) => x.item.id), `search ${mode}`);
  }
  // Asked for by kind, they're there, by words too.
  assert.deepEqual(new Set(h.shelf.recent({ actor: h.owner, kind: "page" }).items.map((i) => i.id)), pageIds);
  const found = await h.call("reader", "shelf_search", { q: "builder report", kind: "page", mode: "word" });
  assert.deepEqual(new Set(found.out.hits.map((x: any) => x.item.id)), pageIds);
  assert.ok(found.out.hits.every((x: any) => typeof x.snippet === "string"));
  assert.ok(found.out.thirdParty.fields.includes("body"));
  assertResult("shelf_search", found.out);
  const recent = await h.call("reader", "shelf_recent", { kind: "page" });
  assertResult("shelf_recent", recent.out);
  // A page has no topic, type, source, tags or boards: those filters match none.
  assert.equal(h.shelf.recent({ actor: h.owner, kind: "page", topic: "design" }).total, 0);
  assert.equal(h.shelf.recent({ actor: h.owner, kind: "page", savedBy: "workers" }).total, 1);
  // Enrichment never sees one; tags, visibility and boards can't touch one.
  none(h.shelf.pendingEnrichment(100).map((i) => i.id), "pending enrichment");
  assert.throws(() => h.shelf.tag({ actor: h.researcher, id: p.id, handles: ["writer"] }), (e: any) => e.code === "not-found");
  assert.throws(() => h.shelf.setVisibility({ actor: h.owner, id: p.id, visibility: "shared" }), (e: any) => e.code === "not-found");
  assert.deepEqual(h.shelf.review({ actor: h.owner, ids: [p.id], action: "toss" }).skipped, [{ id: p.id, reason: "not-found" }]);
  // No mention was queued for a page.
  assert.equal(Number((h.shelf.db.prepare("SELECT COUNT(*) AS n FROM mention_outbox").get() as { n: number }).n), 0);
});

test("the link's shape: <public address>/p/<id>, from the REST route and the MCP tool alike", async () => {
  const pub = setup({ deps: { publicUrl: "https://shelf.example.com/shelf/", basePath: "/shelf" } });
  const rest = await pub.post("/shelf/v1/pages", pub.keys.workers!, { title: "Report", body: REPORT, ticket: "APP-289" });
  assert.equal(rest.status, 201);
  const r = (await rest.json()) as any;
  assert.deepEqual(Object.keys(r).sort(), ["id", "ticket", "url"]);
  assert.match(r.url, new RegExp(`^https://shelf\\.example\\.com/shelf/p/${ULID}$`));
  assert.equal(r.url.endsWith(`/p/${r.id}`), true);
  const mcp = await pub.call("workers", "shelf_page_save", { title: "Report", body: REPORT });
  assert.match(mcp.out.url, new RegExp(`^https://shelf\\.example\\.com/shelf/p/${ULID}$`));
  assert.ok(pub.lines.some((l) => l.kind === "shelf_call" && l.tool === "rest_page" && l.ok === true));
  assert.ok(!JSON.stringify(pub.lines).includes("tsk_"), "the log never holds a key");
  assert.ok(!JSON.stringify(pub.lines).includes("sample part"), "the log never holds a page's words");

  // With no public address, the request's own origin and the base path.
  const local = setup({ deps: { basePath: "/shelf" } });
  const res = await local.app.request("http://127.0.0.1:8787/shelf/v1/pages", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${local.keys.workers}` }, body: JSON.stringify({ title: "R", body: "b" }),
  });
  assert.match(((await res.json()) as any).url, new RegExp(`^http://127\\.0\\.0\\.1:8787/shelf/p/${ULID}$`));
  // A bad body is refused before the store.
  const bad = await local.post("/shelf/v1/pages", local.keys.workers!, { title: "R", body: "b", extra: 1 });
  assert.equal(bad.status, 400);
  const notJson = await local.post("/shelf/v1/pages", local.keys.workers!, "{nope");
  assert.equal(notJson.status, 400);
});

test("render: script, onerror, javascript: and data: links, raw HTML and unlisted images all come out inert", () => {
  const hostile = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<a href=\"javascript:alert(1)\">raw</a>",
    "[click](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=) [vb](vbscript:msgbox) [rel](/signout)",
    "[js2](JaVaScRiPt:alert(1)) [spaced]( javascript:alert(1) ) <javascript:alert(1)>",
    "![x](https://evil.example.com/x.png\" onerror=\"alert(1))",
    "![y](https://evil.example.com/y.png)",
    "**<b onmouseover=alert(1)>bold</b>** `<script>` _<i>x</i>_",
    "| <script>alert(1)</script> | [t](javascript:alert(1)) |\n|---|---|\n| <iframe src=x> | ok |",
    "```html\n<script>alert(1)</script>\n```",
    "[ok](https://example.com/ok\" onclick=\"alert(1))",
    "<style>body{display:none}</style><svg onload=alert(1)>",
  ].join("\n\n");
  const html = renderMarkdown(hostile, { images: ["https://img.example.com/fine.png"] });
  // Every tag is one the allow-list builds; no attribute but these.
  const tags = [...html.matchAll(/<\/?([a-z0-9]+)/g)].map((m) => m[1]!);
  const allowed = new Set(["h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "div", "table", "thead", "tbody", "tr", "th", "td", "blockquote", "pre", "code", "hr", "br", "strong", "em", "del", "a", "img", "span"]);
  assert.deepEqual(tags.filter((t) => !allowed.has(t)), []);
  const attrs = [...html.matchAll(/<[a-z0-9]+((?:\s+[a-z-]+="[^"]*")*)\s*>/g)].flatMap((m) => [...m[1]!.matchAll(/([a-z-]+)=/g)].map((a) => a[1]!));
  const okAttrs = new Set(["href", "target", "rel", "src", "alt", "loading", "decoding", "referrerpolicy", "class", "title", "data-align", "data-lang", "data-done", "start"]);
  assert.deepEqual([...new Set(attrs)].filter((a) => !okAttrs.has(a)), []);
  assert.doesNotMatch(html, /<script|<iframe|<style|<svg|<img src="https:\/\/evil/i);
  // Every < in text is escaped, so any < left starts a real tag: none carries an event handler.
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+=/i, "no event handler attribute");
  assert.doesNotMatch(html, /href="(?!https?:\/\/)/i, "every href is http(s)");
  assert.doesNotMatch(html, /href="[^"]*javascript/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, "raw HTML shows as text");
  assert.match(html, /\[image: y\]/, "an unlisted image shows its alt text only");
  // Every link opens apart from the page.
  for (const a of html.match(/<a [^>]*>/g) ?? []) assert.match(a, /rel="noopener noreferrer"/);
});

test("render: a real report's parts (headings, lists, tables, code, links, the page's own images)", () => {
  const html = renderMarkdown(`# Title\n\n${REPORT}\n\n![shot](https://img.example.com/fine.png)\n\n1. one\n2. two\n   - nested\n\n> quote`, { images: ["https://img.example.com/fine.png"] });
  assert.match(html, /<h2>Title<\/h2>/, "the body's # is an h2 under the page's h1");
  assert.match(html, /<h3>Done<\/h3>/);
  assert.match(html, /<ul><li>Built the sample part on its own branch\.<\/li><li>Tests: <strong>12 passing<\/strong>, typecheck green\.<\/li><\/ul>/);
  assert.match(html, /<div class="table"><table><thead><tr><th>Check<\/th><th data-align="right">Result<\/th><\/tr><\/thead><tbody><tr><td>tests<\/td><td data-align="right">12<\/td><\/tr><\/tbody><\/table><\/div>/);
  assert.match(html, /<pre><code data-lang="sh">pnpm test<\/code><\/pre>/);
  assert.match(html, /<a href="https:\/\/example\.com\/sample" target="_blank" rel="noopener noreferrer">the sample<\/a>/);
  assert.match(html, /<img src="https:\/\/img\.example\.com\/fine\.png" alt="shot" loading="lazy" decoding="async" referrerpolicy="no-referrer">/);
  assert.match(html, /<ol><li>one<\/li><li>two\n<ul><li>nested<\/li><\/ul><\/li><\/ol>/);
  assert.match(html, /<blockquote><p>quote<\/p><\/blockquote>/);
});

test("render stays fast on hostile shapes (unclosed brackets, markers, nesting) at the 100,000-character limit", () => {
  const started = Date.now();
  for (const s of ["[".repeat(PAGE_BODY_MAX), "[a](".repeat(PAGE_BODY_MAX / 4), "**a ".repeat(PAGE_BODY_MAX / 4), "`` ` ".repeat(PAGE_BODY_MAX / 5), "- a\n  ".repeat(PAGE_BODY_MAX / 6), ">".repeat(PAGE_BODY_MAX), "| a |\n|---|\n".repeat(PAGE_BODY_MAX / 12)]) {
    renderMarkdown(s);
  }
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
});

test("his page: /p/<id> behind his session, inert, with the page's own images in its CSP and the ticket linked", async () => {
  const h = setup({ deps: { ticketUrl: "https://hive.example.com/app/t/{key}" } });
  const p = h.page("workers", {
    ticket: "APP-289", images: ["https://img.example.com/shot-390.png?v=2"],
    body: `${REPORT}\n\n![shot](https://img.example.com/shot-390.png?v=2)\n\n<script>alert(1)</script> [x](javascript:alert(1))`,
  });
  // Signed out: sign-in first, then back to the page.
  const out = await h.app.request(`http://localhost/p/${p.id}`);
  assert.equal(out.status, 303);
  assert.equal(out.headers.get("location"), `/signin?next=${encodeURIComponent(`/p/${p.id}`)}`);
  const s = await signIn(h, `/p/${p.id}`);
  assert.equal(s.location, `/p/${p.id}`);
  // A next that leaves the page goes to the shelf instead.
  assert.equal((await signIn(h, "https://evil.example.com/")).location, "/");

  const res = await h.app.request(`http://localhost/p/${p.id}`, { headers: { cookie: s.cookie } });
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /img-src 'self' data: https:\/\/img\.example\.com\/shot-390\.png;/);
  assert.match(csp, /script-src 'self';/);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const html = await res.text();
  const article = /<article class="md">([\s\S]*)<\/article>/.exec(html)![1]!;
  assert.doesNotMatch(article, /<script|<[^>]*\son[a-z]+=|href="javascript/i);
  assert.match(article, /&lt;script&gt;/);
  assert.match(article, /<img src="https:\/\/img\.example\.com\/shot-390\.png\?v=2"/);
  assert.equal((html.match(/<script/g) ?? []).length, 1, "only the page's own script tag");
  assert.match(html, /<h1>Builder report<\/h1>/);
  assert.match(html, /<a href="https:\/\/hive\.example\.com\/app\/t\/APP-289" target="_blank" rel="noopener noreferrer">APP-289<\/a>/);
  assert.match(html, /page by <span class="who">workers<\/span>/);
  assert.match(html, /data-kit-mode="cello-day"/);

  // Not a page, or no such id: 404, with the same answer.
  const link = h.shelf.save({ actor: h.researcher, url: "https://example.com/not-a-page" }).item!;
  for (const id of [link.id, "01JZ0000000000000000000099", "nope"]) {
    const r = await h.app.request(`http://localhost/p/${id}`, { headers: { cookie: s.cookie } });
    assert.equal(r.status, 404, id);
  }
});

test("a body that opens with the page's own title doesn't repeat it under the h1", () => {
  assert.equal(withoutTitle("# Builder report\n\nBody", "Builder  report"), "\nBody");
  assert.equal(withoutTitle("## builder report\nBody", "Builder report"), "Body");
  assert.equal(withoutTitle("# Another title\nBody", "Builder report"), "# Another title\nBody");
  assert.equal(withoutTitle("Body\n# Builder report", "Builder report"), "Body\n# Builder report");
});

test("without a ticket pattern the ticket is text; image sources and ticket links are http(s) only", async () => {
  const h = setup();
  const p = h.page("workers", { ticket: "APP-72" });
  const s = await signIn(h);
  const html = await (await h.app.request(`http://localhost/p/${p.id}`, { headers: { cookie: s.cookie } })).text();
  assert.match(html, /<span class="ticket">APP-72<\/span>/);
  assert.equal(ticketHref(undefined, "APP-72"), null);
  assert.equal(ticketHref("javascript:alert('{key}')", "APP-72"), null);
  assert.equal(ticketHref("https://hive.example.com/app/t/{key}", "APP-72"), "https://hive.example.com/app/t/APP-72");
  assert.equal(imageSource("https://img.example.com/a.png?x=1#f"), "https://img.example.com/a.png");
  assert.equal(imageSource("http://img.example.com/a.png"), null);
});

test("CLI: shelf page --title --file --ticket saves through the real app and prints only the link", async () => {
  const h = setup({ deps: { publicUrl: "https://shelf.example.com/shelf" } });
  const out: string[] = [];
  const err: string[] = [];
  const files: Record<string, string> = { "/keys/workers": `${h.keys.workers}\n`, "/tmp-report.md": REPORT };
  const io: Io = {
    env: { TABOR_SHELF_KEY_FILE: "/keys/workers", TABOR_SHELF_URL: "https://shelf.example.com/shelf" },
    home: "/home/sample",
    readFile: (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p]!;
    },
    fetch: (async (url: string, init: RequestInit) => h.app.request(new URL(url).pathname.replace(/^\/shelf/, ""), init)) as unknown as typeof fetch,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  };
  const code = await run(["page", "--title", "Builder report", "--file", "/tmp-report.md", "--ticket", "APP-289", "--image", "https://img.example.com/a.png"], io);
  assert.equal(code, 0, err.join(""));
  assert.match(out.join(""), new RegExp(`^https://shelf\\.example\\.com/shelf/p/${ULID}\\n$`));
  const id = out.join("").trim().split("/").pop()!;
  const saved = h.shelf.get({ actor: h.owner, id })!;
  assert.equal(saved.body, REPORT);
  assert.equal(saved.ticket, "APP-289");
  assert.deepEqual(saved.images, ["https://img.example.com/a.png"]);
  assert.ok(!out.join("").includes("tsk_") && !err.join("").includes("tsk_"));

  out.length = 0;
  assert.equal(await run(["page", "--title", "No file"], io), 1);
  assert.match(err.join(""), /missing --file/);
  assert.equal(await run(["page", "--title", "Gone", "--file", "/nope.md"], io), 1);
  assert.match(err.join(""), /can't read \/nope\.md/);
});
