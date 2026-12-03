import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { fileConfig, fileType, type FilesOptions } from "../src/store/files.ts";
import { fakeS3 } from "./fixtures/fake-s3.ts";
import { harness, assertResult } from "./server-harness.ts";
import { png } from "./fixtures/images.ts";

const PNG = png();
const mp4 = Buffer.from([0,0,0,24,102,116,121,112,105,115,111,109,0,0,0,0]);
const source = { lookup: async()=>["93.184.216.34"], fetch: async()=>new Response(mp4) };
async function setup(options: FilesOptions = {}) {
  const bucket=await fakeS3(); const clock={now:Date.parse("2026-12-03T12:00:00Z")};
  const h=harness({deps:{ratePerMinute:10000,files:{config:bucket.config,storageFetch:bucket.fetch,source,...options},now:()=>clock.now}});
  const item=h.shelf.save({actor:h.owner,text:"Synthetic attachments"}).item!;
  const path=`/v1/items/${item.id}/files`;
  const upload=(body:BodyInit=mp4,key=h.keys.researcher!)=>h.app.request(path,{method:"POST",headers:{authorization:`Bearer ${key}`,"content-type":"video/mp4"},body});
  const close=async()=>{h.app.page.shutdown();h.shelf.close();await bucket.close();assert.deepEqual(bucket.failures,[]);};
  return {...h,bucket,clock,item,path,upload,close};
}

test("upload, guarded URL, one-use link, REST/MCP item JSON and signed reads",async()=>{
  const h=await setup();try {
    const r=await h.upload();assert.equal(r.status,201);const file=await r.json() as any;
    assert.equal(file.mime,"video/mp4");assert.equal(file.bytes,mp4.length);
    assert.deepEqual(await h.bucket.body(),mp4);
    const row=h.shelf.db.prepare("SELECT * FROM item_files WHERE id=?").get(file.id)!;
    assert.equal(row.sha256,createHash("sha256").update(mp4).digest("hex"));
    assert.equal(row.r2_key,`items/${h.item.id}/${file.id}.mp4`);
    const from=await h.post(h.path+"/from-url",h.keys.researcher!,{url:"https://public.example/video"});assert.equal(from.status,201);
    assert.equal(h.shelf.db.prepare("SELECT source_url FROM item_files WHERE id=?").get((await from.json() as any).id)!.source_url,"https://public.example/video");
    const link=await h.post(h.path+"/upload-link",h.keys.researcher!,{});assert.equal(link.status,201);const l=await link.json() as any;
    const put=()=>h.app.request(l.uploadUrl,{method:"PUT",body:new Uint8Array(PNG)});assert.equal((await put()).status,201);assert.equal((await put()).status,404);
    const json=await (await h.app.request(`/v1/items/${h.item.id}`,{headers:{authorization:`Bearer ${h.keys.reader}`}})).json() as any;
    assert.equal(json.files.length,3);
    const got=await h.call("reader","shelf_get",{id:h.item.id});assertResult("shelf_get",got.out);assert.equal(got.out.item.files.length,3);
    for(const headers of [{authorization:`Bearer ${h.keys.owner}`},{authorization:`Bearer ${h.keys.reader}`},{cookie:`tabor_session=${h.app.page.sessions.open(h.owner).id}`}]) {
      const read=await h.app.request(file.url,{headers});assert.equal(read.status,302);
      const u=new URL(read.headers.get("location")!);assert.equal(u.searchParams.get("X-Amz-Expires"),"600");assert.equal(u.searchParams.get("X-Amz-SignedHeaders"),"host");
      assert.equal((await h.bucket.fetch(u,{headers:{range:"bytes=0-3"}})).status,200,"fake independently verifies presigned GET");
    }
    assert.equal((await h.app.request(file.url)).status,404);
    h.shelf.setVisibility({actor:h.owner,id:h.item.id,visibility:"private"});
    assert.equal((await h.app.request(file.url,{headers:{authorization:`Bearer ${h.keys.reader}`}})).status,404);
    assert.equal((await h.app.request(file.url,{headers:{authorization:`Bearer ${h.keys.owner}`}})).status,302);
    for(const secret of [h.bucket.config.accessKeyId,h.bucket.config.secretAccessKey,...Object.values(h.keys)]) assert.ok(!JSON.stringify(h.lines).includes(secret!));
  }finally{await h.close();}
});

test("signature only, limits, URL guard, and no object/row after refusal",async()=>{
  for(const [options,body,status] of [[{},Buffer.from("not a movie, filename.mp4"),415],[{caps:{file:15}},mp4,413],[{caps:{bucket:15}},mp4,507],[{caps:{daily:0}},mp4,429]] as const) {
    const h=await setup(options);try {const r=await h.upload(body);assert.equal(r.status,status);assert.equal(h.bucket.paths.size,0);assert.equal(h.shelf.fileRefs(h.item.id).length,0);}finally{await h.close();}
  }
  const h=await setup({source:{...source,fetch:async()=>{throw new Error("must never fetch");}}});try{
    for(const url of ["http://127.0.0.1/x","http://169.254.169.254/", "http://10.1.1.1/"]) assert.equal((await h.post(h.path+"/from-url",h.keys.researcher!,{url})).status,400);
    assert.equal(h.bucket.requests.length,0);
  }finally{await h.close();}
});

test("daily attempts persist after delete; bucket cap includes concurrent streams and retained files",async()=>{
  const h=await setup({caps:{daily:2,bucket:32}});try{
    const a=await h.upload();assert.equal(a.status,201);const id=(await a.json() as any).id;
    const b=await h.upload();assert.equal(b.status,201);
    assert.equal((await h.upload()).status,429);
    h.shelf.review({actor:h.owner,ids:[h.item.id],action:"toss"});assert.equal(h.shelf.fileRefs(h.item.id).length,2);
    assert.equal((await h.app.request(`${h.path}/${id}`,{method:"DELETE",headers:{authorization:`Bearer ${h.keys.researcher}`}})).status,403);
    assert.equal((await h.app.request(`${h.path}/${id}`,{method:"DELETE",headers:{authorization:`Bearer ${h.keys.owner}`}})).status,204);
    assert.equal(h.bucket.paths.size,1);assert.equal(h.shelf.fileRefs(h.item.id).length,1);
    h.shelf.review({actor:h.owner,ids:[h.item.id],action:"keep"});
    h.clock.now+=86400000;assert.equal((await h.upload()).status,201);
    assert.equal((await h.upload()).status,507);
  }finally{await h.close();}
});

test("upload capability binds item and live key, is hashed, expires, and is atomically consumed",async()=>{
  const h=await setup();try{
    const l=await (await h.post(h.path+"/upload-link",h.keys.researcher!,{})).json() as any;
    const token=l.uploadUrl.split("/").at(-1);const stored=h.shelf.db.prepare("SELECT * FROM file_upload_links").get()!;
    assert.equal(stored.token_hash,createHash("sha256").update(token).digest("hex"));assert.ok(!JSON.stringify(stored).includes(token));
    const other=h.shelf.save({actor:h.owner,text:"Other item"}).item!;
    assert.equal((await h.app.request(l.uploadUrl.replace(h.item.id,other.id),{method:"PUT",body:mp4})).status,404);
    const rs=await Promise.all([1,2].map(()=>h.app.request(l.uploadUrl,{method:"PUT",body:mp4})));assert.deepEqual(rs.map(r=>r.status).sort(),[201,404]);
    const expired=await (await h.post(h.path+"/upload-link",h.keys.researcher!,{})).json() as any;h.clock.now+=15*60000;
    assert.equal((await h.app.request(expired.uploadUrl,{method:"PUT",body:mp4})).status,404);
    const revoked=await (await h.post(h.path+"/upload-link",h.keys.researcher!,{})).json() as any;h.shelf.revokeKey("researcher");
    assert.equal((await h.app.request(revoked.uploadUrl,{method:"PUT",body:mp4})).status,404);
  }finally{await h.close();}
});

test("MCP attach and local upload link use the generated contracts",async()=>{
  const h=await setup();try{
    const file=await h.call("researcher","shelf_attach",{id:h.item.id,url:"https://public.example/image"});assert.equal(file.isError,false);assertResult("shelf_attach",file.out);
    const link=await h.call("researcher","shelf_upload_link",{id:h.item.id});assertResult("shelf_upload_link",link.out);assert.match(link.out.curl,/curl --fail --request PUT --data-binary @file/);
    assert.equal((await h.app.request(link.out.uploadUrl,{method:"PUT",body:new Uint8Array(PNG)})).status,201);
  }finally{await h.close();}
});

test("files off and partial config: 503, safe names-only logging, old media still works",async()=>{
  const logs:Record<string,unknown>[]=[];
  assert.equal(fileConfig({},l=>logs.push(l)),undefined);assert.equal(logs.length,0);
  assert.equal(fileConfig({TABOR_R2_ACCESS_KEY_ID:"do-not-log",TABOR_R2_SECRET_ACCESS_KEY:"secret-not-log"},l=>logs.push(l)),undefined);
  assert.deepEqual(logs,[{kind:"shelf_files_off",missing:["TABOR_R2_ENDPOINT","TABOR_R2_BUCKET"]}]);
  const h=harness({deps:{files:{}}});try{
    const item=h.shelf.save({actor:h.owner,text:"Files off"}).item!;const path=`/v1/items/${item.id}/files`;
    for(const [method,url,body] of [["POST",path,mp4],["POST",path+"/from-url","{}"],["POST",path+"/upload-link","{}"],["PUT",path+"/upload/token",mp4],["DELETE",path+"/file",undefined],["GET","/f/file",undefined]] as const) {
      const r=await h.app.request(url,{method,headers:{authorization:`Bearer ${h.keys.researcher}`},...(body?{body}:{})});assert.equal(r.status,503);assert.equal((await r.json() as any).error.message,"files are off");
    }
    assert.equal((await h.call("researcher","shelf_attach",{id:item.id,url:"https://public.example/file"})).out.error.message,"files are off");
    assert.equal((await h.app.request("/v1/media",{method:"POST",headers:{authorization:`Bearer ${h.keys.researcher}`},body:new Uint8Array(PNG)})).status,201);
    assert.equal((await h.app.request("/v1/health")).status,200);
  }finally{h.app.page.shutdown();h.shelf.close();}
});

test("storage failures cannot echo credentials from upstream bodies or logs",async()=>{
  const h=await setup();try{
    h.bucket.setReject(true);const r=await h.upload();assert.equal(r.status,503);
    const output=(await r.text())+JSON.stringify(h.lines);
    for(const secret of [h.bucket.config.accessKeyId,h.bucket.config.secretAccessKey,...Object.values(h.keys)]) assert.ok(!output.includes(secret!));
  }finally{await h.close();}
});

test("all supported signatures ignore supplied MIME",()=>{
  for(const [body,mime] of [[PNG,"image/png"],[Buffer.from([255,216,255]),"image/jpeg"],[Buffer.from("GIF89a"),"image/gif"],[Buffer.from("RIFF1234WEBP"),"image/webp"],[Buffer.from([26,69,223,163]),"video/webm"],[Buffer.from("1234ftypqt  "),"video/quicktime"],[mp4,"video/mp4"]] as const) assert.equal(fileType(body)?.mime,mime);
});

test("150 MB stream stays below 100 MB memory growth in a fresh process (a buffered copy would need 150 MB)",async()=>{
  const {spawn}=await import("node:child_process");
  const {mkdtempSync,openSync,closeSync,readFileSync,rmSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");const {join}=await import("node:path");
  const dir=mkdtempSync(join(tmpdir(),"files-memory-")), output=join(dir,"result.json"), fd=openSync(output,"w");
  try {
    await new Promise<void>((resolve,reject)=>{
      const child=spawn(process.execPath,["--expose-gc","--experimental-strip-types","--no-warnings","scripts/files-stream-proof.ts"],{cwd:process.cwd(),env:process.env,stdio:["ignore",fd,fd],timeout:60000});
      child.on("error",reject);child.on("close",code=>code===0?resolve():reject(new Error("stream proof failed: "+readFileSync(output,"utf8"))));
    });
    const proof=JSON.parse(readFileSync(output,"utf8"));assert.equal(proof.bytes,150_000_000);assert.ok(proof.rssGrowth<100_000_000);
  } finally {closeSync(fd);rmSync(dir,{recursive:true,force:true});}
});

test("URL redirects are guarded again, and concurrent reservations cannot exceed bucket cap",async()=>{
  let fetched=0;
  const blocked=await setup({source:{lookup:source.lookup,fetch:async()=>{fetched++;return new Response(null,{status:302,headers:{location:"http://127.0.0.1/secret"}});}}});
  try{assert.equal((await blocked.post(blocked.path+"/from-url",blocked.keys.researcher!,{url:"https://public.example/redirect"})).status,400);assert.equal(fetched,1);assert.equal(blocked.bucket.paths.size,0);}finally{await blocked.close();}
  const h=await setup({caps:{bucket:20}});try{
    const responses=await Promise.all([h.upload(),h.upload()]);assert.deepEqual(responses.map(r=>r.status).sort(),[201,507]);assert.equal(h.shelf.fileRefs(h.item.id).length,1);assert.equal(h.bucket.paths.size,1);
  }finally{await h.close();}
});

test("CLI attaches a local file through its link and a URL through guarded fetch; prints only ids",async()=>{
  const {attach}=await import("../bin/attach.ts");
  const {writeFileSync,mkdtempSync,rmSync}=await import("node:fs");const {tmpdir}=await import("node:os");const {join}=await import("node:path");
  const h=await setup(),dir=mkdtempSync(join(tmpdir(),"files-cli-"));
  try{
    const keyFile=join(dir,"synthetic-key"),file=join(dir,"synthetic.png");writeFileSync(keyFile,h.keys.researcher!,{mode:0o600});writeFileSync(file,PNG);
    const out:string[]=[],errors:string[]=[],methods:string[]=[];
    const io={env:{TABOR_SHELF_URL:"http://localhost",TABOR_SHELF_KEY_FILE:keyFile},home:dir,out:(s:string)=>out.push(s),err:(s:string)=>errors.push(s),
      fetch:(async(input:any,init:RequestInit)=>{
        methods.push(init.method!);
        if(init.method==="PUT") assert.equal(new Headers(init.headers).has("authorization"),false);
        return h.app.request(input,init);
      }) as typeof fetch};
    assert.equal(await attach(h.item.id,file,io),0);assert.equal(await attach(h.item.id,"https://public.example/video",io),0);
    assert.deepEqual(methods,["POST","PUT","POST"]);assert.equal(out.length,2);assert.deepEqual(errors,[]);
    for(const line of out) assert.match(line,/^[0-7][0-9A-HJKMNP-TV-Z]{25}\n$/);
    assert.equal(h.shelf.fileRefs(h.item.id).length,2);
    assert.equal(await attach(h.item.id,join(dir,"absent"),io),1);
    assert.match(errors.at(-1)!,/can't read .*absent: not a file here/);
    // Each failure names what to fix (APP-81 stranger test): no URL, no key file, an unreadable key, a refused key.
    const ioWith=(env:Record<string,string|undefined>)=>({...io,env});
    assert.equal(await attach(h.item.id,file,ioWith({TABOR_SHELF_KEY_FILE:keyFile})),1);
    assert.match(errors.at(-1)!,/TABOR_SHELF_URL isn't set\. In this shell run: source/);
    assert.equal(await attach(h.item.id,file,ioWith({TABOR_SHELF_URL:"http://localhost"})),1);
    assert.match(errors.at(-1)!,/no key file is set/);
    assert.equal(await attach(h.item.id,file,ioWith({TABOR_SHELF_URL:"http://localhost",TABOR_SHELF_KEY_FILE:join(dir,"nokey")})),1);
    assert.match(errors.at(-1)!,/can't read the key file .*nokey/);
    const badKey=join(dir,"bad-key");writeFileSync(badKey,"tsk_"+"Z".repeat(43),{mode:0o600}); // Synthetic key fixture
    assert.equal(await attach(h.item.id,file,ioWith({TABOR_SHELF_URL:"http://localhost",TABOR_SHELF_KEY_FILE:badKey})),1);
    assert.match(errors.at(-1)!,/answered 401.*the key was refused/);
    assert.ok(!errors.join("").includes("Z".repeat(43)));
    for(const secret of [h.keys.researcher!,h.bucket.config.accessKeyId,h.bucket.config.secretAccessKey]) assert.ok(![...out,...errors].join("").includes(secret));
  }finally{rmSync(dir,{recursive:true,force:true});await h.close();}
});

test("page attachment markup and CSP use the shelf base path and the private bucket redirect origin",async()=>{
  const bucket=await fakeS3();const h=harness({deps:{basePath:"/shelf",files:{config:bucket.config,storageFetch:bucket.fetch}}});
  try{
    const item=h.shelf.save({actor:h.owner,text:"Synthetic file player"}).item!;
    h.shelf.db.prepare("UPDATE items SET title=? WHERE id=?").run('A title <script> is data',item.id);
    for(const body of [mp4,new Uint8Array(PNG)]) assert.equal((await h.app.request(`/shelf/v1/items/${item.id}/files`,{method:"POST",headers:{authorization:`Bearer ${h.keys.researcher}`},body})).status,201);
    const session=h.app.page.sessions.open(h.owner);
    const r=await h.app.request("/shelf/?tab=shelf",{headers:{cookie:`tabor_session=${session.id}`}}),html=await r.text();
    assert.match(html,/<video controls preload="metadata" playsinline src="\/shelf\/f\//);
    assert.match(html,/<img loading="lazy" src="\/shelf\/f\/[^\"]+" alt="A title &lt;script&gt; is data">/);
    assert.ok(r.headers.get("content-security-policy")!.includes(`media-src 'self' ${bucket.config.endpoint}`));
    assert.ok(r.headers.get("content-security-policy")!.includes(`img-src 'self' data: ${bucket.config.endpoint}`));
  }finally{h.app.page.shutdown();h.shelf.close();await bucket.close();}
});

test("copied signer matches the published AWS S3 header-signing examples",async()=>{
  const {signedHeaders}=await import("../src/store/s3.ts");
  // Public, synthetic AWS documentation credentials; assertions only compare signatures.
  const cfg={endpoint:"https://examplebucket.s3.amazonaws.com",bucket:"examplebucket",accessKeyId:"AKIAIOSFODNN7EXAMPLE",secretAccessKey:"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",region:"us-east-1"};
  const at=new Date("2013-05-24T00:00:00Z"),empty="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const sig=(headers:Record<string,string>)=>headers.authorization!.split("Signature=")[1];
  assert.equal(sig(signedHeaders(cfg,"GET",new URL("https://examplebucket.s3.amazonaws.com/test.txt"),{Range:"bytes=0-9"},empty,at)),"f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  assert.equal(sig(signedHeaders(cfg,"GET",new URL("https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2"),{},empty,at)),"34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  assert.equal(sig(signedHeaders(cfg,"PUT",new URL("https://examplebucket.s3.amazonaws.com/test%24file.text"),{Date:"Fri, 24 May 2013 00:00:00 GMT","x-amz-storage-class":"REDUCED_REDUNDANCY"},"44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",at)),"98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
});

test("write scope and current visibility gate every attach; deleting an item retains files and accounting",async()=>{
  const h=await setup({caps:{bucket:16}});try{
    assert.equal((await h.upload(mp4,h.keys.reader!)).status,403);
    assert.equal((await h.post(h.path+"/upload-link",h.keys.reader!,{})).status,403);
    h.shelf.setVisibility({actor:h.owner,id:h.item.id,visibility:"private"});
    assert.equal((await h.upload()).status,404);
    const r=await h.upload(mp4,h.keys.owner!);assert.equal(r.status,201);const file=await r.json() as any;
    h.shelf.db.prepare("DELETE FROM items WHERE id=?").run(h.item.id);
    assert.equal(h.shelf.fileRefs(h.item.id).length,1);assert.equal(h.bucket.paths.size,1);
    assert.equal((await h.app.request(file.url,{headers:{authorization:`Bearer ${h.keys.owner}`}})).status,404);
    const another=h.shelf.save({actor:h.owner,text:"New item after delete"}).item!;
    assert.equal((await h.app.request(`/v1/items/${another.id}/files`,{method:"POST",headers:{authorization:`Bearer ${h.keys.owner}`},body:mp4})).status,507);
    assert.equal((await h.app.request(`${h.path}/${file.id}`,{method:"DELETE",headers:{authorization:`Bearer ${h.keys.owner}`}})).status,204);
    assert.equal(h.bucket.paths.size,0);
  }finally{await h.close();}
});
