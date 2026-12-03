#!/usr/bin/env -S node --experimental-strip-types --no-warnings
// Runs the shelf server (spec part 8): HTTP with MCP at /mcp, /v1/save, /v1/health and the /v1/enrich routes; the
// mention worker; and, with TABOR_ENRICH_INPROCESS=1, the enrichment worker in the same process (local mode on the PC).
//
//   pnpm start
//
// Env (names only; values never go in git):
//   TABOR_DB              the shelf's sqlite file (required)
//   TABOR_HOST            the address to listen on (default 127.0.0.1; 0.0.0.0 in a container)
//   TABOR_PORT            default 8787
//   TABOR_BASE_PATH       the path everything is served under, e.g. /shelf (a leading slash, no trailing one); unset
//                         or empty serves from the root. With it set, /shelf/mcp, /shelf/v1/*, /shelf/ and nothing else.
//   TABOR_PUBLIC_URL      the address clients use, base path included (https://<host>/shelf), printed at start; a
//                         page's link (APP-72) starts with it
//   TABOR_TICKET_URL      a ticket's Hive page with {key} for its key (https://<hive host>/app/t/{key}); a page shows
//                         its ticket as a link with it, as text without
//   TABOR_COMMIT          the commit the image was built from (a Docker build arg), answered on /v1/health; default unknown
//   TABOR_CORS_ORIGINS    comma-separated origins /v1/save answers CORS for (chrome-extension://<id>, or chrome-extension://*); none by default
//   TABOR_AGENT_SAVES     suggest (default) or direct
//   TABOR_DENY_HOSTS      comma-separated hosts the save refuses
//   TABOR_KIT_URL, TABOR_KIT_KEY_FILE, TABOR_KIT_TAG_TICKET, TABOR_MENTION_HANDLES   the mention sender (spec part 5)
//   TABOR_MODEL_DIR       MiniLM's model files (meaning search, and in-process enrichment)
//   TABOR_ENRICH_INPROCESS=1   run the enrichment worker here
// Migrations run at start: the store's, the mention outbox's and the citations table.
// SIGTERM or SIGINT commits the page's waiting reviews, closes the server (10 s at most) and the store, then exits.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { knownHandles, migrateMentions, queueMentions, createSender, startMentionWorker } from "../src/mentions/index.ts";
import { home, storageOptions } from "../src/setup/config.ts";
import { fileConfig } from "../src/store/files.ts";
import { createApp } from "../src/server/app.ts";
import { checkBasePath } from "../src/server/page/index.ts";
import { migrateCitations } from "../src/server/citations.ts";
import { shelfEnrichmentStore } from "../src/server/enrich-store.ts";
import { createShortLinkResolver } from "../src/server/resolve.ts";
import { miniLmEmbedder } from "../src/store/embed-minilm.ts";
import type { Embedder } from "../src/store/embedder.ts";
import { Shelf } from "../src/store/store.ts";
import { runForever } from "../src/enrich/worker.ts";

const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** An embedder that, should the model fail to load or run, answers zero vectors (meaning ranks nothing, so hybrid
 * search is word search) and says so once in the log, rather than failing every search. */
export function forgivingEmbedder(inner: Embedder, log: (line: Record<string, unknown>) => void): Embedder {
  let warned = false;
  return {
    model: inner.model,
    dims: inner.dims,
    async embed(texts) {
      try {
        return await inner.embed(texts);
      } catch (err) {
        if (!warned) log({ kind: "shelf_embedder_unavailable", error: err instanceof Error ? err.name : "unknown" });
        warned = true;
        return texts.map(() => new Float32Array(inner.dims));
      }
    },
  };
}

export function build(env: Record<string, string | undefined> = process.env) {
  if (!env.TABOR_DB) throw new Error("set TABOR_DB to the shelf's sqlite file");
  const basePath = checkBasePath(env.TABOR_BASE_PATH);
  const commit = env.TABOR_COMMIT?.trim() || "unknown";
  const log = (line: Record<string, unknown>) => console.log(JSON.stringify(line));
  const model = miniLmEmbedder();
  const shelf = new Shelf({ path: env.TABOR_DB, embedder: forgivingEmbedder(model, log) });
  migrateMentions(shelf.db);
  migrateCitations(shelf.db);
  const worker = startMentionWorker(shelf.db, { send: createSender() });
  const known = knownHandles(env.TABOR_MENTION_HANDLES);
  const corsOrigins = (env.TABOR_CORS_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const app = createApp({
    shelf,
    files: storageOptions(env, env.TABOR_DB, log),
    setup: { agentKeyFile: env.TABOR_AGENT_KEY_FILE ?? join(home(env), 'agent.key'), publicUrl: env.TABOR_PUBLIC_URL,
      storage: env.TABOR_FILES === 'off' ? 'File attachments are turned off.' : fileConfig(env, () => {}) ? 'Files are stored in your private bucket.' : 'Files are stored on this machine.' },
    version,
    commit,
    basePath,
    corsOrigins,
    publicUrl: env.TABOR_PUBLIC_URL,
    ticketUrl: env.TABOR_TICKET_URL,
    resolver: createShortLinkResolver(),
    embedder: { model: model.model, dims: model.dims },
    mentions: { queue: (input) => queueMentions(shelf.db, { ...input, known }), kick: () => void worker.kick() },
    log,
  });
  return { app, shelf, worker, model, log, basePath, commit };
}

async function main(): Promise<void> {
  const envFile = join(home(), '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const env = process.env;
  const { app, shelf, worker, model, log, basePath, commit } = build(env);
  const port = Number(env.TABOR_PORT ?? 8787);
  const hostname = env.TABOR_HOST ?? "127.0.0.1";
  const stop = new AbortController();
  if (env.TABOR_PUBLIC_URL) {
    let path: string | null = null;
    try { path = new URL(env.TABOR_PUBLIC_URL).pathname.replace(/\/+$/, ""); } catch { /* reported below */ }
    if (path !== basePath) log({ kind: "shelf_public_url_mismatch", note: "TABOR_PUBLIC_URL's path should be TABOR_BASE_PATH" });
  }
  const server = serve({ fetch: app.fetch, port, hostname }, () => {
    log({ kind: "shelf_listening", host: hostname, port, basePath: basePath || "/", publicUrl: env.TABOR_PUBLIC_URL ?? null, version, commit });
  });
  if (env.TABOR_ENRICH_INPROCESS === "1") {
    log({ kind: "shelf_enrich_inprocess" });
    void runForever({ store: shelfEnrichmentStore(shelf), embedder: model }, { signal: stop.signal }).catch((err) => {
      log({ kind: "shelf_enrich_stopped", error: err instanceof Error ? err.name : "unknown" });
    });
  }
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  function shutdown(signal: string): void {
    // A redeploy sends SIGTERM: every keep or toss still in its undo window reaches the store first (spec part 7),
    // then the server stops taking connections and the store closes. Sessions are in the store, so none is lost.
    const flushed = app.page.shutdown();
    log({ kind: "shelf_shutdown", signal, flushedReviews: flushed });
    stop.abort();
    worker.stop();
    const done = () => {
      app.page.pending.flushAll();
      try { shelf.close(); } catch { /* already closed */ }
      process.exit(0);
    };
    server.close(done);
    // Keep-alive connections would hold close() open: drop the idle ones now and give the rest 10 s.
    (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
    setTimeout(done, 10_000).unref();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`serve: ${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "failed"}\n`);
    process.exitCode = 1;
  });
}
