import type { Request, Result } from "./backends";
export function client(desktop:boolean, signal:AbortSignal):Request {
  return async (method,url,headers,body,onProgress)=>{
    signal.throwIfAborted();
    if(!desktop){
      const r=await fetch(url.href,{method,headers,body,signal,redirect:"error",credentials:"omit",cache:"no-store"});
      void r.body?.cancel().catch(()=>{});
      return {status:r.status,get:key=>r.headers.get(key)};
    }
    const protocol:typeof import("node:https") = url.protocol==="https:"?require("node:https"):require("node:http");
    return new Promise<Result>((resolve,reject)=>{
      const h={...headers,...(body?{"Content-Length":String(body.size)}:{})};
      const request=protocol.request(url,{method,headers:h,signal},res=>{
        res.resume();
        if(res.statusCode && [301,302,303,307,308].includes(res.statusCode)){
          reject(new Error("Upload redirects are blocked; use the final service URL and check its authentication."));return;
        }
        resolve({status:res.statusCode??0,get(key){const v=res.headers[key.toLowerCase()];return Array.isArray(v)?v[0]:v??null}});
      });
      request.setTimeout(60_000,()=>request.destroy(new Error("Upload connection timed out.")));
      request.on("error",reject);
      if(!body){request.end();return;}
      void (async()=>{
        const stream=body.stream().getReader();let bytes=0;
        try{
          for(;;){
            const x=await stream.read();if(x.done)break;
            if(request.destroyed)throw new Error("Connection closed while sending attachment.");
            await new Promise<void>((ok,fail)=>request.write(x.value,err=>err?fail(err):ok()));
            bytes+=x.value.byteLength;onProgress?.(bytes);
          }
          request.end();
        }catch(err){request.destroy(err instanceof Error?err:new Error("Upload interrupted."));reject(err);}
        finally{await stream.cancel().catch(()=>{});}
      })();
    });
  };
}
