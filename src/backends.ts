export type Kind = "tus" | "webdav" | "dufs";
export interface Settings {
  kind: Kind; endpoint: string; downloadBase: string; auth: "none" | "basic" | "bearer";
  username: string; password: string; accessId: string; accessSecret: string;
  chunkMiB: number; towerLayout: boolean;
}
export const defaults: Settings = {kind:"tus",endpoint:"",downloadBase:"",auth:"none",username:"",password:"",accessId:"",accessSecret:"",chunkMiB:8,towerLayout:false};
export interface Result {status:number; get(name:string):string|null}
export type Request = (method:string,url:URL,headers:Record<string,string>,body?:Blob,uploaded?:(n:number)=>void)=>Promise<Result>;
export interface Upload {id:string; name:string; date:string; file:Blob; tusUrl?:string; finalizing?:boolean; published?:boolean; sha?:string}
const mb=1024*1024;
const encode=(value:string)=>encodeURIComponent(value).replace(/[!'()*]/g,c=>"%"+c.charCodeAt(0).toString(16).toUpperCase());
const base64=(s:string)=>btoa(Array.from(new TextEncoder().encode(s), x=>String.fromCharCode(x)).join(""));
export function safeName(s:string) {
  const cleaned=s.normalize("NFC").replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g,"_").trim().replace(/^\.+|\.+$/g,"")||"attachment";
  const size=(t:string)=>new TextEncoder().encode(t).length;
  if(size(cleaned)<=220)return cleaned;
  const suffix=cleaned.match(/(?:\.[A-Za-z0-9]{1,12}){1,2}$/)?.[0]??"";
  let result="";
  for(const c of cleaned.slice(0,cleaned.length-suffix.length)){
    if(size(result+c+suffix)>220)break;
    result+=c;
  }
  return result+suffix;
}
export function route(job:Upload) {return job.date+"/"+job.id+"/"+encode(safeName(job.name))}
export function parseBase(value:string):URL {
  const u = new URL(value.trim());
  if((u.protocol!=="https:" && !(u.protocol==="http:"&&["127.0.0.1","[::1]","localhost"].includes(u.hostname)))||u.username||u.password||u.search||u.hash) throw new Error("Use an HTTPS URL without credentials, query or fragment (HTTP is local-test only).");
  return u;
}
function sub(base:URL,p:string) {const u=new URL(base.href); u.pathname=u.pathname.replace(/\/+$/,"")+"/"+p;return u}
export function confined(endpoint:URL, next:URL) {
  return endpoint.origin===next.origin && !next.username&&!next.password&&!next.search&&!next.hash
    && !/%(?:2f|5c|2e)/i.test(next.pathname) && next.pathname.startsWith(endpoint.pathname.replace(/\/+$/,"")+"/");
}
export function requestHeaders(s:Settings):Record<string,string>{
  const h:Record<string,string> = {};
  if(!!s.accessId!==!!s.accessSecret) throw new Error("Set both Cloudflare Access service-token fields.");
  if(s.accessId){h["CF-Access-Client-Id"]=s.accessId.trim();h["CF-Access-Client-Secret"]=s.accessSecret.trim();}
  if(s.auth==="basic") h.Authorization="Basic "+base64(s.username+":"+s.password);
  if(s.auth==="bearer") h.Authorization="Bearer "+s.password.trim();
  return h;
}
function expect(res:Result, ok:number[], label:string){if(!ok.includes(res.status))throw new Error(label+" failed (HTTP "+res.status+").");}
const getChunk=(s:Settings)=>Math.min(32,Math.max(1,Number(s.chunkMiB)||8))*mb|0;
function offset(res:Result,name:string,max:number){
  const v=res.get(name);if(!v||!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v))||Number(v)>max)throw new Error("Invalid upload offset.");return Number(v);
}
export async function upload(s:Settings, job:Upload, req:Request, progress:(n:number)=>void, signal?:AbortSignal):Promise<string>{
  const endpoint=parseBase(s.endpoint);
  const read=s.downloadBase.trim()?parseBase(s.downloadBase):undefined;
  if(s.towerLayout&&(s.kind!=="tus"||!read)) throw new Error("Tower profile requires tus and a separate download URL.");
  const h=requestHeaders(s);
  const call:Request=(method,url,extra,body,p)=>{signal?.throwIfAborted(); if(url.origin!==endpoint.origin) throw new Error("Unexpected upload origin.");return req(method,url,{...h,...extra},body,p);};
  const st=job.file.size;
  const relative=route(job);
  const finish=()=>{progress(st);return sub(read??endpoint,relative).href};
  if(s.kind==="tus"){
    const protocol={"Tus-Resumable":"1.0.0"};
    const ready = async()=>{
      const r=await call("HEAD",sub(endpoint,"ready/"+job.sha+"/"+relative),{});
      if(r.status===404)return false;
      expect(r,[200],"Published file check");
      if(!job.sha || r.get("X-Attachment-Sha256")!==job.sha || offset(r,"Content-Length",st)!==st)throw new Error("Published file failed checksum or size verification.");
      return true;
    };
    if(s.towerLayout){
      if(st===0)throw new Error("Tower does not accept empty attachments.");
      job.sha ??= Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await job.file.arrayBuffer())),x=>x.toString(16).padStart(2,"0")).join("");
      if(job.finalizing&&await ready())return finish();
    }
    if(!job.tusUrl){
      const hints={filename:safeName(job.name),filetype:job.file.type||"application/octet-stream",attachmentid:job.id,ym:job.date,sha256:job.sha||""};
      const r=await call("POST",endpoint,{...protocol,"Upload-Length":String(st),"Upload-Metadata":Object.entries(hints).filter(([,v])=>v).map(([k,v])=>k+" "+base64(v)).join(",")},new Blob());
      expect(r,[201],"tus creation");
      const loc=r.get("Location"); if(!loc)throw new Error("tus endpoint did not return a Location.");
      const u=new URL(loc,endpoint); if(!confined(endpoint,u))throw new Error("Refusing a tus Location outside the configured endpoint.");
      job.tusUrl=u.href;
    }
    const current=new URL(job.tusUrl);
    if(!confined(endpoint,current))throw new Error("Invalid resumable upload URL.");
    const stat=await call("HEAD",current,protocol); if(stat.status===404||stat.status===410){job.tusUrl=undefined;throw new Error("Upload expired or server restarted. Retry to start a new transfer.");}
    expect(stat,[200,204],"tus offset lookup");
    let pos=offset(stat,"Upload-Offset",st);
    progress(pos);
    while(pos<st){
      const end=Math.min(st,pos+getChunk(s)); const from=pos;
      if(end===st)job.finalizing=true;
      const r=await call("PATCH",current,{...protocol,"Upload-Offset":String(pos),"Content-Type":"application/offset+octet-stream"},job.file.slice(pos,end),n=>progress(Math.min(end,from+n)));
      expect(r,[204],"tus upload");
      pos=offset(r,"Upload-Offset",st); if(pos!==end)throw new Error("Unexpected tus acknowledgement.");
      progress(pos);
    }
    if(s.towerLayout){if(!await ready()) throw new Error("Bytes received but the server hasn’t published the file. Retry to check it.");return finish();}
    const id=current.pathname.slice(endpoint.pathname.replace(/\/+$/,"").length+1);
    return (read?sub(read,id):current).href;
  }
  const stage=sub(endpoint,job.date+"/"+job.id+"/upload.part");
  const target=sub(endpoint,relative);
  if(safeName(job.name)==="upload.part")stage.pathname=stage.pathname.replace(/upload\.part$/,"staging.part");
  if(s.kind==="webdav"){
    let p=endpoint;
    for(const seg of [...job.date.split("/"),job.id]){
      p=sub(p,seg);
      const r=await call("MKCOL",p,{});
      if(r.status===405)expect(await call("PROPFIND",p,{Depth:"0"}),[207],"WebDAV existing directory check");
      else expect(r,[201],"WebDAV directory creation");
    }
  }
  if(job.finalizing){
    const r=await call("HEAD",target,{});
    if(r.status===200 && offset(r,"Content-Length",st)===st)return finish();
    expect(r,[404],"Final-path check");
  }
  if(s.kind==="webdav"){
    expect(await call("PUT",stage,{"Content-Type":"application/octet-stream"},job.file,progress),[200,201,204],"WebDAV upload");
  }else{
    let r=await call("HEAD",stage,{});
    let pos=0;
    if(r.status===404){
      const end=Math.min(st,getChunk(s));
      expect(await call("PUT",stage,{"Content-Type":"application/octet-stream"},job.file.slice(0,end),progress),[200,201,204],"Dufs upload");
      pos=end;
    }else{
      expect(r,[200],"Dufs offset lookup");pos=offset(r,"Content-Length",st);
    }
    progress(pos);
    while(pos<st){
      const end=Math.min(st,pos+getChunk(s)),from=pos;
      expect(await call("PATCH",stage,{"X-Update-Range":"append","Content-Type":"application/octet-stream"},job.file.slice(pos,end), n=>progress(Math.min(end,from+n))),[200,204],"Dufs append");
      r=await call("HEAD",stage,{});expect(r,[200],"Dufs offset confirmation");
      pos=offset(r,"Content-Length",st);if(pos!==end)throw new Error("Unexpected Dufs file length.");
      progress(pos);
    }
  }
  const r=await call("HEAD",stage,{});expect(r,[200],"Staged attachment check");
  if(offset(r,"Content-Length",st)!==st)throw new Error("Staged attachment size does not match.");
  job.finalizing=true;
  expect(await call("MOVE",stage,{Destination:target.href,Overwrite:"F"}),[200,201,204],"Publish attachment");
  const final=await call("HEAD",target,{}); expect(final,[200],"Published attachment check");
  if(offset(final,"Content-Length",st)!==st)throw new Error("Published attachment size does not match.");
  return finish();
}
export function markdown(name:string,url:string){
  return "["+name.replace(/[\r\n]/g," ").replace(/[\\\[\]]/g,"\\$&")+"]("+url+")";
}

/** Preserve existing block tokens at line start and avoid unnecessary trailing spaces. */
export function linkAtCursor(line:string,column:number,link:string) {
  const prev=line[column-1], next=line[column];
  if(column===0&&/^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|`{3,}|~{3,}|---\s*$)/.test(line)) return link+"\n\n";
  return (prev&&!/\s/.test(prev)?" ":"")+link+(next&&!/\s/.test(next)?" ":"");
}
