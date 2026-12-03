/** Page figures are bytes, never executable documents. MIME comes only from their signature. */
export const MEDIA_BYTES = 2_000_000;
export const MEDIA_PER_HOUR = 30;
export function imageMime(bytes: Uint8Array): string | null {
  const b = Buffer.from(bytes);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.length >= 6 && ["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6))) return "image/gif";
  return null;
}

export interface MediaRef { url: string; block: string }
/** A shelf URL must resolve to an exact media id under that shelf's base path. */
export function localMediaId(url: string, bases: readonly string[]): string | null {
  for (const base of bases) {
    const b = new URL(base.replace(/\/+$/, "") + "/m/");
    let u: URL;
    try { u = new URL(url, base.replace(/\/+$/, "") + "/"); } catch { continue; }
    if (u.origin !== b.origin || !u.pathname.startsWith(b.pathname)) continue;
    try { return decodeURIComponent(u.pathname.slice(b.pathname.length)); } catch { return ""; }
  }
  return null;
}

/** Static prototype image attributes are content too. Runtime script-generated URLs cannot be checked at publish. */
export function bundleMediaRefs(bundle: string): MediaRef[] {
  const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (raw, entity: string) => {
    if (entity[0] !== "#") return ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<string,string>)[entity.toLowerCase()] ?? raw;
    const n = entity[1]?.toLowerCase() === "x" ? parseInt(entity.slice(2),16) : Number(entity.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : raw;
  });
  const refs: MediaRef[] = [];
  // A conservative scan also covers picture/source srcset and image URLs in other static media attributes.
  for (const m of bundle.matchAll(/\b(src|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const value = decode(m[2] ?? m[3] ?? m[4] ?? "");
    const urls = m[1]!.toLowerCase() === "srcset" ? value.split(",").map(s => s.trim().split(/\s+/)[0]!) : [value];
    for (const url of urls) refs.push({ url, block: "body/bundle" });
  }
  return refs;
}
