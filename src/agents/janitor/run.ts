// One janitor run on the Claude Agent SDK. The model gets the shelf as a remote MCP server (http, the janitor's own
// key in the Authorization header), no built-in tools, no settings, CLAUDE.md or other MCP servers from the machine,
// and only the shelf tools of its mode; anything else is denied without a prompt. Auth is the machine's Claude Code
// login (the SDK runs Claude Code), so there is no API key here.
import type { Options, Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { JanitorConfig } from "./config.ts";
import { checkProposePlan, FILE_PLAN_SCHEMA, fileSummary, PROPOSE_PLAN_SCHEMA, proposeSummary, type FilePlan, type ProposePlan } from "./plan.ts";
import { fileTask, proposeTask, SYSTEM_PROMPT } from "./prompt.ts";
import { clean, digestItem, readKept, unfiled, type CallTool } from "./shelf.ts";
import { forProposal, isFresh, loadState, prune, REASON_MAX, recordLeft, saveState, toJudge } from "./state.ts";
import { allowedTools, disallowedTools, SERVER_NAME, type Mode } from "./tools.ts";

export type QueryFn = (params: { prompt: string; options?: Options }) => Query;

export interface RunDeps {
  config: JanitorConfig;
  call: CallTool;
  query: QueryFn;
  out: (line: string) => void;
  /** SDK stderr, already scrubbed; only wired with --debug. */
  debug?: ((s: string) => void) | undefined;
  cwd: string;
}

/**
 * The environment for the Claude Code process: this one's, less the variables a parent Claude Code session sets for
 * its own children (run from a lead's session, they would nest the janitor in that session or rename its MCP tools,
 * e.g. CLAUDE_AGENT_SDK_MCP_NO_PREFIX), and less the janitor's own key file path.
 */
export function agentEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const session = /^(CLAUDECODE|CLAUDE_AGENT_SDK_.*|CLAUDE_CODE_(SESSION_ID|HOST_SESSION_ID|CHILD_SESSION|CHILD_NOTES_DIR|MESSAGING_.*|ENTRYPOINT|EXECPATH|SDK_HAS_HOST_AUTH_REFRESH)|CLAUDE_SSH_.*|CLAUDE_PID|TABOR_JANITOR_KEY_FILE)$/;
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => !session.test(k))), CLAUDE_AGENT_SDK_CLIENT_APP: "tabor-janitor/0.1.0" };
}

export function agentOptions(config: JanitorConfig, mode: Mode, dryRun: boolean, cwd: string, debug?: (s: string) => void): Options {
  return {
    model: config.model,
    systemPrompt: SYSTEM_PROMPT,
    tools: [],
    allowedTools: allowedTools(mode, dryRun),
    disallowedTools: disallowedTools(mode, dryRun),
    mcpServers: {
      [SERVER_NAME]: { type: "http", url: `${config.shelfUrl}/mcp`, headers: { Authorization: `Bearer ${config.key.reveal()}` }, alwaysLoad: true },
    },
    mcpServersDelivery: "initialize",
    strictMcpConfig: true,
    settingSources: [],
    permissionMode: "dontAsk",
    permissionPrompts: "none",
    persistSession: false,
    maxTurns: config.maxTurns,
    outputFormat: { type: "json_schema", schema: (mode === "propose" ? PROPOSE_PLAN_SCHEMA : FILE_PLAN_SCHEMA) as unknown as Record<string, unknown> },
    cwd,
    env: agentEnv(process.env),
    ...(debug ? { stderr: (s: string) => debug(config.key.scrub(s)) } : {}),
  };
}

export interface AgentOutcome {
  plan: unknown;
  toolCalls: string[];
  denied: string[];
  turns: number;
  costUsd: number;
  /** What the session offered the model, from its init message: every tool name, and the shelf server's status. */
  offered: string[];
  shelfStatus: string;
}

/** Drives one query to its result. Throws on any result other than success with a structured answer. */
export async function runAgent(deps: RunDeps, mode: Mode, dryRun: boolean, prompt: string): Promise<AgentOutcome> {
  const q = deps.query({ prompt, options: agentOptions(deps.config, mode, dryRun, deps.cwd, deps.debug) });
  const toolCalls: string[] = [];
  let offered: string[] = [];
  let shelfStatus = "unknown";
  let result: Extract<SDKMessage, { type: "result" }> | undefined;
  for await (const msg of q) {
    if (msg.type === "system" && msg.subtype === "init") {
      offered = msg.tools;
      shelfStatus = msg.mcp_servers.find((m) => m.name === SERVER_NAME)?.status ?? "missing";
    } else if (msg.type === "assistant") {
      // StructuredOutput is the SDK's own tool for the final answer, not a shelf call.
      for (const block of msg.message.content) if (block.type === "tool_use" && block.name !== "StructuredOutput") toolCalls.push(block.name.replace(`mcp__${SERVER_NAME}__`, ""));
    } else if (msg.type === "result") {
      result = msg;
    }
  }
  if (!result) throw new Error("the agent ended without a result");
  const denied = result.permission_denials.map((d) => d.tool_name);
  if (result.subtype !== "success") throw new Error(`the agent stopped: ${result.subtype}${result.errors.length ? ` (${deps.config.key.scrub(result.errors.join("; ")).slice(0, 300)})` : ""}`);
  if (result.structured_output === undefined) throw new Error("the agent gave no structured answer");
  return { plan: result.structured_output, toolCalls, denied, turns: result.num_turns, costUsd: result.total_cost_usd, offered, shelfStatus };
}

function footer(o: AgentOutcome, model: string): string {
  const counts = new Map<string, number>();
  for (const t of o.toolCalls) counts.set(t, (counts.get(t) ?? 0) + 1);
  const calls = [...counts].map(([t, n]) => `${t}×${n}`).join(", ") || "none";
  const shelfTools = o.offered.filter((t) => t.startsWith(`mcp__${SERVER_NAME}__`)).length;
  const others = o.offered.filter((t) => !t.startsWith(`mcp__${SERVER_NAME}__`) && t !== "StructuredOutput");
  return `(${model}, ${o.turns} turns, shelf ${o.shelfStatus} with ${shelfTools} tools offered${others.length ? `, other tools offered: ${others.join(", ")}` : ""}, tool calls: ${calls}${o.denied.length ? `, denied: ${[...new Set(o.denied)].join(", ")}` : ""}, est. $${o.costUsd.toFixed(3)})`;
}

/** The leftovers' reasons, for the next proposal to make room for (kept items only: the model sees them in the list). */
function proposeHints(deps: RunDeps): Array<{ id: string; reason: string }> {
  const loaded = loadState(deps.config.statePath);
  if (loaded.warning) deps.out(loaded.warning);
  return Object.entries(loaded.state.noneFits).slice(0, 500).map(([id, j]) => ({ id, reason: j.reason }));
}

export async function runPropose(deps: RunDeps, dryRun: boolean): Promise<number> {
  const startedAt = new Date().toISOString();
  const kept = await readKept(deps.call, deps.config.maxItems);
  if (kept.items.length === 0) {
    deps.out("No kept items on the shelf yet: nothing to propose.");
    return 0;
  }
  const boards = (await deps.call("shelf_boards", {})).boards.map((b: any) => ({ name: b.name, intention: b.intention, itemCount: b.itemCount }));
  const proposals = (await deps.call("shelf_proposals", { limit: 3 })).proposals.map((p: any) => ({
    version: p.version,
    state: p.state,
    boards: p.boards.map((b: any) => ({ name: b.name, intention: b.intention, items: b.itemIds.length })),
  }));
  const leftovers = proposeHints(deps);
  const prompt = proposeTask({ items: kept.items.map(digestItem), boards, proposals, dryRun, total: kept.total, capped: kept.capped, leftovers });
  const outcome = await runAgent(deps, "propose", dryRun, prompt);
  const plan = outcome.plan as ProposePlan;
  const problems = checkProposePlan(plan, kept.items.map((i) => i.id));
  if (kept.skippedAtTie) problems.push("more than 50 items share one saved time; some may not have been read");
  let proposal: { id: string; version: number } | undefined;
  if (!dryRun) {
    const pending = (await deps.call("shelf_proposals", { state: ["pending"], limit: 1 })).proposals[0];
    if (pending && pending.createdAt >= startedAt) proposal = { id: pending.id, version: pending.version };
  }
  for (const line of proposeSummary(plan, { dryRun, itemsRead: kept.items.length, proposal, problems })) deps.out(line);
  deps.out(footer(outcome, deps.config.model));
  return dryRun || proposal ? 0 : 1;
}

/** What one `file` pass did, for the loop's one line per pass. */
export interface PassStats {
  /** Kept items in no current board, before the pass. */
  unfiled: number;
  /** Of those, items not already judged "none fits" (unexpired): the ones the model is asked about. */
  newToJudge: number;
  /** Items the model filed (or would file, in a dry run). */
  filed: number;
  /** Items judged "none fits" for the current set after the pass. */
  leftovers: number;
  modelCalled: boolean;
}

/** The id of the newest approved proposal (the current board set), or null when none is approved. */
export async function currentProposalId(call: CallTool): Promise<string | null> {
  const p = (await call("shelf_proposals", { state: ["approved"], limit: 1 })).proposals?.[0];
  return typeof p?.id === "string" ? p.id : null;
}

/**
 * One `file` pass. Items already judged "none fits" for the current approved set (and not yet expired) are left out;
 * when nothing new is unfiled the model isn't called. After a real run, every batch item still unfiled is recorded
 * with the model's reason. A dry run reads the state but never writes it.
 */
export async function filePass(deps: RunDeps, dryRun: boolean, now: () => Date = () => new Date()): Promise<PassStats> {
  const boards = (await deps.call("shelf_boards", {})).boards as any[];
  if (boards.length === 0) {
    deps.out("No approved board set yet: nothing to file into. Run `janitor propose` and wait for the owner's approval.");
    return { unfiled: 0, newToJudge: 0, filed: 0, leftovers: 0, modelCalled: false };
  }
  const loaded = loadState(deps.config.statePath);
  if (loaded.warning) deps.out(loaded.warning);
  const proposalId = await currentProposalId(deps.call);
  const kept = await readKept(deps.call, Number.MAX_SAFE_INTEGER);
  const open = unfiled(kept.items);
  let state = prune(forProposal(loaded.state, proposalId), open.map((it) => it.id), now(), deps.config.reconsiderDays);
  const save = () => {
    if (!dryRun && JSON.stringify(state) !== JSON.stringify(loaded.state)) saveState(deps.config.statePath, state);
  };
  const leftovers = Object.keys(state.noneFits).length;
  if (open.length === 0) {
    save();
    deps.out(`Nothing to file: all ${kept.items.length} kept items are in a board.`);
    return { unfiled: 0, newToJudge: 0, filed: 0, leftovers, modelCalled: false };
  }
  const todo = toJudge(open, state);
  if (todo.length === 0) {
    save();
    deps.out(`Nothing new to file: the ${open.length} unfiled kept items were all judged to fit no current board (\`janitor leftovers\`).`);
    return { unfiled: open.length, newToJudge: 0, filed: 0, leftovers, modelCalled: false };
  }
  const batch = todo.slice(0, deps.config.maxItems);
  const prompt = fileTask({ items: batch.map(digestItem), boards: boards.map((b) => ({ name: b.name, intention: b.intention, itemCount: b.itemCount })), dryRun });
  const outcome = await runAgent(deps, "file", dryRun, prompt);
  const plan = outcome.plan as FilePlan;
  const batchIds = new Set(batch.map((it) => it.id));
  let after: number | undefined;
  if (!dryRun) {
    const stillOpen = unfiled((await readKept(deps.call, Number.MAX_SAFE_INTEGER)).items).map((it) => it.id);
    after = stillOpen.length;
    state = recordLeft(state, stillOpen.filter((id) => batchIds.has(id)), plan.left.filter((l) => batchIds.has(l.id)), now());
    save();
  }
  for (const line of fileSummary(plan, { dryRun, unfiledBefore: todo.length, unfiledAfter: after })) deps.out(line);
  deps.out(footer(outcome, deps.config.model));
  const filed = new Set(plan.filed.flatMap((f) => f.itemIds).filter((id) => batchIds.has(id))).size;
  return { unfiled: open.length, newToJudge: todo.length, filed, leftovers: Object.keys(state.noneFits).length, modelCalled: true };
}

export async function runFile(deps: RunDeps, dryRun: boolean): Promise<number> {
  await filePass(deps, dryRun);
  return 0;
}

/**
 * `janitor leftovers`: the items judged "none fits" for the current set, each with its title (read now with
 * shelf_get; titles aren't kept in the state) and the model's reason. This is what the next proposal should make room for.
 */
export async function runLeftovers(deps: RunDeps, now: () => Date = () => new Date()): Promise<number> {
  const loaded = loadState(deps.config.statePath);
  if (loaded.warning) deps.out(loaded.warning);
  const proposalId = await currentProposalId(deps.call);
  if (loaded.state.proposalId !== proposalId) {
    deps.out(proposalId ? "No leftovers for the current board set yet (it changed since the last `janitor file`)." : "No approved board set yet: no leftovers.");
    return 0;
  }
  const entries = Object.entries(loaded.state.noneFits).sort(([, a], [, b]) => b.at.localeCompare(a.at));
  if (entries.length === 0) {
    deps.out("No leftovers: every unfiled item the janitor saw found a board, or none is unfiled.");
    return 0;
  }
  deps.out(`${entries.length} kept items fit no current board (titles are the pages' words):`);
  for (const [id, j] of entries) {
    const got = await deps.call("shelf_get", { id });
    const title = got.notFound ? "(not visible)" : clean(got.item?.title || got.item?.url || got.item?.text || "(untitled)", 80);
    const stale = isFresh(j, now(), deps.config.reconsiderDays) ? "" : " (expired: offered again next pass)";
    deps.out(`  ${id}  ${title}`);
    deps.out(`      ${clean(j.reason, REASON_MAX)}  [${j.at.slice(0, 10)}]${stale}`);
  }
  return 0;
}
