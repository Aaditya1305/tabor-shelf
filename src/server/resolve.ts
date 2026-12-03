// Expands the short links a share sheet hands over (spec part 6's ShortLinkResolver): t.co, vm.tiktok.com and
// vt.tiktok.com only. One HEAD (and a GET only when the HEAD gives no redirect) with no redirect following, no cookies
// or credentials, 5 s in all, and the answer's Location is the result; the store then normalizes it. The SSRF guard
// sits inside the connection: the request connects only to an address this module looked up and checked, so a DNS
// answer that points at a private, loopback or otherwise internal address is refused before any byte is sent.
import { request as httpsRequest, type RequestOptions } from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isBlockedIp } from "../enrich/fetch-meta.ts";
import type { ShortLinkResolver } from "../store/index.ts";

export const RESOLVE_HOSTS: ReadonlySet<string> = new Set(["t.co", "vm.tiktok.com", "vt.tiktok.com"]);
export const RESOLVE_TIMEOUT_MS = 5_000;

/** TikTok's share sheet also hands over tiktok.com/t/<code> short links (the normalizer marks them needsResolve). */
function isTikTokShort(u: URL): boolean {
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  return (h === "tiktok.com" || h === "www.tiktok.com" || h === "m.tiktok.com") && /^\/t\/[A-Za-z0-9_-]+\/?$/.test(u.pathname);
}

/** A link this resolver expands: a host on RESOLVE_HOSTS, or a tiktok.com/t/ short link. */
export function isResolvable(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return RESOLVE_HOSTS.has(u.hostname.toLowerCase().replace(/\.$/, "")) || isTikTokShort(u);
  } catch {
    return false;
  }
}
const UA = "TaborShelf/0.1 (+https://example.com)";

export class ResolveError extends Error {
  readonly code: "host" | "blocked" | "no-redirect" | "network";
  constructor(code: ResolveError["code"]) {
    super(`short link: ${code}`);
    this.code = code;
  }
}

export type Lookup = (host: string) => Promise<string[]>;
/** One request to a checked address; answers the status and the Location header, never a body. */
export type Transport = (url: URL, method: "HEAD" | "GET", address: string, signal: AbortSignal) => Promise<{ status: number; location?: string | undefined }>;

const defaultLookup: Lookup = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

const defaultTransport: Transport = (url, method, address, signal) => new Promise((resolve, reject) => {
  const family = isIP(address);
  const req = httpsRequest({
    hostname: url.hostname,
    path: `${url.pathname}${url.search}`,
    method,
    signal,
    agent: false,
    headers: { "user-agent": UA, accept: "*/*" },
    // Connect only to the address already checked: no second DNS answer can slip in.
    lookup: (_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => (opts?.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
  } as unknown as RequestOptions, (res) => {
    const loc = res.headers.location;
    res.resume();
    resolve({ status: res.statusCode ?? 0, location: Array.isArray(loc) ? loc[0] : loc });
    res.destroy();
  });
  req.on("error", reject);
  req.end();
});

export interface ResolverOptions {
  lookup?: Lookup;
  transport?: Transport;
  timeoutMs?: number;
}

export interface ShelfResolver extends ShortLinkResolver {
  /** True for a link this resolver expands (its host is on RESOLVE_HOSTS). */
  handles(raw: string): boolean;
}

export function createShortLinkResolver(opts: ResolverOptions = {}): ShelfResolver {
  const lookup = opts.lookup ?? defaultLookup;
  const transport = opts.transport ?? defaultTransport;
  const timeoutMs = opts.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  return {
    handles: (raw) => isResolvable(raw),
    async resolve(raw: string): Promise<string> {
      let u: URL;
      try {
        u = new URL(raw.trim());
      } catch {
        throw new ResolveError("host");
      }
      const host = u.hostname.toLowerCase().replace(/\.$/, "");
      if (!(RESOLVE_HOSTS.has(host) || isTikTokShort(u)) || u.username || u.password || (u.port && u.port !== "443" && u.port !== "80")) throw new ResolveError("host");
      u.protocol = "https:";
      u.port = "";
      u.hash = "";
      let addrs: string[];
      try {
        addrs = await lookup(host);
      } catch {
        throw new ResolveError("network");
      }
      if (addrs.length === 0 || addrs.some(isBlockedIp)) throw new ResolveError("blocked");
      const signal = AbortSignal.timeout(timeoutMs);
      const ask = async (method: "HEAD" | "GET") => {
        try {
          return await transport(u, method, addrs[0]!, signal);
        } catch {
          throw new ResolveError("network");
        }
      };
      let res = await ask("HEAD");
      if (!(res.status >= 300 && res.status < 400 && res.location)) res = await ask("GET");
      if (!(res.status >= 300 && res.status < 400 && res.location)) throw new ResolveError("no-redirect");
      let target: URL;
      try {
        target = new URL(res.location!, u);
      } catch {
        throw new ResolveError("no-redirect");
      }
      if (target.protocol !== "https:" && target.protocol !== "http:") throw new ResolveError("no-redirect");
      return target.href;
    },
  };
}
