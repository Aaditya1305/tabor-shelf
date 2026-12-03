// Streaming client for `tabor attach`. File bytes go to a one-use capability, never through MCP JSON.
import { createReadStream, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { homedir } from "node:os";
import { keyPath } from "./shelf.ts";

export interface AttachIo {
  env: Record<string, string | undefined>; fetch: typeof fetch; home: string;
  out: (text: string) => void; err: (text: string) => void;
}
export async function attach(item: string | undefined, source: string | undefined, io: AttachIo = {
  env: process.env, fetch, home: homedir(), out: s => { process.stdout.write(s); }, err: s => { process.stderr.write(s); },
}): Promise<number> {
  if (!item || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(item) || !source) {
    io.err("usage: tabor attach <item> <file|url>\n"); return 2;
  }
  try {
    const base = io.env.TABOR_SHELF_URL?.replace(/\/+$/, "");
    if (!base) throw new Error();
    const key = readFileSync(keyPath(io.env, io.home), "utf8").trim();
    const request = async (path: string, body?: unknown) => {
      const r = await io.fetch(`${base}/v1/items/${item}/files/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}), redirect: "error",
      });
      if (!r.ok) throw new Error();
      return r.json() as Promise<any>;
    };
    let result;
    if (/^https?:\/\//i.test(source)) result = await request("from-url", { url: source });
    else {
      const link = await request("upload-link");
      // A capability is only used at the shelf's own origin and item path; never send a local file to a supplied host.
      const target = new URL(link.uploadUrl), expected = new URL(`${base}/v1/items/${item}/files/upload/`);
      if (target.origin !== expected.origin || !target.pathname.startsWith(expected.pathname) || target.username || target.password) throw new Error();
      const stream = createReadStream(source);
      try {
        const r = await io.fetch(target, { method: "PUT", body: Readable.toWeb(stream), duplex: "half", redirect: "error" } as RequestInit);
        if (!r.ok) throw new Error();
        result = await r.json();
      } finally { stream.destroy(); }
    }
    if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(result?.id)) throw new Error();
    io.out(`${result.id}\n`); return 0;
  } catch { io.err("tabor: attach failed; check the file, shelf URL, key file and storage limits\n"); return 1; }
}
