import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";
import { Channel } from "@tauri-apps/api/core";
import { ArrowDownUp, ArrowLeftToLine, Code2, RefreshCw, Columns2, Container, Folder, Maximize2, Network, PanelBottom, PanelLeft, Plus, Rows2, X } from "lucide-react";
import { tr, useLocale } from "./i18n";
import { api, errorText } from "./api";
import { SessionTabStrip } from "./SessionTabStrip";
import { canReconnect, mergePendingTabs } from "./ConnectionViews";
import { TerminalView, receiveTerminalEvent } from "./TerminalView";
import { FilePanel } from "./FilePanel";
import { MonitorPanel } from "./MonitorPanel";
import { DockerPanel, SnippetPanel, TransferPanel, TunnelPanel } from "./OperationsPanels";
import { ResizeHandle, clampWidth } from "./ResizeHandle";
import { useNativeCursorMirror, useNativeCursorReporter } from "./nativeCursor";
import { ErrorBox, IconButton, Busy } from "./ui";
import { hasDirtyDrafts, subscribeDirtyDrafts } from "./drafts";
import { defaultWorkspace, defaultSettings, transferColumnMinimums, type AppSettings, type Workspace, type Session, type TerminalEvent, type Notify } from "./types";

export type NativeWindowSnapshot = {
  revision: number;
  sessions: Session[];
  activeId: string | null;
  windows: { id: string; title: string }[];
  totalSessions: number;
  globalHostIds?: string[];
  windowError?: string | null;
  reconnectRequests?: string[];
  split?: Workspace["split"];
};
type Context = { session: Session; active: boolean; visible: boolean; terminalOnly?: boolean;
  split?: Workspace["split"]; secondaryId?: string | null; monitorDetached?: boolean;
  windowId: string; settings: AppSettings; workspace: Workspace };
const tools = [
  { id: "files", name: "文件", icon: Folder },
  { id: "transfers", name: "传输", icon: ArrowDownUp },
  { id: "snippets", name: "快捷命令", icon: Code2 },
  { id: "tunnels", name: "隧道", icon: Network },
  { id: "docker", name: "Docker", icon: Container },
];

export function NativeShellViewport({ snapshot, windowId, onSelect, onClose, onNew, onMove, onSplit, onReconnect, notify, connecting, pendingTabs=[], pendingId, welcome, connectionPanel }: {
  snapshot: NativeWindowSnapshot; windowId: string;
  onSelect: (id: string) => void; onClose: (session: Session) => void; onNew: () => void;
  onReconnect: (id:string)=>void;
  onMove: (id: string, target: string | null, before: string | null, dropPoint?: {x:number;y:number}) => void;
  onSplit: (split: Workspace["split"]) => void;
  notify: Notify; connecting: number;
  pendingTabs?:Session[]; pendingId?:string|null; welcome?:ReactNode; connectionPanel?:ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const cursorSecondary = snapshot.split && snapshot.split !== "none"
    ? [...snapshot.sessions].reverse().find(session => session.id !== snapshot.activeId)?.id : undefined;
  useNativeCursorMirror(content, !pendingId, snapshot.activeId, cursorSecondary);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const placeholder=pendingId?connectionPanel:!snapshot.sessions.length?welcome:null;
  const [handoff,setHandoff]=useState<ReactNode>(null);
  const selection=useRef({pendingId,activeId:snapshot.activeId});
  selection.current={pendingId,activeId:snapshot.activeId};
  useLayoutEffect(()=>{
    if(placeholder)setHandoff(placeholder);
  },[placeholder]);
  // The native child occupies only this rectangle. Hide it before rendering
  // shell-owned overlays; otherwise an OS WebView would cover DOM modals.
  useLayoutEffect(() => {
    let disposed = false, scheduled = 0, busy = false;
    let last = "";
    let requested = false;
    const area = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    async function update() {
      scheduled = 0;
      if (disposed || !root.current || !content.current) return;
      if (busy) { requested = true; return; }
      const strip = root.current.querySelector(".session-tabs");
      if (!strip) return;
      const bar=area(strip.closest(".session-bar")??strip);
      const viewport=area(content.current);
      const top=Math.max(viewport.y,bar.y+bar.height);
      const layout = {
        area: {...viewport,y:top,height:Math.max(0,viewport.y+viewport.height-top)}, strip: bar,
        tabs: Array.from(strip.querySelectorAll<HTMLElement>("[data-session-tab-id]"))
          .map(el => ({id: el.dataset.sessionTabId!, area: area(el)})),
        blocked: root.current.classList.contains("pending-connection-selected") || !!document.querySelector(".modal-scrim, .session-tab-menu, .session-tab-drag-preview, .palette-overlay, .palette"),
      };
      const requestedActive=selection.current.activeId;
      // Tab selection alone is already applied by the native activate command.
      // Avoid a second set_bounds/show/hide cycle for unchanged geometry.
      const signature = JSON.stringify({layout, scale: window.devicePixelRatio});
      const finishHandoff=()=>{
        if(!layout.blocked&&layout.area.width>1&&layout.area.height>1&&requestedActive
          && !selection.current.pendingId&&selection.current.activeId===requestedActive)setHandoff(null);
      };
      if (signature === last) {finishHandoff();return;}
      busy = true;
      try {
        await api("workspace_native_layout", { layout });
        last = signature;
        finishHandoff();
      } catch (error) {
        if (!disposed) notifyRef.current(errorText(error), "error");
      } finally {
        busy = false;
        if (requested && !disposed) { requested = false; schedule(); }
      }
    }
    function schedule() {
      if (!disposed && !scheduled) scheduled = requestAnimationFrame(() => void update());
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(root.current!);
    observer.observe(content.current!);
    const strip = root.current!.querySelector(".session-tabs");
    if (strip) observer.observe(strip.closest(".session-bar")??strip);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    let density = matchMedia("(resolution: " + window.devicePixelRatio + "dppx)");
    function densityChanged() {
      density.removeEventListener("change", densityChanged);
      density = matchMedia("(resolution: " + window.devicePixelRatio + "dppx)");
      density.addEventListener("change", densityChanged);
      schedule();
    }
    density.addEventListener("change", densityChanged);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    schedule();
    return () => {
      disposed = true; cancelAnimationFrame(scheduled);
      observer.disconnect(); mutations.disconnect();
      density.removeEventListener("change", densityChanged);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, []);
  return <div ref={root} className={"native-workbench-shell"+(pendingId?" pending-connection-selected":"")}>
    <div className="session-bar">
      <SessionTabStrip sessions={mergePendingTabs(snapshot.sessions,pendingTabs)} activeId={pendingId||snapshot.activeId} pendingIds={new Set(pendingTabs.map(tab=>tab.id))}
        onSelect={onSelect} onClose={onClose} onReconnect={onReconnect} onReorder={(id,before) => onMove(id, windowId, before)}
        onDetach={(id,point) => onMove(id, null, null, point)} onMove={(id,target) => onMove(id,target,null)}
        windows={snapshot.windows.filter(w => w.id !== windowId)}/>
      {windowId !== "main" && snapshot.windows.some(w => w.id === "main") && <button
        className="button secondary small dock-main-button" data-action="dock-main" title={tr("合并当前标签到主窗口")}
        disabled={!!pendingId || !snapshot.activeId || connecting > 0}
        onClick={() => { if (snapshot.activeId) onMove(snapshot.activeId, "main", null); }}>
        <ArrowLeftToLine size={14}/>{tr("合并回主窗口")}
      </button>}
      <IconButton title={tr("新建会话")} onClick={onNew}><Plus size={16}/></IconButton>
      <span className="toolbar-separator"/>
      <IconButton title={tr("左右分屏")} active={snapshot.split==="horizontal"} disabled={!!pendingId||snapshot.sessions.length<2}
        onClick={() => onSplit(snapshot.split==="horizontal"?"none":"horizontal")}><Columns2 size={15}/></IconButton>
      <IconButton title={tr("上下分屏")} active={snapshot.split==="vertical"} disabled={!!pendingId||snapshot.sessions.length<2}
        onClick={() => onSplit(snapshot.split==="vertical"?"none":"vertical")}><Rows2 size={15}/></IconButton>
    </div>
    <div ref={content} className="native-workspace-viewport">
      {placeholder || (handoff && <div className="native-workbench-handoff" aria-hidden="true">{handoff}</div>)}
    </div>
  </div>;
}

export function NativeSessionWorkspace() {
  const locale = useLocale();
  const [context, setContext] = useState<Context | null>(null);
  const [terminalReady,setTerminalReady] = useState(false);
  const [subscriptionReady,setSubscriptionReady] = useState(false);
  const readyReported=useRef(false);
  const terminalMounted=useCallback(()=>setTerminalReady(true),[]);
  const [layout, setLayout] = useState<Workspace>(defaultWorkspace);
  const initialized = useRef(false);
  const [panel, setPanel] = useState("files");
  const [error, setError] = useState("");
  const [toast, setToast] = useState<{ message: string; kind: string } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const notify: Notify = useCallback((message, kind = "info") => {
    setToast({message,kind});
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), kind === "error" ? 10000 : 4000);
  }, []);
  const root = useRef<HTMLDivElement>(null);
  const splitGap = useRef<HTMLDivElement>(null);
  useNativeCursorReporter(!!context?.visible, context?.windowId,
    context ? JSON.stringify([context.session.id, context.active, context.terminalOnly, context.secondaryId, context.split]) : undefined);
  useNativeCursorMirror(splitGap, !!context?.active && !!context.visible && context.split !== "none", context?.secondaryId);
  const [width, setWidth] = useState(()=>Math.max(1,window.innerWidth));
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const measure=()=>{const measured=node.clientWidth;if(measured>1)setWidth(measured);};
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [!!context]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = receiveTerminalEvent;
    let subscribed = false;
    let signature = "";
    async function sync() {
      try {
        const next = await api<Context>("workspace_native_context");
        if (disposed) return;
        if (!initialized.current) {
          initialized.current = true;
          const w = next.workspace;
          setLayout({
            ...defaultWorkspace, ...w, split: "none",
            monitorWidth: clampWidth(w.monitorWidth, defaultWorkspace.monitorWidth, 240, 1000),
            fileTreeWidth: clampWidth(w.fileTreeWidth, defaultWorkspace.fileTreeWidth, 120, 700),
            fileColumnWidths: defaultWorkspace.fileColumnWidths.map((fallback,i) =>
              clampWidth(w.fileColumnWidths?.[i], fallback, [120,64,64,112,90,78][i], 1400)),
            transferColumnWidths: defaultWorkspace.transferColumnWidths.map((fallback,i) =>
              clampWidth(w.transferColumnWidths?.[i], fallback, transferColumnMinimums[i], 1400)),
          });
        }
        const current = JSON.stringify(next);
        if (signature !== current) {
          signature = current;
          setContext(next);
          document.documentElement.dataset.theme = next.settings.theme;
        }
        if (!subscribed) {
          await api("workspace_native_subscribe", { onEvent: channel });
          subscribed = true;
          if(!disposed)setSubscriptionReady(true);
        }
        if (!disposed) setError("");
      } catch (e) {
        if (!disposed) setError(errorText(e));
      }
      if (!disposed) timer = setTimeout(sync, 250);
    }
    void sync();
    const reportDirty = () => void api("workspace_native_dirty", { dirty: hasDirtyDrafts() }).catch(() => {});
    const unsubscribe = subscribeDirtyDrafts(reportDirty);
    reportDirty();
    return () => {
      disposed = true; clearTimeout(timer); clearTimeout(toastTimer.current); unsubscribe();
    };
  }, []);
  // The native coordinator keeps the new renderer hidden until its terminal
  // and event subscription are ready. This acknowledgement must also work in
  // a hidden WebView, where requestAnimationFrame can be suspended.
  useEffect(()=>{
    if(!terminalReady||!subscriptionReady||readyReported.current)return;
    readyReported.current=true;
    void api("workspace_native_ready").catch(e=>{readyReported.current=false;notify(errorText(e),"error");});
  },[terminalReady,subscriptionReady,notify]);
  // A child WebView is not part of its sibling's DOM. Report the reserved
  // terminal rectangle to native code, hiding the sibling under any modal.
  // Keep the existing TerminalView mounted even when this view is secondary.
  useLayoutEffect(() => {
    if (!context?.active || !context.secondaryId || !splitGap.current) return;
    const secondaryId = context.secondaryId;
    const gap = splitGap.current;
    let disposed = false, frame = 0, busy = false, queued = false, last = "";
    const publish = async () => {
      frame = 0;
      if (disposed) return;
      if (busy) { queued = true; return; }
      const bounds = gap.getBoundingClientRect();
      const blocked = !!document.querySelector(".modal-scrim, .file-context-menu, .terminal-context-menu");
      const area = blocked ? null : {x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height};
      const signature = JSON.stringify(area);
      if (signature === last) return;
      busy = true;
      try {
        await api("workspace_native_split_geometry",{secondaryId,area});
        last = signature;
      } catch (e) { if (!disposed) notify(errorText(e),"error"); }
      finally {
        busy = false;
        if (queued && !disposed) { queued = false; schedule(); }
      }
    };
    function schedule() {
      if (!disposed && !frame) frame = requestAnimationFrame(() => void publish());
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(gap);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["class","style"]});
    window.addEventListener("resize",schedule);
    schedule();
    return () => {
      disposed = true; cancelAnimationFrame(frame); observer.disconnect(); mutations.disconnect();
      window.removeEventListener("resize",schedule);
    };
  }, [context?.active,context?.secondaryId,context?.split,context?.windowId,context?.visible,notify]);
  async function toggleMonitor() {
    try {
      if (context?.monitorDetached) await api("workspace_native_monitor_dock");
      else await api("workspace_native_monitor_open",{language:locale});
    } catch (e) { notify(errorText(e),"error"); }
  }
  function resizeTools(e: ReactPointerEvent) {
    e.preventDefault();
    const start = e.clientY, initial = layout.filesHeight;
    const move = (event: PointerEvent) => setLayout(w => ({
      ...w, filesHeight: Math.max(180, Math.min(window.innerHeight - 170, initial + start - event.clientY)),
    }));
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "row-resize";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
  }
  if (!context) return <div className="native-view-loading">{error ? <ErrorBox message={error}/> : <Busy/>}</div>;
  const {session, active, visible, terminalOnly, monitorDetached} = context;
  const showMonitor = layout.monitorVisible && !monitorDetached && !terminalOnly;
  const showSplit = active && context.secondaryId && context.split !== "none";
  const settings = {...defaultSettings, ...context.settings};
  const monitorWidth = Math.min(layout.monitorWidth, Math.max(240, width - 240));
  return <div className={"native-session-view"+(terminalOnly?" terminal-only":"")} data-session-id={session.id} data-window-id={context.windowId} data-session-active={active} data-session-visible={visible}>
    <div ref={root} className="workspace-shell">
      <MonitorPanel session={session} width={monitorWidth} settings={settings} visible={showMonitor} sampling={active && visible && showMonitor}
        notify={notify} onDetach={() => void toggleMonitor()} onClose={() => setLayout(w => ({...w, monitorVisible:false}))}/>
      {showMonitor && <ResizeHandle label={tr("调整监控面板宽度")} value={monitorWidth} min={240}
        max={Math.max(240, Math.min(1000,width-240))}
        onChange={value => setLayout(w => ({...w, monitorWidth:value}))}
        onReset={() => setLayout(w => ({...w, monitorWidth:defaultWorkspace.monitorWidth}))}/>}
      <main className="workbench">
        <div className="workspace-main"><section className="terminal-column">
          {error && <ErrorBox message={error}/>}
          <div className={"terminal-area"+(showSplit?" split-"+context.split:"")}><div className="terminal-slot primary">
            <TerminalView session={session} settings={settings} visible={visible && (active || !!terminalOnly)} notify={notify} onReady={terminalMounted}
              onTransportFailure={(_id,message) => void api("workspace_native_failure",{message}).catch(e => notify(errorText(e),"error"))}/>
            {session.status !== "connected" && <div className="disconnected-banner">
              <span>{session.error?tr(session.error):tr("连接中断")}</span>
              {canReconnect(session)&&<button className="button secondary small native-reconnect-button" data-action="reconnect-session"
                onClick={()=>void api("workspace_native_request_reconnect").catch(error=>notify(errorText(error),"error"))}>
                <RefreshCw size={14}/>{tr("重新连接")}
              </button>}
            </div>}
          </div>{showSplit && <div ref={splitGap} className="terminal-slot secondary native-split-gap" aria-hidden="true"/>}</div>
        </section></div>
        {layout.filesVisible && !terminalOnly && <div className="resize-handle horizontal" role="separator" aria-label={tr("调整文件面板高度")} onPointerDown={resizeTools}/>}
        <section className="bottom-panel" style={{height:layout.filesHeight, display:layout.filesVisible&&!terminalOnly?"flex":"none"}}>
          <header className="panel-tabs">
            {tools.map(item => <button key={item.id} className={panel===item.id?"active":""} onClick={() => setPanel(item.id)}>
              <item.icon size={14}/>{tr(item.name)}</button>)}
            <span className="flex-spacer"/><IconButton title={tr("隐藏工具面板")} onClick={() => setLayout(w => ({...w, filesVisible:false}))}><X size={14}/></IconButton>
          </header>
          <div className="bottom-panel-content">
            <div className="persistent-file-panel" style={{display:panel==="files"?"flex":"none"}}>
              <FilePanel session={session} active={active} visible={active && visible && layout.filesVisible && panel==="files"}
                retainInactiveEditor notify={notify} onTransfer={() => setPanel("transfers")}
                treeWidth={layout.fileTreeWidth} columnWidths={layout.fileColumnWidths}
                onTreeWidth={value => setLayout(w => ({...w, fileTreeWidth:value}))}
                onColumnWidths={widths => setLayout(w => ({...w,fileColumnWidths:widths}))}/>
            </div>
            {panel==="transfers" && <TransferPanel notify={notify} columnWidths={layout.transferColumnWidths}
              onColumnWidth={(index,value) => setLayout(w => ({...w,transferColumnWidths:w.transferColumnWidths.map((v,i)=>i===index?value:v)}))}/>}
            {panel==="snippets" && <SnippetPanel session={session} notify={notify}/>}
            {panel==="tunnels" && <TunnelPanel session={session} notify={notify}/>}
            <div className="persistent-docker-panel" style={{display:panel==="docker"?"flex":"none"}}>
              <DockerPanel session={session} notify={notify} visible={active && visible && layout.filesVisible && panel==="docker"}/>
            </div>
          </div>
        </section>
      </main>
    </div>
    <footer className="statusbar" style={{display:terminalOnly?"none":undefined}}><div><span className={"status-dot "+session.status}/><span>{session.name}</span></div>
      <div><span>UTF-8</span><IconButton title={tr("显示工具面板")} active={layout.filesVisible}
        onClick={() => setLayout(w => ({...w,filesVisible:!w.filesVisible}))}><PanelBottom size={13}/></IconButton>
        <IconButton title={tr(monitorDetached?"停靠监控面板":"显示监控面板")} active={layout.monitorVisible||monitorDetached}
          onClick={() => monitorDetached ? void toggleMonitor() : setLayout(w => ({...w,monitorVisible:!w.monitorVisible}))}><PanelLeft size={13}/></IconButton>
        <IconButton title={tr("专注模式")} onClick={() => {
          setLayout(w => ({...w,filesVisible:false,monitorVisible:false}));
        }}><Maximize2 size={13}/></IconButton></div>
    </footer>
    {toast && <div className="native-workspace-toast" role="status"><ErrorBox message={toast.message}/><button onClick={() => setToast(null)}>{tr("关闭")}</button></div>}
  </div>;
}
