// Real node:http framing over paired Duplex streams, for sandboxes that prohibit listening sockets.
import { request, type Server } from "node:http";
import { duplexPair, Readable, type Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
export function memoryHttp(server: Server) {
  const sockets = new Set<Duplex>();
  const localFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const [client, peer] = duplexPair();
    sockets.add(peer); peer.once("close",()=>sockets.delete(peer));
    server.emit("connection",peer);
    return new Promise((resolve,reject)=>{
      const req = request(url,{method:init.method ?? "GET",headers:{host:url.host,...Object.fromEntries(new Headers(init.headers))},signal:init.signal ?? undefined,
        createConnection:()=>client as any},res=>{
        const headers = new Headers();for(const [k,v] of Object.entries(res.headers)) if(v!==undefined) headers.set(k,Array.isArray(v)?v.join(","):v);
        const body = [204,304].includes(res.statusCode!) ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(body,{status:res.statusCode!,headers}));
        res.once("end",()=>{client.destroy();peer.destroy();});
      });
      req.on("error",reject);
      if (init.body instanceof ReadableStream) void pipeline(Readable.fromWeb(init.body as any),req).catch(reject);
      else if (init.body) void new Response(init.body).arrayBuffer().then(b=>req.end(Buffer.from(b)),reject);
      else req.end();
    });
  };
  return {fetch:localFetch as typeof fetch, close:()=>{for(const socket of sockets) socket.destroy();}};
}
