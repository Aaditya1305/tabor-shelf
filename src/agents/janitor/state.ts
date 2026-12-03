// The janitor's memory between passes: for the current approved board set, the kept items the model already judged
// "none fits", with a short reason and when. `file` leaves those out, so a quiet `--loop` never asks the model about
// the same leftovers every 2 minutes. A judgment expires after TABOR_JANITOR_RECONSIDER_DAYS (14), and a newly
// approved set clears them all. The file holds ids, short reasons and times only (titles are fetched when printed),
// is written whole to a temp file and renamed over the old one, and is mode 600.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { clean } from "./shelf.ts";

export const REASON_MAX = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface Judged {
  reason: string;
  /** ISO time the model left the item. */
  at: string;
}

export interface JanitorState {
  version: 1;
  /** The approved proposal whose board set these judgments are against; null before the first pass. */
  proposalId: string | null;
  noneFits: Record<string, Judged>;
}

export const emptyState = (proposalId: string | null = null): JanitorState => ({ version: 1, proposalId, noneFits: {} });

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Reads the state; a missing file is an empty state, and an unreadable one is an empty state with a warning. */
export function loadState(path: string, read: (p: string) => string = (p) => readFileSync(p, "utf8")): { state: JanitorState; warning?: string } {
  let raw: string;
  try {
    raw = read(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { state: emptyState() };
    return { state: emptyState(), warning: `can't read the janitor state at ${path}; starting with no leftovers` };
  }
  try {
    const v = JSON.parse(raw);
    if (v?.version !== 1 || typeof v.noneFits !== "object" || v.noneFits === null) throw new Error("shape");
    const state = emptyState(typeof v.proposalId === "string" && ULID.test(v.proposalId) ? v.proposalId : null);
    for (const [id, j] of Object.entries(v.noneFits as Record<string, any>)) {
      if (!ULID.test(id) || typeof j?.at !== "string" || Number.isNaN(Date.parse(j.at))) continue;
      state.noneFits[id] = { reason: clean(j.reason, REASON_MAX), at: j.at };
    }
    return { state };
  } catch {
    return { state: emptyState(), warning: `the janitor state at ${path} isn't valid; starting with no leftovers` };
  }
}

export interface StateFs {
  mkdir: (dir: string) => void;
  write: (path: string, data: string) => void;
  rename: (from: string, to: string) => void;
  remove: (path: string) => void;
}

const realFs: StateFs = {
  mkdir: (d) => mkdirSync(d, { recursive: true, mode: 0o700 }),
  write: (p, d) => writeFileSync(p, d, { mode: 0o600, flag: "wx" }),
  rename: (a, b) => renameSync(a, b),
  remove: (p) => rmSync(p, { force: true }),
};

/** Writes the whole state to a temp file beside it (mode 600), then renames it over the old one. */
export function saveState(path: string, state: JanitorState, fs: StateFs = realFs): void {
  fs.mkdir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify({ version: 1, proposalId: state.proposalId, noneFits: state.noneFits }, null, 2)}\n`;
  try {
    fs.write(tmp, body);
    fs.rename(tmp, path);
  } catch (e) {
    try {
      fs.remove(tmp);
    } catch { /* best effort */ }
    throw e;
  }
}

/** The state against `proposalId`: unchanged when it is the same set, empty when the approved set changed. */
export function forProposal(state: JanitorState, proposalId: string | null): JanitorState {
  return state.proposalId === proposalId ? state : emptyState(proposalId);
}

export const isFresh = (j: Judged, now: Date, reconsiderDays: number) => now.getTime() - Date.parse(j.at) < reconsiderDays * DAY_MS;

/**
 * Keeps only judgments that still matter: unexpired, and for items still unfiled (an item filed by hand, tossed or
 * gone is dropped). Returns a new state.
 */
export function prune(state: JanitorState, unfiledIds: Iterable<string>, now: Date, reconsiderDays: number): JanitorState {
  const open = new Set(unfiledIds);
  const next = emptyState(state.proposalId);
  for (const [id, j] of Object.entries(state.noneFits)) if (open.has(id) && isFresh(j, now, reconsiderDays)) next.noneFits[id] = j;
  return next;
}

/** Unfiled items the model hasn't judged yet under this state (call after prune). */
export function toJudge<T extends { id: string }>(unfiledItems: T[], state: JanitorState): T[] {
  return unfiledItems.filter((it) => !(it.id in state.noneFits));
}

/**
 * Records the items of a batch the model left: every id in `stillUnfiled` (the batch items still outside every board
 * after the run), with the model's reason when it gave one. Recording every leftover, not only those with a reason,
 * keeps an item the model skipped from bringing it back each pass.
 */
export function recordLeft(state: JanitorState, stillUnfiled: string[], left: Array<{ id: string; reason: string }>, now: Date): JanitorState {
  const reasons = new Map(left.map((l) => [l.id, l.reason]));
  const next: JanitorState = { ...state, noneFits: { ...state.noneFits } };
  for (const id of stillUnfiled) next.noneFits[id] = { reason: clean(reasons.get(id) || "left without a reason", REASON_MAX), at: now.toISOString() };
  return next;
}

// ---------------------------------------------------------------- the loop's pace

export const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** How long the loop waits before the next pass: the normal interval after a good pass, 1, 5, then 15 minutes after errors in a row. */
export function nextWaitMs(errorsInARow: number, loopMs: number): number {
  if (errorsInARow <= 0) return loopMs;
  return BACKOFF_MS[Math.min(errorsInARow, BACKOFF_MS.length) - 1]!;
}
