// Markdown to HTML for a page (APP-72), on the server, with an allow-list. A page's body is an agent's words: data, never
// markup. Nothing in it is ever written raw: every piece of text goes through esc(), and the only tags out are the ones
// built here (headings, paragraphs, lists, tables, block quotes, code, rules, emphasis, links and images). Raw HTML in
// the body shows as text. A link is an <a> only when its target is plain http(s) with no login (safeHref), and it opens
// with rel="noopener noreferrer"; anything else (javascript:, data:, a relative path) is its text alone. An image is an
// <img> only when its URL is one of the page's own listed images; otherwise its alt text shows in brackets. No style
// attribute is ever written (the page's CSP allows none): a table column's alignment is a data attribute.

import { esc, safeHref } from "./html.ts";

export interface MarkdownOptions {
  /** The page's images: an image in the body shows only when its URL is exactly one of these. */
  images?: readonly string[];
}

/** Lists and quotes nest at most this deep; deeper lines render as plain paragraphs. */
const MAX_DEPTH = 8;
/** Emphasis spans at most this many characters, so a long body with stray markers stays linear to render. */
const EMPHASIS_SPAN = 400;

interface Ctx {
  images: ReadonlySet<string>;
}

/** Renders a page's Markdown body as HTML built only from the allow-list above. */
export function renderMarkdown(src: string, opts: MarkdownOptions = {}): string {
  const ctx: Ctx = { images: new Set(opts.images ?? []) };
  // Control characters (but tab and newline) never reach the page; NUL also marks the inline placeholders below.
  const text = String(src ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  return blocks(text.split("\n"), ctx, 0);
}

// ---------------------------------------------------------------- blocks

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]{0,30})?.*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ ]+(.*?))?[ ]*#*[ ]*$/;
const RULE = /^ {0,3}([-*_])(?:[ ]*\1){2,}[ ]*$/;
const QUOTE = /^ {0,3}>[ ]?/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ ]+(.*))?$/;
const DELIM_ROW = /^ *\|? *:?-{1,}:? *(\| *:?-{1,}:? *)*\|? *$/;

const isBlank = (l: string) => !l.trim();

/** Whether a line starts a block other than a paragraph (so it ends a paragraph above it). */
function startsBlock(line: string, next: string | undefined): boolean {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || isTableStart(line, next);
}

function isTableStart(line: string, next: string | undefined): boolean {
  return line.includes("|") && next !== undefined && next.includes("-") && DELIM_ROW.test(next) && cells(line).length === cells(next).length;
}

function blocks(lines: string[], ctx: Ctx, depth: number): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1]!;
      const lang = fence[2] ?? "";
      const body: string[] = [];
      const closing = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`);
      i++;
      while (i < lines.length && !closing.test(lines[i]!)) body.push(lines[i++]!);
      i++; // the closing fence (or the end)
      out.push(`<pre><code${lang ? ` data-lang="${esc(lang)}"` : ""}>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      // The page's title is its h1, so the body's headings start at h2.
      const level = Math.min(6, heading[1]!.length + 1);
      out.push(`<h${level}>${inline(heading[2] ?? "", ctx)}</h${level}>`);
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    if (QUOTE.test(line) && depth < MAX_DEPTH) {
      const inner: string[] = [];
      while (i < lines.length && (QUOTE.test(lines[i]!) || (!isBlank(lines[i]!) && inner.length && !startsBlock(lines[i]!, lines[i + 1])))) {
        inner.push(lines[i]!.replace(QUOTE, ""));
        i++;
      }
      out.push(`<blockquote>${blocks(inner, ctx, depth + 1)}</blockquote>`);
      continue;
    }
    if (isTableStart(line, lines[i + 1])) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes("|")) rows.push(cells(lines[i++]!));
      const cell = (tag: "th" | "td", v: string | undefined, k: number) => `<${tag}${align[k] ? ` data-align="${align[k]}"` : ""}>${inline(v ?? "", ctx)}</${tag}>`;
      out.push(`<div class="table"><table><thead><tr>${head.map((h, k) => cell("th", h, k)).join("")}</tr></thead>${rows.length ? `<tbody>${rows.map((r) => `<tr>${head.map((_, k) => cell("td", r[k], k)).join("")}</tr>`).join("")}</tbody>` : ""}</table></div>`);
      continue;
    }
    if (ITEM.test(line) && depth < MAX_DEPTH) {
      const r = list(lines, i, ctx, depth);
      out.push(r.html);
      i = r.next;
      continue;
    }
    // A paragraph: lines up to a blank one or the start of another block. Two trailing spaces or a backslash break the line.
    const para: string[] = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i]!) && !startsBlock(lines[i]!, lines[i + 1])) para.push(lines[i++]!);
    out.push(`<p>${para.map((l, k) => {
      const hard = k < para.length - 1 && (/ {2,}$/.test(l) || /\\$/.test(l));
      return inline(l.trim().replace(/\\$/, ""), ctx) + (hard ? "<br>" : "");
    }).join("\n")}</p>`);
  }
  return out.join("\n");
}

/** A list from line i: its items at the first item's indent, each item's own lines (more indented, or a paragraph's
 *  continuation) rendered as blocks one level deeper. Ordered when the first marker is a number. */
function list(lines: string[], start: number, ctx: Ctx, depth: number): { html: string; next: number } {
  const first = ITEM.exec(lines[start]!)!;
  const indent = first[1]!.length;
  const ordered = /\d/.test(first[2]!);
  const startNum = ordered ? Number.parseInt(first[2]!, 10) : 1;
  const items: Array<{ lines: string[]; loose: boolean }> = [];
  let i = start;
  let sawBlank = false;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = ITEM.exec(line);
    if (m && m[1]!.length === indent && /\d/.test(m[2]!) === ordered) {
      const content = m[3] ?? "";
      // Lines under this item are dedented by the marker's width.
      items.push({ lines: [content], loose: false });
      sawBlank = false;
      i++;
      continue;
    }
    if (m && m[1]!.length < indent) break;
    if (isBlank(line)) {
      // A blank line inside the list continues it only when an indented line or another item follows.
      const nextLine = lines[i + 1];
      if (nextLine === undefined) break;
      const nm = ITEM.exec(nextLine);
      const nextIndent = nextLine.length - nextLine.trimStart().length;
      if ((nm && nm[1]!.length === indent && /\d/.test(nm[2]!) === ordered) || nextIndent > indent) {
        sawBlank = true;
        items.at(-1)!.lines.push("");
        i++;
        continue;
      }
      break;
    }
    const lead = line.length - line.trimStart().length;
    if (lead > indent) {
      if (sawBlank) items.at(-1)!.loose = true;
      items.at(-1)!.lines.push(line.slice(Math.min(lead, indent + 2)));
      i++;
      continue;
    }
    // A line at the list's indent that isn't an item: a lazy continuation of the item's paragraph, unless a block starts.
    if (sawBlank || startsBlock(line, lines[i + 1])) break;
    items.at(-1)!.lines.push(line);
    i++;
  }
  const tag = ordered ? "ol" : "ul";
  const li = items.map((it) => {
    let body = it.lines;
    let task = "";
    const t = /^\[([ xX])\][ ]+/.exec(body[0] ?? "");
    if (t) {
      task = `<span class="task" data-done="${t[1] === " " ? "no" : "yes"}">${t[1] === " " ? "☐" : "☑"}</span> `;
      body = [body[0]!.slice(t[0].length), ...body.slice(1)];
    }
    let html = blocks(body, ctx, depth + 1);
    // A tight item (one paragraph, then maybe a nested list) shows without its <p>.
    if (!it.loose) html = html.replace(/^<p>((?:(?!<\/p>)[\s\S])*)<\/p>(?=\n<(?:ul|ol)[ >]|$)/, "$1");
    return `<li>${task}${html}</li>`;
  }).join("");
  return { html: `<${tag}${ordered && startNum !== 1 ? ` start="${startNum}"` : ""}>${li}</${tag}>`, next: i };
}

/** A table row's cells: split on pipes that aren't escaped or inside a code span, outer pipes dropped. */
function cells(row: string): string[] {
  const out: string[] = [];
  let cur = "";
  let code = 0;
  const s = row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  for (let k = 0; k < s.length; k++) {
    const ch = s[k]!;
    if (ch === "\\" && s[k + 1] === "|") {
      cur += "|";
      k++;
      continue;
    }
    if (ch === "`") code = code ? 0 : 1;
    if (ch === "|" && !code) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

// ---------------------------------------------------------------- inline

/** Sticky patterns read at one position of a line, with no copy of the rest of it. */
const TICKS = /`+/y;
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/iy;
const BARE_LINK = /https?:\/\/[^\s<>"`]+/iy;
const LINK_TARGET = /^\s*<?([^\s>]*)>?(?:\s+"[^"]*")?\s*$/;
const N = EMPHASIS_SPAN;
/** Strong, struck and emphasized text, in this order; each pattern's first group is the character kept before it. */
const EMPHASIS: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`()\\*\\*(?=\\S)([^]{0,${N}}?\\S)\\*\\*`, "g"), "strong"],
  [new RegExp(`(^|[^\\p{L}\\p{N}_])__(?=\\S)([^]{0,${N}}?\\S)__(?![\\p{L}\\p{N}_])`, "gu"), "strong"],
  [new RegExp(`()~~(?=\\S)([^~]{0,${N}}?\\S)~~`, "g"), "del"],
  [new RegExp(`(^|[^*])\\*(?=[^\\s*])([^*]{0,${N}}?[^\\s*])\\*(?!\\*)`, "g"), "em"],
  [new RegExp(`(^|[^\\p{L}\\p{N}_])_(?=[^\\s_])([^_]{0,${N}}?[^\\s_])_(?![\\p{L}\\p{N}_])`, "gu"), "em"],
];
/** A link's target is looked for this far past its label, no further. */
const TARGET_MAX = 2100;

function at(re: RegExp, s: string, k: number): RegExpExecArray | null {
  re.lastIndex = k;
  return re.exec(s);
}

/**
 * One line (or a cell, a heading) as inline HTML. Code spans, links, images and bare links become placeholders first
 * (NUL, a number, NUL: input never holds a NUL), then the rest is escaped and emphasis is applied to escaped text, so a
 * marker can only ever wrap text that is already safe, and the placeholders go back last.
 */
function inline(raw: string, ctx: Ctx, inLink = false): string {
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let s = "";
  let k = 0;
  while (k < raw.length) {
    const ch = raw[k]!;
    // A backslash escapes punctuation.
    if (ch === "\\" && k + 1 < raw.length && /[!-/:-@[-`{-~]/.test(raw[k + 1]!)) {
      s += hold(esc(raw[k + 1]!));
      k += 2;
      continue;
    }
    // A code span: a run of backticks to the same run.
    if (ch === "`") {
      const run = at(TICKS, raw, k)![0];
      const end = raw.indexOf(run, k + run.length);
      if (end > 0) {
        s += hold(`<code>${esc(raw.slice(k + run.length, end).replace(/^ (.+) $/, "$1"))}</code>`);
        k = end + run.length;
        continue;
      }
      s += run;
      k += run.length;
      continue;
    }
    // An image ![alt](url "title") or a link [text](url "title").
    if ((ch === "!" && raw[k + 1] === "[") || ch === "[") {
      const image = ch === "!";
      const open = image ? k + 1 : k;
      const close = matching(raw, open);
      if (close > 0 && raw[close + 1] === "(") {
        const rel = closingParen(raw.slice(close + 2, close + 2 + TARGET_MAX));
        const target = rel >= 0 ? LINK_TARGET.exec(raw.slice(close + 2, close + 2 + rel)) : null;
        if (target) {
          const label = raw.slice(open + 1, close);
          const url = target[1]!;
          s += hold(image ? imageHtml(label, url, ctx) : linkHtml(label, url, ctx, inLink));
          k = close + 2 + rel + 1;
          continue;
        }
      }
    }
    // An autolink <https://...>, or a bare http(s) link that starts a word.
    if (!inLink && ch === "<") {
      const m = at(AUTOLINK, raw, k);
      if (m) {
        s += hold(linkHtml(m[1]!, m[1]!, ctx, false, true));
        k += m[0].length;
        continue;
      }
    }
    if (!inLink && (ch === "h" || ch === "H") && (k === 0 || !/[\p{L}\p{N}]/u.test(raw[k - 1]!))) {
      const m = at(BARE_LINK, raw, k);
      if (m) {
        const url = trimTrailing(m[0]);
        s += hold(linkHtml(url, url, ctx, false, true));
        k += url.length;
        continue;
      }
    }
    s += ch;
    k++;
  }
  // esc() leaves the NUL placeholders as they are; emphasis then wraps escaped text only.
  let html = esc(s);
  for (const [re, tag] of EMPHASIS) html = html.replace(re, (_, a: string, x: string) => `${a}<${tag}>${x}</${tag}>`);
  return html.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)] ?? "");
}

/** The index of the ] that closes the [ at `open`, counting nested brackets and skipping escaped ones; -1 if none. */
function matching(s: string, open: number): number {
  let depth = 0;
  for (let k = open; k < s.length && k < open + 1000; k++) {
    if (s[k] === "\\") {
      k++;
      continue;
    }
    if (s[k] === "[") depth++;
    else if (s[k] === "]" && --depth === 0) return k;
  }
  return -1;
}

/** The index of the ) that ends a link's target, counting nested parentheses; -1 if none. */
function closingParen(s: string): number {
  let depth = 0;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "(") depth++;
    else if (s[k] === ")" && depth-- === 0) return k;
  }
  return -1;
}

/** A bare link's trailing sentence punctuation, and a closing bracket with no opening one in it, are not part of it. */
function trimTrailing(url: string): string {
  let u = url;
  for (;;) {
    const t = u.replace(/[.,;:!?'’”*_~]+$/, "");
    const last = t.at(-1);
    const open = last === ")" ? "(" : last === "]" ? "[" : null;
    const trimmed = open && t.split(open).length < t.split(last!).length ? t.slice(0, -1) : t;
    if (trimmed === u) return u;
    u = trimmed;
  }
}

function linkHtml(label: string, url: string, ctx: Ctx, inLink: boolean, bare = false): string {
  const text = bare ? esc(label) : inline(label, ctx, true);
  const href = safeHref(url);
  if (!href || inLink) return text;
  return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
}

function imageHtml(alt: string, url: string, ctx: Ctx): string {
  if (ctx.images.has(url) && safeHref(url)?.startsWith("https:")) {
    return `<img src="${esc(url)}" alt="${esc(alt)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
  }
  return `<span class="img-off" title="Not one of this page's images, so not shown">[image${alt ? `: ${esc(alt)}` : ""}]</span>`;
}
