import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuredDirect } from "../src/enrich/describe-provider.ts";
import { buildPrompt, describe, metadataOnly, SYSTEM, type DescribeInput } from "../src/enrich/describe.ts";
import { runOnce, type LogLine } from "../src/enrich/worker.ts";
import { makeShelf, assertContractItem } from "./helpers.ts";
import { shelfEnrichmentStore } from "../src/server/enrich-store.ts";
import { MemoryStore } from "../src/enrich/memory-store.ts";

const input: DescribeInput = { id: "sample", kind: "link", url: "https://example.com/design", notes: [], source: "example.com", platform: "web", meta: { title: "Design and motion", siteName: "Example", text: "A UI motion article." } };
const opts = { model: "test-model", effort: "low" as const, json: true as const, system: SYSTEM };
const answer = { description: "A design article.", classifiers: { type: "article", topics: ["design"], why: "Reference." } };

function fixture() {
  mkdirSync(tmpdir(), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "describe-"));
  const file = join(dir, "provider.key");
  const key = "synthetic-provider-credential";
  writeFileSync(file, key + "\n", { mode: 0o600 });
  return { dir, key, env: { TABOR_DESCRIBE_URL: "https://provider.example.com/v1/chat/completions", TABOR_DESCRIBE_MODEL: "test-model", TABOR_DESCRIBE_KEY_FILE: file } };
}

test("no provider configuration means descriptions off when no optional adapter exists", async () => {
  let fetched = false;
  assert.equal(await configuredDirect({}, { loadPrivate: async () => undefined, fetch: async () => { fetched = true; throw new Error(); } }), undefined);
  assert.equal(fetched, false);
  const result = metadataOnly(input);
  assert.equal(result.description, "");
  assert.equal(result.title, input.meta!.title);
  assert.equal(result.classifiers.source, "example.com");
  assert.equal(result.classifiers.type, "article");
  assert.deepEqual(result.classifiers.topics, ["design", "ui", "motion"]);
  assert.deepEqual(result.tokens, { input: 0, output: 0 });
});

test("public default enriches title, source, type and topics without descriptions or credentials", {
  skip: existsSync(new URL("../src/enrich/private-default.ts", import.meta.url)),
}, async () => {
  assert.equal(await configuredDirect({}), undefined);
  const { shelf, owner } = makeShelf();
  const item = shelf.save({ actor: owner, url: input.url! }).item!;
  const store = shelfEnrichmentStore(shelf);
  const result = await runOnce({ store, env: {}, lookup: async () => ["93.184.216.34"],
    fetch: async () => new Response('<meta property="og:title" content="Design and motion"><meta property="og:description" content="A UI motion article."><meta property="og:site_name" content="Example">'),
    embedder: { model: "fake", dims: 2, embed: async () => [new Float32Array([1, 0])] }, log: () => {},
  });
  assert.equal(result.done, 1);
  const update = shelf.get({ actor: owner, id: item.id });
  assertContractItem(update);
  assert.equal(update.description, undefined);
  assert.equal(update.title, "Design and motion");
  assert.equal(update.classifiers!.source, "example.com");
  assert.equal(update.classifiers!.type, "article");
  assert.ok(update.classifiers!.topics.includes("motion"));
  assert.equal(update.enrichment.state, "done");
  shelf.close();
});

test("OpenAI-compatible provider receives the existing capped prompt, JSON output request and no tools", async () => {
  const f = fixture();
  try {
    let calls = 0;
    const direct = await configuredDirect(f.env, { fetch: async (url, init) => {
      calls++;
      assert.equal(String(url), f.env.TABOR_DESCRIBE_URL);
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${f.key}`);
      assert.deepEqual(JSON.parse(String(init?.body)), { model: "test-model", messages: [
        { role: "system", content: SYSTEM }, { role: "user", content: buildPrompt(input) },
      ], response_format: { type: "json_object" }, max_completion_tokens: 1200, stream: false });
      return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 12, completion_tokens: 7 } });
    } });
    const result = await describe(input, { direct: direct!, env: f.env });
    assert.equal(calls, 1);
    assert.equal(result.description, answer.description);
    assert.deepEqual(result.tokens, { input: 12, output: 7 });
    assert.equal(result.model, "test-model");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("provider key never escapes echoed responses, errors or worker logs", async (t) => {
  const f = fixture();
  const printed: unknown[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => printed.push(args));
  t.mock.method(console, "error", (...args: unknown[]) => printed.push(args));
  try {
    const echo = await configuredDirect(f.env, { fetch: async () => Response.json({ choices: [{ message: { content: JSON.stringify({ ...answer, description: f.key }) } }] }) });
    assert.ok(!(await echo!("prompt", opts)).text.includes(f.key));
    for (const fetch of [async () => { throw new Error(f.key); }, async () => new Response(f.key, { status: 401 })]) {
      const direct = await configuredDirect(f.env, { fetch });
      await assert.rejects(direct!("prompt", opts), (error: unknown) => String(error) === "ModelFailure: description provider failed");
      const logs: LogLine[] = [];
      const store = new MemoryStore([{ id: "idea", kind: "idea", text: "A note", notes: [] }]);
      const result = await runOnce({ store, direct: direct!, embedder: { model: "fake", dims: 2, embed: async () => [new Float32Array([1, 0])] }, log: (line) => logs.push(line), sleep: async () => {} });
      assert.equal(result.failed, 1);
      assert.ok(!JSON.stringify({ logs, result, printed }).includes(f.key));
    }
    assert.deepEqual(printed, []);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("partial provider config fails closed; unsafe endpoints do not receive a key", async () => {
  await assert.rejects(configuredDirect({ TABOR_DESCRIBE_MODEL: "m" }), /incomplete/);
  const f = fixture();
  try {
    for (const url of ["http://provider.example.com", "https://user:pass@example.com", "file:///tmp/provider"]) {
      await assert.rejects(configuredDirect({ ...f.env, TABOR_DESCRIBE_URL: url }), /requires HTTPS/);
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
