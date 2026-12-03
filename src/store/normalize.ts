// URL normalization (spec part 6), ported from APP-17's experiments/normalize.ts and run against its fixture table.
// normalizeUrl(raw) gives the canonical `url` to store and show, and the identity `key`; urlKey = sha256(key).
// For posts on X, Threads, Instagram, TikTok and YouTube the key is the platform's own post id, so a renamed handle,
// another case or another alias host still lands on the same item. Everything else keys on the canonical URL.
// Pure, with no network: a short link (t.co, vm.tiktok.com, ...) comes back needsResolve and must be expanded by a
// ShortLinkResolver before it's saved. The host and parameter rules are the tables below.
import { createHash } from "node:crypto";

export type Platform = "x" | "threads" | "instagram" | "tiktok" | "youtube" | "github" | "web";

export interface Normalized {
  /** The canonical URL, kept on the item and shown. */
  url: string;
  /** The identity; urlKey = sha256(key). */
  key: string;
  platform: Platform;
  /** The platform's post or video id, when there is one. */
  id?: string;
  /** A short link that only its redirect can map to a post: expand it with a ShortLinkResolver first. */
  needsResolve?: true;
}

/** Query parameters dropped everywhere, plus every utm_* name. `s` and `t` are not here: on an ordinary site they can
 * be content (WordPress search is ?s=). Platforms drop their own extras (PLATFORM_DROP). */
export const TRACKING_PARAMS: ReadonlySet<string> = new Set([
  "fbclid", "gclid", "dclid", "gbraid", "wbraid", "msclkid", "yclid", "twclid", "li_fat_id", "mc_cid", "mc_eid",
  "igsh", "igshid", "si", "ref", "ref_src", "ref_url", "_hsenc", "_hsmi", "mkt_tok", "oly_anon_id", "oly_enc_id",
  "vero_id", "spm", "share_id", "sharer", "rcm",
]);
export const TRACKING_PREFIXES: readonly string[] = ["utm_"];

/** Extra parameters dropped on a platform's non-post URLs (a profile, a search page). */
export const PLATFORM_DROP: Readonly<Record<string, readonly string[]>> = {
  "x.com": ["s", "t"],
  "threads.com": ["xmt"],
  "instagram.com": ["hl", "img_index"],
  "tiktok.com": ["_r", "_t", "is_from_webapp", "sender_device", "lang"],
  "youtube.com": ["feature", "pp", "ab_channel", "t", "index"],
};

/** Redirect hosts: a link on one of these is needsResolve. */
export const SHORT_LINK_HOSTS: ReadonlySet<string> = new Set([
  "t.co", "vm.tiktok.com", "vt.tiktok.com", "bit.ly", "buff.ly", "lnkd.in", "ow.ly", "tinyurl.com", "dlvr.it", "l.threads.com", "l.instagram.com",
]);

/** Hosts that serve X posts. */
export const X_HOSTS: ReadonlySet<string> = new Set(["x.com", "twitter.com", "fxtwitter.com", "vxtwitter.com", "fixupx.com", "fixvx.com", "nitter.net"]);

/** Host prefixes dropped before any rule runs. */
export const DROP_HOST_PREFIX = /^(www|m|mobile)\./;

export class UrlError extends Error {
  readonly code = "invalid-url";
}

const isTracking = (k: string) => TRACKING_PARAMS.has(k) || TRACKING_PREFIXES.some((p) => k.startsWith(p));
/** A URL's host, lowercased, without a trailing dot or a www./m./mobile. prefix. */
export const baseHost = (hostname: string) => hostname.toLowerCase().replace(/\.$/, "").replace(DROP_HOST_PREFIX, "");

export function normalizeUrl(raw: string): Normalized {
  const input = raw.trim();
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    throw new UrlError("not a URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UrlError(`not a web link: ${u.protocol}`);
  const host = baseHost(u.hostname);
  if (!host) throw new UrlError("no host");
  const segs = u.pathname.split("/").filter(Boolean);

  if (X_HOSTS.has(host)) {
    // /<user>/status/<id>[/photo/1|/analytics...], /<user>/statuses/<id>, /i/web/status/<id>, /i/status/<id>
    const at = segs.findIndex((s) => s === "status" || s === "statuses");
    const id = at >= 0 ? segs[at + 1] : undefined;
    if (id && /^\d+$/.test(id)) {
      const user = at === 1 && segs[0] !== "i" ? segs[0] : undefined;
      const url = user ? `https://x.com/${user}/status/${id}` : `https://x.com/i/status/${id}`;
      return { url, key: `x:status:${id}`, platform: "x", id };
    }
    return web(u, "x.com");
  }

  if (host === "threads.net" || host === "threads.com") {
    // /@user/post/<code>[/media], /t/<code>
    const p = segs.indexOf("post");
    const code = p >= 0 ? segs[p + 1] : segs[0] === "t" ? segs[1] : undefined;
    if (code && /^[A-Za-z0-9_-]+$/.test(code)) {
      const user = segs[0]?.startsWith("@") ? segs[0] : undefined;
      const url = user && p === 1 ? `https://threads.com/${user}/post/${code}` : `https://threads.com/t/${code}`;
      return { url, key: `threads:post:${code}`, platform: "threads", id: code };
    }
    return web(u, "threads.com");
  }

  if (host === "instagram.com" || host === "instagr.am") {
    // /p/<code>, /reel/<code>, /reels/<code>, /tv/<code>, and the same after /<user>/. reel and p share one key.
    const i = segs.findIndex((s) => ["p", "reel", "reels", "tv"].includes(s));
    const code = i >= 0 && i <= 1 ? segs[i + 1] : undefined;
    if (code && /^[A-Za-z0-9_-]+$/.test(code)) {
      const kind = segs[i] === "p" || segs[i] === "tv" ? "p" : "reel";
      return { url: `https://instagram.com/${kind}/${code}`, key: `instagram:media:${code}`, platform: "instagram", id: code };
    }
    return web(u, "instagram.com");
  }

  if (host === "tiktok.com" || host === "vm.tiktok.com" || host === "vt.tiktok.com") {
    if (host !== "tiktok.com" || segs[0] === "t") return { ...web(u, host), platform: "tiktok", needsResolve: true };
    // /@user/video/<id>, /@user/photo/<id>, /v/<id>.html (old mobile links)
    const i = segs.findIndex((s) => s === "video" || s === "photo");
    const id = i >= 0 ? segs[i + 1] : segs[0] === "v" ? segs[1]?.replace(/\.html$/, "") : undefined;
    if (id && /^\d+$/.test(id)) {
      const user = segs[0]?.startsWith("@") && segs[0].length > 1 ? segs[0] : undefined;
      const kind = i >= 0 ? segs[i] : "video";
      const url = user ? `https://tiktok.com/${user}/${kind}/${id}` : `https://tiktok.com/@/${kind}/${id}`;
      return { url, key: `tiktok:post:${id}`, platform: "tiktok", id };
    }
    return web(u, "tiktok.com");
  }

  if (host === "youtube.com" || host === "music.youtube.com" || host === "youtu.be" || host === "youtube-nocookie.com") {
    let id: string | null = null;
    if (host === "youtu.be") id = segs[0] ?? null;
    else if (segs[0] === "watch") id = u.searchParams.get("v");
    else if (["shorts", "live", "embed", "v", "e"].includes(segs[0] ?? "")) id = segs[1] ?? null;
    if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) {
      // t (a start time), list, index, pp, feature and ab_channel are context, not the video: dropped.
      return { url: `https://youtube.com/watch?v=${id}`, key: `youtube:video:${id}`, platform: "youtube", id };
    }
    return web(u, "youtube.com");
  }

  if (host === "github.com") {
    // Owner and repo names are case-insensitive on GitHub; the rest of the path isn't.
    const parts = [...segs];
    if (parts[0]) parts[0] = parts[0].toLowerCase();
    if (parts[1]) parts[1] = parts[1].toLowerCase().replace(/\.git$/, "");
    const url = new URL(web(u, "github.com").url);
    url.pathname = "/" + parts.join("/");
    const s = url.toString().replace(/\/$/, "");
    return { url: s, key: s, platform: "github" };
  }

  const w = web(u, host);
  return SHORT_LINK_HOSTS.has(host) ? { ...w, needsResolve: true } : w;
}

// The generic rules: https, lowercase host without www./m./mobile., no default port, no fragment, no credentials, no
// tracking params (plus the platform's PLATFORM_DROP), params sorted by name, no trailing slash (the root too).
function web(u: URL, host: string): Normalized {
  const out = new URL(u.toString());
  out.protocol = "https:";
  out.hostname = host;
  out.port = "";
  out.hash = "";
  out.username = "";
  out.password = "";
  const drop = new Set(PLATFORM_DROP[host] ?? []);
  const kept = [...out.searchParams].filter(([k]) => !isTracking(k.toLowerCase()) && !drop.has(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  out.search = kept.length ? "?" + new URLSearchParams(kept).toString() : "";
  if (out.pathname.length > 1) out.pathname = out.pathname.replace(/\/+$/, "");
  const url = out.toString().replace(/^(https:\/\/[^/?]+)\/(\?|$)/, "$1$2");
  return { url, key: url, platform: "web" };
}

/** SHA-256 of the identity key, lowercase hex: the item's urlKey. */
export function urlKeyOf(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Expands a short link (t.co, vm.tiktok.com) to the URL it redirects to. Implemented outside the store, with network. */
export interface ShortLinkResolver {
  resolve(url: string): Promise<string>;
}

/** Normalizes, expanding a short link with the resolver first. Without a resolver a short link stays needsResolve,
 * which the store refuses. */
export async function resolveAndNormalize(raw: string, resolver?: ShortLinkResolver): Promise<Normalized> {
  const n = normalizeUrl(raw);
  if (!n.needsResolve || !resolver) return n;
  return normalizeUrl(await resolver.resolve(raw.trim()));
}
