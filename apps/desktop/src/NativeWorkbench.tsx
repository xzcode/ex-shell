import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Channel } from "@tauri-apps/api/core";
import { ArrowDownUp, Code2, Container, Folder, Network, PanelBottom, PanelLeft, Plus, X } from "lucide-react";
import { tr, useLocale } from "./i18n";
import { api, errorText } from "./api";
import { SessionTabStrip } from "./SessionTabStrip";
import { TerminalView, receiveTerminalEvent } from "./TerminalView";
import { FilePanel } from "./FilePanel";
import { MonitorPanel } from "./MonitorPanel";
import { DockerPanel, SnippetPanel, TransferPanel, TunnelPanel } from "./OperationsPanels";
import { ResizeHandle, clampWidth } from "./ResizeHandle";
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
};
type Context = { session: Session; active: boolean; visible: boolean; windowId: string; settings: AppSettings; workspace: Workspace };
const tools = [
  { id: "files", name: "文件", icon: Folder },
  { id: "transfers", name: "传输", icon: ArrowDownUp },
  { id: "snippets", name: "快捷命令", icon: Code2 },
  { id: "tunnels", name: "隧道", icon: Network },
  { id: "docker", name: "Docker", icon: Container },
];

export function NativeShellViewport({ snapshot, windowId, onSelect, onClose, onNew, onMove, notify, connecting }: {
  snapshot: NativeWindowSnapshot; windowId: string;
  onSelect: (id: string) => void; onClose: (session: Session) => void; onNew: () => void;
  onMove: (id: string, target: string | null, before: string | null) => void;
  notify: Notify; connecting: number;
}) {
  const root = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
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
      const layout = {
        area: area(content.current), strip: area(strip),
        tabs: Array.from(strip.querySelectorAll<HTMLElement>("[data-session-tab-id]"))
          .map(el => ({id: el.dataset.sessionTabId!, area: area(el)})),
        blocked: !!document.querySelector(".modal-scrim, .session-tab-menu, .session-tab-drag-preview, .palette-overlay, .palette"),
      };
      const signature = JSON.stringify(layout);
      if (signature === last) return;
      busy = true;
      try {
        await api("workspace_native_layout", { layout });
        last = signature;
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
    if (strip) observer.observe(strip);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    schedule();
    return () => {
      disposed = true; cancelAnimationFrame(scheduled);
      observer.disconnect(); mutations.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, []);
  return <div ref={root} className="native-workbench-shell">
    <div className="session-bar">
      <SessionTabStrip sessions={snapshot.sessions} activeId={snapshot.activeId}
        onSelect={onSelect} onClose={onClose} onReorder={(id,before) => onMove(id, windowId, before)}
        onDetach={id => onMove(id, null, null)} onMove={(id,target) => onMove(id,target,null)}
        windows={snapshot.windows.filter(w => w.id !== windowId)}/>
      <IconButton title={tr("新建会话")} onClick={onNew}><Plus size={16}/></IconButton>
    </div>
    <div ref={content} className="native-workspace-viewport">
      {!snapshot.sessions.length && <div className="workspace-idle"><span>Shell EX</span></div>}
      {connecting > 0 && <div className="connecting-overlay"><Busy/></div>}
    </div>
  </div>;
}

export function NativeSessionWorkspace() {
  useLocale();
  const [context, setContext] = useState<Context | null>(null);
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
  const [width, setWidth] = useState(1000);
  useEffect(() => {
    const node = root.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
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
  const {session, active, visible} = context;
  const settings = {...defaultSettings, ...context.settings};
  const monitorWidth = Math.min(layout.monitorWidth, Math.max(240, width - 240));
  return <div className="native-session-view" data-session-id={session.id} data-window-id={context.windowId} data-session-active={active}>
    <div ref={root} className="workspace-shell">
      <MonitorPanel session={session} width={monitorWidth} settings={settings} visible={active && visible && layout.monitorVisible}
        notify={notify} onClose={() => setLayout(w => ({...w, monitorVisible:false}))}/>
      {layout.monitorVisible && <ResizeHandle label={tr("调整监控面板宽度")} value={monitorWidth} min={240}
        max={Math.max(240, Math.min(1000,width-240))}
        onChange={value => setLayout(w => ({...w, monitorWidth:value}))}
        onReset={() => setLayout(w => ({...w, monitorWidth:defaultWorkspace.monitorWidth}))}/>}
      <main className="workbench">
        <div className="workspace-main"><section className="terminal-column">
          {error && <ErrorBox message={error}/>}
          <div className="terminal-area"><div className="terminal-slot primary">
            <TerminalView session={session} settings={settings} visible={active && visible} notify={notify}
              onTransportFailure={(_id,message) => void api("workspace_native_failure",{message}).catch(e => notify(errorText(e),"error"))}/>
            {session.status !== "connected" && <div className="disconnected-banner">{session.error || tr("连接中断")}</div>}
          </div></div>
        </section></div>
        {layout.filesVisible && <div className="resize-handle horizontal" role="separator" aria-label={tr("调整文件面板高度")} onPointerDown={resizeTools}/>}
        <section className="bottom-panel" style={{height:layout.filesHeight, display:layout.filesVisible?"flex":"none"}}>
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
    <footer className="statusbar"><div><span className={"status-dot "+session.status}/><span>{session.name}</span></div>
      <div><span>UTF-8</span><IconButton title={tr("显示工具面板")} active={layout.filesVisible}
        onClick={() => setLayout(w => ({...w,filesVisible:!w.filesVisible}))}><PanelBottom size={13}/></IconButton>
        <IconButton title={tr("显示监控面板")} active={layout.monitorVisible}
          onClick={() => setLayout(w => ({...w,monitorVisible:!w.monitorVisible}))}><PanelLeft size={13}/></IconButton></div>
    </footer>
    {toast && <div className="native-workspace-toast" role="status"><ErrorBox message={toast.message}/><button onClick={() => setToast(null)}>{tr("关闭")}</button></div>}
  </div>;
}
