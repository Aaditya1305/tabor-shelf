// The janitor's own reads, before and after the model runs: plain MCP tools/call over HTTP with its key, the same path
// any agent takes (no direct db access). Reading every kept item in code, rather than leaving the paging to the model,
// makes the item budget exact and keeps a quiet `file --loop` from calling the model when nothing is unfiled.
import type { ShelfKey } from "./config.ts";

export type CallTool = (tool: string, args: Record<string, unknown>) => Promise<any>;

export class ShelfCallError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

export function shelfClient(base: string, key: ShelfKey, fetchFn: typeof fetch = globalThis.fetch): CallTool {
  let id = 0;
  return async (tool, args) => {
    let res: Response;
    try {
      res = await fetchFn(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${key.reveal()}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: tool, arguments: args } }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new ShelfCallError(`can't reach the shelf (${e instanceof Error ? e.name : "network error"})`, "network");
    }
    if (res.status === 401) throw new ShelfCallError("the shelf refused the janitor's key (401)", "unauthorized");
    if (res.status === 429) throw new ShelfCallError("too many calls; the shelf asked to wait a minute (429)", "rate-limited");
    if (!res.ok) throw new ShelfCallError(`the shelf answered ${res.status}`, "http");
    const msg = (await res.json().catch(() => null)) as any;
    if (!msg) throw new ShelfCallError("the shelf's answer wasn't JSON", "bad-answer");
    if (msg.error) throw new ShelfCallError(`${tool}: ${String(msg.error.message).slice(0, 200)}`, "rpc");
    const text = msg.result?.content?.[0]?.text;
    if (typeof text !== "string") throw new ShelfCallError(`${tool}: the answer had no text`, "bad-answer");
    const body = JSON.parse(text);
    if (msg.result.isError) throw new ShelfCallError(`${tool}: ${body?.error?.code ?? "error"}: ${String(body?.error?.message ?? "").slice(0, 200)}`, body?.error?.code ?? "error");
    return body;
  };
}

export interface KeptRead {
  items: any[];
  /** Kept items the shelf says this key may see. */
  total: number;
  /** True when the item budget stopped the read before the end. */
  capped: boolean;
  /** Items sharing one timestamp beyond a full page can't be paged past by time; counted, never guessed. */
  skippedAtTie: boolean;
}

const PAGE = 50;

/**
 * Every kept item, newest first, up to `max`: shelf_recent pages of 50, each the next one `until` the oldest time
 * seen (until is inclusive, so ids already read are dropped). A page that brings nothing new while full means more
 * than 50 items share one timestamp; the read steps one millisecond back and says so.
 */
export async function readKept(call: CallTool, max: number): Promise<KeptRead> {
  const seen = new Set<string>();
  const items: any[] = [];
  let until: string | undefined;
  let total = 0;
  let skippedAtTie = false;
  for (let guard = 0; guard < 1000; guard++) {
    const page = await call("shelf_recent", { state: ["kept"], limit: PAGE, ...(until ? { until } : {}) });
    if (guard === 0) total = page.total ?? page.items.length;
    let fresh = 0;
    for (const it of page.items as any[]) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      items.push(it);
      fresh++;
      if (items.length >= max) return { items, total, capped: items.length < total, skippedAtTie };
    }
    if (page.items.length < PAGE) break;
    const oldest = page.items[page.items.length - 1].createdAt as string;
    if (fresh === 0) {
      skippedAtTie = true;
      until = new Date(new Date(oldest).getTime() - 1).toISOString();
    } else {
      until = oldest;
    }
  }
  return { items, total, capped: false, skippedAtTie };
}

/** Kept items in no current board this key can see: the ones `file` places. */
export function unfiled(items: any[]): any[] {
  return items.filter((it) => it.state === "kept" && !(Array.isArray(it.boards) && it.boards.length > 0));
}

/** Saved text may hold control characters or escapes: drop them, fold whitespace, cut to n. */
export function clean(s: unknown, n: number): string {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/**
 * One item as the model sees it: compact, and split between his own words (`hisNotes`) and everyone else's (title,
 * description, why, other savers' notes), which the prompt marks as data.
 */
export function digestItem(it: any): Record<string, unknown> {
  const his = [
    ...(it.savers ?? []).filter((s: any) => s.by === "owner" && s.note).map((s: any) => clean(s.note, 300)),
    ...(it.tags ?? []).filter((t: any) => t.by === "owner" && t.note).map((t: any) => clean(t.note, 300)),
  ];
  const others = (it.savers ?? []).filter((s: any) => s.by !== "owner" && s.note).map((s: any) => `${s.by}: ${clean(s.note, 200)}`);
  const sources = [...new Set((it.savers ?? []).map((s: any) => s.source).filter(Boolean))];
  const d: Record<string, unknown> = { id: it.id, kind: it.kind };
  if (it.title) d.title = clean(it.title, 140);
  if (it.kind === "idea" && it.text) d.text = clean(it.text, 300);
  if (it.url) {
    try {
      d.host = new URL(it.url).host;
    } catch { /* no host */ }
  }
  if (it.description) d.description = clean(it.description, 240);
  if (it.classifiers?.type) d.type = it.classifiers.type;
  if (it.classifiers?.topics?.length) d.topics = it.classifiers.topics;
  if (it.classifiers?.why) d.why = clean(it.classifiers.why, 200);
  if (his.length) d.hisNotes = his;
  if (others.length) d.otherNotes = others;
  if (sources.length) d.sources = sources;
  if (it.boards?.length) d.boards = it.boards.map((b: any) => b.name);
  return d;
}
