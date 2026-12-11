import { useCallback, useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import type * as monaco from "monaco-editor";
import { Save, SaveAll, Copy, RefreshCw, Search, Replace, WrapText, X, FileCode2, CheckCircle2 } from "lucide-react";
import { api, bytes, confirmAction, errorText } from "./api";
import { tr, useLocale } from "./i18n";
import { language, useEditorTheme } from "./RemoteEditor";
import { Busy, Empty, ErrorBox, Modal, Field } from "./ui";
import type { RemoteFile } from "./types";
import { FileSyncIndicator, fileSyncState, saveFailure, verifySavedText, compareRemoteFile, type FileSync } from "./FileSyncStatus";

type Doc = {id:string;sessionId:string;hostName:string;path:string;plainText:boolean};
type Snapshot = {documents:Doc[];activeId:string|null;closeRequested:number;theme:string};
type Draft = {file:RemoteFile|null;text:string;busy:boolean;error:string;sync:FileSync};
const emptyDraft: Draft = {file:null,text:"",busy:false,error:"",sync:{}};
const dirty = (draft?:Draft) => !!draft?.file && draft.text !== draft.file.text;
const filename = (path:string) => path.split("/").pop() || path;

export default function EditorWindow() {
  useLocale();
  const theme = useEditorTheme();
  const [snapshot,setSnapshot] = useState<Snapshot>({documents:[],activeId:null,closeRequested:0,theme:"gray"});
  const [drafts,setDrafts] = useState<Record<string,Draft>>({});
  const draftsRef=useRef<Record<string,Draft>>({});
  const known=useRef(new Set<string>());
  const editors=useRef(new Map<string,monaco.editor.IStandaloneCodeEditor>());
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  const [wrap,setWrap]=useState(false);
  const [positions,setPositions]=useState<Record<string,{line:number;column:number}>>({});
  const [copy,setCopy]=useState<{id:string;path:string}|null>(null);
  const closeLock=useRef(false);
  const batchLock=useRef(false);
  const [batchSaving,setBatchSaving]=useState(false);
  const [closing,setClosing]=useState(false);
  const lastClose=useRef(0);
  const latest=useRef(snapshot);

  const update=useCallback((id:string,fn:(previous:Draft)=>Draft)=>{
    const next={...draftsRef.current,[id]:fn(draftsRef.current[id]||emptyDraft)};
    draftsRef.current=next;
    setDrafts(next);
  },[]);
  const load=useCallback(async(id:string)=>{
    if(draftsRef.current[id]?.busy) return;
    update(id,d=>({...d,busy:true,error:"",sync:{...d.sync,operation:"read",copySaved:false}}));
    try {
      const file=await api<RemoteFile>("editor_window_read",{documentId:id});
      if(known.current.has(id)) update(id,()=>({file,text:file.text,busy:false,error:"",sync:{}}));
    } catch(e) {
      if(known.current.has(id)) update(id,d=>({...d,busy:false,error:errorText(e),sync:{...d.sync,operation:undefined,failure:"read-error"}}));
    }
  },[update]);
  const accept=useCallback((next:Snapshot)=>{
    const ids=new Set(next.documents.map(doc=>doc.id));
    const previous=known.current;
    known.current=ids;
    const removed=[...previous].filter(id=>!ids.has(id));
    if(removed.length){
      const values={...draftsRef.current};
      for(const id of removed){delete values[id];editors.current.delete(id);}
      draftsRef.current=values;setDrafts(values);
      setPositions(old=>{
        const remaining={...old};
        for(const id of removed)delete remaining[id];
        return remaining;
      });
    }
    latest.current=next;
    setSnapshot(next);
    document.documentElement.dataset.theme=next.theme;
    document.title=tr("远程文本编辑器");
    for(const doc of next.documents) if(!previous.has(doc.id)) void load(doc.id);
  },[load]);
  // Serialize snapshot acceptance, including explicit selection/close refresh,
  // so an older poll cannot resurrect a document after it was closed.
  const snapshotRequest=useRef(0);
  const refresh=useCallback(async()=>{
    const serial=++snapshotRequest.current;
    const next=await api<Snapshot>("editor_window_snapshot");
    if(serial!==snapshotRequest.current)return;
    if(JSON.stringify(next)!==JSON.stringify(latest.current)) accept(next);
  },[accept]);

  async function closeDocuments(ids:string[]){
    if(!ids.length||closeLock.current) return;
    if(batchLock.current){
      setNotice(tr("文件正在处理，请完成后再关闭。"));return;
    }
    closeLock.current=true;
    setClosing(true);
    try {
      if(ids.some(id=>draftsRef.current[id]?.busy)){
        setNotice(tr("文件正在处理，请完成后再关闭。"));return;
      }
      if(ids.some(id=>dirty(draftsRef.current[id])) &&
        !(await confirmAction(tr("有未保存的文件修改，关闭将放弃这些修改。"),tr("关闭编辑器")))) return;
      // Recheck after the asynchronous confirmation: a save may have started.
      if(ids.some(id=>draftsRef.current[id]?.busy))return;
      await api("editor_window_close",{documentIds:ids});
      setCopy(current=>current&&ids.includes(current.id)?null:current);
      await refresh();
    }catch(e){setError(errorText(e));}finally{closeLock.current=false;setClosing(false);}
  }
  const closeRef=useRef(closeDocuments);closeRef.current=closeDocuments;
  useEffect(()=>{
    let disposed=false,timer:ReturnType<typeof setTimeout>;
    async function sync(){
      try {
        const serial=++snapshotRequest.current;
        const next=await api<Snapshot>("editor_window_snapshot");
        if(disposed)return;
        if(serial===snapshotRequest.current&&JSON.stringify(next)!==JSON.stringify(latest.current)) accept(next);
        if(serial===snapshotRequest.current&&next.closeRequested!==lastClose.current){
          lastClose.current=next.closeRequested;
          void closeRef.current(next.documents.map(d=>d.id));
        }
      }catch(e){if(!disposed)setError(errorText(e));}
      if(!disposed)timer=setTimeout(sync,350);
    }
    void sync();
    return()=>{disposed=true;clearTimeout(timer);};
  },[accept]);

  const active=snapshot.documents.find(d=>d.id===snapshot.activeId);
  const draft=active?drafts[active.id]:undefined;
  const anyDirty=snapshot.documents.some(doc=>dirty(drafts[doc.id]));
  const anyBusy=snapshot.documents.some(doc=>drafts[doc.id]?.busy);
  async function select(id:string){
    try{await api("editor_window_select",{documentId:id});await refresh();}catch(e){setError(errorText(e));}
  }
  async function save(id:string,fromBatch=false):Promise<boolean>{
    const value=draftsRef.current[id];
    if(closeLock.current||(!fromBatch&&batchLock.current)||!value?.file||value.busy||!dirty(value))return false;
    if(!fromBatch)setNotice("");
    update(id,d=>({...d,busy:true,error:"",sync:{...d.sync,operation:"save",failure:undefined,copySaved:false}}));
    try{
      const next=await api<RemoteFile>("editor_window_save",{documentId:id,text:value.text,expectedVersion:value.file.version});
      verifySavedText(next.text,value.text);
      update(id,d=>({...d,file:next,text:d.text===value.text?next.text:d.text,busy:false,error:"",sync:{savedAt:Date.now()}}));
      return true;
    }catch(e){
      update(id,d=>({...d,busy:false,error:errorText(e),sync:{...d.sync,operation:undefined,failure:saveFailure(e)}}));
      return false;
    }
  }
  async function saveAll(){
    if(batchLock.current||closeLock.current||latest.current.documents.some(doc=>draftsRef.current[doc.id]?.busy))return;
    const ids=latest.current.documents.filter(doc=>dirty(draftsRef.current[doc.id])).map(doc=>doc.id);
    if(!ids.length)return;
    batchLock.current=true;setBatchSaving(true);
    setNotice(tr("正在保存全部文件…"));
    let saved=0;
    try{
      for(const id of ids)if(await save(id,true))saved++;
      setNotice(tr("批量保存：成功 {0}，失败 {1}。",saved,ids.length-saved));
    }finally{batchLock.current=false;setBatchSaving(false);}
  }
  async function verifyRemote(id:string){
    const value=draftsRef.current[id];
    if(closeLock.current||batchLock.current||!known.current.has(id)||!value?.file||value.busy)return;
    const baseline=value.file;
    setNotice("");
    update(id,d=>({...d,busy:true,error:"",sync:{...d.sync,operation:"verify",failure:undefined,copySaved:false}}));
    try{
      const next=await api<RemoteFile>("editor_window_read",{documentId:id});
      if(!known.current.has(id))return;
      update(id,d=>{
        const result=compareRemoteFile(next,baseline,d.text);
        if(result==="verified")return {...d,file:next,busy:false,error:"",sync:{verifiedAt:Date.now()}};
        if(result==="dirty")return {...d,busy:false,error:"",sync:{}};
        return {...d,busy:false,error:tr("服务端文件已变化，当前内容已保留。"),sync:{failure:"conflict"}};
      });
    }catch(e){
      if(known.current.has(id))update(id,d=>({...d,busy:false,error:errorText(e),sync:{...d.sync,operation:undefined,failure:"verify-error"}}));
    }
  }
  async function reload(id:string){
    if(closeLock.current||batchLock.current||draftsRef.current[id]?.busy)return;
    if(dirty(draftsRef.current[id])&&!(await confirmAction(tr("将放弃本地修改，重新读取远程文件。"),tr("重新载入"))))return;
    if(!closeLock.current&&!batchLock.current&&known.current.has(id)){setNotice("");await load(id);}
  }
  async function saveCopy(){
    if(!copy||batchLock.current||closeLock.current)return;
    const {id,path}=copy,value=draftsRef.current[id];
    if(!value?.file||value.busy||!path.trim())return;
    setNotice("");
    update(id,d=>({...d,busy:true,error:"",sync:{...d.sync,operation:"copy",copySaved:false}}));
    try{
      const next=await api<RemoteFile>("editor_window_save_copy",{documentId:id,path:path.trim(),text:value.text});
      verifySavedText(next.text,value.text);
      setCopy(null);update(id,d=>({...d,sync:{...d.sync,copySaved:true}}));
    }catch(e){update(id,d=>({...d,error:errorText(e)}));}
    finally{update(id,d=>({...d,busy:false,sync:{...d.sync,operation:undefined}}));}
  }
  function action(command:string){
    if(active)void editors.current.get(active.id)?.getAction(command)?.run();
  }
  const keyRef=useRef<(event:KeyboardEvent)=>void>(()=>{});
  keyRef.current=event=>{
    if(copy||!(event.metaKey||event.ctrlKey))return;
    const key=event.key.toLowerCase();
    if(key==="s"){
      event.preventDefault();event.stopPropagation();
      if(batchLock.current||closeLock.current)return;
      if(event.shiftKey)void saveAll();else if(active)void save(active.id);
    }else if(key==="f"&&active){
      event.preventDefault();event.stopPropagation();action("actions.find");
    }
  };
  useEffect(()=>{
    const handler=(event:KeyboardEvent)=>keyRef.current(event);
    document.addEventListener("keydown",handler,true);
    return()=>document.removeEventListener("keydown",handler,true);
  },[]);
  const currentPos=active?positions[active.id]:undefined;
  const operationLocked=batchSaving||closing;

  return <div className="editor-window">
    <header className="editor-window-menu">
      <div className="editor-menu-group">
        <span className="editor-menu-label">{tr("文件")}</span>
        <button className="button primary small" disabled={operationLocked||!active||!dirty(draft)||!!draft?.busy} onClick={()=>active&&void save(active.id)}><Save size={14}/>{tr("保存")}</button>
        <button className="button secondary small" disabled={operationLocked||!anyDirty||anyBusy} onClick={()=>void saveAll()}><SaveAll size={14}/>{tr("保存全部")}</button>
        <button className="button secondary small" disabled={operationLocked||!active||!draft?.file||draft.busy} onClick={()=>active&&setCopy({id:active.id,path:active.path+".copy"})}><Copy size={14}/>{tr("另存副本")}</button>
        <button className="button secondary small" disabled={operationLocked||!active||!!draft?.busy} onClick={()=>active&&void reload(active.id)}><RefreshCw size={14}/>{tr("重新载入")}</button>
        <button className="button secondary small" disabled={operationLocked||!active||!draft?.file||draft.busy} title={tr("只读取服务端文件并比较内容，不上传或丢弃修改。")} onClick={()=>active&&void verifyRemote(active.id)}><CheckCircle2 size={14}/>{tr("校验服务端")}</button>
      </div>
      <span className="toolbar-separator"/>
      <div className="editor-menu-group">
        <span className="editor-menu-label">{tr("搜索")}</span>
        <button className="button secondary small" disabled={!draft?.file} onClick={()=>action("actions.find")}><Search size={14}/>{tr("查找")}</button>
        <button className="button secondary small" disabled={!draft?.file} onClick={()=>action("editor.action.startFindReplaceAction")}><Replace size={14}/>{tr("查找和替换")}</button>
        <button className={"button secondary small"+(wrap?" active":"")} aria-pressed={wrap} onClick={()=>setWrap(v=>!v)}><WrapText size={14}/>{tr("自动换行")}</button>
      </div>
      <span className="flex-spacer"/>
      <button className="button subtle small" disabled={operationLocked||!snapshot.documents.length||anyBusy} onClick={()=>void closeDocuments(snapshot.documents.map(d=>d.id))}>{tr("关闭全部")}</button>
    </header>
    <div className="editor-window-tabs" role="tablist">
      {snapshot.documents.map(doc=>{const value=drafts[doc.id]||emptyDraft;const state=fileSyncState(value.sync,dirty(value),!!value.file,value.error);return <div key={doc.id} data-document-id={doc.id} data-sync-state={state} title={doc.hostName+" · "+doc.path}
        className={"session-tab"+(active?.id===doc.id?" selected":"")} role="tab" aria-selected={active?.id===doc.id}
        tabIndex={0} onClick={()=>void select(doc.id)} onKeyDown={e=>{if(e.target===e.currentTarget&&(e.key==="Enter"||e.key===" ")){e.preventDefault();void select(doc.id);}}}>
        {dirty(value)&&<span className="editor-window-dirty" title={tr("本地修改未同步")}>●</span>}
        {value.error&&<span className="editor-window-error-marker" role="img" aria-label={tr("文件操作失败")} title={value.error}>!</span>}
        {(state==="saved"||state==="verified"||state==="saving"||state==="copying"||state==="reading"||state==="verifying"||(!value.error&&value.sync.failure))&&<FileSyncIndicator sync={value.sync} dirty={dirty(value)} loaded={!!value.file} error={value.error} compact/>}
        <span className="editor-window-tab-name">{filename(doc.path)}</span>
        <small className="editor-window-tab-host">{doc.hostName}</small>
        <button title={tr("关闭 {0}",filename(doc.path))} aria-label={tr("关闭 {0}",filename(doc.path))} disabled={operationLocked||!!drafts[doc.id]?.busy} onClick={e=>{e.stopPropagation();void closeDocuments([doc.id]);}}><X size={13}/></button>
      </div>})}
    </div>
    <div className="editor-window-path" title={active?.path}>{active?active.hostName+"  ·  "+active.path:tr("远程文本编辑器")}</div>
    {error&&<ErrorBox message={error}/>}
    <div className="editor-window-content">
      {!snapshot.documents.length&&<Empty icon={<FileCode2 size={26}/>} title={tr("请选择远程文件")} text={tr("远程文本编辑器")}/>}
      {snapshot.documents.map(doc=>{
        const value=drafts[doc.id]||emptyDraft;
        return <section key={doc.id} className="editor-window-pane" data-document-id={doc.id} style={{display:active?.id===doc.id?"flex":"none"}}>
          {value.error&&<ErrorBox message={value.error}/>}
          {value.file?<div className="editor-window-monaco">
            <Editor height="100%" path={"inmemory://shell-ex-editor/"+doc.id+"/"+encodeURIComponent(filename(doc.path))}
              language={doc.plainText?"plaintext":language(doc.path)} value={value.text} theme={theme}
              onMount={editor=>{
                editors.current.set(doc.id,editor);
                editor.onDidChangeCursorPosition(event=>setPositions(old=>({...old,[doc.id]:{line:event.position.lineNumber,column:event.position.column}})));
              }}
              onChange={text=>{if(known.current.has(doc.id)&&!batchLock.current&&!closeLock.current&&!draftsRef.current[doc.id]?.busy)update(doc.id,d=>({...d,text:text??"",sync:{...d.sync,copySaved:false}}));}}
              options={{fontSize:14,minimap:{enabled:false},padding:{top:8},lineNumbers:"on",scrollBeyondLastLine:false,automaticLayout:true,wordWrap:wrap?"on":"off",tabSize:2,readOnly:value.busy||operationLocked,renderWhitespace:"selection"}}
            />
          </div>:value.error?<Empty icon={<FileCode2 size={24}/>} title={tr("无法读取文件")} text={tr("请检查文件大小、类型和访问权限。")}/>:<div className="empty"><Busy text={tr("读取远程文件…")}/></div>}
        </section>;
      })}
    </div>
    <footer className="editor-window-status">
      <div className="editor-window-status-messages">
        {active?<FileSyncIndicator sync={draft?.sync||{}} dirty={dirty(draft)} loaded={!!draft?.file} error={draft?.error||""}/> : <span>EX Shell</span>}
        {draft?.sync.copySaved&&<span role="status">{tr("副本已保存，原编辑内容保持不变。")}</span>}
        {notice&&<span className="editor-window-batch-notice" role="status">{notice}</span>}
      </div>
      <span>{currentPos?tr("行 {0}，列 {1}",currentPos.line,currentPos.column):""}　UTF-8　{draft?.file?bytes(draft.file.size):""}</span>
    </footer>
    {copy&&<Modal title={tr("另存远程副本")} subtitle={tr("仅写入不存在的新路径，已有文件不会被覆盖。")} onClose={()=>{if(!drafts[copy.id]?.busy)setCopy(null);}}
      footer={<><button className="button secondary" onClick={()=>setCopy(null)} disabled={drafts[copy.id]?.busy}>{tr("取消")}</button><button className="button primary" disabled={!copy.path.trim()||drafts[copy.id]?.busy} onClick={()=>void saveCopy()}>{tr("保存新文件")}</button></>}>
      <Field label={tr("远程路径")}><input autoFocus value={copy.path} onChange={e=>setCopy({...copy,path:e.target.value})}/></Field>
      {drafts[copy.id]?.error&&<ErrorBox message={drafts[copy.id].error}/>}
    </Modal>}
  </div>;
}
