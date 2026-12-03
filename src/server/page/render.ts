// The shelf page's HTML (spec part 7): server-rendered, no framework, one script and the stylesheets from /assets/.
// The look is the kit's (APP-64): the shelf's roles, mode cello-day on <html> (kit-mode.css gives it cello-dusk's
// roles in dark mode), and the existing control markup in the templates: the kit Button (Button.tsx: class
// kit-button, data-style, data-size), the kit Field (Field.tsx: kit-field, kit-field__label, kit-field__input) and the
// UI SDK tab parts sdk.css styles (data-slot="tabs-list" and "tabs-tab", data-selected on the current one).
// Every link, form action and asset URL starts with the base path (v.base, "" at the root); the script reads it from
// <meta name="base">.
// Every value passes through esc(). Saved words from other people (a page title, a fetched or generated description, the
// shelf's guess at why) carry a quiet label so they never read as his own.
import type { ShelfBoard, ShelfBoardProposal, ShelfItem } from "../../generated/types.ts";
import { vocabulary } from "../../generated/contract.ts";
import { ago, esc, hostOf, safeHref } from "./html.ts";
import { renderMarkdown } from "./markdown.ts";

export type Tab = "review" | "shelf" | "tossed";
/** The page's tabs: the three item tabs, and Boards (spec part 10). */
export type PageTab = Tab | "boards";
export const TABS: Record<Tab, { label: string; state: "suggested" | "kept" | "tossed" }> = {
  review: { label: "To review", state: "suggested" },
  shelf: { label: "Shelf", state: "kept" },
  tossed: { label: "Tossed", state: "tossed" },
};

/** A pending board set proposal, with each board's first few items he may see. */
export interface ProposalView {
  proposal: ShelfBoardProposal;
  examples: ShelfItem[][];
  /** How many boards the current set has: approving archives them. */
  current: number;
}

export interface ShelfView {
  firstRun?: { command: string | undefined; storage: string } | undefined;
  tab: PageTab;
  q: string;
  filters: { saver: string; type: string; topic: string; source: string; board: string };
  items: ShelfItem[];
  total: number;
  counts: Record<PageTab, number>;
  /** The Boards tab's boards (current, then archived when asked). */
  boards?: ShelfBoard[] | undefined;
  /** The current boards, for the board filter and the chips' links. */
  boardOptions: Array<{ id: string; name: string }>;
  showArchived?: boolean | undefined;
  proposal?: ProposalView | undefined;
  digestFailures?: Array<{ itemId: string; label: string; failureReason: string | null }> | undefined;
  savers: string[];
  sources: string[];
  csrf: string;
  now: number;
  /** The page's own URL (path and query, base path included), for the no-script forms to come back to. */
  back: string;
  /** The base path every link, form and asset sits under ("/shelf"), or "" for the root. */
  base: string;
  notice?: string | undefined;
  meaningUnavailable?: boolean | undefined;
}

const ASSET_V = "7";
/** The stylesheets, in cascade order: the kit's tokens, the dark-mode switch, the kit's component sheets, then the page's
 *  own layout (index.ts serves each). */
const STYLESHEETS = ["tokens.css", "kit-mode.css", "kit-sdk.css", "kit-button.css", "kit-field.css", "shelf.css"];

export type ButtonStyle = "primary" | "secondary" | "quiet" | "danger";

/** The kit Button's markup (existing control structure): class kit-button with a host class beside it, the style and size as
 *  data attributes. Every action on the page is touch size (44 px): he uses it mostly on his phone. */
function button(style: ButtonStyle, inner: string, opts: { type?: "submit" | "button"; cls?: string; attrs?: string } = {}): string {
  return `<button type="${opts.type ?? "submit"}" class="kit-button${opts.cls ? ` ${esc(opts.cls)}` : ""}" data-style="${style}" data-size="touch"${opts.attrs ?? ""}>${inner}</button>`;
}

function layout(title: string, body: string, opts: { base: string; csrf?: string; bodyClass?: string }): string {
  return `<!doctype html>
<html lang="en" data-kit-mode="cello-day">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="same-origin">
${opts.csrf ? `<meta name="csrf" content="${esc(opts.csrf)}">` : ""}
<meta name="base" content="${esc(opts.base)}">
<title>${esc(title)}</title>
${STYLESHEETS.map((f) => `<link rel="stylesheet" href="${esc(opts.base)}/assets/${f}?v=${ASSET_V}">`).join("\n")}
<script src="${esc(opts.base)}/assets/shelf.js?v=${ASSET_V}" defer></script>
</head>
<body class="${esc(opts.bodyClass ?? "")}">
${body}
</body>
</html>
`;
}

export function signinPage(opts: { pre: string; error?: string | undefined; base?: string | undefined; next?: string | undefined }): string {
  const base = opts.base ?? "";
  const next = opts.next && opts.next !== `${base}/` ? opts.next : "";
  return layout("Sign in · Tabor shelf", `<main class="signin">
  <h1>Tabor shelf</h1>
  <p class="muted">Sign in with your owner key. It stays on this device only as a session; the key itself is never kept.</p>
  ${opts.error ? `<p class="err" role="alert">${esc(opts.error)}</p>` : ""}
  <form method="post" action="${esc(base)}/signin">
    <input type="hidden" name="pre" value="${esc(opts.pre)}">
    ${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ""}
    <div class="kit-field" data-kind="single">
      <label class="kit-field__label" for="key">Owner key</label>
      <input id="key" class="kit-field__input" name="key" type="password" autocomplete="current-password" required autofocus spellcheck="false" autocapitalize="off">
      <p class="kit-field__help" id="key-help"></p>
    </div>
    ${button("primary", "Sign in")}
  </form>
</main>`, { base, bodyClass: "page-signin" });
}

const hidden = (name: string, value: string) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

function reviewForm(v: ShelfView, ids: string[], action: "keep" | "toss", label: string, cls: string, key: string): string {
  const style: ButtonStyle = action === "keep" ? "primary" : "secondary";
  return `<form method="post" action="${esc(v.base)}/review" data-review="${action}">${hidden("csrf", v.csrf)}${hidden("action", action)}${hidden("back", v.back)}${ids.map((id) => hidden("ids", id)).join("")}${button(style, `${esc(label)}<kbd>${esc(key)}</kbd>`, { cls, attrs: ` aria-keyshortcuts="${esc(key)}"` })}</form>`;
}

function savedBy(item: ShelfItem): string {
  return item.savers.map((s) => {
    const parts = [`<span class="who">${esc(s.by)}</span>`];
    if (s.via) parts.push(`<span class="via">via ${esc(s.via)}</span>`);
    if (s.source) parts.push(`<span class="via">${esc(s.source)}</span>`);
    return parts.join(" ");
  }).join(", ");
}

function rowTitle(item: ShelfItem): { html: string; thirdParty: boolean } {
  if (item.kind === "idea") {
    const t = (item.text ?? "").replace(/\s+/g, " ").trim();
    return { html: esc(t.length > 160 ? `${t.slice(0, 159)}…` : t), thirdParty: false };
  }
  if (item.title) return { html: esc(item.title), thirdParty: true };
  const host = hostOf(item.url);
  let path = "";
  try {
    path = item.url ? new URL(item.url).pathname : "";
  } catch { /* shown as host only */ }
  return { html: `${esc(host)}<span class="path">${esc(path === "/" ? "" : path)}</span>`, thirdParty: false };
}

const FROM_PAGE = `<span class="tp" title="Saved from the page: someone else's words">from the page</span>`;

function row(v: ShelfView, item: ShelfItem): string {
  const t = rowTitle(item);
  const c = item.classifiers;
  const boardChips = (item.boards ?? []).map((b) => `<a class="chip bchip" href="${esc(v.base)}/?tab=shelf&amp;board=${esc(b.id)}" title="Board">${esc(b.name)}</a>`).join("");
  const chips = boardChips + [c?.type, ...(c?.topics ?? [])].filter(Boolean).map((x) => `<span class="chip">${esc(x)}</span>`).join("");
  const href = safeHref(item.url);
  const actions: string[] = [];
  if (item.state !== "kept") actions.push(reviewForm(v, [item.id], "keep", item.state === "tossed" ? "Restore" : "Keep", "keep", "a"));
  if (item.state !== "tossed") actions.push(reviewForm(v, [item.id], "toss", "Toss", "toss", "x"));
  const priv = item.visibility === "private";
  const notes = item.savers.filter((s) => s.note || s.for.length).map((s) => `<li><span class="who">${esc(s.by)}</span>${s.for.length ? ` <span class="muted">for ${s.for.map(esc).join(", ")}</span>` : ""}${s.note ? `<p class="note">${esc(s.note)}</p>` : ""}</li>`).join("");
  const tags = item.tags.map((g) => `<li><span class="who">${esc(g.handle)}</span> <span class="muted">tagged by ${esc(g.by)}</span>${g.note ? `<p class="note">${esc(g.note)}</p>` : ""}</li>`).join("");
  const enrich = item.enrichment.state === "pending" ? `<p class="muted">Not described yet.</p>` : item.enrichment.state === "failed" ? `<p class="muted">Couldn't describe it (${esc(item.enrichment.error ?? "failed")}).</p>` : "";
  return `<li class="row" id="i-${esc(item.id)}" data-id="${esc(item.id)}" data-state="${esc(item.state)}">
<details>
<summary>
<span class="line1"><span class="title">${t.html}</span>${t.thirdParty ? FROM_PAGE : ""}</span>
<span class="meta">${savedBy(item)} · <time datetime="${esc(item.createdAt)}">${esc(ago(item.createdAt, v.now))}</time>${priv ? ` · <span class="badge priv">private</span>` : ""}${v.tab !== "review" || item.state !== "suggested" ? ` · <span class="badge st-${esc(item.state)}">${esc(item.state)}</span>` : ""}</span>
${chips ? `<span class="chips">${chips}</span>` : ""}
${c?.why ? `<span class="why"><span class="tp" title="The shelf's guess, generated">why</span> ${esc(c.why)}</span>` : ""}
</summary>
<div class="more">
${item.description ? `<p class="desc">${esc(item.description)} ${FROM_PAGE}</p>` : enrich}
${item.kind === "idea" && item.text && item.text.replace(/\s+/g, " ").trim().length > 160 ? `<p class="idea">${esc(item.text)}</p>` : ""}
${(item.files ?? []).map(f => `<figure class="item-file">${f.mime.startsWith("video/") ? `<video controls preload="metadata" playsinline src="${esc(v.base + f.url)}"></video>` : `<img loading="lazy" src="${esc(v.base + f.url)}" alt="${esc(item.title ?? item.text ?? "Shelf image")}">`}<figcaption class="muted small">${esc(f.added_by)} · ${esc(f.mime)} · ${(f.bytes / 1000000).toFixed(1)} MB</figcaption></figure>`).join("")}
${notes ? `<h3>Saved by</h3><ul class="notes">${notes}</ul>` : ""}
${tags ? `<h3>Tags</h3><ul class="notes">${tags}</ul>` : ""}
${item.url ? `<p class="link">${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(item.url)}</a>` : `<span>${esc(item.url)}</span>`}</p>` : ""}
${c ? `<p class="muted small">source ${esc(c.source)}</p>` : ""}
<form method="post" action="${esc(v.base)}/visibility" data-vis>${hidden("csrf", v.csrf)}${hidden("id", item.id)}${hidden("visibility", priv ? "shared" : "private")}${hidden("back", v.back)}${button("secondary", `<span>Private: <b>${priv ? "on" : "off"}</b></span>`, { cls: "toggle", attrs: ` aria-pressed="${priv ? "true" : "false"}"` })}</form>
</div>
</details>
<div class="acts">${actions.join("")}</div>
</li>`;
}

/** One search or filter control in the kit Field's markup (Field.tsx): a kit-field wrapper, its label (read, not shown:
 *  each control says what it is in its own text) and the control with kit-field__input, which Field.tsx says a host may
 *  put on its own control, a native select here. No helper line: these controls have no hint or error to show. */
function field(id: string, label: string, control: string, cls: string): string {
  return `<div class="kit-field ${cls}" data-kind="single"><label class="kit-field__label sr" for="${esc(id)}">${esc(label)}</label>${control}</div>`;
}

function boardSelect(value: string, boards: Array<{ id: string; name: string }>): string {
  const opts = [`<option value="">Board: any</option>`, ...boards.map((b) => `<option value="${esc(b.id)}"${b.id === value ? " selected" : ""}>${esc(b.name)}</option>`)];
  if (value && !boards.some((b) => b.id === value)) opts.push(`<option value="${esc(value)}" selected>Board: archived</option>`);
  return field("find-board", "Board", `<select id="find-board" class="kit-field__input" name="board">${opts.join("")}</select>`, "sel");
}

function select(name: string, label: string, value: string, options: string[]): string {
  const opts = [`<option value="">${esc(label)}: any</option>`, ...options.map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`)];
  return field(`find-${name}`, label, `<select id="find-${esc(name)}" class="kit-field__input" name="${esc(name)}">${opts.join("")}</select>`, "sel");
}

const BOARDS_SHOWN = 6;

function proposedBoard(v: ShelfView, b: ShelfBoardProposal["boards"][number], examples: ShelfItem[]): string {
  const ex = examples.map((it) => {
    const t = rowTitle(it);
    return `<li>${t.html}</li>`;
  }).join("");
  const n = b.itemIds.length;
  return `<li class="pb">
<div class="pb-head"><h3>${esc(b.name)}</h3><span class="n">${n} ${n === 1 ? "item" : "items"}</span></div>
<p class="pb-int">${esc(b.intention)}</p>
${ex ? `<ul class="pb-ex">${ex}</ul>` : `<p class="muted small">No examples you can see.</p>`}
</li>`;
}

/** The pending board set, as one card at the top of the page: approve or reject the whole set with one tap. */
function proposalCard(v: ShelfView, pv: ProposalView): string {
  const p = pv.proposal;
  const decide = (decision: "approve" | "reject", label: string, style: ButtonStyle) =>
    `<form method="post" action="${esc(v.base)}/proposal" data-proposal="${decision}">${hidden("csrf", v.csrf)}${hidden("id", p.id)}${hidden("decision", decision)}${hidden("back", v.back)}${button(style, esc(label))}</form>`;
  const items = p.boards.map((b, i) => proposedBoard(v, b, pv.examples[i] ?? []));
  const first = items.slice(0, BOARDS_SHOWN).join("");
  const rest = items.slice(BOARDS_SHOWN);
  const total = new Set(p.boards.flatMap((b) => b.itemIds)).size;
  return `<section class="proposal" aria-labelledby="prop-h" data-proposal-id="${esc(p.id)}">
<div class="prop-head">
<p class="eyebrow">Board set v${esc(p.version)} · proposed by <span class="who">${esc(p.createdBy)}</span> · <time datetime="${esc(p.createdAt)}">${esc(ago(p.createdAt, v.now))}</time></p>
<h2 id="prop-h">${p.boards.length} ${p.boards.length === 1 ? "board" : "boards"} for the shelf, ${total} ${total === 1 ? "item" : "items"} filed</h2>
${p.note ? `<p class="prop-note">${esc(p.note)}</p>` : ""}
<p class="muted small">${pv.current ? `Approving replaces the ${pv.current} current ${pv.current === 1 ? "board" : "boards"}; they're archived with their items, not deleted. ` : ""}After this the janitor files new items into these boards by itself. Example titles are from the pages: someone else's words.</p>
</div>
<ol class="prop-boards">${first}</ol>
${rest.length ? `<details class="prop-more"><summary>Show ${rest.length} more ${rest.length === 1 ? "board" : "boards"}</summary><ol class="prop-boards" start="${BOARDS_SHOWN + 1}">${rest.join("")}</ol></details>` : ""}
<div class="prop-acts">${decide("approve", "Approve set", "primary")}${decide("reject", "Reject", "secondary")}</div>
</section>`;
}

function boardsView(v: ShelfView): string {
  const boards = v.boards ?? [];
  if (!boards.length) return `<p class="empty">No boards yet. When the janitor proposes a set, it shows here for your one approval.</p>`;
  const card = (b: ShelfBoard) => `<li class="board${b.archivedAt ? " archived" : ""}">
<div class="pb-head"><h3>${b.archivedAt ? esc(b.name) : `<a href="${esc(v.base)}/?tab=shelf&amp;board=${esc(b.id)}">${esc(b.name)}</a>`}</h3><span class="n">${b.itemCount} ${b.itemCount === 1 ? "item" : "items"}</span></div>
<p class="pb-int">${esc(b.intention)}</p>
<p class="meta">${b.access.mode === "restricted" ? `<span class="badge priv">restricted${b.access.handles.length ? `: ${b.access.handles.map(esc).join(", ")}` : ": you only"}</span> · ` : `<span class="badge">open to all agents</span> · `}set ${esc(b.generation ?? "")} · by <span class="who">${esc(b.createdBy)}</span>${b.archivedAt ? ` · archived <time datetime="${esc(b.archivedAt)}">${esc(ago(b.archivedAt, v.now))}</time>` : ""}</p>
</li>`;
  const current = boards.filter((b) => !b.archivedAt);
  const archived = boards.filter((b) => b.archivedAt);
  return `<ul class="boards">${current.map(card).join("")}</ul>
${archived.length ? `<h2 class="pad sub">Archived sets</h2><ul class="boards">${archived.map(card).join("")}</ul>` : ""}
<p class="pad small">${v.showArchived ? `<a href="${esc(v.base)}/?tab=boards">Hide archived sets</a>` : `<a href="${esc(v.base)}/?tab=boards&amp;archived=1">Show archived sets</a>`}</p>`;
}

const PAGE_TABS: PageTab[] = ["review", "shelf", "tossed", "boards"];
const TAB_LABEL: Record<PageTab, string> = { review: TABS.review.label, shelf: TABS.shelf.label, tossed: TABS.tossed.label, boards: "Boards" };

function firstRunCard(setup: NonNullable<ShelfView['firstRun']>): string {
  return `<section class="first-run" aria-labelledby="first-run-title">
<h1 id="first-run-title">Your shelf is running</h1>
<p>${esc(setup.storage)}</p>
<h2>Connect an agent</h2>
${setup.command ? `<p>Run this on the computer where your agent key file lives.</p>
<pre class="first-run-command"><code id="connect-command">${esc(setup.command)}</code></pre>
${button("primary", "Copy connect command", { type: "button", attrs: ' id="copy-connect"' })}
<p id="connect-status" role="status" aria-live="polite"></p>` : '<p>Run <code>tabor keys init</code> on the shelf host to create your agent key file, then reload this page.</p>'}
<h2>Save one thing to try it</h2>
<p>Ask your agent: Save https://example.com with the note “my first reference”. Your first save will appear here.</p>
</section>`;
}

export function shelfPage(v: ShelfView): string {
  const tabLink = (t: PageTab) => {
    const p = new URLSearchParams();
    if (t !== "review") p.set("tab", t);
    const label = `${TAB_LABEL[t]} <span class="n" data-count="${t}">${v.counts[t]}</span>`;
    return `<a href="${esc(v.base)}/${p.size ? `?${p}` : ""}" data-slot="tabs-tab" data-orientation="horizontal"${t === v.tab ? ` aria-current="page" data-selected=""` : ""}>${label}</a>`;
  };
  const f = v.filters;
  const filtering = !!(v.q || f.saver || f.type || f.topic || f.source || f.board);
  const head = `<header class="bar">
<a class="brand" href="${esc(v.base)}/">Tabor shelf</a>
<form method="post" action="${esc(v.base)}/signout">${hidden("csrf", v.csrf)}${button("quiet", "Sign out")}</form>
</header>
<nav class="tabs" aria-label="Shelf" data-slot="tabs-list" data-orientation="horizontal">${PAGE_TABS.map(tabLink).join("")}</nav>
${v.notice ? `<p class="err" role="alert">${esc(v.notice)}</p>` : ""}
${v.firstRun ? firstRunCard(v.firstRun) : ""}
${v.proposal ? proposalCard(v, v.proposal) : ""}
${v.digestFailures?.length ? `<details class="digest-note"><summary>Digests · ${v.digestFailures.length} failed</summary><p>These videos could not be digested after three attempts.</p><ul>${v.digestFailures.map((j) => `<li>${esc(j.label)} · ${esc(j.failureReason ?? "unavailable")}</li>`).join("")}</ul></details>` : ""}`;
  if (v.tab === "boards") {
    return layout(`Boards · Tabor shelf`, `${head}
${boardsView(v)}`, { base: v.base, csrf: v.csrf, bodyClass: "page-shelf tab-boards" });
  }
  const ids = v.items.map((i) => i.id);
  const batch = v.tab === "review" && ids.length
    ? `<div class="batch"><span class="muted">${ids.length === v.total ? `${v.total} to review` : `Showing ${ids.length} of ${v.total}`}</span>${reviewForm(v, ids, "keep", `Keep all ${ids.length}`, "keep all", "A")}</div>`
    : v.items.length && v.total > v.items.length ? `<div class="batch"><span class="muted">Showing ${v.items.length} of ${v.total}. Search or filter to narrow.</span></div>` : "";
  const empty = v.items.length ? "" : `<p class="empty">${filtering ? "Nothing matches." : v.tab === "review" ? "Nothing to review. Agents' saves land here." : v.tab === "shelf" ? "Nothing kept yet." : "Nothing tossed."}</p>`;
  const body = `${head}
<form class="find" method="get" action="${esc(v.base)}/" role="search">
${v.tab !== "review" ? hidden("tab", v.tab) : ""}
${field("find-q", "Search", `<input id="find-q" class="kit-field__input" type="search" name="q" value="${esc(v.q)}" placeholder="Search words or meaning" maxlength="500" aria-keyshortcuts="/">`, "q")}
<div class="filters">
${select("saver", "Saver", f.saver, v.savers)}
${select("type", "Type", f.type, vocabulary.types.map((t) => t.slug))}
${select("topic", "Topic", f.topic, vocabulary.topics.map((t) => t.slug))}
${field("find-source", "Source", `<input id="find-source" class="kit-field__input" name="source" list="sources" value="${esc(f.source)}" placeholder="Source: any" maxlength="100" spellcheck="false" autocapitalize="off">`, "sel")}
<datalist id="sources">${v.sources.map((s) => `<option value="${esc(s)}">`).join("")}</datalist>
${v.boardOptions.length || f.board ? boardSelect(f.board, v.boardOptions) : ""}
${button("secondary", "Search")}${filtering ? `<a class="clear" href="${esc(v.base)}/${v.tab !== "review" ? `?tab=${v.tab}` : ""}">Clear</a>` : ""}
</div>
</form>
${v.meaningUnavailable ? `<p class="muted small pad">Searching by words only: meaning search isn't available.</p>` : ""}
${batch}
<ul class="list" data-tab="${esc(v.tab)}">
${v.items.map((i) => row(v, i)).join("\n")}
</ul>
${empty}
<p class="next" id="next" hidden><a href="${esc(v.back)}">Load the next batch</a></p>
<div class="toast" id="toast" role="status" aria-live="polite" hidden><span id="toast-msg"></span>${button("secondary", "Undo<kbd>u</kbd>", { type: "button", attrs: ` id="undo"` })}</div>
<footer class="keys" aria-label="Keyboard shortcuts"><kbd>j</kbd><kbd>k</kbd> move · <kbd>a</kbd> keep · <kbd>x</kbd> toss · <kbd>u</kbd> undo · <kbd>o</kbd> open · <kbd>/</kbd> search · <kbd>A</kbd> keep all</footer>`;
  return layout(`${TAB_LABEL[v.tab]} · Tabor shelf`, body, { base: v.base, csrf: v.csrf, bodyClass: `page-shelf tab-${v.tab}` });
}

// ---------------------------------------------------------------- a page (APP-72)

export interface ReportView {
  base: string;
  now: number;
  /** The page; absent with missing: no page this session may see has that id. */
  item?: ShelfItem | undefined;
  missing?: boolean | undefined;
  /** The ticket's Hive link (TABOR_TICKET_URL), or null to show the ticket as text. */
  ticketHref?: string | null | undefined;
}

/** A page: an agent's report, its Markdown rendered through markdown.ts' allow-list, under a line saying whose words they are. */
export function reportPage(v: ReportView): string {
  const head = `<header class="bar"><a class="brand" href="${esc(v.base)}/">Tabor shelf</a></header>`;
  const item = v.item;
  if (!item || v.missing) {
    return layout("Not found · Tabor shelf", `${head}
<main class="report"><h1>No page here</h1><p class="muted">There's no page with that link on the shelf, or it isn't one you can open.</p></main>`, { base: v.base, bodyClass: "page-report" });
  }
  const by = item.savers[0]?.by ?? "";
  const ticket = item.ticket
    ? v.ticketHref ? `<a href="${esc(v.ticketHref)}" target="_blank" rel="noopener noreferrer">${esc(item.ticket)}</a>` : `<span class="ticket">${esc(item.ticket)}</span>`
    : "";
  return layout(`${item.title ?? "Page"} · Tabor shelf`, `${head}
<main class="report">
<p class="eyebrow">${ticket ? `${ticket} · ` : ""}page by <span class="who">${esc(by)}</span> · <time datetime="${esc(item.createdAt)}" title="${esc(item.createdAt)}">${esc(ago(item.createdAt, v.now))}</time></p>
<h1>${esc(item.title ?? "")}</h1>
<p class="tp-line"><span class="tp" title="Written by an agent: its words, shown as text">agent's report</span> Shown as text: nothing in it runs, and its links open in a new tab.</p>
<article class="md">
${renderMarkdown(withoutTitle(item.body ?? "", item.title ?? ""), { images: item.images ?? [] })}
</article>
</main>`, { base: v.base, bodyClass: "page-report" });
}

/** A report often opens with its own title as a heading; the page already shows it as the h1, so that line is left out. */
export function withoutTitle(body: string, title: string): string {
  const m = /^\s*#{1,2}[ ]+(.+?)[ #]*(?:\r?\n|$)/.exec(body);
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  return m && norm(m[1]!) === norm(title) ? body.slice(m[0].length) : body;
}
