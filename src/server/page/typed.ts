// APP-291: Primitives' shared frame. All worker text is escaped; HTML runs only at /frame.
import type { PageRecord } from "../../store/page-doc.ts";
import { esc, safeHref } from "./html.ts";
import { KIT_CSS, modeBlock, LIGHT_MODE, DARK_MODE } from "./kit-css.ts";

const marks: Record<string, string> = {
  research: '<circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12.5 12.5L18 18" stroke="currentColor" stroke-width="2" stroke-linecap="square"/>',
  concept: '<path d="M10 2v4M10 14v4M2 10h4M14 10h4" stroke="currentColor" stroke-width="2"/><circle cx="10" cy="10" r="2.5" fill="currentColor"/>',
  comparison: '<rect x="2.5" y="3" width="6" height="14" fill="none" stroke="currentColor" stroke-width="2"/><rect x="11.5" y="3" width="6" height="14" fill="currentColor"/>',
  prototype: '<rect x="2" y="3" width="16" height="12" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 8l6 3.5-3 .6-1.2 2.9z" fill="currentColor"/>',
  done: '<circle cx="10" cy="10" r="8.5" fill="currentColor"/>',
  todo: '<circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/>',
  no: '<circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 15L15 5" stroke="currentColor" stroke-width="2"/>',
  tick: '<path d="M3.5 10.5l4 4 9-9" fill="none" stroke="currentColor" stroke-width="2.4"/>',
};
const mark = (name: string) => `<svg class="mark mark-${name}" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">${marks[name] ?? ""}</svg>`;
const provider = (s: string) => s ? s[0]!.toUpperCase() + s.slice(1) : "Other";
const link = (url: string, label: string) => {
  const href = safeHref(url);
  return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
};
const figure = (image: string | undefined, clip: string | undefined, caption: string) => {
  const href = image ? safeHref(image) : null;
  const video = clip ? safeHref(clip) : null;
  return `<figure>${href ? `<img src="${esc(href)}" alt="${esc(caption)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : video ? `<video src="${esc(video)}" controls preload="metadata"></video>` : link(clip ?? image ?? "", clip ? "Open clip" : "Open image")}<figcaption>${esc(caption)}</figcaption></figure>`;
};

export function typedPage(p: PageRecord, base: string, ticketHref: string | null): string {
  const doc = p.doc!;
  let body = "";
  let providers = [p.provider];
  if (doc.type === "research") {
    const b = doc.body;
    body = `<div class="two"><section><h2>Findings</h2><ol class="find">${b.findings.map((f) => `<li><div><p class="claim">${esc(f.claim)}</p><p class="evidence">${esc(f.evidence)}${f.source !== undefined && b.sources?.[f.source] ? ` ${link(b.sources[f.source]!.url, b.sources[f.source]!.title)}` : ""}</p></div></li>`).join("")}</ol>${(b.figures ?? []).map((f) => figure(f.image, undefined, f.caption)).join("")}</section><aside><div class="unknown"><h2>What this doesn't settle</h2><p>${esc(b.unknowns)}</p></div>${b.sources?.length ? `<h2>Sources</h2><ol class="sources">${b.sources.map((s) => `<li>${link(s.url, s.title)}</li>`).join("")}</ol>` : ""}</aside></div>`;
  } else if (doc.type === "concept") {
    const b = doc.body;
    body = `${figure(b.figure.image as string | undefined, b.figure.clip as string | undefined, b.figure.caption as string)}<div class="two"><section>${b.steps?.length ? `<h2>How it works</h2><ul class="steps">${b.steps.map((s) => `<li>${mark(s.state)}<span><span class="sr-only">${s.state === "done" ? "Done" : "To do"}: </span>${esc(s.text)}</span></li>`).join("")}</ul>` : ""}${b.setAside?.length ? `<h2>Set aside</h2>${b.setAside.map((s) => `<div class="rejected">${mark("no")}<p><strong>${esc(s.what)}</strong> <span class="muted">${esc(s.why)}</span></p></div>`).join("")}` : ""}</section>${b.open?.length ? `<aside class="unknown"><h2>Open</h2><ul>${b.open.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></aside>` : ""}</div>`;
  } else if (doc.type === "comparison") {
    const b = doc.body;
    providers = [...new Set(b.options.flatMap((o) => o.provider ? [o.provider] : []))];
    if (!providers.length) providers = [p.provider];
    const win = (name: string) => name === b.verdict.winner;
    const criteria = Object.keys(b.options[0]!.rows);
    body = `<table class="comparison"><caption class="sr-only">Options by criterion; winner: ${esc(b.verdict.winner)}</caption><thead><tr><th scope="col">Criterion</th>${b.options.map((o) => `<th scope="col" class="${win(o.name) ? "winner winner-top" : ""}">${win(o.name) ? mark("tick") : ""}${esc(o.name)}${win(o.name) ? '<span class="sr-only"> (winner)</span>' : ""}</th>`).join("")}</tr></thead><tbody>${criteria.map((k, i) => `<tr><th scope="row">${esc(k)}</th>${b.options.map((o) => `<td class="${win(o.name) ? `winner${i === criteria.length - 1 ? " winner-bottom" : ""}` : ""}">${esc(o.rows[k]!)}</td>`).join("")}</tr>`).join("")}</tbody></table><div class="comparison-stack">${b.options.map((o) => `<section class="option${win(o.name) ? " winner" : ""}"><h2>${win(o.name) ? mark("tick") : ""}${esc(o.name)}${win(o.name) ? '<span class="sr-only"> (winner)</span>' : ""}</h2><dl>${criteria.map((k) => `<dt>${esc(k)}</dt><dd>${esc(o.rows[k]!)}</dd>`).join("")}</dl></section>`).join("")}</div><h2>What decides it</h2><p class="measure">${esc(b.decides)}</p>`;
  } else {
    const b = doc.body;
    body = `<div class="kit-prototype"><div class="kit-prototype__frame"><div class="kit-prototype__bar"><span>Sandboxed · kit look</span><div class="kit-prototype__sizes" role="group" aria-label="Prototype width"><button class="kit-prototype__size" type="button" aria-pressed="true" data-frame-width="390">Phone</button><button class="kit-prototype__size" type="button" aria-pressed="false" data-frame-width="1440">Desk</button></div></div><div class="kit-prototype__stage" role="region" aria-label="Prototype viewport" tabindex="0"><iframe src="${esc(base)}/p/${esc(p.id)}/frame" title="${esc(p.title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" width="390" height="608"></iframe></div></div><p class="frame-status" role="status">Phone · 390 px</p></div><h2>Things to try</h2><ol class="try">${b.tryThis.map((s) => `<li>${esc(s)}</li>`).join("")}</ol><h2>It answers</h2><p class="measure">${esc(b.answers)}</p>`;
  }
  const time = p.updatedAt.replace("T", " ").slice(5, 16) + " UTC";
  const readTime = Math.max(1, Math.ceil(JSON.stringify(doc.body).split(/\s+/).length / 200));
  const label = doc.type[0]!.toUpperCase() + doc.type.slice(1);
  return `<!doctype html><html lang="en" data-kit-mode="cello-day"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(p.title)} · Tabor shelf</title>${["tokens.css", "kit-mode.css", "kit-prototype.css", "typed.css"].map((s) => `<link rel="stylesheet" href="${esc(base)}/assets/${s}">`).join("")}<script src="${esc(base)}/assets/typed.js" defer></script></head><body><main class="typed-page"><div class="type">${mark(doc.type)}${label}</div><h1>${esc(p.title)}</h1><p class="answer${doc.type === "comparison" ? " verdict" : ""}">${doc.type === "comparison" ? mark("tick") : ""}<span>${esc(p.answer)}</span></p><div class="meta"><span>${providers.map(provider).join(" · ")}</span>${p.ticket ? `<span class="chip">${ticketHref ? link(ticketHref, p.ticket) : esc(p.ticket)}</span>` : ""}<time datetime="${esc(p.updatedAt)}">${esc(time)}</time><span>${readTime} min read</span></div>${body}<footer class="foot"><span>v${p.version}${p.version > 1 ? ` · republished ${esc(time)}` : ""}${doc.type === "prototype" ? " · 2 MB cap" : ""}</span><span>Private · Share</span></footer></main></body></html>`;
}

export const FRAME_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:";

/** Inline the kit because the sandbox cannot fetch styles or fonts. Apply its mode even without a root attribute. */
export function frameDocument(bundle: string): string {
  const css = Object.values(KIT_CSS).join("\n") + `\n:root {${modeBlock(KIT_CSS["tokens.css"]!, LIGHT_MODE)}}\n@media(prefers-color-scheme:dark){:root{${modeBlock(KIT_CSS["tokens.css"]!, DARK_MODE)}}}`;
  const injected = `<meta charset="utf-8"><style>${css}</style>`;
  if (/<head\b[^>]*>/i.test(bundle)) return bundle.replace(/<head\b[^>]*>/i, (head) => head + injected);
  // A body-only fragment remains valid HTML; never place style before a document's doctype.
  if (/<html\b[^>]*>/i.test(bundle)) return bundle.replace(/<html\b[^>]*>/i, (html) => html + `<head>${injected}</head>`);
  return `<!doctype html><html><head>${injected}</head><body>${bundle}</body></html>`;
}
