// The model's final answer, as structured output: the set it proposed (or would propose) and the items it filed (or
// would file). The run checks it against the shelf's own limits and prints a short summary; a dry run prints only this.
import { clean } from "./shelf.ts";

const ULID = { type: "string", pattern: "^[0-9A-HJKMNP-TV-Z]{26}$" };
const left = { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "reason"], properties: { id: ULID, reason: { type: "string", maxLength: 200 } } } };

export const PROPOSE_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["boards", "unplaced", "note"],
  properties: {
    boards: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "intention", "itemIds"],
        properties: { name: { type: "string", maxLength: 60 }, intention: { type: "string", maxLength: 300 }, itemIds: { type: "array", items: ULID } },
      },
    },
    unplaced: left,
    note: { type: "string", maxLength: 1000 },
  },
} as const;

export const FILE_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["filed", "left"],
  properties: {
    filed: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["board", "itemIds"], properties: { board: { type: "string" }, itemIds: { type: "array", items: ULID } } },
    },
    left,
  },
} as const;

export interface ProposePlan {
  boards: Array<{ name: string; intention: string; itemIds: string[] }>;
  unplaced: Array<{ id: string; reason: string }>;
  note: string;
}
export interface FilePlan {
  filed: Array<{ board: string; itemIds: string[] }>;
  left: Array<{ id: string; reason: string }>;
}

/** Where a proposed set breaks the janitor's own rules (5 to 12 boards, at most 2 boards an item, every item accounted for). */
export function checkProposePlan(plan: ProposePlan, itemIds: string[]): string[] {
  const problems: string[] = [];
  const n = plan.boards.length;
  if (n < 5 || n > 12) problems.push(`${n} boards (the janitor aims for 5 to 12)`);
  const names = new Map<string, number>();
  for (const b of plan.boards) {
    const k = b.name.trim().toLowerCase();
    names.set(k, (names.get(k) ?? 0) + 1);
    if (!b.name.trim() || b.name.length > 60 || /\n/.test(b.name)) problems.push(`board name "${clean(b.name, 70)}" isn't 1 to 60 characters on one line`);
    if (!b.intention.trim() || b.intention.length > 300) problems.push(`board "${clean(b.name, 60)}": intention isn't 1 to 300 characters`);
  }
  for (const [k, c] of names) if (c > 1) problems.push(`board name "${clean(k, 60)}" is used ${c} times`);
  const known = new Set(itemIds);
  const placed = new Map<string, number>();
  for (const b of plan.boards) for (const id of new Set(b.itemIds)) placed.set(id, (placed.get(id) ?? 0) + 1);
  const unknown = [...placed.keys()].filter((id) => !known.has(id));
  if (unknown.length) problems.push(`${unknown.length} item ids not among the kept items read`);
  const over = [...placed].filter(([, c]) => c > 2).length;
  if (over) problems.push(`${over} items in more than 2 boards`);
  const unplaced = new Set(plan.unplaced.map((u) => u.id));
  const missing = itemIds.filter((id) => !placed.has(id) && !unplaced.has(id)).length;
  if (missing) problems.push(`${missing} items neither placed nor left with a reason`);
  return problems;
}

export function proposeSummary(plan: ProposePlan, opts: { dryRun: boolean; itemsRead: number; proposal?: { id: string; version: number } | undefined; problems: string[] }): string[] {
  const head = opts.dryRun
    ? `Dry run: would propose ${plan.boards.length} boards from ${opts.itemsRead} kept items (nothing sent).`
    : opts.proposal
      ? `Proposed version ${opts.proposal.version} (${opts.proposal.id}): ${plan.boards.length} boards from ${opts.itemsRead} kept items, waiting for the owner's approval.`
      : `The model returned ${plan.boards.length} boards, but no new pending proposal is on the shelf.`;
  const width = Math.max(0, ...plan.boards.map((b) => clean(b.name, 60).length));
  const lines = [head, ""];
  for (const b of plan.boards) lines.push(`  ${clean(b.name, 60).padEnd(width)}  ${String(new Set(b.itemIds).size).padStart(4)}  ${clean(b.intention, 120)}`);
  lines.push("", `Unplaced: ${plan.unplaced.length}`);
  for (const u of plan.unplaced.slice(0, 10)) lines.push(`  ${u.id}  ${clean(u.reason, 120)}`);
  if (plan.unplaced.length > 10) lines.push(`  … and ${plan.unplaced.length - 10} more`);
  if (plan.note) lines.push("", `Note: ${clean(plan.note, 600)}`);
  if (opts.problems.length) lines.push("", "Checks:", ...opts.problems.map((p) => `  ${p}`));
  return lines;
}

export function fileSummary(plan: FilePlan, opts: { dryRun: boolean; unfiledBefore: number; unfiledAfter?: number | undefined }): string[] {
  const n = new Set(plan.filed.flatMap((f) => f.itemIds)).size;
  const head = opts.dryRun
    ? `Dry run: would file ${n} of ${opts.unfiledBefore} unfiled kept items (nothing sent).`
    : `Filed ${n} of ${opts.unfiledBefore} unfiled kept items${opts.unfiledAfter !== undefined ? `; ${opts.unfiledAfter} still unfiled` : ""}.`;
  const lines = [head];
  for (const f of plan.filed) lines.push(`  ${clean(f.board, 60)}: ${f.itemIds.length}`);
  if (plan.left.length) {
    lines.push(`Left: ${plan.left.length}`);
    for (const l of plan.left.slice(0, 10)) lines.push(`  ${l.id}  ${clean(l.reason, 120)}`);
    if (plan.left.length > 10) lines.push(`  … and ${plan.left.length - 10} more`);
  }
  return lines;
}
