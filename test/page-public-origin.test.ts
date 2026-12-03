import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { publicOrigin, sameOrigin } from "../src/server/page/index.ts";

// Behind Tailscale Funnel the server can see 127.0.0.1 as its host while the browser sends the public origin.
async function check(url: string, origin: string | undefined, pub: string | undefined): Promise<boolean> {
  const app = new Hono();
  app.post("/x", (c) => c.json({ ok: sameOrigin(c, publicOrigin({ TABOR_PUBLIC_URL: pub })) }));
  const headers: Record<string, string> = {};
  if (origin) headers.origin = origin;
  const res = await app.request(url, { method: "POST", headers });
  return ((await res.json()) as { ok: boolean }).ok;
}

test("public origin is trusted when the server sees loopback", async () => {
  assert.equal(await check("http://127.0.0.1:8798/x", "https://shelf.example.com", "https://shelf.example.com/shelf"), true);
});

test("another origin is still refused with a public origin set", async () => {
  assert.equal(await check("http://127.0.0.1:8798/x", "https://evil.example.com", "https://shelf.example.com/shelf"), false);
});

test("without a public origin, only the request's own host counts", async () => {
  assert.equal(await check("http://127.0.0.1:8798/x", "http://127.0.0.1:8798", undefined), true);
  assert.equal(await check("http://127.0.0.1:8798/x", "https://shelf.example.com", undefined), false);
});

test("a missing or null Origin is refused", async () => {
  assert.equal(await check("http://127.0.0.1:8798/x", undefined, "https://shelf.example.com/shelf"), false);
  assert.equal(await check("http://127.0.0.1:8798/x", "null", "https://shelf.example.com/shelf"), false);
});

test("a bad TABOR_PUBLIC_URL is ignored", () => {
  assert.equal(publicOrigin({ TABOR_PUBLIC_URL: "not a url" }), undefined);
  assert.equal(publicOrigin({}), undefined);
});
