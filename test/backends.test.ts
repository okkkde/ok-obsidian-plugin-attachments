import test from "node:test";
import assert from "node:assert/strict";
import {requestHeaders,defaults,upload,markdown,confined,parseBase,safeName,type Upload,type Request} from "../src/backends";
const res=(status:number,h:Record<string,string>={})=>({status,get:(n:string)=>h[n]??null});
const job=(n=10)=>({id:"8".repeat(32),name:"合同 (1).pdf",date:"2026/12",file:new Blob([new Uint8Array(n)])} satisfies Upload);
test("credentials stay in headers and incomplete pair fails",()=>{
  assert.throws(()=>requestHeaders({...defaults,accessId:"test"}));
  const h=requestHeaders({...defaults,accessId:"id",accessSecret:"sec",auth:"bearer",password:"backend"});
  assert.deepEqual(h,{"CF-Access-Client-Id":"id","CF-Access-Client-Secret":"sec",Authorization:"Bearer backend"});
  assert.throws(()=>parseBase("https://user:secret@upload.example/x"));
  assert.equal(confined(new URL("https://up.example/files/"),new URL("https://other.example/files/id")),false);
  assert.equal(confined(new URL("https://up.example/files/"),new URL("https://up.example/files2/id")),false);
});
test("tus resumes by offset and constructs credential-free download link",async()=>{
  const s={...defaults,endpoint:"https://up.example/files/",downloadBase:"https://d.example/d/",accessId:"id",accessSecret:"sec"};
  let count=0;
  const j:Upload=job();j.tusUrl="https://up.example/files/abc";
  const url=await upload(s,j,async(method,_u,h,body)=>{
    assert.equal(h["CF-Access-Client-Secret"],"sec");count++;
    if(method==="HEAD")return res(204,{"Upload-Offset":"4"});
    assert.equal(method,"PATCH");assert.equal(h["Upload-Offset"],"4");assert.equal(body?.size,6);
    return res(204,{"Upload-Offset":"10"});
  },()=>{});
  assert.equal(count,2);assert.equal(url,"https://d.example/d/abc");
});
test("tus will not follow a foreign Location",async()=>{
  let n=0;await assert.rejects(upload({...defaults,endpoint:"https://up.example/files/"},job(),async()=>{n++;return res(201,{Location:"https://evil.example/collect"});},()=>{}),/outside/);
  assert.equal(n,1);
});
test("Tower waits for verified publication",async()=>{
  const j:Upload=job();
  const s={...defaults,endpoint:"https://up.example/files/",downloadBase:"https://d.example/d/",towerLayout:true};
  const req:Request=async(m,u)=>u.pathname.includes("/ready/")?res(404):m==="POST"?res(201,{Location:"/files/abcd"}):m==="HEAD"?res(204,{"Upload-Offset":"0"}):res(204,{"Upload-Offset":"10"});
  await assert.rejects(upload(s,j,req,()=>{}),/hasn’t published/);
  assert.equal(await upload(s,j,async()=>res(200,{"Content-Length":"10","X-Attachment-Sha256":j.sha!}),()=>{}).then(x=>new URL(x).host),"d.example");
});
for(const kind of ["webdav","dufs"] as const)test(kind+" stages, checks and moves with overwrite disabled",async()=>{
  const trace:string[]=[];
  const url=await upload({...defaults,kind,endpoint:"https://up.example/dav/",downloadBase:"https://get.example/d/"},job(),async(m,u,h)=>{
    trace.push(m);
    if(m==="MKCOL"||m==="PUT")return res(201);
    if(m==="HEAD")return kind==="dufs"&&!trace.includes("PUT")?res(404):res(200,{"Content-Length":"10"});
    assert.equal(m,"MOVE");assert.equal(h.Overwrite,"F");assert.match(u.pathname,/upload.part$/);return res(204);
  },()=>{});
  assert.equal(new URL(url).host,"get.example");
  assert.match(url,/%E5%90%88%E5%90%8C%20%281%29.pdf$/);
  assert.equal(trace.at(-1),"HEAD");
});
test("markup and unsafe filenames",()=>{
  assert.equal(safeName("../file:a.pdf"),"_file_a.pdf");
  assert.equal(markdown("a [b]", "https://a.example/b"),"[a \\[b\\]](https://a.example/b)");
});

test("attachment at start of a heading preserves heading syntax", async()=>{
  const {linkAtCursor}=await import("../src/backends");
  assert.equal(linkAtCursor("# Heading",0,"[a](https://host/a)"),"[a](https://host/a)\n\n");
  assert.equal(linkAtCursor("",0,"link"),"link");
  assert.equal(linkAtCursor("prefixsuffix",6,"link")," link ");
});

test("keeps ordinary long names and preserves the extension of overlong Unicode names",()=>{
  const firmware="a".repeat(94)+".img.gz";
  assert.equal(safeName(firmware),firmware);
  const oversized=safeName("测".repeat(240)+".img.gz");
  assert.ok(new TextEncoder().encode(oversized).length<=220);
  assert.ok(oversized.endsWith(".img.gz"));
});
