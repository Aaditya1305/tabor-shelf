// A dependency-free S3 SigV4 client, with a streamed PUT and a presigned GET.
// A small S3 client for Cloudflare R2 (the off-server backup, and the comments' image attachments): put, get, delete
// and list, signed with AWS Signature V4 using node:crypto, path-style (R2 wants forcePathStyle). Four calls don't
// need the AWS SDK.
import { createHash, createHmac } from "node:crypto";

export type S3Config = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region?: string };
export type S3Object = { key: string; size: number; at: number };

const sha256 = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const hmac = (k: string | Buffer, s: string) => createHmac("sha256", k).update(s).digest();
/** RFC 3986 encoding, as SigV4 wants it (encodeURIComponent leaves !'()* alone). */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const EMPTY = sha256("");

/** The headers that sign one request (host included: fetch sets it, the signature covers it). */
export function signedHeaders(cfg: S3Config, method: string, url: URL, extra: Record<string, string>, payloadHash: string, now = new Date()): Record<string, string> {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ""); // 20130524T000000Z
  const date = amzDate.slice(0, 8);
  const region = cfg.region ?? "auto";
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
  const names = Object.keys(headers).sort();
  const query = url.search.slice(1).split("&").filter(Boolean).map((p) => p.split("=").map((s) => enc(decodeURIComponent(s))))
    .sort(([a, x], [b, y]) => (a! < b! ? -1 : a! > b! ? 1 : (x ?? "") < (y ?? "") ? -1 : 1)).map(([k, v]) => `${k}=${v ?? ""}`).join("&");
  const canonical = [method, url.pathname, query, names.map((n) => `${n}:${headers[n]!.trim()}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, date), region), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tag = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];

export function s3(cfg: S3Config, doFetch: typeof fetch = fetch) {
  const base = cfg.endpoint.replace(/\/+$/, "");
  const url = (key: string, query: Record<string, string> = {}) => {
    const u = new URL(`${base}/${enc(cfg.bucket)}${key ? `/${key.split("/").map(enc).join("/")}` : ""}`);
    u.search = Object.entries(query).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
    return u;
  };
  async function send(method: string, u: URL, body?: Uint8Array) {
    const { host: _, ...headers } = signedHeaders(cfg, method, u, {}, body ? sha256(body) : EMPTY);
    const res = await doFetch(u, { method, headers, redirect: "error", ...(body ? { body: body as Uint8Array<ArrayBuffer> } : {}), signal: AbortSignal.timeout(10 * 60_000) })
      .catch(() => { throw new Error("file storage unavailable"); });
    if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new Error("file storage unavailable"); }
    return res;
  }
  return {
    presignGet: (key: string, now = new Date()) => presignedGet(cfg, url(key), now),
    async putStream(key: string, body: ReadableStream<Uint8Array>, mime: string, length: number) {
      const u = url(key);
      const { host: _, ...headers } = signedHeaders(cfg, "PUT", u, { "content-type": mime }, "UNSIGNED-PAYLOAD");
      const init = { method: "PUT", headers: { ...headers, "content-length": String(length) }, body, duplex: "half", signal: AbortSignal.timeout(30 * 60_000), redirect: "error" } as RequestInit;
      const res = await doFetch(u, init).catch(() => { throw new Error("file storage unavailable"); });
      void res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error("file storage unavailable");
    },
    put: async (key: string, body: Uint8Array) => { await send("PUT", url(key), body); },
    get: async (key: string) => Buffer.from(await (await send("GET", url(key))).arrayBuffer()),
    del: async (key: string) => { await send("DELETE", url(key)); },
    /** Every object under `prefix`, following continuation tokens. */
    async list(prefix = ""): Promise<S3Object[]> {
      const out: S3Object[] = [];
      let token: string | undefined;
      do {
        const xml = await (await send("GET", url("", { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) }))).text();
        for (const c of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []) {
          out.push({ key: unescapeXml(tag(c, "Key") ?? ""), size: Number(tag(c, "Size") ?? 0), at: Date.parse(tag(c, "LastModified") ?? "") });
        }
        token = tag(xml, "IsTruncated") === "true" ? unescapeXml(tag(xml, "NextContinuationToken") ?? "") || undefined : undefined;
      } while (token);
      return out;
    },
  };
}

export type S3 = ReturnType<typeof s3>;

/** Query-string SigV4, host only; Range is deliberately unsigned so browsers can seek. */
export function presignedGet(cfg: S3Config, input: URL, now = new Date(), expires = 600): string {
  const u = new URL(input);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8), region = cfg.region ?? "auto";
  const scope = `${date}/${region}/s3/aws4_request`;
  const query = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${cfg.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate, "X-Amz-Expires": String(expires), "X-Amz-SignedHeaders": "host",
  };
  u.search = Object.entries(query).sort(([a], [b]) => a < b ? -1 : 1).map(([k,v]) => `${enc(k)}=${enc(v)}`).join("&");
  const canonical = ["GET", u.pathname, u.search.slice(1), `host:${u.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, date), region), "s3"), "aws4_request");
  u.search += `&X-Amz-Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
  return u.href;
}
