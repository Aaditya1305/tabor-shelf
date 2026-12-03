// The janitor's memory between passes (APP-54 follow-up): items judged "none fits" aren't offered to the model again
// until they expire or a new set is approved, the state file is written atomically and mode 600, `leftovers` prints
// them with titles read at print time, `propose` hands their reasons to the model, and the loop's pace and pass log.
// No network and no model: the real app in process and a fake Agent SDK query. All data is synthetic.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { main, type Io } from "../bin/janitor.ts";
import { LOOP_MS } from "../src/agents/janitor/config.ts";
import type { QueryFn } from "../src/agents/janitor/run.ts";
import { emptyState, forProposal, loadState, nextWaitMs, prune, recordLeft, saveState, toJudge, type StateFs } from "../src/agents/janitor/state.ts";
import { harness } from "./server-harness.ts";

const BASE = "http://shelf.test/shelf";
const DIR = mkdtempSync(join(tmpdir(), "janitor-state-test-"));
let n = 0;
const fresh = () => join(DIR, `s${++n}`, "janitor-state.json");
const id = (k: number) => `01JZ${String(k).padStart(22, "0")}`;
const DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- pure parts

test("prune: expired judgments and items no longer unfiled drop out; toJudge leaves the rest out", () => {
  const now = new Date("2026-11-30T12:00:00.000Z");
  let s = forProposal(emptyState(), id(90));
  s = recordLeft(s, [id(1), id(2), id(3)], [{ id: id(1), reason: "a recipe" }], new Date(now.getTime() - 15 * DAY));
  s = recordLeft(s, [id(2), id(3)], [{ id: id(2), reason: "one-off\u001b[31m note" }], new Date(now.getTime() - 2 * DAY));
  assert.deepEqual(s.noneFits[id(1)]!.reason, "a recipe");
  assert.deepEqual(s.noneFits[id(2)]!.reason, "one-off [31m note");
  assert.deepEqual(s.noneFits[id(3)]!.reason, "left without a reason");
  const kept = prune(s, [id(1), id(2), id(4)], now, 14);
  assert.deepEqual(Object.keys(kept.noneFits), [id(2)], "id 1 expired after 14 days; id 3 was filed since");
  assert.deepEqual(Object.keys(prune(s, [id(1), id(2)], now, 30).noneFits).sort(), [id(1), id(2)], "a longer window keeps it");
  const items = [id(1), id(2), id(4)].map((x) => ({ id: x }));
  assert.deepEqual(toJudge(items, kept).map((i) => i.id), [id(1), id(4)]);
});

test("forProposal: the same set keeps its judgments; a new approved set starts empty", () => {
  const s = recordLeft(forProposal(emptyState(), id(90)), [id(1)], [], new Date());
  assert.equal(forProposal(s, id(90)), s);
  assert.deepEqual(forProposal(s, id(91)), { version: 1, proposalId: id(91), noneFits: {} });
  assert.deepEqual(forProposal(s, null).noneFits, {});
});

test("nextWaitMs: the normal interval after a good pass, then 1, 5 and 15 minutes after errors in a row", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 50].map((e) => nextWaitMs(e, LOOP_MS)), [LOOP_MS, 60_000, 300_000, 900_000, 900_000, 900_000]);
});

test("saveState: atomic (temp file renamed over), mode 600, ids and reasons only; a failed rename leaves the old file", () => {
  const path = fresh();
  const s = recordLeft(forProposal(emptyState(), id(90)), [id(1)], [{ id: id(1), reason: "no board for food" }], new Date("2026-11-30T00:00:00.000Z"));
  saveState(path, s);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(path, "..")), ["janitor-state.json"], "no temp file left behind");
  const onDisk = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(onDisk, { version: 1, proposalId: id(90), noneFits: { [id(1)]: { reason: "no board for food", at: "2026-11-30T00:00:00.000Z" } } });
  assert.deepEqual(loadState(path).state, s);

  const before = readFileSync(path, "utf8");
  const ops: string[] = [];
  const failing: StateFs = {
    mkdir: () => {},
    write: (p, d) => { ops.push(`write ${p.endsWith(".tmp")}`); writeFileSync(p, d, { mode: 0o600 }); },
    rename: () => { throw new Error("rename failed"); },
    remove: (p) => { ops.push(`remove ${p.endsWith(".tmp")}`); rmSync(p, { force: true }); },
  };
  assert.throws(() => saveState(path, recordLeft(s, [id(2)], [], new Date()), failing), /rename failed/);
  assert.deepEqual(ops, ["write true", "remove true"]);
  assert.equal(readFileSync(path, "utf8"), before, "the old state is intact");
  assert.deepEqual(readdirSync(join(path, "..")), ["janitor-state.json"]);
});

test("loadState: missing is empty; garbage is empty with a warning; bad ids are dropped", () => {
  assert.deepEqual(loadState(join(DIR, "none.json")), { state: emptyState() });
  const bad = fresh();
  saveState(bad, emptyState());
  writeFileSync(bad, "{not json");
  const r = loadState(bad);
  assert.deepEqual(r.state, emptyState());
  assert.match(r.warning!, /isn't valid/);
  writeFileSync(bad, JSON.stringify({ version: 1, proposalId: id(90), noneFits: { "not-an-id": { reason: "x", at: "2026-11-30T00:00:00Z" }, [id(1)]: { reason: "ok", at: "2026-11-30T00:00:00Z" } } }));
  assert.deepEqual(Object.keys(loadState(bad).state.noneFits), [id(1)]);
});

// ---------------------------------------------------------------- end to end

function shelf(n: number) {
  const h = harness();
  h.keys.janitor = h.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const ids: string[] = [];
  const add = (i: number) => {
    const item = h.shelf.save({ actor: h.owner, url: `https://example.com/page/${i}` }).item!;
    h.shelf.setEnrichment(item.id, { state: "done", title: `Synthetic page ${i}`, description: "A made-up page.", classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Synthetic." } });
    ids.push(item.id);
    return item.id;
  };
  for (let i = 0; i < n; i++) add(i);
  const keyFile = join(DIR, `key-${++keyN}`);
  writeFileSync(keyFile, `${h.keys.janitor}\n`, { mode: 0o600 });
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), `${BASE}/mcp`);
    return h.app.request("/mcp", init);
  }) as typeof fetch;
  const env = { TABOR_SHELF_URL: BASE, TABOR_JANITOR_KEY_FILE: keyFile, TABOR_JANITOR_STATE: fresh() };
  const approve = async (boards: Array<{ name: string; itemIds: string[] }>) => {
    const p = await h.call("owner", "shelf_board_propose", { boards: boards.map((b) => ({ ...b, intention: `What ${b.name} holds.` })) });
    await h.call("owner", "shelf_proposal_decide", { id: p.out.proposal.id, decision: "approve" });
    return p.out.proposal.id as string;
  };
  return { h, ids, add, fetchFn, env, approve };
}
let keyN = 0;

/** A fake model: records each prompt, then does what `act` says and answers with its plan. */
function model(act: (prompt: string) => Promise<unknown>) {
  const prompts: string[] = [];
  const q = (({ prompt, options }: { prompt: string; options?: Options }) => {
    prompts.push(prompt);
    return (async function* () {
      const plan = await act(prompt);
      yield { type: "system", subtype: "init", tools: [...options!.allowedTools!, "StructuredOutput"], mcp_servers: [{ name: "shelf", status: "connected" }] };
      yield { type: "result", subtype: "success", num_turns: 2, total_cost_usd: 0.01, permission_denials: [], structured_output: plan, errors: [] };
    })();
  }) as unknown as QueryFn;
  return { q, prompts };
}

function io(env: Record<string, string>, fetchFn: typeof fetch, query: QueryFn, sleep: Io["sleep"] = async () => {}) {
  const out: string[] = [];
  const err: string[] = [];
  const x: Io = { env, readFile: (p) => readFileSync(p, "utf8"), fetch: fetchFn, query, out: (s) => out.push(s), err: (s) => err.push(s), sleep, cwd: DIR };
  return { io: x, out: () => out.join(""), err: () => err.join("") };
}

test("file remembers what fits nowhere: no model call when every unfiled item is judged; only new items go to the model", async () => {
  const { h, ids, add, fetchFn, env, approve } = shelf(4);
  const setA = await approve([{ name: "Motion ideas", itemIds: [ids[0]!, ids[1]!] }]);
  const m = model(async (prompt) => {
    const offered = ids.filter((x) => prompt.includes(x));
    if (offered.includes(ids[2]!)) {
      await h.call("janitor", "shelf_board_file", { board: "Motion ideas", itemIds: [ids[2]!] });
      return { filed: [{ board: "Motion ideas", itemIds: [ids[2]!] }], left: [{ id: ids[3]!, reason: "a recipe; no board for food" }] };
    }
    return { filed: [], left: [] }; // leaves whatever it got, without a reason
  });

  let r = io(env, fetchFn, m.q);
  assert.equal(await main(["file"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 1);
  const saved = JSON.parse(readFileSync(env.TABOR_JANITOR_STATE, "utf8"));
  assert.equal(saved.proposalId, setA);
  assert.deepEqual(Object.keys(saved.noneFits), [ids[3]]);
  assert.equal(saved.noneFits[ids[3]!].reason, "a recipe; no board for food");
  assert.ok(!JSON.stringify(saved).includes("Synthetic page"), "no titles in the state");
  assert.equal(statSync(env.TABOR_JANITOR_STATE).mode & 0o777, 0o600);

  r = io(env, fetchFn, m.q);
  assert.equal(await main(["file"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 1, "every unfiled item is judged: no model call");
  assert.match(r.out(), /Nothing new to file: the 1 unfiled kept items were all judged to fit no current board/);

  r = io(env, fetchFn, m.q);
  assert.equal(await main(["file", "--dry-run"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 1, "a dry run skips them too");

  const fifth = add(4);
  r = io(env, fetchFn, m.q);
  assert.equal(await main(["file"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 2);
  assert.ok(m.prompts[1]!.includes(fifth) && !m.prompts[1]!.includes(ids[3]!), "only the new item is offered");
  const after = JSON.parse(readFileSync(env.TABOR_JANITOR_STATE, "utf8"));
  assert.deepEqual(Object.keys(after.noneFits).sort(), [ids[3], fifth].sort());
  assert.equal(after.noneFits[fifth].reason, "left without a reason", "skipped without a reason still counts as judged");

  // leftovers: titles read now, reasons from the state.
  r = io(env, fetchFn, m.q);
  assert.equal(await main(["leftovers"], r.io), 0, r.err());
  assert.match(r.out(), /^2 kept items fit no current board/);
  assert.match(r.out(), new RegExp(`${ids[3]}  Synthetic page 3\\n +a recipe; no board for food  \\[\\d{4}-\\d\\d-\\d\\d\\]`));
  assert.match(r.out(), new RegExp(`${fifth}  Synthetic page 4`));
  assert.equal(m.prompts.length, 2, "leftovers never calls the model");

  // propose hands the reasons to the model as hints.
  const p = model(async () => ({ boards: [{ name: "Food", intention: "Recipes.", itemIds: [ids[3]!] }], unplaced: [], note: "x" }));
  r = io(env, fetchFn, p.q);
  await main(["propose", "--dry-run"], r.io);
  assert.match(p.prompts[0]!, /you left 2 items because no board fit them/);
  assert.match(p.prompts[0]!, /<shelf_data>[\s\S]*"leftoversFromFiling":\[[^\]]*a recipe; no board for food[\s\S]*<\/shelf_data>/);

  // A newly approved set clears the judgments: both leftovers go to the model again.
  const setB = await approve([{ name: "Food", itemIds: [ids[0]!] }, { name: "Motion ideas", itemIds: [ids[1]!, ids[2]!] }]);
  r = io(env, fetchFn, m.q);
  assert.equal(await main(["leftovers"], r.io), 0);
  assert.match(r.out(), /No leftovers for the current board set yet/);
  r = io(env, fetchFn, m.q);
  assert.equal(await main(["file"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 3);
  assert.ok(m.prompts[2]!.includes(ids[3]!) && m.prompts[2]!.includes(fifth));
  assert.equal(JSON.parse(readFileSync(env.TABOR_JANITOR_STATE, "utf8")).proposalId, setB);
});

test("an expired judgment is offered again", async () => {
  const { ids, fetchFn, env, approve } = shelf(2);
  const setA = await approve([{ name: "Motion ideas", itemIds: [ids[0]!] }]);
  const old = new Date(Date.now() - 15 * DAY).toISOString();
  saveState(env.TABOR_JANITOR_STATE, { version: 1, proposalId: setA, noneFits: { [ids[1]!]: { reason: "a one-off", at: old } } });
  const m = model(async () => ({ filed: [], left: [{ id: ids[1]!, reason: "still a one-off" }] }));
  let r = io({ ...env, TABOR_JANITOR_RECONSIDER_DAYS: "30" }, fetchFn, m.q);
  assert.equal(await main(["file"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 0, "within 30 days: still judged");
  r = io(env, fetchFn, m.q);
  assert.equal(await main(["file"], r.io), 0, r.err());
  assert.equal(m.prompts.length, 1, "past 14 days: offered again");
  const j = JSON.parse(readFileSync(env.TABOR_JANITOR_STATE, "utf8")).noneFits[ids[1]!];
  assert.equal(j.reason, "still a one-off");
  assert.ok(j.at > old);
});

test("--loop: one JSON line per pass, the model only on the first, and 1/5/15 minute waits when the shelf errors", async () => {
  const { h, ids, fetchFn, env, approve } = shelf(3);
  await approve([{ name: "Motion ideas", itemIds: [ids[0]!] }]);
  const m = model(async () => {
    await h.call("janitor", "shelf_board_file", { board: "Motion ideas", itemIds: [ids[1]!] });
    return { filed: [{ board: "Motion ideas", itemIds: [ids[1]!] }], left: [{ id: ids[2]!, reason: "fits nothing" }] };
  });
  const STOP = new Error("stop the loop");
  let failing = false;
  const flaky = (async (u: string | URL | Request, init?: RequestInit) => (failing ? new Response("down", { status: 503 }) : fetchFn(u, init))) as typeof fetch;
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    if (waits.length === 2) failing = true;
    if (waits.length === 5) failing = false;
    if (waits.length === 6) throw STOP;
  };
  const r = io(env, flaky, m.q, sleep);
  assert.equal(await main(["file", "--loop"], r.io), 1, "the test's stop ends the loop");
  assert.deepEqual(waits, [LOOP_MS, LOOP_MS, 60_000, 300_000, 900_000, LOOP_MS]);
  const passes = r.out().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  assert.equal(passes.length, 6);
  const pick = ({ pass, unfiled, newToJudge, filed, leftovers, modelCalled }: any) => ({ pass, unfiled, newToJudge, filed, leftovers, modelCalled });
  assert.deepEqual(pick(passes[0]), { pass: 1, unfiled: 2, newToJudge: 2, filed: 1, leftovers: 1, modelCalled: true });
  assert.deepEqual(pick(passes[1]), { pass: 2, unfiled: 1, newToJudge: 0, filed: 0, leftovers: 1, modelCalled: false });
  assert.deepEqual(passes.slice(2, 5).map((p) => [p.pass, p.error, p.retryInMinutes]), [[3, true, 1], [4, true, 5], [5, true, 15]]);
  assert.deepEqual(pick(passes[5]), { pass: 6, unfiled: 1, newToJudge: 0, filed: 0, leftovers: 1, modelCalled: false });
  assert.equal(m.prompts.length, 1);
  assert.match(r.err(), /the shelf answered 503; trying again in 1 minute\n/);
  assert.match(r.err(), /trying again in 15 minutes/);
  assert.ok(!r.out().includes(h.keys.janitor!) && !r.err().includes(h.keys.janitor!));
  assert.ok(existsSync(env.TABOR_JANITOR_STATE));
});
