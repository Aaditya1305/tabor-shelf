// janitor: the shelf's curator agent (APP-54, spec part 10 addendum), on the Claude Agent SDK.
//   janitor propose [--dry-run]          read every kept item, propose a fresh board set once (waits for the owner's approval)
//   janitor file [--dry-run] [--loop]    file kept items that are in no current board; --loop repeats every 2 minutes
//   janitor leftovers                    the kept items judged to fit no current board, with the model's reasons
// It reaches the shelf only over MCP (HTTP) with its own key (shelf:read,shelf:curate). Auth for the model is the
// machine's Claude Code login. The key is read once at start and never printed: every line out is scrubbed of it.
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { JanitorConfigError, LOOP_MS, loadConfig, type ShelfKey } from "../src/agents/janitor/config.ts";
import { filePass, runFile, runLeftovers, runPropose, type QueryFn } from "../src/agents/janitor/run.ts";
import { nextWaitMs } from "../src/agents/janitor/state.ts";
import { shelfClient } from "../src/agents/janitor/shelf.ts";

export const HELP = `janitor: sorts the Tabor shelf into boards.

  janitor propose [--dry-run]          propose a fresh board set from every kept item (the owner approves it once)
  janitor file [--dry-run] [--loop]    file kept items that are in no current board (--loop: every 2 minutes)
  janitor leftovers                    list the kept items judged to fit no current board, with reasons

  file skips items already judged to fit no board (until they are 14 days old or a new set is approved), so a quiet
  loop doesn't call the model. --loop prints one JSON line per pass and backs off 1, 5, then 15 minutes on errors.

  --dry-run   the model plans with read tools only and prints what it would do; nothing is written
  --debug     print the Agent SDK's stderr (scrubbed of the key)

  Env: TABOR_SHELF_URL (required), TABOR_JANITOR_KEY_FILE (required; a shelf:read,shelf:curate key),
  TABOR_JANITOR_MODEL (default claude-sonnet-5-5), TABOR_JANITOR_MAX_TURNS (30), TABOR_JANITOR_MAX_ITEMS (500),
  TABOR_JANITOR_STATE (default ~/.local/share/tabor-shelf/janitor-state.json), TABOR_JANITOR_RECONSIDER_DAYS (14).
  The model runs on this machine's Claude Code login.`;

export interface Io {
  env: Record<string, string | undefined>;
  readFile: (path: string) => string;
  fetch: typeof fetch;
  query: QueryFn;
  out: (s: string) => void;
  err: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  cwd: string;
}

export async function main(argv: string[], io: Io): Promise<number> {
  let key: ShelfKey | undefined;
  const scrub = (s: string) => (key ? key.scrub(s) : s);
  const out = (s: string) => io.out(`${scrub(s)}\n`);
  const err = (s: string) => io.err(`${scrub(s)}\n`);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { "dry-run": { type: "boolean" }, loop: { type: "boolean" }, debug: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  } catch (e) {
    err(`janitor: ${e instanceof Error ? e.message.split("\n")[0] : "bad arguments"} (janitor --help)`);
    return 2;
  }
  const [mode] = parsed.positionals;
  if (parsed.values.help || !mode) {
    out(HELP);
    return parsed.values.help ? 0 : 2;
  }
  if (mode !== "propose" && mode !== "file" && mode !== "leftovers") {
    err(`janitor: unknown mode ${mode.slice(0, 40)} (janitor --help)`);
    return 2;
  }
  if (parsed.values.loop && mode !== "file") {
    err("janitor: --loop is for file");
    return 2;
  }
  if (parsed.values["dry-run"] && mode === "leftovers") {
    err("janitor: leftovers only reads; --dry-run is for propose and file");
    return 2;
  }
  try {
    const config = loadConfig(io.env, io.readFile);
    key = config.key;
    const deps = {
      config,
      call: shelfClient(config.shelfUrl, config.key, io.fetch),
      query: io.query,
      out,
      debug: parsed.values.debug ? (s: string) => io.err(s) : undefined,
      cwd: io.cwd,
    };
    const dryRun = !!parsed.values["dry-run"];
    if (mode === "propose") return await runPropose(deps, dryRun);
    if (mode === "leftovers") return await runLeftovers(deps);
    if (!parsed.values.loop) return await runFile(deps, dryRun);
    let errorsInARow = 0;
    for (let pass = 1; ; pass++) {
      const at = new Date().toISOString();
      try {
        const s = await filePass(deps, dryRun);
        errorsInARow = 0;
        out(JSON.stringify({ pass, at, ...s }));
      } catch (e) {
        errorsInARow++;
        const wait = nextWaitMs(errorsInARow, LOOP_MS);
        out(JSON.stringify({ pass, at, error: true, retryInMinutes: wait / 60_000 }));
        err(`janitor: ${e instanceof Error ? e.message : "something went wrong"}; trying again in ${wait / 60_000} minute${wait === 60_000 ? "" : "s"}`);
      }
      await io.sleep(nextWaitMs(errorsInARow, LOOP_MS));
    }
  } catch (e) {
    err(`janitor: ${e instanceof JanitorConfigError || e instanceof Error ? e.message : "something went wrong"}`);
    return 1;
  }
}

if (import.meta.main) {
  // A neutral working directory: nothing from a checkout (CLAUDE.md, .mcp.json) is near the agent.
  const cwd = join(homedir(), ".cache", "tabor-janitor");
  mkdirSync(cwd, { recursive: true });
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    readFile: (p) => readFileSync(p, "utf8"),
    fetch: globalThis.fetch,
    query,
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    cwd,
  });
}
