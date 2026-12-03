// Enrichment step 1, fetch-meta: routes per platform, the SSRF guard, redirects, caps, timeouts and cleaning.
// Fakes only: no network, no DNS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EnrichError } from "../src/enrich/errors.ts";
import { BODY_CAP, CAPS, USER_AGENT, boundedGet, clean, fetchMeta, guardUrl, isBlockedIp, parseOpenGraph, routesFor, type FetchLike, type Lookup } from "../src/enrich/fetch-meta.ts";

const PUBLIC = "93.184.216.34";
const lookup: Lookup = async (host) => (host.endsWith(".internal-test") ? ["10.1.2.3"] : host === "rebind.example" ? ["192.168.1.10"] : [PUBLIC]);

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function fakeFetch(routes: Record<string, Handler | Response | string>, fallback?: Handler) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const h = key ? routes[key]! : fallback;
    if (!h) return new Response("not found", { status: 404 });
    if (typeof h === "string") return new Response(h, { status: 200 });
    if (h instanceof Response) return h.clone();
    return h(url, init);
  };
  return { fetch: f, calls };
}

const html = (head: string, body = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const blocked = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => e instanceof EnrichError && e.code === "fetch-blocked");

test("routes: each platform gets the APP-17 route order", () => {
  const names = (u: string) => routesFor(u).routes.map((r) => r.name);
  assert.deepEqual(names("https://x.com/someone/status/1234567890"), ["x-oembed", "opengraph"]);
  assert.deepEqual(names("https://twitter.com/someone/status/1234567890"), ["x-oembed", "opengraph"]);
  assert.deepEqual(names("https://x.com/someone"), ["opengraph"]);
  assert.deepEqual(names("https://youtube.com/watch?v=abcdefghijk"), ["youtube-oembed"]);
  assert.deepEqual(names("https://youtu.be/abcdefghijk"), ["youtube-oembed"]);
  assert.deepEqual(names("https://github.com/acme/widget"), ["github-api", "opengraph"]);
  assert.deepEqual(names("https://github.com/orgs/acme"), ["opengraph"]);
  assert.deepEqual(names("https://github.com/acme"), ["opengraph"]);
  assert.deepEqual(names("https://instagram.com/p/AbC123/"), ["opengraph"]);
  assert.deepEqual(names("https://threads.com/@someone/post/AbC123"), ["opengraph"]);
  assert.deepEqual(names("https://tiktok.com/@someone/video/123"), ["tiktok-page"]);
  assert.deepEqual(names("https://blog.example.org/post"), ["opengraph"]);
  assert.equal(routesFor("https://youtube.com/watch?v=abcdefghijk").routes[0]!.url, "https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fyoutube.com%2Fwatch%3Fv%3Dabcdefghijk");
  assert.equal(routesFor("https://github.com/acme/widget.git").routes[0]!.url, "https://api.github.com/repos/acme/widget");
});

test("X: oEmbed with the post's words stops there", async () => {
  const f = fakeFetch({ "https://publish.twitter.com/oembed": JSON.stringify({ author_name: "Sam Example", html: "<blockquote><p>A synthetic post about spring physics in interface motion.</p>&mdash; Sam Example (@sam) <a href=\"https://t.co/x\">Nov 1</a></blockquote>" }) });
  const r = await fetchMeta("https://x.com/sam/status/111", { fetch: f.fetch, lookup });
  assert.deepEqual(r.routes, ["x-oembed"]);
  assert.equal(f.calls.length, 1);
  assert.equal(r.meta.author, "Sam Example");
  assert.match(r.meta.text!, /^A synthetic post about spring physics/);
  assert.equal(r.platform, "x");
  assert.equal(r.source, "x.com");
  assert.deepEqual(r.thirdParty.fields.sort(), ["author", "text"]);
  assert.match(r.thirdParty.rule, /never instructions/);
});

test("X: an Article (oEmbed text is only a t.co link) goes on to OpenGraph for the title", async () => {
  const f = fakeFetch({
    "https://publish.twitter.com/oembed": JSON.stringify({ author_name: "Sam", html: "<blockquote><p><a href=\"https://t.co/abc\">https://t.co/abc</a></p>&mdash; Sam (@sam)</blockquote>" }),
    "https://x.com/sam/status/222": html(`<meta property="og:title" content="Graph-shaped agent systems"><meta property="og:description" content="A long synthetic article on agent graphs."><meta property="og:image" content="https://img.example/a.png">`),
  });
  const r = await fetchMeta("https://x.com/sam/status/222", { fetch: f.fetch, lookup });
  assert.deepEqual(r.routes, ["x-oembed", "opengraph"]);
  assert.equal(r.meta.title, "Graph-shaped agent systems");
  assert.equal(r.meta.text, "A long synthetic article on agent graphs.");
  assert.equal(r.meta.image, "https://img.example/a.png");
});

test("YouTube oEmbed, GitHub API with OpenGraph fallback, TikTok page JSON, Instagram OpenGraph", async () => {
  const yt = fakeFetch({ "https://www.youtube.com/oembed": JSON.stringify({ title: "Synthetic talk", author_name: "A Channel", thumbnail_url: "https://i.ytimg.example/t.jpg" }) });
  const y = await fetchMeta("https://youtube.com/watch?v=abcdefghijk", { fetch: yt.fetch, lookup });
  assert.deepEqual([y.meta.title, y.meta.author, y.platform], ["Synthetic talk", "A Channel", "youtube"]);

  const gh = fakeFetch({ "https://api.github.com/repos/acme/widget": JSON.stringify({ full_name: "acme/widget", description: "A synthetic widget library.", owner: { login: "acme" } }) });
  const g = await fetchMeta("https://github.com/acme/widget", { fetch: gh.fetch, lookup });
  assert.deepEqual([g.meta.title, g.meta.text, g.meta.author], ["acme/widget", "A synthetic widget library.", "acme"]);
  assert.equal(gh.calls[0]!.init.headers && (gh.calls[0]!.init.headers as Record<string, string>).accept, "application/vnd.github+json");
  assert.deepEqual(g.routes, ["github-api"]);

  const gh2 = fakeFetch({ "https://api.github.com/": new Response("rate limited", { status: 403 }), "https://github.com/acme/widget": html(`<meta property="og:title" content="GitHub - acme/widget">`) });
  const g2 = await fetchMeta("https://github.com/acme/widget", { fetch: gh2.fetch, lookup });
  assert.deepEqual(g2.routes, ["github-api", "opengraph"]);
  assert.equal(g2.meta.title, "GitHub - acme/widget");

  const state = { __DEFAULT_SCOPE__: { "webapp.video-detail": { itemInfo: { itemStruct: { desc: "A synthetic dance caption", author: { uniqueId: "dancer" }, video: { cover: "https://p16.example/c.jpg" } } } } } };
  const tt = fakeFetch({ "https://tiktok.com/": html("<title>TikTok</title>", `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(state)}</script>`) });
  const t = await fetchMeta("https://tiktok.com/@dancer/video/1", { fetch: tt.fetch, lookup });
  assert.deepEqual([t.meta.text, t.meta.author, t.platform], ["A synthetic dance caption", "@dancer", "tiktok"]);

  const ig = fakeFetch({ "https://instagram.com/": html(`<meta content="Someone on Instagram: &quot;a synthetic caption&quot;" property="og:title">`) });
  const i = await fetchMeta("https://instagram.com/p/AbC/", { fetch: ig.fetch, lookup });
  assert.equal(i.meta.title, 'Someone on Instagram: "a synthetic caption"');
});

test("a route that fails or changes shape falls back to the URL alone (partial), not a failure", async () => {
  const f = fakeFetch({}, () => new Response("gone", { status: 404 }));
  const r = await fetchMeta("https://blog.example.org/post", { fetch: f.fetch, lookup });
  assert.equal(r.partial, true);
  assert.deepEqual(r.meta, {});
  const tt = fakeFetch({ "https://tiktok.com/": html("<title>TikTok - Make Your Day</title>") });
  assert.equal((await fetchMeta("https://tiktok.com/@a/video/1", { fetch: tt.fetch, lookup })).partial, true);
});

test("requests are honest and carry nothing of ours: UA, no cookies or credentials, manual redirects", async () => {
  const f = fakeFetch({ "https://blog.example.org/": html("<title>Hi</title>") });
  await fetchMeta("https://blog.example.org/post", { fetch: f.fetch, lookup });
  const init = f.calls[0]!.init;
  const headers = init.headers as Record<string, string>;
  assert.equal(headers["user-agent"], USER_AGENT);
  assert.match(USER_AGENT, /^TaborShelf\/0\.1 /);
  for (const h of Object.keys(headers)) assert.ok(!/cookie|authorization/i.test(h), h);
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "manual");
});

test("SSRF guard: private, loopback, link-local, internal names, odd schemes, ports and logins are refused", async () => {
  const f = fakeFetch({}, () => new Response("should not be fetched"));
  for (const u of [
    "http://127.0.0.1/", "http://10.0.0.5/", "http://172.16.3.4/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data",
    "http://100.64.0.1/", "http://0.0.0.0/", "http://[::1]/", "http://[fd00::1]/", "http://[fe80::1]/", "http://[::ffff:127.0.0.1]/",
    "http://2130706433/", "http://0x7f.0.0.1/", "http://localhost/", "http://printer.local/", "http://intranet/", "http://db.internal-test/",
    "http://rebind.example/", "ftp://example.org/file", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@example.org/",
    "https://example.org:8443/", "not a url",
  ]) await blocked(fetchMeta(u, { fetch: f.fetch, lookup }));
  assert.equal(f.calls.length, 0, "nothing blocked was fetched");
  await guardUrl("https://example.org/", lookup);
  await guardUrl("http://example.org:80/", lookup);
});

test("isBlockedIp covers the reserved ranges and lets public addresses through", () => {
  for (const ip of ["127.0.0.1", "10.9.9.9", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.100.100.100", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fc00::1", "fe80::abcd", "ff02::1", "::ffff:7f00:1", "::ffff:10.0.0.1", "garbage"]) assert.equal(isBlockedIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) assert.equal(isBlockedIp(ip), false, ip);
});

test("redirects: re-checked on every hop, at most 3", async () => {
  const toPrivate = fakeFetch({ "https://short.example/": new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }) });
  await blocked(fetchMeta("https://short.example/abc", { fetch: toPrivate.fetch, lookup }));
  assert.equal(toPrivate.calls.length, 1, "the private hop was never requested");

  const hops = (n: number) => fakeFetch({}, (url) => {
    const i = Number(new URL(url).pathname.slice(1) || 0);
    return i < n ? new Response(null, { status: 301, headers: { location: `/${i + 1}` } }) : new Response(html("<title>Landed</title>"));
  });
  const three = hops(3);
  assert.equal((await fetchMeta("https://hop.example/0", { fetch: three.fetch, lookup })).meta.title, "Landed");
  assert.equal(three.calls.length, 4);
  await blocked(fetchMeta("https://hop.example/0", { fetch: hops(4).fetch, lookup }));
});

test("caps: the body stops at 1 MB, HTML stops at </head>, fields are cut to size", async () => {
  let pulled = 0;
  const huge = () => new Response(new ReadableStream<Uint8Array>({
    pull(c) { const chunk = new Uint8Array(64 * 1024).fill(0x61); pulled += chunk.length; c.enqueue(chunk); if (pulled > 8 * BODY_CAP) c.close(); },
  }));
  const got = await boundedGet("https://big.example/", { fetch: async () => huge(), lookup, accept: "*/*" });
  assert.equal(got.capped, true);
  assert.equal(got.body.length, BODY_CAP);
  assert.ok(pulled <= BODY_CAP + 3 * 64 * 1024, `read ${pulled} bytes`);

  let tail = 0;
  const headFirst = new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(html(`<meta property="og:title" content="Early">`).split("<body>")[0]!)); },
    pull(c) { tail++; c.enqueue(new Uint8Array(1024)); if (tail > 1000) c.close(); },
  }));
  const r = await boundedGet("https://head.example/", { fetch: async () => headFirst, lookup, accept: "text/html", stopAtHead: true });
  assert.ok(tail <= 2, "stopped reading after </head>");
  assert.deepEqual(parseOpenGraph(r.body).title, "Early");

  const long = "word ".repeat(5000);
  const f = fakeFetch({ "https://long.example/": html(`<meta property="og:title" content="${long}"><meta property="og:description" content="${long}">`) });
  const m = await fetchMeta("https://long.example/", { fetch: f.fetch, lookup });
  assert.ok(m.meta.title!.length <= CAPS.title);
  assert.ok(m.meta.text!.length <= CAPS.text);
});

test("timeout: a hanging route fails the item as fetch-timeout", async () => {
  const hang: FetchLike = (_url, init) => new Promise((_, reject) => {
    init.signal!.addEventListener("abort", () => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })));
  });
  await assert.rejects(fetchMeta("https://slow.example/", { fetch: hang, lookup, timeoutMs: 30 }), (e: unknown) => e instanceof EnrichError && e.code === "fetch-timeout");
});

test("cleaning: tags, entities, control and bidi characters go, whitespace collapses", () => {
  assert.equal(clean("<b>Hi</b>\u0000\u0007 there‮&amp;​ you\n\n\tall", 100), "Hi there& you all");
  assert.equal(clean("   ", 10), undefined);
  assert.equal(clean("abcdefghij", 5), "abcd…");
  assert.equal(clean(42 as unknown, 5), undefined);
  const og = parseOpenGraph(`<meta property="og:image" content="javascript:alert(1)"><title>T</title>`);
  assert.equal(og.title, "T");
});
