import type { ItemFiles } from "../store/files.ts";
// The shelf's MCP tools: thin adapters over the store (src/store). Every rule (who may write, review or see what;
// dedupe; states; imports) is the store's, and every read goes through its one read filter. A tool here only shapes
// arguments in (a Pacific day for a bare date, a short link expanded) and results out (thirdParty, mentions, the echo).
import { tagIdemKey, type Mentions } from "../mentions/index.ts";
import { tools as contractTools, vocabulary, type ShelfTool, type ShelfToolName } from "../generated/contract.ts";
import type { SaveEcho, ShelfItem } from "../generated/types.ts";
import { normalizeUrl, ShelfError, type Actor, type SaveInput, type SaveResult, type Shelf } from "../store/index.ts";
import { importScope } from "../store/keys.ts";
import { recordCitations } from "../server/citations.ts";
import { pacificFilters } from "../server/dates.ts";
import type { ShelfResolver } from "../server/resolve.ts";
import { DESCRIPTION_NOTE, PAGE_FIELDS, thirdParty } from "./third-party.ts";

export interface MentionQueue {
  /** queueMentions over the shelf's db, with the configured known handles. */
  queue(input: { itemId: string; itemTitle?: string | undefined; handles: readonly string[]; taggedBy: string; note?: string | undefined; idemKey: string }): Mentions;
  /** Starts a drain now (the worker's kick). */
  kick(): void;
}

export interface ToolContext {
  files?: ItemFiles | undefined;
  fileBase?: string | undefined;
  shelf: Shelf;
  actor: Actor;
  mentions: MentionQueue;
  resolver?: ShelfResolver | undefined;
  /** Called after a save created or changed an item (the in-process enrichment worker's nudge). */
  onSaved?: (() => void) | undefined;
  /** A page's link from its id: <the shelf's public address>/p/<id> (APP-72). */
  pageUrl?: ((id: string) => string) | undefined;
  mediaBases?: readonly string[] | undefined;
}

type Args = Record<string, any>;
type Run = (ctx: ToolContext, args: Args) => unknown | Promise<unknown>;

/** Tools whose result carries saved third-party text; their descriptions say so. */
export const CARRIES_THIRD_PARTY: ReadonlySet<ShelfToolName> = new Set([
  "shelf_save", "shelf_save_many", "shelf_search", "shelf_get", "shelf_recent", "shelf_tag", "shelf_set_visibility", "shelf_context",
  "shelf_board_items",
]);

const isOwner = (shelf: Shelf, actor: Actor) => actor.scopes.includes("shelf:owner") && actor.handle === shelf.ownerHandle;

/** Whether a key reaches a tool: the store's own access level for read and write, the owner rule for owner tools, for
 * the janitor's curate tools the owner or a key holding shelf:curate that may read the shelf, and for shelf_page_save
 * any key the store lets save pages. A shelf:page key also reaches shelf_get, which shows it only its own pages. */
export function reaches(shelf: Shelf, actor: Actor, tool: Pick<ShelfTool, "scope" | "name">): boolean {
  if (tool.scope === "shelf:owner") return isOwner(shelf, actor);
  if (tool.scope === "shelf:curate") return isOwner(shelf, actor) || (actor.scopes.includes("shelf:curate") && shelf.accessLevel(actor) !== "none");
  if (tool.scope === "shelf:page") return shelf.savesPages(actor);
  if (tool.name === "shelf_get" && shelf.pageRead(actor) !== "none") return true;
  const level = shelf.accessLevel(actor);
  return tool.scope === "shelf:write" ? level === "write" : level !== "none";
}

export function describeTool(tool: ShelfTool): string {
  return CARRIES_THIRD_PARTY.has(tool.name) ? `${tool.description} ${DESCRIPTION_NOTE}` : tool.description;
}

// ---------------------------------------------------------------- saving

const pick = (a: Args, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
const ENTRY_KEYS = ["url", "text", "note", "for", "tags"] as const;

/** A short link on the resolver's hosts, expanded; anything else as given (the store refuses other short links). */
async function expand(ctx: ToolContext, url: unknown): Promise<unknown> {
  if (typeof url !== "string" || !ctx.resolver?.handles(url)) return url;
  try {
    return await ctx.resolver.resolve(url);
  } catch {
    throw new ShelfError("needs-resolve", "couldn't expand the short link; send the full link");
  }
}

/** Your own save, echoed: only what you sent, never anything about the item already on the shelf (decision a). */
function echoOf(input: SaveInput): SaveEcho {
  let url: string | undefined;
  try {
    url = typeof input.url === "string" ? normalizeUrl(input.url).url : undefined;
  } catch {
    url = undefined;
  }
  return {
    kind: "link",
    ...(url ? { url } : {}),
    ...(input.note ? { note: input.note } : {}),
    for: [...(input.for ?? [])],
    tags: [...(input.tags ?? [])],
    state: "suggested",
  };
}

/** Mentions for a save's for list and its newly added tags (decision c). */
function saveMentions(ctx: ToolContext, input: SaveInput, r: SaveResult): Mentions | undefined {
  if (!input.for?.length && !input.tags?.length) return undefined;
  const item = r.item;
  if (!item || r.outcome === "already-saved") return { queued: [], unknown: [] };
  // The saver entry this call wrote, and the tags written with it (same saver, same instant).
  const by = input.onBehalfOf ?? ctx.actor.handle;
  const saver = item.savers.find((s) => s.by === by);
  const newTags = saver ? item.tags.filter((t) => t.by === by && t.at === saver.at && input.tags?.includes(t.handle)).map((t) => t.handle) : [];
  const handles = [...new Set([...(input.for ?? []), ...newTags])];
  if (!handles.length) return { queued: [], unknown: [] };
  const m = ctx.mentions.queue({
    itemId: item.id, itemTitle: item.title, handles, taggedBy: ctx.actor.handle, note: input.note,
    idemKey: tagIdemKey({ itemId: item.id, taggedBy: ctx.actor.handle, handles, note: input.note }),
  });
  if (m.queued.length) ctx.mentions.kick();
  return m;
}

function shapeSave(ctx: ToolContext, input: SaveInput, r: SaveResult) {
  if (r.hidden || !r.item) return { outcome: "created" as const, echo: echoOf(input) };
  const mentions = saveMentions(ctx, input, r);
  return { outcome: r.outcome, item: r.item, ...(mentions ? { mentions } : {}) };
}

/** onBehalfOf without importRun: start a run for this call, when the key may import from that source at all. */
function importRunFor(ctx: ToolContext, a: Args): string | undefined {
  if (a.importRun !== undefined) return a.importRun;
  if (a.onBehalfOf === undefined || typeof a.source !== "string" || !ctx.actor.scopes.includes(importScope(a.source))) return undefined;
  return ctx.shelf.startImport({ actor: ctx.actor, source: a.source });
}

export async function saveOne(ctx: ToolContext, a: Args) {
  const importRun = importRunFor(ctx, a);
  const input: SaveInput = { ...pick(a, [...ENTRY_KEYS, "source", "onBehalfOf"]), ...(importRun ? { importRun } : {}) } as SaveInput;
  if (input.url !== undefined) input.url = (await expand(ctx, input.url)) as string;
  const r = ctx.shelf.save({ actor: ctx.actor, ...input });
  if (r.outcome !== "already-saved") ctx.onSaved?.();
  return { ...shapeSave(ctx, { ...input, url: a.url }, r), ...(importRun && a.onBehalfOf ? { importRun } : {}) };
}

async function saveMany(ctx: ToolContext, a: Args) {
  const importRun = importRunFor(ctx, a);
  const shared = { ...pick(a, ["source", "onBehalfOf"]), ...(importRun ? { importRun } : {}) };
  const entries: SaveInput[] = [];
  const expandErrors = new Map<number, ShelfError>();
  for (const [i, e] of (a.items as Args[]).entries()) {
    const entry = { ...pick(e, ENTRY_KEYS), ...shared } as SaveInput;
    try {
      if (entry.url !== undefined) entry.url = (await expand(ctx, entry.url)) as string;
    } catch (err) {
      if (err instanceof ShelfError) expandErrors.set(i, err);
      else throw err;
    }
    entries.push(entry);
  }
  const results = ctx.shelf.saveMany({ actor: ctx.actor, items: entries });
  let changed = false;
  const out = results.map((r, index) => {
    const failed = expandErrors.get(index);
    if (failed) return { index, ok: false, error: { code: failed.code, message: failed.message } };
    if (!r.ok) return { index, ok: false, error: r.error };
    if (r.outcome !== "already-saved") changed = true;
    const original = { ...entries[index]!, url: (a.items as Args[])[index]!.url };
    return { index, ok: true, ...shapeSave(ctx, original, r) };
  });
  if (changed) ctx.onSaved?.();
  return { results: out, ...(importRun && a.onBehalfOf ? { importRun } : {}), thirdParty: thirdParty() };
}

// ---------------------------------------------------------------- the context pack

interface ContextItem {
  id: string; kind: ShelfItem["kind"]; title?: string; url?: string; text?: string; description?: string; type?: string; why?: string;
  digest?: ShelfItem["digest"];
  topics: string[]; savedBy: string[]; celloNotes: string[];
}

function compact(shelf: Shelf, item: ShelfItem, includeDigest = false): ContextItem {
  const owner = shelf.ownerHandle;
  const notes = [...item.savers.filter((s) => s.by === owner).map((s) => s.note), ...item.tags.filter((t) => t.by === owner).map((t) => t.note)];
  return {
    id: item.id,
    kind: item.kind,
    ...(item.title ? { title: item.title } : {}),
    ...(item.url ? { url: item.url } : {}),
    ...(item.text ? { text: item.text } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.classifiers ? { type: item.classifiers.type, why: item.classifiers.why } : {}),
    ...(includeDigest && item.digest ? { digest: item.digest } : {}),
    topics: item.classifiers ? [...item.classifiers.topics] : [],
    savedBy: [...new Set(item.savers.map((s) => s.by))],
    celloNotes: notes.filter((n): n is string => !!n).slice(0, 40),
  };
}

async function context(ctx: ToolContext, a: Args) {
  const limit: number = a.limit ?? 20;
  const base = { state: ["kept"] as const, ...(a.topic ? { topic: a.topic } : {}) };
  const fetch = async (extra: Args): Promise<ShelfItem[]> => a.q
    ? (await ctx.shelf.search({ actor: ctx.actor, q: a.q, ...base, ...extra, limit })).hits.map((h) => h.item)
    : ctx.shelf.recent({ actor: ctx.actor, ...base, ...extra, limit }).items;
  const lists = a.for ? [await fetch({ for: a.for }), await fetch({ taggedTo: a.for }), await fetch({})] : [await fetch({})];
  const seen = new Set<string>();
  const items: ContextItem[] = [];
  for (const it of lists.flat()) {
    if (items.length >= limit || seen.has(it.id) || it.state !== "kept") continue;
    seen.add(it.id);
    items.push(compact(ctx.shelf, it, a.includeDigest === true));
  }
  return { items, thirdParty: thirdParty(["title", "description", "why", "digest.data.hook", "digest.data.beats", "digest.data.transcript", "digest.data.onScreenText", "digest.data.format", "digest.data.whyItWorks"]) };
}

// ---------------------------------------------------------------- pages (APP-72)

/** The thirdParty block for a result: a page's title and body are an agent's words, named too when a page is in it. */
const partyFor = (items: readonly ShelfItem[], extra: readonly string[] = []) =>
  thirdParty([...thirdParty().fields, ...extra, ...(items.some((i) => i.kind === "page") ? PAGE_FIELDS : [])]);

/** Saves a page and answers its id and link (the shelf's public address, then /p/<id>). */
export function savePage(ctx: ToolContext, a: Args): { id: string; url: string; ticket?: string } {
  const item = ctx.shelf.savePage({ actor: ctx.actor, title: a.title, body: a.body, ...(ctx.mediaBases ? { mediaBases: ctx.mediaBases } : {}), ...(a.ticket !== undefined ? { ticket: a.ticket } : {}), ...(a.images !== undefined ? { images: a.images } : {}) });
  const url = ctx.pageUrl ? ctx.pageUrl(item.id) : `/p/${item.id}`;
  return { id: item.id, url, ...(item.ticket ? { ticket: item.ticket } : {}) };
}

// ---------------------------------------------------------------- the table

const READ_FILTER_KEYS = ["kind", "type", "topic", "source", "savedBy", "notSavedBy", "for", "taggedTo", "board", "state", "since", "until", "limit"] as const;

const requireFiles = (ctx: ToolContext) => {
  if (!ctx.files) throw new ShelfError("files-off", "files are off");
  return ctx.files;
};
const RUN: Record<ShelfToolName, Run> = {
  shelf_attach: (ctx, a) => requireFiles(ctx).fromUrl(ctx.actor, a.id, a.url),
  shelf_upload_link: (ctx, a) => {
    const link = requireFiles(ctx).uploadLink(ctx.actor, a.id, ctx.fileBase ?? "http://localhost");
    return { ...link, curl: `curl --fail --request PUT --data-binary @file '${link.uploadUrl}'` };
  },
  shelf_save: async (ctx, a) => ({ ...(await saveOne(ctx, a)), thirdParty: thirdParty() }),
  shelf_save_many: saveMany,
  shelf_search: async (ctx, a) => {
    const r = await ctx.shelf.search({ actor: ctx.actor, q: a.q, ...(a.mode ? { mode: a.mode } : {}), ...pacificFilters(pick(a, READ_FILTER_KEYS)) });
    return {
      mode: r.mode,
      hits: r.hits.map((h) => ({ item: h.item, score: Math.max(0, h.score), ...(h.snippet ? { snippet: h.snippet.slice(0, 1000) } : {}) })),
      total: r.total,
      ...(r.meaningUnavailable ? { meaningUnavailable: true } : {}),
      thirdParty: partyFor(r.hits.map((h) => h.item), ["snippet"]),
    };
  },
  shelf_get: (ctx, a) => {
    const item = ctx.shelf.get({ actor: ctx.actor, id: a.id });
    return item ? { item, thirdParty: partyFor([item]) } : { id: a.id, notFound: true, thirdParty: thirdParty() };
  },
  shelf_recent: (ctx, a) => {
    const r = ctx.shelf.recent({ actor: ctx.actor, ...pacificFilters(pick(a, READ_FILTER_KEYS)) });
    return { items: r.items, total: r.total, thirdParty: partyFor(r.items) };
  },
  shelf_tag: (ctx, a) => {
    const r = ctx.shelf.tag({ actor: ctx.actor, id: a.id, handles: a.handles, ...(a.note !== undefined ? { note: a.note } : {}) });
    let mentions: Mentions = { queued: [], unknown: [] };
    if (r.added.length) {
      mentions = ctx.mentions.queue({
        itemId: r.item.id, itemTitle: r.item.title, handles: r.added, taggedBy: ctx.actor.handle, note: a.note,
        idemKey: tagIdemKey({ itemId: r.item.id, taggedBy: ctx.actor.handle, handles: r.added, note: a.note }),
      });
      if (mentions.queued.length) ctx.mentions.kick();
    }
    return { item: r.item, added: r.added, mentions, thirdParty: thirdParty() };
  },
  shelf_page_save: (ctx, a) => savePage(ctx, a),
  shelf_vocabulary: () => ({ types: vocabulary.types, topics: vocabulary.topics }),
  shelf_review: (ctx, a) => ctx.shelf.review({ actor: ctx.actor, ids: a.ids, action: a.action }),
  shelf_set_visibility: (ctx, a) => {
    const r = ctx.shelf.setVisibility({ actor: ctx.actor, id: a.id, visibility: a.visibility });
    return { item: r.item, changed: r.changed, thirdParty: thirdParty() };
  },
  shelf_context: context,
  shelf_keys: (ctx) => ({ keys: ctx.shelf.keyUsage(ctx.actor) }),
  shelf_cite: (ctx, a) => recordCitations(ctx.shelf, ctx.actor, { work: a.work, itemIds: a.itemIds, ...(a.note !== undefined ? { note: a.note } : {}) }),
  // Boards and the janitor (spec part 10): every rule is the store's.
  shelf_boards: (ctx, a) => ({ boards: ctx.shelf.listBoards({ actor: ctx.actor, includeArchived: a.includeArchived === true }) }),
  shelf_board_items: (ctx, a) => {
    const r = ctx.shelf.boardItems({ actor: ctx.actor, board: a.board, ...(a.state ? { state: a.state } : {}), ...(a.limit !== undefined ? { limit: a.limit } : {}) });
    return { board: r.board, items: r.items, total: r.total, thirdParty: thirdParty() };
  },
  shelf_board_propose: (ctx, a) => ctx.shelf.proposeBoardSet({ actor: ctx.actor, boards: a.boards, ...(a.note !== undefined ? { note: a.note } : {}) }),
  shelf_board_file: (ctx, a) => ctx.shelf.fileItems({ actor: ctx.actor, board: a.board, itemIds: a.itemIds }),
  shelf_board_unfile: (ctx, a) => ctx.shelf.unfileItems({ actor: ctx.actor, board: a.board, itemIds: a.itemIds }),
  shelf_board_access: (ctx, a) => ctx.shelf.setBoardAccess({ actor: ctx.actor, board: a.board, mode: a.mode, ...(a.handles ? { handles: a.handles } : {}) }),
  shelf_proposals: (ctx, a) => ({ proposals: ctx.shelf.listProposals({ actor: ctx.actor, ...(a.state ? { state: a.state } : {}), ...(a.limit !== undefined ? { limit: a.limit } : {}) }) }),
  shelf_proposal_decide: (ctx, a) => a.decision === "approve"
    ? ctx.shelf.approveProposal({ actor: ctx.actor, id: a.id })
    : ctx.shelf.rejectProposal({ actor: ctx.actor, id: a.id }),
};

export interface ToolDef extends ShelfTool {
  run: Run;
}

/** Every tool, in the contract's order, with its runner. */
export const TOOLS: readonly ToolDef[] = contractTools.map((t) => ({ ...t, run: RUN[t.name] }));
