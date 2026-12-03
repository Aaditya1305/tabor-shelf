// An in-process disk-backed S3, with an independent SigV4 verifier. Synthetic credentials only.
import { memoryHttp } from "./http-memory.ts";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { createWriteStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { unlink, readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { pipeline } from "node:stream/promises";
import type { S3Config } from "../../src/store/s3.ts";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const mac = (k: Buffer | string, s: string) => createHmac("sha256",k).update(s).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export async function fakeS3() {
  const scratch = process.env.TMPDIR ?? join(homedir(), ".cache/tabor-shelf-files/tmp"); mkdirSync(scratch,{recursive:true});
  const dir = mkdtempSync(join(scratch,"fake-s3-"));
  const paths = new Map<string,string>(), requests: string[] = [], failures: string[] = [];
  const config: S3Config = { endpoint: "", bucket: "synthetic-files", accessKeyId: "FAKE_ACCESS_ONLY", secretAccessKey: "FAKE_SECRET_ONLY" };
  let reject = false;
  const server = createServer(async (req,res) => {
    try {
      const u = new URL(req.url!, `http://${req.headers.host}`);
      const presigned = u.searchParams.has("X-Amz-Signature");
      const auth = req.headers.authorization ?? "";
      const credential = presigned ? u.searchParams.get("X-Amz-Credential")! : /Credential=([^,]+)/.exec(auth)?.[1];
      assert.ok(credential?.startsWith(config.accessKeyId+"/"),"credential");
      const scope = credential!.slice(config.accessKeyId.length+1), [day,region,service,term] = scope.split("/");
      assert.equal(service,"s3"); assert.equal(term,"aws4_request");
      const names = presigned ? u.searchParams.get("X-Amz-SignedHeaders")! : /SignedHeaders=([^,]+)/.exec(auth)![1]!;
      const signature = presigned ? u.searchParams.get("X-Amz-Signature")! : /Signature=(\w+)/.exec(auth)![1]!;
      const date = presigned ? u.searchParams.get("X-Amz-Date")! : String(req.headers["x-amz-date"]);
      const payload = presigned ? "UNSIGNED-PAYLOAD" : String(req.headers["x-amz-content-sha256"]);
      const canonicalHeaders = names.split(";").map(n => `${n}:${String(req.headers[n]).trim()}\n`).join("");
      const query = [...u.searchParams].filter(([k])=>k!=="X-Amz-Signature").map(([k,v])=>[enc(k),enc(v)])
        .sort(([a,x],[b,y])=>a!<b! ? -1 : a!>b! ? 1 : x!<y! ? -1 : 1).map(([k,v])=>`${k}=${v}`).join("&");
      const canonical = [req.method,u.pathname,query,canonicalHeaders,names,payload].join("\n");
      const signingKey = mac(mac(mac(mac(`AWS4${config.secretAccessKey}`,day!),region!),service!),term!);
      const expected = createHmac("sha256",signingKey).update(["AWS4-HMAC-SHA256",date,scope,digest(canonical)].join("\n")).digest("hex");
      assert.ok(signature===expected,"signature mismatch");
      requests.push(req.method!);
      if(reject) {res.writeHead(503).end(config.secretAccessKey);return;}
      if(req.method==="PUT") {
        assert.equal(payload,"UNSIGNED-PAYLOAD");
        // R2 answers 411 MissingContentLength to a PUT without a length (seen live, APP-75).
        assert.ok(/^\d+$/.test(req.headers["content-length"] ?? "") && !req.headers["transfer-encoding"],"MissingContentLength");
        const path = join(dir,digest(u.pathname));
        await pipeline(req,createWriteStream(path)); paths.set(u.pathname,path);
        res.writeHead(200).end();
      } else if(req.method==="DELETE") {
        const path=paths.get(u.pathname); if(path) await unlink(path); paths.delete(u.pathname); res.writeHead(204).end();
      } else {
        const path = paths.get(u.pathname);
        if (!path) res.writeHead(404).end();
        else res.writeHead(200).end(await readFile(path));
      }
    } catch (e) { failures.push(e instanceof Error ? e.message.split("\n")[0]! : "fake S3 rejected request"); res.writeHead(400).end("invalid signature"); }
  });
  const transport = memoryHttp(server); config.endpoint = "http://fake-s3.invalid";
  return {config,fetch:transport.fetch,paths,requests,failures,dir,setReject:(v:boolean)=>{reject=v;},body:async()=>readFile([...paths.values()][0]!),
    close:async()=>{transport.close();rmSync(dir,{recursive:true,force:true});}};
}
