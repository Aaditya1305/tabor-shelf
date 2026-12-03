// Standalone 150 MB streaming memory proof. Run with --expose-gc; only fake HTTP and scratch disk.
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { fakeS3 } from "../test/fixtures/fake-s3.ts";
import { makeShelf } from "../test/helpers.ts";
import { ItemFiles } from "../src/store/files.ts";
const bucket=await fakeS3(), h=makeShelf();
try {
  const files=new ItemFiles(h.shelf,{config:bucket.config,storageFetch:bucket.fetch});
  const item=h.shelf.save({actor:h.owner,text:"Synthetic stream proof"}).item!;
  const head=Buffer.from("0000ftypisom");
  const warm=await files.attach(h.researcher,item.id,new ReadableStream({start(c){c.enqueue(head);c.close();}}));
  await files.delete(h.owner,item.id,warm.id);
  global.gc?.();
  const baseline=process.memoryUsage();let rss=baseline.rss,live=baseline.heapUsed+baseline.external;
  const sample=()=>{const m=process.memoryUsage();rss=Math.max(rss,m.rss);live=Math.max(live,m.heapUsed+m.external);};
  const total=150_000_000, chunk=Buffer.alloc(64*1024,7);let sent=0;
  const input=new ReadableStream<Uint8Array>({pull(c){
    sample();if(sent===0){c.enqueue(head);sent+=head.length;return;}
    if(sent===total){c.close();return;}
    const n=Math.min(chunk.length,total-sent);c.enqueue(chunk.subarray(0,n));sent+=n;
  }});
  const result=await files.attach(h.researcher,item.id,input);sample();
  assert.equal(result.bytes,total);assert.equal(statSync([...bucket.paths.values()][0]!).size,total);assert.deepEqual(bucket.failures,[]);
  const proof={bytes:total,rssGrowth:rss-baseline.rss,liveGrowth:live-baseline.heapUsed-baseline.external};
  assert.ok(proof.rssGrowth<100_000_000,`RSS growth: ${proof.rssGrowth}`);
  assert.ok(proof.liveGrowth<100_000_000,`live memory growth: ${proof.liveGrowth}`);
  console.log(JSON.stringify(proof));
} finally { h.shelf.close();await bucket.close(); }
