// Shared setup for the server and tool tests: a shelf with synthetic keys (test/helpers.ts), the Hono app over it, a
// mention queue on the real outbox with a counted kick, a log that records lines, and a JSON-RPC caller.
import assert from "node:assert/strict";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { tools } from "../src/generated/contract.ts";
import { knownHandles, migrateMentions, queueMentions } from "../src/mentions/index.ts";
import { createApp, type ServerDeps } from "../src/server/app.ts";
import { migrateCitations } from "../src/server/citations.ts";
import type { ShelfConfig } from "../src/store/store.ts";
import { fakeEmbedder, makeShelf } from "./helpers.ts";

export function harness(opts: { shelf?: ShelfConfig; deps?: Partial<ServerDeps> } = {}) {
  const fx = makeShelf({ embedder: fakeEmbedder(), ...opts.shelf });
  fx.keys.enrich = fx.shelf.mintKey({ name: "enricher", handle: "enricher", scopes: ["shelf:enrich"] });
  migrateMentions(fx.shelf.db);
  migrateCitations(fx.shelf.db);
  const lines: Array<Record<string, unknown>> = [];
  const kicks = { n: 0 };
  const known = knownHandles("owner,researcher,writer");
  const app = createApp({
    shelf: fx.shelf,
    version: "9.9.9-test",
    mentions: { queue: (input) => queueMentions(fx.shelf.db, { ...input, known }), kick: () => { kicks.n++; } },
    embedder: { model: "fake-concepts-1", dims: 5 },
    log: (l) => lines.push(l),
    ...opts.deps,
  });
  const post = (path: string, key: string | null, body: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  /** call and list reach MCP under the base path, when the test gives one. */
  const mcpPath = `${opts.deps?.basePath ?? ""}/mcp`;
  let rpcId = 0;
  /** Calls one tool; returns the parsed JSON of its one text block, and isError. */
  const call = async (who: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await post(mcpPath, fx.keys[who]!, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
    assert.equal(res.status, 200);
    const msg = (await res.json()) as { result?: { content: Array<{ type: string; text: string }>; isError?: boolean }; error?: { code: number; message: string } };
    if (msg.error) return { rpcError: msg.error, isError: true, out: undefined as any };
    assert.equal(msg.result!.content.length, 1);
    assert.equal(msg.result!.content[0]!.type, "text");
    return { out: JSON.parse(msg.result!.content[0]!.text) as any, isError: !!msg.result!.isError, rpcError: undefined };
  };
  const list = async (who: string) => {
    const res = await post(mcpPath, fx.keys[who]!, { jsonrpc: "2.0", id: ++rpcId, method: "tools/list" });
    return ((await res.json()) as { result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> } }).result.tools;
  };
  return { ...fx, app, lines, kicks, post, call, list };
}

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
const outputs = new Map(tools.map((t) => [t.name, ajv.compile(t.outputSchema)]));

/** Asserts a tool's real answer validates against its contract result schema. */
export function assertResult(tool: string, out: unknown): void {
  const v = outputs.get(tool as never)!;
  assert.ok(v(out), `${tool}: ${JSON.stringify(v.errors)?.slice(0, 600)}`);
}
