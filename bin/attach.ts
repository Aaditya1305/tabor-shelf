// Streaming client for `tabor attach`. File bytes go to a one-use capability, never through MCP JSON.
import { createReadStream, readFileSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { homedir } from "node:os";
import { keyPath } from "./shelf.ts";

export interface AttachIo {
  env: Record<string, string | undefined>; fetch: typeof fetch; home: string;
  out: (text: string) => void; err: (text: string) => void;
}
/** A failure the user can act on: the message names what to fix, never a key or a file's contents. */
class AttachError extends Error {}
/** The shelf's own error code and message, when its answer carries one. Never the request. */
async function refusal(r: Response, step: string): Promise<AttachError> {
  let detail = "";
  try { const b = await r.json() as { error?: { code?: string; message?: string } }; if (b?.error?.message) detail = `: ${b.error.message}`; } catch {}
  const hint = r.status === 401 ? " (the key was refused; check TABOR_SHELF_KEY_FILE)" : r.status === 404 ? " (no such item for this key, or the upload link expired)" : "";
  return new AttachError(`${step} answered ${r.status}${detail}${hint}`);
}
export async function attach(item: string | undefined, source: string | undefined, io: AttachIo = {
  env: process.env, fetch, home: homedir(), out: s => { process.stdout.write(s); }, err: s => { process.stderr.write(s); },
}): Promise<number> {
  if (!item || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(item) || !source) {
    io.err("usage: tabor attach <item> <file|url>\n"); return 2;
  }
  try {
    const base = io.env.TABOR_SHELF_URL?.replace(/\/+$/, "");
    if (!base) throw new AttachError("TABOR_SHELF_URL isn't set. In this shell run: source \"${TABOR_HOME:-$HOME/.local/share/tabor}/env\" (the installer wrote it), or set TABOR_SHELF_URL to your shelf's address");
    let file: string;
    try { file = keyPath(io.env, io.home); } catch { throw new AttachError("no key file is set. In this shell run: source \"${TABOR_HOME:-$HOME/.local/share/tabor}/env\", or set TABOR_SHELF_KEY_FILE"); }
    let key: string;
    try { key = readFileSync(file, "utf8").trim(); } catch { throw new AttachError(`can't read the key file ${file}`); }
    if (!/^https?:\/\//i.test(source)) { try { if (!statSync(source).isFile()) throw 0; } catch { throw new AttachError(`can't read ${source}: not a file here`); } }
    const request = async (path: string, body?: unknown) => {
      const r = await io.fetch(`${base}/v1/items/${item}/files/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}), redirect: "error",
      });
      if (!r.ok) throw await refusal(r, path === "from-url" ? "the shelf, fetching that URL," : "the shelf");
      return r.json() as Promise<any>;
    };
    let result;
    if (/^https?:\/\//i.test(source)) result = await request("from-url", { url: source });
    else {
      const link = await request("upload-link");
      // A capability is only used at the shelf's own origin and item path; never send a local file to a supplied host.
      const target = new URL(link.uploadUrl), expected = new URL(`${base}/v1/items/${item}/files/upload/`);
      if (target.origin !== expected.origin || !target.pathname.startsWith(expected.pathname) || target.username || target.password) throw new AttachError(`the shelf gave an upload link for another address (${target.origin}); set TABOR_SHELF_URL to the address in the shelf's TABOR_PUBLIC_URL`);
      const stream = createReadStream(source);
      try {
        const r = await io.fetch(target, { method: "PUT", body: Readable.toWeb(stream), duplex: "half", redirect: "error" } as RequestInit);
        if (!r.ok) throw await refusal(r, "the upload");
        result = await r.json();
      } finally { stream.destroy(); }
    }
    if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(result?.id)) throw new AttachError("the shelf's answer had no file id");
    io.out(`${result.id}\n`); return 0;
  } catch (e) {
    if (e instanceof AttachError) { io.err(`tabor: attach failed: ${e.message}\n`); return 1; }
    io.err(`tabor: attach failed: couldn't reach the shelf at ${io.env.TABOR_SHELF_URL ?? "(unset)"}; is it running? (tabor doctor checks)\n`); return 1;
  }
}
