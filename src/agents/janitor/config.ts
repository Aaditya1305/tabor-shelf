// The janitor's settings, from env. The shelf key is read from its file once at start and held in a ShelfKey, which
// prints as "[key]" however it is turned into text (String, JSON, util.inspect), so a log line or error can't carry it.
import { homedir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_MAX_TURNS = 30;
export const DEFAULT_MAX_ITEMS = 500;
/** shelf_board_propose takes at most 2,000 item ids in all. */
export const MAX_ITEMS_CEILING = 2000;
export const LOOP_MS = 2 * 60 * 1000;
export const DEFAULT_RECONSIDER_DAYS = 14;

export class JanitorConfigError extends Error {}

export class ShelfKey {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  /** The only way to the key itself: for the Authorization header, nothing else. */
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "[key]";
  }
  toJSON(): string {
    return "[key]";
  }
  [inspect.custom](): string {
    return "[key]";
  }
  /** Blanks the key out of any text before it is printed. */
  scrub(s: string): string {
    return this.#value ? s.split(this.#value).join("[key]") : s;
  }
}

export interface JanitorConfig {
  shelfUrl: string;
  model: string;
  maxTurns: number;
  maxItems: number;
  key: ShelfKey;
  /** Where the janitor keeps its leftovers between passes (state.ts). */
  statePath: string;
  /** Days before an item judged "none fits" is offered to the model again. */
  reconsiderDays: number;
}

/** TABOR_JANITOR_STATE, else ~/.local/share/tabor-shelf/janitor-state.json. */
export function statePath(env: Record<string, string | undefined>): string {
  const set = env.TABOR_JANITOR_STATE?.trim();
  if (set) return set;
  return join(env.HOME?.trim() || homedir(), ".local", "share", "tabor-shelf", "janitor-state.json");
}

function wholeNumber(env: Record<string, string | undefined>, name: string, dflt: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return dflt;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new JanitorConfigError(`${name} must be a whole number above 0`);
  return Math.min(Number(raw), max);
}

/**
 * TABOR_SHELF_URL (required: the shelf's base address, base path included; there is no default, so the janitor never
 * reaches the live shelf by accident), TABOR_JANITOR_KEY_FILE (required: one line, a key minted shelf:read,shelf:curate),
 * TABOR_JANITOR_MODEL, TABOR_JANITOR_MAX_TURNS, TABOR_JANITOR_MAX_ITEMS, TABOR_JANITOR_STATE (the leftovers file) and
 * TABOR_JANITOR_RECONSIDER_DAYS (14).
 */
export function loadConfig(env: Record<string, string | undefined>, readFile: (path: string) => string): JanitorConfig {
  const url = env.TABOR_SHELF_URL?.trim();
  if (!url) throw new JanitorConfigError("set TABOR_SHELF_URL to the shelf's base address (base path included)");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new JanitorConfigError("TABOR_SHELF_URL isn't a URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new JanitorConfigError("TABOR_SHELF_URL must be http(s)");
  if (parsed.username || parsed.password) throw new JanitorConfigError("TABOR_SHELF_URL must not carry a login");
  const keyFile = env.TABOR_JANITOR_KEY_FILE?.trim();
  if (!keyFile) throw new JanitorConfigError("set TABOR_JANITOR_KEY_FILE to the file holding the janitor's shelf key");
  let raw: string;
  try {
    raw = readFile(keyFile);
  } catch {
    throw new JanitorConfigError(`can't read the key file ${keyFile} (expected one line holding the janitor's key)`);
  }
  const value = raw.trim();
  if (!value || /\s/.test(value)) throw new JanitorConfigError(`the key file ${keyFile} should hold one key on one line`);
  return {
    shelfUrl: url.replace(/\/+$/, ""),
    model: env.TABOR_JANITOR_MODEL?.trim() || DEFAULT_MODEL,
    maxTurns: wholeNumber(env, "TABOR_JANITOR_MAX_TURNS", DEFAULT_MAX_TURNS, 200),
    maxItems: wholeNumber(env, "TABOR_JANITOR_MAX_ITEMS", DEFAULT_MAX_ITEMS, MAX_ITEMS_CEILING),
    key: new ShelfKey(value),
    statePath: statePath(env),
    reconsiderDays: wholeNumber(env, "TABOR_JANITOR_RECONSIDER_DAYS", DEFAULT_RECONSIDER_DAYS, 3650),
  };
}
