import {App, Editor, MarkdownView, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile} from "obsidian";
import {StateEffect,StateField} from "@codemirror/state";
import {Decoration,EditorView,WidgetType} from "@codemirror/view";
import {defaults,markdown,parseBase,safeName,upload,type Settings,type Kind,type Upload} from "./backends";
import {client} from "./transport";

type Status={id:string;pos:number;message:string;retry?:()=>void;cancel?:()=>void};
const marker=StateEffect.define<Status>();
const clear=StateEffect.define<string>();
class Progress extends WidgetType{
  constructor(readonly data:Status){super()}
  eq(other:Progress){return this.data.message===other.data.message&&this.data.id===other.data.id&&!!this.data.retry===!!other.data.retry}
  toDOM(view:EditorView){
    const wrap=view.dom.ownerDocument.createElement("span");
    wrap.className="ok-attachment-progress";wrap.setAttribute("role","status");
    wrap.append(this.data.message);
    for(const [label,cb] of [["重试",this.data.retry],["取消",this.data.cancel]] as const){
      if(!cb)continue;
      const button=wrap.ownerDocument.createElement("button");button.type="button";button.textContent=label;
      button.addEventListener("click",e=>{e.preventDefault();e.stopPropagation();cb();});wrap.append(button);
    }
    return wrap;
  }
  ignoreEvent(){return true}
}
const positions=StateField.define<Map<string,Status>>({
  create:()=>new Map(),
  update(old,tr){
    if(!tr.docChanged&&!tr.effects.length)return old;
    const next=new Map(Array.from(old,([id,x])=>[id,{...x,pos:tr.changes.mapPos(x.pos,1)}]));
    for(const e of tr.effects){
      if(e.is(marker))next.set(e.value.id,{...e.value,pos:next.get(e.value.id)?.pos??e.value.pos});
      if(e.is(clear))next.delete(e.value);
    }
    return next;
  },
  provide:f=>EditorView.decorations.from(f, v=>Decoration.set([...v.values()].map(x=>Decoration.widget({widget:new Progress(x),side:1}).range(x.pos)),true))
});
function cmOf(editor:Editor){return (editor as Editor&{cm?:EditorView}).cm}
const images=/\.(?:jpe?g|png|webp|gif|avif|bmp|svg|tiff?|heic|heif|ico)$/i;
const image=(f:File)=>f.type.startsWith("image/")||images.test(f.name);
function getFiles(d:DataTransfer|null){return d?(d.files.length?Array.from(d.files):Array.from(d.items).map(x=>x.kind==="file"?x.getAsFile():null).filter((f):f is File=>f!==null)):[]}
const uuid=()=>crypto.randomUUID().replace(/-/g,"");
export default class AttachmentPlugin extends Plugin{
  settings={...defaults};
  private active=new Set<AbortController>();
  private pending=new Map<string,()=>void>();
  async onload(){
    const raw=await this.loadData();
    this.settings={...defaults,...raw};
    this.addSettingTab(new Config(this.app,this));
    this.registerEditorExtension(positions);
    this.registerEvent(this.app.workspace.on("editor-paste",(evt,editor,info)=>{
      this.capture(evt,getFiles(evt.clipboardData),editor,info.file);
    }));
    this.registerEvent(this.app.workspace.on("editor-drop",(evt,editor,info)=>{
      const cm=cmOf(editor);
      this.capture(evt,getFiles(evt.dataTransfer),editor,info.file,cm?.posAtCoords({x:evt.clientX,y:evt.clientY})??undefined);
    }));
    this.addCommand({id:"attach-file",name:"上传文件并插入下载链接",editorCallback:(editor,view)=>{
      const input=document.createElement("input");input.type="file";input.multiple=true;
      const at=editor.posToOffset(editor.getCursor());const note=view.file;
      input.onchange=()=>{const files=Array.from(input.files??[]);if(files.length)this.start(files,editor,note,at);};input.click();
    }});
    this.addCommand({id:"retry-pending",name:"重试待上传附件",callback:()=>{
      if(!this.pending.size)new Notice("没有待重试的附件");
      for(const retry of [...this.pending.values()])retry();
    }});
  }
  onunload(){for(const c of this.active)c.abort();this.pending.clear();}
  private capture(e:ClipboardEvent|DragEvent,files:File[],editor:Editor,note:TFile|null,pos?:number){
    if(e.defaultPrevented||!this.settings.endpoint||!files.length||files.every(image))return;
    e.preventDefault();
    if(files.some(image)){new Notice("图片和其他附件请分开粘贴。图片仍由原图片插件处理。");return;}
    this.start(files,editor,note,pos);
  }
  private start(files:File[],editor:Editor,note:TFile|null,pos?:number){
    const cm=cmOf(editor);
    if(!note||!cm||!cm.state.field(positions,false)){new Notice("请先打开 Markdown 笔记再上传附件。");return;}
    try{parseBase(this.settings.endpoint);if(this.settings.downloadBase)parseBase(this.settings.downloadBase);}
    catch(e){new Notice(e instanceof Error?e.message:"检查附件后端配置。");return;}
    const d=new Date(), date=d.getFullYear()+"/"+String(d.getMonth()+1).padStart(2,"0");
    const at=Math.min(cm.state.doc.length,pos??editor.posToOffset(editor.getCursor("from")));
    for(const file of files){
      const job:Upload={id:uuid(),file,name:file.name,date};
      this.startOne(job,cm,note,at);
    }
  }
  private startOne(job:Upload,cm:EditorView,note:TFile,at:number){
    let ctrl:AbortController|undefined, canceled=false, last="";
    const s={...this.settings};
    const editorStillOpen=()=>this.app.workspace.getLeavesOfType("markdown").some(l=>l.view instanceof MarkdownView&&l.view.file===note&&cmOf(l.view.editor)===cm);
    const update=(message:string,retry?:()=>void)=>{
      if(!editorStillOpen())return;
      if(message===last&&!retry)return;last=message;
      cm.dispatch({effects:marker.of({id:job.id,pos:at,message,retry,cancel})});
    };
    const dismiss=()=>{if(editorStillOpen())cm.dispatch({effects:clear.of(job.id)});};
    const cancel=()=>{canceled=true;ctrl?.abort();this.pending.delete(job.id);dismiss();};
    const run=async()=>{
      if(ctrl||canceled)return;
      this.pending.delete(job.id);
      const ac=new AbortController();ctrl=ac;this.active.add(ac);
      update("正在上传（0%）…");
      try{
        const url=await upload(s,job,client(Platform.isDesktopApp,ac.signal),n=>{
          const pct=job.file.size?Math.floor(n/job.file.size*100):100;
          update(pct>=100?"正在校验并发布…":"正在上传（"+pct+"%）…");
        },ac.signal);
        if(canceled||ac.signal.aborted)return;
        const link=markdown(job.name||safeName(job.name),url);
        const mark=editorStillOpen()?cm.state.field(positions,false)?.get(job.id):undefined;
        if(mark){
          const ch=mark.pos;
          const peek=cm.state.sliceDoc(Math.max(0,ch-1),ch);
          cm.dispatch({changes:{from:ch,insert:(peek&&!/\s/.test(peek)?" ":"")+link+" "},effects:clear.of(job.id)});
        }else{
          if(this.app.vault.getAbstractFileByPath(note.path)!==note)throw new Error("原笔记已不存在，无法插入下载链接。");
          await this.app.vault.process(note,old=>old+(old.endsWith("\n")?"":"\n")+"\n"+link+"\n");
          new Notice("附件已上传，链接已追加到原笔记末尾。");
        }
      }catch(e){
        if(canceled||ac.signal.aborted)return;
        const message=e instanceof Error?e.message:"上传未完成";
        this.pending.set(job.id,()=>void run());
        update("上传失败："+job.name,()=>void run());
        new Notice("附件未插入："+message,8500);
      }finally{this.active.delete(ac);ctrl=undefined;}
    };
    void run();
  }
}
class Config extends PluginSettingTab{
  constructor(app:App,readonly plugin:AttachmentPlugin){super(app,plugin);}
  display(){
    const {containerEl:el}=this;el.empty();
    const s=this.plugin.settings;
    new Setting(el).setName("附件后端").addDropdown(d=>d.addOptions({tus:"tus / tusd",webdav:"WebDAV",dufs:"Dufs"}).setValue(s.kind).onChange(async v=>{s.kind=v as Kind;if(v!=="tus")s.towerLayout=false;await this.plugin.saveData(s);this.display();}));
    const field=(label:string,key:"endpoint"|"downloadBase"|"username"|"password"|"accessId"|"accessSecret",desc:string,secret=false)=>{
      new Setting(el).setName(label).setDesc(desc).addText(t=>{t.inputEl.type=secret?"password":"text";t.inputEl.autocomplete="off";t.setValue(s[key]).onChange(async v=>{s[key]=v;await this.plugin.saveData(s);});});
    };
    field("上传入口","endpoint","HTTPS；tus 请输入创建上传的 URL，例如 https://upload.example.com/files/。");
    field("下载入口","downloadBase","可设为 Cloudflare Access 浏览器登录保护的地址。链接不会携带任何鉴权信息。");
    new Setting(el).setName("后端鉴权").addDropdown(d=>d.addOptions({none:"无需额外后端鉴权",basic:"HTTP Basic",bearer:"Bearer"}).setValue(s.auth).onChange(async v=>{s.auth=v as Settings["auth"];await this.plugin.saveData(s);this.display();}));
    if(s.auth==="basic")field("用户名","username","后端账户。");
    if(s.auth!=="none")field("密码或令牌","password","仅用于发送给上传入口。",true);
    field("Cloudflare Access Client ID","accessId","可选；与 Secret 一起配置。");
    field("Cloudflare Access Client Secret","accessSecret","仅在上传请求头中发送；不要同步或提交本插件设置。",true);
    new Setting(el).setName("每片大小（MiB）").setDesc("tus 和 Dufs 用于断点续传。普通 WebDAV 单次 PUT。").addText(t=>t.setValue(String(s.chunkMiB)).onChange(async v=>{const n=Math.floor(Number(v));if(n>=1&&n<=32){s.chunkMiB=n;await this.plugin.saveData(s);}}));
    if(s.kind==="tus")new Setting(el).setName("Tower 配套配置").setDesc("只用于本仓库的部署：校验完成后才生成正式下载链接。").addToggle(t=>t.setValue(s.towerLayout).onChange(async v=>{s.towerLayout=v;await this.plugin.saveData(s);}));
  }
}
