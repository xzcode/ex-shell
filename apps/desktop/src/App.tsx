import { tr, useLocale } from "./i18n";
import type { MonitorWindowContext } from "./DetachedMonitor";
import { useCallback, useEffect, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  Server,
  TerminalSquare,
  Search,
  Plus,
  Settings,
  PanelBottom,
  PanelLeft,
  Columns2,
  Rows2,
  Maximize2,
  X,
  Folder,
  ArrowDownUp,
  Code2,
  Network,
  Container,
  ShieldCheck,
  ArrowUpRight,
  CircleHelp,
  Command,
  Check,
  AlertCircle,
  Monitor,
  LockKeyhole,
  RefreshCw,
} from "lucide-react";
import type {
  AppSettings,
  AuthRequest,
  Host,
  HostKeyInfo,
  Notify,
  SecretInput,
  Session,
  TerminalEvent,
  Workspace,
} from "./types";
import { defaultSettings, defaultWorkspace, credentialStoreForHost, transferColumnMinimums } from "./types";
import { api, confirmAction, errorText, native } from "./api";
import { Busy, ErrorBox, Field, IconButton, Modal, Toggle } from "./ui";
import { HostDialog, TrustDialog } from "./HostDialog";
import {
  TerminalView,
  forgetTerminal,
  receiveTerminalEvent,
} from "./TerminalView";
import { FilePanel } from "./FilePanel";
import { HostManager, type HostManagerDataAction } from "./HostManager";
import { ResizeHandle, clampWidth } from "./ResizeHandle";
import {
  DockerPanel,
  SnippetPanel,
  TransferPanel,
  TunnelPanel,
} from "./OperationsPanels";
import { MonitorPanel } from "./MonitorPanel";
import { SettingsDialog } from "./SettingsDialog";
import { LinuxHelpDialog } from "./LinuxHelpDialog";
import { version } from "../package.json";
import { WorkspaceWelcome, ConnectionStatusPanel, attemptSession, mergePendingTabs, canReconnect, type ConnectionAttempt } from "./ConnectionViews";
import { VaultDialog, type VaultStatus } from "./VaultDialog";
import { hasDirtyDrafts } from "./drafts";
import { SessionTabStrip } from "./SessionTabStrip";
import { NativeShellViewport, type NativeWindowSnapshot } from "./NativeWorkbench";
import { moveTabBefore, reconcileTabIds } from "./workspaceTabs";
// Overlay window decorations are macOS-only. Browser previews keep the normal header.
const macTitlebar = native && (/^Mac/i.test(navigator.platform) || /Macintosh/.test(navigator.userAgent));
type Toast = {
  id: number;
  message: string;
  kind: "success" | "error" | "info";
};
type PromptAnswer = { secret: SecretInput; remember: boolean };
type SecretPrompt = {
  host: Host;
  resolve: (answer: PromptAnswer | null) => void;
};
function connectionPrompt<T>(signal:AbortSignal|undefined,fallback:T,
  open:(resolve:(value:T)=>void)=>void,dismiss:(resolve:(value:T)=>void)=>void):Promise<T>{
  return new Promise<T>(resolve=>{
    let done=false;
    function finish(value:T){
      if(done)return;done=true;
      signal?.removeEventListener("abort",abort);
      resolve(value);
    }
    function abort(){dismiss(finish);finish(fallback);}
    if(signal?.aborted){finish(fallback);return;}
    signal?.addEventListener("abort",abort,{once:true});
    open(finish);
  });
}
const labels: Record<string, string> = {
  connected: "已连接",
  connecting: "连接中",
  authenticating: "认证中",
  disconnected: "连接中断",
  closed: "已关闭",
  closing: "正在关闭",
  error: "连接失败",
  failed: "连接失败",
  reconnecting: "重连中",
};
const panelItems = [
  { id: "files", name: "文件", icon: Folder },
  { id: "transfers", name: "传输", icon: ArrowDownUp },
  { id: "snippets", name: "快捷命令", icon: Code2 },
  { id: "tunnels", name: "隧道", icon: Network },
  { id: "docker", name: "Docker", icon: Container },
];
export default function App({ nativeWorkspaceMode = false, windowId = "main" }: { nativeWorkspaceMode?: boolean; windowId?: string } = {}) {
  const useMacTitlebar = macTitlebar && (nativeWorkspaceMode || windowId === "main");
  const locale = useLocale();
  const [hosts, setHosts] = useState<Host[]>([]);
  const [hostGroups, setHostGroups] = useState<string[]>([]);
  const [groupDialog, setGroupDialog] = useState<{ mode: "create" | "rename" | "move"; name: string; value: string; ids?: string[] } | null>(null);
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupError, setGroupError] = useState("");
  const [newHostGroup, setNewHostGroup] = useState<string | undefined>();
  const [settings, setSettings] = useState<AppSettings>(defaultSettings);
  const [workspace, setWorkspace] = useState<Workspace>(defaultWorkspace);
  const mainArea = useRef<HTMLDivElement>(null);
  const [mainAreaWidth, setMainAreaWidth] = useState(1000);
  useEffect(() => {
    if (!mainArea.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setMainAreaWidth(entry.contentRect.width);
    });
    observer.observe(mainArea.current);
    return () => observer.disconnect();
  }, []);
  const maxMonitorWidth = Math.max(240, Math.min(1000, mainAreaWidth - 240));
  const actualMonitorWidth = Math.min(workspace.monitorWidth, maxMonitorWidth);
  const [ready, setReady] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [nativeSnapshot, setNativeSnapshot] = useState<NativeWindowSnapshot>({revision:-1,sessions:[],activeId:null,windows:[],totalSessions:0});
  const nativeRevision = useRef(-1);
  const lastWindowError = useRef<string | null>(null);
  const [tabOrder, setTabOrder] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [lastConnected, setLastConnected] = useState<Record<string, number>>(() => {
    try {
      const raw: unknown = JSON.parse(localStorage.getItem("shell-ex-host-last-connected") || "{}");
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        return Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0));
      }
    } catch { /* Optional local metadata. */ }
    return {};
  });
  const [hostDialog, setHostDialog] = useState<Host | null | undefined>(
    undefined,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDataAction, setSettingsDataAction] = useState<HostManagerDataAction | undefined>();
  const [monitorMode, setMonitorMode] = useState<"docked" | "opening" | "detached" | "docking">("docked");
  const [palette, setPalette] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [panelsBySession, setPanelsBySession] = useState<Record<string, string>>({});
  const [connecting, setConnecting] = useState<Set<string>>(new Set());
  const [trust, setTrust] = useState<{
    host: Host;
    info: HostKeyInfo;
    resolve: (yes: boolean) => void;
  } | null>(null);
  const [secretPrompt, setSecretPrompt] = useState<SecretPrompt | null>(null);
  const [vaultPrompt, setVaultPrompt] = useState<{ resolve: (ok: boolean) => void } | null>(null);
  const [authRequests, setAuthRequests] = useState<AuthRequest[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [bootError, setBootError] = useState("");
  const [help, setHelp] = useState(false);
  const [linuxHelp, setLinuxHelp] = useState(false);
  // Pending UI tabs are not SSH transports. Only a successful handshake is
  // registered with the native coordinator. Serialize authentication dialogs.
  const connectionQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [attempts,setAttempts] = useState<ConnectionAttempt[]>([]);
  const attemptsRef = useRef<ConnectionAttempt[]>([]);
  const [selectedAttempt,setSelectedAttempt] = useState<string|null>(null);
  const selectedAttemptRef = useRef<string|null>(null);
  const selectionEpoch = useRef(0);
  const attemptControllers = useRef(new Map<string,AbortController>());
  const committingReconnect = useRef(new Set<string>());
  const attemptEdit = useRef(false);
  function changeAttempts(fn:(old:ConnectionAttempt[])=>ConnectionAttempt[]) {
    const next=fn(attemptsRef.current);attemptsRef.current=next;setAttempts(next);
  }
  function chooseAttempt(id:string|null) {
    selectionEpoch.current++;
    selectedAttemptRef.current=id;setSelectedAttempt(id);
  }
  function patchAttempt(id:string,patch:Partial<ConnectionAttempt>) {
    changeAttempts(old=>old.map(attempt=>attempt.id===id?{...attempt,...patch}:attempt));
  }
  function removeAttempt(id:string,preferLive=false) {
    const index=attemptsRef.current.findIndex(a=>a.id===id);
    changeAttempts(old=>old.filter(attempt=>attempt.id!==id));
    if(selectedAttemptRef.current===id){
      const remaining=attemptsRef.current;
      chooseAttempt(preferLive || sessionRef.current.length ? null : remaining[Math.max(0,Math.min(index,remaining.length-1))]?.id || null);
    }
  }
  function cancelAttempt(id:string):boolean {
    if(committingReconnect.current.has(id)){
      notify(tr("正在替换会话，请稍后再操作。"),"info");
      return false;
    }
    attemptControllers.current.get(id)?.abort();
    removeAttempt(id);
    return true;
  }
  function enqueueConnection(task:()=>Promise<boolean>):Promise<boolean> {
    const result=connectionQueue.current.then(task);
    connectionQueue.current=result.then(()=>undefined,()=>undefined);
    return result;
  }
  const closingSessions = useRef(new Set<string>());
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const sessionRef = useRef(sessions);
  sessionRef.current = sessions;
  const statusRef = useRef(
    new Map<string, { status: string; error?: string }>(),
  );
  const restoreRef = useRef<string[]>([]);
  const initialized = useRef(false);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const reconnecting = useRef(new Set<string>());
  const reconnectControllers = useRef(new Map<string, AbortController>());
  const sessionSequence = useRef(new Map<string, number>());
  const active = sessions.find((s) => s.id === activeId) || null;
  const orderedSessions = reconcileTabIds(tabOrder, sessions.map(s => s.id)).map(id => sessions.find(s => s.id === id)!);
  const activeAttempt=attempts.find(attempt=>attempt.id===selectedAttempt);
  const pendingTabs=attempts.map(attemptSession);
  const pendingIds=new Set(pendingTabs.map(tab=>tab.id));
  useEffect(() => {
    setTabOrder(previous => {
      const next = reconcileTabIds(previous, sessions.map(s => s.id));
      return next.length === previous.length && next.every((id, i) => id === previous[i]) ? previous : next;
    });
  }, [sessions]);
  function reorderTab(id: string, before: string | null) {
    if (attemptsRef.current.some(a=>a.id===id)) return;
    if (attemptsRef.current.some(a=>a.id===before)) before=null;
    setTabOrder(previous => moveTabBefore(reconcileTabIds(previous, sessionRef.current.map(s => s.id)), id, before));
  }
  const panelKey = active?.id ?? "__empty";
  const panel = panelsBySession[panelKey] ?? "files";
  function setPanel(next: string) {
    setPanelsBySession(previous => ({ ...previous, [panelKey]: next }));
  }
  useEffect(() => {
    const live = new Set(sessions.map(session => session.id));
    live.add("__empty");
    setPanelsBySession(previous => {
      const entries = Object.entries(previous).filter(([id]) => live.has(id));
      return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries);
    });
  }, [sessions]);
  // Keep exactly one mounted workspace per live session, like TerminalView.
  // The placeholder has a separate key and never owns remote state.
  const panelSessions: (Session | null)[] = active ? sessions : [...sessions, null];
  const monitorSessionIds = sessions.filter(s => !s.local && s.status === "connected").map(s => s.id);
  const monitorSessionKey = monitorSessionIds.join(",");
  const notify: Notify = useCallback((message, kind = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, message, kind }]);
    setTimeout(
      () => setToasts((t) => t.filter((n) => n.id !== id)),
      kind === "error" ? 10000 : 5000,
    );
  }, []);
  const applyNativeSnapshot = useCallback((next: NativeWindowSnapshot) => {
    if (next.revision < nativeRevision.current) return;
    if (next.revision === nativeRevision.current) return;
    nativeRevision.current = next.revision;
    setNativeSnapshot(next);
    sessionRef.current=next.sessions;
    activeRef.current=next.activeId;
    setSessions(next.sessions);
    setActiveId(next.activeId);
    setTabOrder(next.sessions.map(s => s.id));
    if (next.windowError && next.windowError !== lastWindowError.current) notify(next.windowError,"error");
    lastWindowError.current = next.windowError ?? null;
  }, [notify]);
  useEffect(() => {
    if (!nativeWorkspaceMode) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function sync() {
      try {
        const next = await api<NativeWindowSnapshot>("workspace_native_snapshot");
        if (!disposed) applyNativeSnapshot(next);
      } catch (e) {
        if (!disposed) notify(errorText(e),"error");
      }
      if (!disposed) timer = setTimeout(sync, 250);
    }
    void sync();
    return () => { disposed = true; clearTimeout(timer); };
  }, [nativeWorkspaceMode, applyNativeSnapshot, notify]);
  useEffect(() => {
    if (!nativeWorkspaceMode) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function syncShared() {
      try {
        const [h,g,s] = await Promise.all([api<Host[]>("hosts_list"),api<string[]>("host_groups_list"),api<AppSettings>("settings_get")]);
        if (!disposed) {
          setHosts(previous => JSON.stringify(previous)===JSON.stringify(h)?previous:h);
          setHostGroups(previous => JSON.stringify(previous)===JSON.stringify(g)?previous:g);
          setSettings(previous => JSON.stringify(previous)===JSON.stringify(s)?previous:s);
        }
      } catch { /* Current window remains usable on a transient shared-state error. */ }
      if (!disposed) timer = setTimeout(syncShared,2000);
    }
    void syncShared();
    return () => { disposed = true; clearTimeout(timer); };
  }, [nativeWorkspaceMode]);
  async function registerNativeSession(session: Session, replacesSessionId?: string, activate?: boolean) {
    try {
      applyNativeSnapshot(await api<NativeWindowSnapshot>("workspace_native_register",{session,replacesSessionId:replacesSessionId ?? null,activate:activate ?? null}));
    } catch (e) {
      try { await api("session_close",{sessionId:session.id,local:session.local}); }
      catch (cleanup) { notify(errorText(cleanup),"error"); }
      throw e;
    }
  }
  async function moveNativeSession(id: string, target: string | null, before: string | null, dropPoint?: {x:number;y:number}) {
    if(attemptsRef.current.some(a=>a.id===id))return;
    if(attemptsRef.current.some(a=>a.id===before&&!a.replacesSessionId))before=null;
    try {
      await api("workspace_native_move",{sessionId:id,target,before,dropPoint:dropPoint ?? null});
      // Empty secondary windows are retired by the coordinator.
      const next = await api<NativeWindowSnapshot>("workspace_native_snapshot");
      applyNativeSnapshot(next);
    } catch (e) { notify(errorText(e),"error"); }
  }
  function monitorContext(): MonitorWindowContext {
    return {
      session: active && !active.local && active.status === "connected"
        ? { id: active.id, name: active.name } : null,
      sessionIds: monitorSessionIds,
      theme: settings.theme,
      monitorInterval: settings.monitorInterval,
      language: locale,
    };
  }
  async function detachMonitor() {
    if (!native || nativeWorkspaceMode || monitorMode !== "docked") return;
    // Stop docked sampling before creating the separate native monitor window.
    setMonitorMode("opening");
    try {
      await api("monitor_window_open", { context: monitorContext() });
      setMonitorMode("detached");
    } catch (e) {
      setMonitorMode("docked");
      notify(errorText(e), "error");
    }
  }
  async function dockMonitor() {
    if (monitorMode !== "detached") return;
    setMonitorMode("docking");
    try {
      await api("monitor_window_dock");
      setMonitorMode("docked");
      setWorkspace((w) => ({ ...w, monitorVisible: true }));
    } catch (e) {
      setMonitorMode("detached");
      notify(errorText(e), "error");
    }
  }
  useEffect(() => {
    if (!native || nativeWorkspaceMode) return;
    let disposed = false;
    void api<boolean>("monitor_window_is_open").then((open) => {
      if (!disposed && open === true) setMonitorMode("detached");
    }).catch(() => {});
    return () => { disposed = true; };
  }, []);
  useEffect(() => {
    if (!native || nativeWorkspaceMode || monitorMode !== "detached" || !ready) return;
    // Follow the active SSH tab and saved visual preferences without any
    // additional server login or terminal connection.
    void api("monitor_window_update", { context: monitorContext() }).catch((e) => notify(errorText(e), "error"));
  }, [monitorMode, ready, active?.id, active?.name, active?.status, active?.local, monitorSessionKey, settings.theme, settings.monitorInterval, locale, notify]);
  useEffect(() => {
    if (monitorMode !== "detached") return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const open = await api<boolean>("monitor_window_is_open");
        if (disposed) return;
        if (open === false) {
          setMonitorMode("docked");
          setWorkspace((w) => ({ ...w, monitorVisible: true }));
          return;
        }
      } catch { /* Keep the current mode on transient IPC failures. */ }
      if (!disposed) timer = setTimeout(check, 750);
    }
    void check();
    return () => { disposed = true; clearTimeout(timer); };
  }, [monitorMode]);
  const reloadHosts = useCallback(async () => {
    const [hosts, groups] = await Promise.all([api<Host[]>("hosts_list"), api<string[]>("host_groups_list")]);
    setHosts(hosts);
    setHostGroups(Array.isArray(groups) ? groups : []);
  }, []);
  function openGroupDialog(mode: "create" | "rename" | "move", name = "", value = "", ids?: string[]) {
    setGroupError("");
    setGroupDialog({ mode, name, value, ids });
  }
  async function saveGroup() {
    if (!groupDialog || groupBusy) return;
    const { mode, name, value } = groupDialog;
    const target = value.trim();
    if (!target) return;
    setGroupBusy(true);
    setGroupError("");
    try {
      if (mode === "move") {
        for (const id of groupDialog.ids || [name])
          await api("host_group_change", { action: mode, name: id, newName: target });
      } else {
        await api("host_group_change", {
          action: mode,
          name: mode === "create" ? target : name,
          newName: mode === "create" ? null : target,
        });
      }
      await reloadHosts();
      setGroupDialog(null);
      notify(tr("分组已保存。"), "success");
    } catch (e) {
      setGroupError(errorText(e));
      // A batch may have partially succeeded. Refresh the real saved state.
      await reloadHosts().catch(() => {});
    }
    finally { setGroupBusy(false); }
  }
  async function deleteGroup(group: string) {
    if (group === "默认分组" || groupBusy) return;
    if (!(await confirmAction(
      tr("删除分组“{0}”？其中的主机将移至默认分组，连接和密码不会删除。", group),
      tr("删除分组"),
    ))) return;
    setGroupBusy(true);
    try {
      await api("host_group_change", { action: "delete", name: group, newName: null });
      await reloadHosts();
      notify(tr("分组已删除。"), "success");
    } catch (e) { notify(errorText(e), "error"); }
    finally { setGroupBusy(false); }
  }
  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    Promise.all([
      api<Host[]>("hosts_list"),
      api<AppSettings>("settings_get"),
      api<Workspace>("workspace_get"),
      api<string[]>("host_groups_list"),
    ])
      .then(([h, s, w, g]) => {
        setHosts(h);
        setHostGroups(Array.isArray(g) ? g : []);
        setSettings({ ...defaultSettings, ...s });
        setWorkspace({
          ...defaultWorkspace,
          ...w,
          sidebarWidth: Math.min(360, Math.max(196, w.sidebarWidth || 236)),
          filesHeight: Math.min(560, Math.max(180, w.filesHeight || 326)),
          monitorWidth: clampWidth(w.monitorWidth, defaultWorkspace.monitorWidth, 240, 1000),
          fileTreeWidth: clampWidth(w.fileTreeWidth, defaultWorkspace.fileTreeWidth, 120, 700),
          fileColumnWidths: defaultWorkspace.fileColumnWidths.map((fallback, i) =>
            clampWidth(Array.isArray(w.fileColumnWidths) ? w.fileColumnWidths[i] : undefined,
              fallback, [120, 64, 64, 112, 90, 78][i], 1400)),
          transferColumnWidths: defaultWorkspace.transferColumnWidths.map((fallback, i) =>
            clampWidth(Array.isArray(w.transferColumnWidths) ? w.transferColumnWidths[i] : undefined,
              fallback, transferColumnMinimums[i], 1400)),
        });
        restoreRef.current = windowId === "main" ? w.hostIds || [] : [];
        setReady(true);
      })
      .catch((e) => {
        setBootError(errorText(e));
        setReady(true);
      });
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);
  useEffect(() => {
    if (!ready || nativeWorkspaceMode && windowId !== "main") return;
    const timer = setTimeout(() => {
      // Keep repeated connection IDs: each entry is an independent remote tab.
      const hostIds = (nativeWorkspaceMode ? nativeSnapshot.globalHostIds || [] : orderedSessions.filter((s) => s.hostId).map((s) => s.hostId!)).slice(0,100);
      const data = {
        ...workspace,
        hostIds: hostIds.length ? hostIds : restoreRef.current,
        activeHostId: active?.hostId || null,
      };
      void api("workspace_save", { workspace: data }).catch(() => {});
    }, 600);
    return () => clearTimeout(timer);
  }, [workspace, sessions, tabOrder, active?.hostId, ready, nativeWorkspaceMode, nativeSnapshot.globalHostIds]);
  function onEvent(event: TerminalEvent) {
    if (
      (event.type === "state" &&
        ["failed", "closed", "error", "disconnected"].includes(event.state)) ||
      event.type === "exit"
    )
      setAuthRequests((list) =>
        list.filter((r) => r.sessionId !== event.sessionId),
      );
    if (event.type === "auth") {
      setAuthRequests((r) => [...r, event]);
      return;
    }
    if (!nativeWorkspaceMode) receiveTerminalEvent(event);
    if (event.type === "state" || event.type === "exit") {
      const status = event.type === "exit" ? "closed" : event.state;
      const error = event.type === "state" ? event.message : undefined;
      statusRef.current.set(event.sessionId, { status, error });
      setSessions((list) =>
        list.map((s) =>
          s.id === event.sessionId
            ? {
                ...s,
                status: s.terminalFailure ? "error" : status,
                error: s.terminalFailure || error,
              }
            : s,
        ),
      );
    }
  }
  function terminalTransportFailure(sessionId: string, message: string) {
    const session = sessionRef.current.find((s) => s.id === sessionId);
    if (
      !session ||
      closingSessions.current.has(sessionId) ||
      ["closed", "disconnected", "failed", "error"].includes(session.status)
    )
      return;
    notify(tr("{0}：{1}。正在关闭会话，请重新连接。", session.name, message), "error");
    setSessions((list) =>
      list.map((s) =>
        s.id === sessionId
          ? { ...s, status: "error", error: message, terminalFailure: message }
          : s,
      ),
    );
    closingSessions.current.add(sessionId);
    void api("session_close", { sessionId, local: session.local })
      .catch((error) => {
        notify(
          tr("关闭 {0} 未完成：{1}。请关闭该会话或退出应用。", session.name, errorText(error)),
          "error",
        );
      })
      .finally(() => {
        closingSessions.current.delete(sessionId);
        setSessions((list) => [...list]);
      });
  }
  function reconnectSession(id:string) {
    const pending=attemptsRef.current.find(a=>a.id===id);
    if(pending){
      if(pending.status==="failed")void launchAttempt(pending,true);
      else chooseAttempt(id);
      return;
    }
    const source=sessionRef.current.find(s=>s.id===id);
    if(!source || !canReconnect(source) || closingSessions.current.has(id) || committingReconnect.current.has(id))return;
    const host=hosts.find(h=>h.id===source.hostId);
    if(!host){notify(tr("连接配置不存在，请重新创建连接。"),"error");return;}
    reconnectControllers.current.get(id)?.abort();
    reconnectControllers.current.delete(id);
    const timer=timers.current.get(id);
    if(timer)clearTimeout(timer);
    timers.current.delete(id);
    reconnecting.current.add(id);
    const attempt:ConnectionAttempt={
      id,host,name:source.name,status:"reconnecting",stage:"等待连接任务开始…",
      createdAt:source.connectedAt,replacesSessionId:id,
    };
    changeAttempts(old=>[...old,attempt]);
    void launchAttempt(attempt,true);
  }
  const reconnectRef=useRef(reconnectSession);
  reconnectRef.current=reconnectSession;
  useEffect(()=>{
    if(!nativeWorkspaceMode)return;
    let disposed=false;
    let unlisten:(()=>void)|undefined;
    void getCurrentWebview().listen<string>("workspace-reconnect-request",event=>{
      if(!disposed)reconnectRef.current(event.payload);
    }).then(stop=>{if(disposed)stop();else unlisten=stop;}).catch(error=>{
      if(!disposed)notify(errorText(error),"error");
    });
    return()=>{disposed=true;unlisten?.();};
  },[nativeWorkspaceMode,notify]);

  async function launchAttempt(attempt:ConnectionAttempt,retry=false):Promise<boolean> {
    if(attemptControllers.current.has(attempt.id))return false;
    const controller=new AbortController();
    attemptControllers.current.set(attempt.id,controller);
    patchAttempt(attempt.id,{status:attempt.replacesSessionId?"reconnecting":"queued",stage:"等待连接任务开始…",error:undefined});
    chooseAttempt(attempt.id);
    setManagerOpen(false);setPalette(false);
    return enqueueConnection(async()=>{
      try {
        if(controller.signal.aborted)return false;
        const fresh=await api<Host[]>("hosts_list");
        if(controller.signal.aborted)return false;
        const host=fresh.find(item=>item.id===attempt.host.id);
        if(!host)throw new Error(tr("连接配置不存在，请重新创建连接。"));
        patchAttempt(attempt.id,{host,status:retry?"reconnecting":"connecting",stage:"正在验证服务器身份…"});
        const ok=await performConnection(host,false,controller.signal,attempt.replacesSessionId,attempt);
        if(ok)removeAttempt(attempt.id,true);
        else if(!controller.signal.aborted)changeAttempts(old=>old.map(a=>a.id===attempt.id?{...a,status:"failed",error:a.error||tr("连接已取消或未完成。")}:a));
        return ok;
      } catch(error) {
        if(!controller.signal.aborted)patchAttempt(attempt.id,{status:"failed",error:errorText(error)});
        return false;
      } finally {
        attemptControllers.current.delete(attempt.id);
      }
    });
  }
  function connectHost(host:Host,automatic=false,signal?:AbortSignal,replacesSessionId?:string):Promise<boolean> {
    if(!native){
      notify(tr("当前是界面预览，请使用桌面应用连接 SSH 服务器。"),"info");
      return Promise.resolve(false);
    }
    if(automatic)return enqueueConnection(()=>performConnection(host,true,signal,replacesSessionId));
    const sequence=(sessionSequence.current.get(host.id)||0)+1;
    sessionSequence.current.set(host.id,sequence);
    const attempt:ConnectionAttempt={
      id:"attempt-"+crypto.randomUUID(),host,name:sequence===1?host.name:host.name+" ("+sequence+")",
      status:"queued",stage:"等待连接任务开始…",createdAt:Date.now(),
    };
    changeAttempts(old=>[...old,attempt]);
    return launchAttempt(attempt);
  }
  async function performConnection(
    host: Host,
    automatic = false,
    signal?: AbortSignal,
    replacesSessionId?: string,
    attempt?: ConnectionAttempt,
  ): Promise<boolean> {
    let secret: SecretInput | null = null;
    let rememberSecret = false;
    let stopListening: (() => void) | undefined;
    // A reconnect belongs to its source tab, including a native call already in flight.
    const cancelled = () => !!signal?.aborted;
    if (cancelled()) return false;
    const stage = (message:string) => {if(attempt)patchAttempt(attempt.id,{stage:message});};
    if (hasDirtyDrafts()) {
      if (automatic) return false;
      if (
        !(await confirmAction(
          tr("新连接成功后将切换工作台，当前未保存的文件修改会被放弃。"),
          tr("打开新会话"),
        ))
      )
        return false;
    }
    if(cancelled())return false;
    setConnecting((s) => new Set(s).add(host.id));
    try {
      if (
        host.jumpHostId &&
        !sessionRef.current.some(
          (s) => s.hostId === host.jumpHostId && s.status === "connected",
        )
      )
        throw new Error(tr("请先连接并验证此主机配置的跳板机，再连接目标服务器。"));
      const info = await api<HostKeyInfo>("ssh_probe", { hostId: host.id });
      if (cancelled()) return false;
      if (!info.trusted) {
        if (automatic)
          throw new Error(tr("主机指纹需要手动核验，已暂停自动重连。"));
        stage("等待确认服务器指纹…");
        const accept = await connectionPrompt(signal,false,
          resolve=>setTrust({host,info,resolve}),
          resolve=>setTrust(current=>current?.resolve===resolve?null:current));
        if (!accept || cancelled()) return false;
      }
      if (host.authMethod === "password" || host.authMethod === "key") {
        let saved = false;
        try {
          saved = await api<boolean>("host_secret_status", { id: host.id });
        } catch (e) {
          const mode = credentialStoreForHost(host);
          if (mode === "local") {
            const status = await api<VaultStatus>("vault_status");
            if (status.initialized && !status.unlocked) {
              if (automatic) throw new Error(tr("本地密码库已锁定，请手动解锁后连接。"));
              stage("等待解锁本地密码库…");
              const unlocked = await connectionPrompt(signal,false,
                resolve=>setVaultPrompt({resolve}),
                resolve=>setVaultPrompt(current=>current?.resolve===resolve?null:current));
              if (!unlocked || cancelled()) return false;
              saved = await api<boolean>("host_secret_status", { id: host.id });
            } else {
              throw e;
            }
          } else {
            if (automatic) throw e;
            notify(tr("当前凭据库不可用，请为本次连接输入临时密码。"), "info");
          }
        }
        if (cancelled()) return false;
        if (!saved) {
          if (automatic) throw new Error(tr("没有已保存的凭据，请手动重新连接。"));
          stage("等待输入认证信息…");
          const answer = await connectionPrompt<PromptAnswer|null>(signal,null,
            resolve=>setSecretPrompt({host,resolve}),
            resolve=>setSecretPrompt(current=>current?.resolve===resolve?null:current));
          if (!answer || cancelled()) return false;
          secret = answer.secret;
          rememberSecret = answer.remember;
        }
      }
      if (cancelled()) return false;
      const onEventChannel = new Channel<TerminalEvent>();
      const challenges = new Set<string>();
      const cancelChallenges = () => {
        for (const requestId of challenges)
          void api("ssh_auth_respond", { requestId, responses: [] }).catch(
            () => {},
          );
        setAuthRequests((list) =>
          list.filter((request) => !challenges.has(request.requestId)),
        );
      };
      if (signal) {
        signal.addEventListener("abort", cancelChallenges, { once: true });
        stopListening = () =>
          signal.removeEventListener("abort", cancelChallenges);
      }
      onEventChannel.onmessage = (event) => {
        if (event.type === "auth") {
          stage("等待服务器认证响应…");
          challenges.add(event.requestId);
          if (cancelled()) {
            cancelChallenges();
            return;
          }
        }
        onEvent(event);
      };
      stage("正在建立 SSH 会话…");
      const { sessionId: id, credentialSaveFailed } = await api<{
        sessionId: string;
        credentialSaveFailed: boolean;
      }>("ssh_connect", {
        hostId: host.id,
        secret,
        rememberSecret,
        onEvent: onEventChannel,
      });
      if (secret) {
        secret.password = null;
        secret.passphrase = null;
      }
      if (cancelled()) {
        try {
          await api("session_close", { sessionId: id, local: false });
          forgetTerminal(id);
          statusRef.current.delete(id);
        } catch (error) {
          const message = tr("连接已取消，但新会话未能关闭：{0}。请关闭此会话重试。", errorText(error));
          // Keep an actionable recovery tab, without restarting the cancelled connection.
          reconnecting.current.add(id);
          const recovery:Session={id,hostId:host.id,name:attempt?.name||host.name,local:false,status:"error",error:message,terminalFailure:message,connectedAt:Date.now()};
          if(nativeWorkspaceMode){
            try { await registerNativeSession(recovery,undefined,false); }
            catch (registerError) { notify(errorText(registerError),"error"); }
          }else{
            setSessions(list=>[...list,recovery]);
            if(!hasDirtyDrafts())setActiveId(id);
          }
          notify(message, "error");
        }
        return false;
      }
      const pending = statusRef.current.get(id);
      const source = replacesSessionId ? sessionRef.current.find(s => s.id === replacesSessionId) : undefined;
      const sequence = (sessionSequence.current.get(host.id) || 0) + 1;
      if (!source && !attempt) sessionSequence.current.set(host.id, sequence);
      const tabName = attempt?.name || source?.name || (sequence === 1 ? host.name : `${host.name} (${sequence})`);
      const nextSession: Session = {
        id, hostId:host.id, name:tabName, local:false, status:pending?.status || "connected",
        error:pending?.error, connectedAt:Date.now(),
      };
      if(replacesSessionId)committingReconnect.current.add(replacesSessionId);
      try {
        if (nativeWorkspaceMode) {
          await registerNativeSession(nextSession,replacesSessionId,attempt?selectedAttemptRef.current===attempt.id:undefined);
          if(replacesSessionId)forgetTerminal(replacesSessionId);
          if(cancelled()&&!replacesSessionId){
            try { await api("session_close",{sessionId:id,local:false}); }
            catch(error){notify(errorText(error),"error");}
            return false;
          }
        } else if(replacesSessionId) {
          if(!source || closingSessions.current.has(replacesSessionId)){
            await api("session_close",{sessionId:id,local:false});
            return false;
          }
          try { await api("session_close",{sessionId:replacesSessionId,local:false}); }
          catch(error){
            await api("session_close",{sessionId:id,local:false}).catch(()=>{});
            throw error;
          }
          forgetTerminal(replacesSessionId);
          setSessions(list=>list.map(s=>s.id===replacesSessionId?nextSession:s));
          setTabOrder(previous=>reconcileTabIds(previous,sessionRef.current.map(s=>s.id)).map(old=>old===replacesSessionId?id:old));
          if(activeRef.current===replacesSessionId || selectedAttemptRef.current===replacesSessionId)setActiveId(id);
        } else {
          setSessions(list=>[...list,nextSession]);
          if(!automatic&&(!attempt||selectedAttemptRef.current===attempt.id))setActiveId(id);
        }
      } finally {
        if(replacesSessionId)committingReconnect.current.delete(replacesSessionId);
      }
      restoreRef.current = [];
      setLastConnected(previous => {
        const next = { ...previous, [host.id]: Date.now() };
        try { localStorage.setItem("shell-ex-host-last-connected", JSON.stringify(next)); } catch { /* Optional metadata. */ }
        return next;
      });
      notify(tr("已连接 {0}。", host.name), "success");
      if (credentialSaveFailed)
        notify(tr("连接成功，但密码未能保存。请编辑连接重新保存。"), "error");
      return true;
    } catch (e) {
      if (!cancelled()) {
        if(attempt)patchAttempt(attempt.id,{status:"failed",error:errorText(e)});
        notify(errorText(e), "error");
      }
      return false;
    } finally {
      stopListening?.();
      if (secret) {
        secret.password = null;
        secret.passphrase = null;
      }
      setConnecting((s) => {
        const next = new Set(s);
        next.delete(host.id);
        return next;
      });
    }
  }
  async function selectSession(id: string) {
    if(attemptsRef.current.some(a=>a.id===id)){chooseAttempt(id);return;}
    if (nativeWorkspaceMode) {
      const epoch=++selectionEpoch.current;
      try {
        applyNativeSnapshot(await api<NativeWindowSnapshot>("workspace_native_activate",{sessionId:id}));
        if(selectionEpoch.current===epoch)chooseAttempt(null);
      }
      catch (e) { notify(errorText(e),"error"); }
      return;
    }
    if (
      id !== activeId &&
      hasDirtyDrafts() &&
      !(await confirmAction(
        tr("文件编辑器有未保存的修改。切换终端会放弃当前编辑。"),
        tr("切换会话"),
      ))
    )
      return;
    chooseAttempt(null);
    setActiveId(id);
  }
  async function openLocal() {
    if (
      hasDirtyDrafts() &&
      !(await confirmAction(
        tr("打开本地终端会切换工作台并放弃当前未保存的文件修改。"),
        tr("打开本地终端"),
      ))
    )
      return;
    if (!native) {
      notify(tr("本地终端需要在 Shell EX 桌面应用中打开。"), "info");
      return;
    }
    try {
      const channel = new Channel<TerminalEvent>();
      channel.onmessage = onEvent;
      const id = await api<string>("local_open", {
        cwd: null,
        cols: 100,
        rows: 30,
        onEvent: channel,
      });
      const next: Session = {id,hostId:null,name:tr("本地终端"),local:true,status:"connected",connectedAt:Date.now()};
      if (nativeWorkspaceMode) await registerNativeSession(next);
      else { setSessions(s => [...s,next]); await selectSession(id); }
      chooseAttempt(null);
      setPalette(false);
      setManagerOpen(false);
    } catch (e) {
      notify(errorText(e), "error");
    }
  }
  async function closeSession(session: Session, force = false) {
    const pendingAttempt=attemptsRef.current.find(a=>a.id===session.id);
    if(pendingAttempt && !pendingAttempt.replacesSessionId){cancelAttempt(session.id);return;}
    if(committingReconnect.current.has(session.id)){notify(tr("正在替换会话，请稍后再操作。"),"info");return;}
    if (
      !force &&
      (nativeWorkspaceMode || session.status === "connected" || hasDirtyDrafts()) &&
      !(await confirmAction(
        tr("关闭“{0}”会终止此终端和相关隧道，并取消关联传输。{1}", session.name, hasDirtyDrafts() ? tr("编辑器尚有未保存修改，将被放弃。") : ""),
        tr("关闭会话"),
      ))
    )
      return;
    if(committingReconnect.current.has(session.id))return;
    if(pendingAttempt&&!cancelAttempt(session.id))return;
    closingSessions.current.add(session.id);
    reconnectControllers.current.get(session.id)?.abort();
    reconnectControllers.current.delete(session.id);
    const reconnectTimer = timers.current.get(session.id);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    timers.current.delete(session.id);
    reconnecting.current.add(session.id);
    setSessions((list) =>
      list.map((s) => (s.id === session.id ? { ...s, status: "closing" } : s)),
    );
    try {
      await api("session_close", {
        sessionId: session.id,
        local: session.local,
      });
    } catch (e) {
      notify(errorText(e), "error");
      setSessions((list) =>
        list.map((s) =>
          s.id === session.id
            ? {
                ...s,
                status: "error",
                error: tr("关闭会话未完成：{0}", errorText(e)),
              }
            : s,
        ),
      );
      return;
    } finally {
      closingSessions.current.delete(session.id);
    }
    forgetTerminal(session.id);
    if (nativeWorkspaceMode) {
      // The owning window may have been retired after its last tab closed.
      try { applyNativeSnapshot(await api<NativeWindowSnapshot>("workspace_native_snapshot")); } catch { /* Native lifecycle owns removal. */ }
      return;
    }
    setSessions((s) => s.filter((item) => item.id !== session.id));
    if (activeRef.current === session.id) {
      const others = sessionRef.current.filter((s) => s.id !== session.id);
      setActiveId(others.at(-1)?.id || null);
    }
    const timer = timers.current.get(session.id);
    if (timer) clearTimeout(timer);
    timers.current.delete(session.id);
  }
  useEffect(() => {
    if (!settings.autoReconnect || !native) return;
    for (const s of sessions) {
      if (
        s.local ||
        !s.hostId ||
        !["disconnected", "closed", "error", "failed"].includes(s.status) ||
        closingSessions.current.has(s.id) ||
        reconnecting.current.has(s.id)
      )
        continue;
      const host = hosts.find((h) => h.id === s.hostId);
      if (!host) continue;
      reconnecting.current.add(s.id);
      const controller = new AbortController();
      reconnectControllers.current.set(s.id, controller);
      const attempt = async (count: number) => {
        if (
          controller.signal.aborted ||
          !sessionRef.current.some((x) => x.id === s.id) ||
          closingSessions.current.has(s.id) ||
          hasDirtyDrafts()
        )
          return;
        const timer = setTimeout(async () => {
          timers.current.delete(s.id);
          if (
            controller.signal.aborted ||
            !sessionRef.current.some((x) => x.id === s.id) ||
            closingSessions.current.has(s.id) ||
            hasDirtyDrafts()
          )
            return;
          const ok = await connectHost(host, true, controller.signal, s.id);
          if (controller.signal.aborted) return;
          if (ok) {
            reconnectControllers.current.delete(s.id);
            reconnecting.current.delete(s.id);
          } else if (count < 2) void attempt(count + 1);
          else reconnectControllers.current.delete(s.id);
        }, [2000, 5000, 12000][count]);
        timers.current.set(s.id, timer);
      };
      void attempt(0);
    }
  }, [sessions, settings.autoReconnect]);
  useEffect(() => {
    const keyHandler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || document.querySelector(".modal")) return;
      if (e.key.toLowerCase() === "k" && e.shiftKey) {
        e.preventDefault();
        setManagerOpen(true);
      } else if (e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette(true);
        setPaletteQuery("");
      }
      if (e.key === ",") {
        e.preventDefault();
        setSettingsOpen(true);
      }
      if (e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setHostDialog(null);
      }
      if (e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        void openLocal();
      }
    };
    document.addEventListener("keydown", keyHandler);
    return () => document.removeEventListener("keydown", keyHandler);
  });
  useEffect(() => {
    if (!native || nativeWorkspaceMode && windowId !== "main") return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested(async (event) => {
          const cancelReconnects = () => {
            for (const controller of reconnectControllers.current.values())
              controller.abort();
            reconnectControllers.current.clear();
            for (const timer of timers.current.values()) clearTimeout(timer);
            timers.current.clear();
          };
          event.preventDefault();
          // The detached editor owns drafts in another WebView. Confirm exit
          // even when the corresponding SSH session has already disconnected.
          const editorCount = await api<number>("editor_window_count").catch(() => 1);
          const editorOpen = Number(editorCount) > 0;
          const needsConfirmation = nativeWorkspaceMode || editorOpen || hasDirtyDrafts()
            || sessionRef.current.some(s => s.status === "connected");
          if (
            !needsConfirmation || await confirmAction(
              nativeWorkspaceMode || editorOpen
                ? tr("退出将关闭所有窗口、终端和隧道，并放弃未保存的编辑、取消传输。")
                : hasDirtyDrafts()
                ? tr("编辑器有未保存的修改。退出会放弃修改，关闭会话并取消传输。")
                : tr("退出将关闭所有终端和隧道，并取消正在运行的传输。请确认重要任务已保存。"),
              tr("退出 Shell EX"),
            )
          ) {
            cancelReconnects();
            for(const controller of attemptControllers.current.values())controller.abort();
            for (const session of sessionRef.current)
              closingSessions.current.add(session.id);
            setSessions((list) =>
              list.map((session) => ({ ...session, status: "closing" })),
            );
            await Promise.allSettled(
              sessionRef.current.map((s) =>
                api("session_close", { sessionId: s.id, local: s.local }),
              ),
            );
            await getCurrentWindow().destroy();
          }
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((e) => notify(errorText(e), "error"));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  async function deleteHosts(targets: Host[]) {
    if (!targets.length) return;
    const ids = new Set(targets.map(h => h.id));
    if (targets.some(h => connecting.has(h.id) || attemptsRef.current.some(a=>a.host.id===h.id && a.status!=="failed")) || sessionRef.current.some(s => s.hostId && ids.has(s.hostId))
        || nativeWorkspaceMode && nativeSnapshot.globalHostIds?.some(id => ids.has(id))) {
      notify(tr("请先关闭此主机的会话。"), "info");
      return;
    }
    const message = targets.length === 1
      ? tr("删除“{0}”及其保存的凭据？", targets[0].name)
      : tr("删除选中的 {0} 个连接及其保存的凭据？", targets.length);
    if (!(await confirmAction(message, tr("删除连接")))) return;
    try {
      for (const host of targets) await api("host_delete", { id: host.id });
    } catch (e) { notify(errorText(e), "error"); }
    finally { await reloadHosts().catch(e => notify(errorText(e), "error")); }
  }
  async function toggleFavorite(host: Host) {
    try {
      await api("host_save", { host: { ...host, favorite: !host.favorite }, rememberSecret: false });
      await reloadHosts();
    } catch (e) { notify(errorText(e), "error"); }
  }
  async function saveSettings(next: AppSettings) {
    const saved = await api<AppSettings>("settings_save", { settings: next });
    setSettings(saved);
    notify(tr("设置已保存。"), "success");
  }
  function dragDimension(e: React.PointerEvent) {
    e.preventDefault();
    const startY = e.clientY, initial = workspace.filesHeight;
    const move = (event: PointerEvent) =>
      setWorkspace(w => ({ ...w, filesHeight: Math.max(180, Math.min(window.innerHeight - 260, initial + startY - event.clientY)) }));
    const end = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", end);
      document.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = "row-resize";
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", end);
    document.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
  }
  const allGroups = [...new Set([...hostGroups, ...hosts.map(h => h.group || "默认分组")])];
  const moveGroups = [...new Set(["默认分组", ...allGroups])];
  const secondary = sessions.filter((s) => s.id !== activeId).at(-1);
  const splitEnabled = !activeAttempt && workspace.split !== "none" && !!secondary;
  const remembered = restoreRef.current
    .map((id) => hosts.find((h) => h.id === id))
    .filter((h): h is Host => !!h);
  const recent=hosts.filter(host=>lastConnected[host.id]>0).sort((a,b)=>lastConnected[b.id]-lastConnected[a.id]).slice(0,5);
  const welcome=<WorkspaceWelcome recent={recent} canImport={native} onManage={()=>setManagerOpen(true)}
    onCreate={()=>{setNewHostGroup(undefined);setHostDialog(null);}}
    onImport={()=>{setSettingsDataAction("ssh");setSettingsOpen(true);}}
    onConnect={host=>void connectHost(host)}/>;
  const connectionPanel=activeAttempt?<ConnectionStatusPanel attempt={activeAttempt}
    onCancel={()=>{if(activeAttempt.replacesSessionId&&activeAttempt.status==="failed")void closeSession(attemptSession(activeAttempt));else cancelAttempt(activeAttempt.id);}} onRetry={()=>void launchAttempt(activeAttempt,true)}
    onEdit={()=>{const host=hosts.find(h=>h.id===activeAttempt.host.id);if(host){attemptEdit.current=true;setHostDialog(host);}else notify(tr("连接配置不存在，请重新创建连接。"),"error");}}/>:null;
  return (
    <div className="app-shell">
      <header
        className={`titlebar${useMacTitlebar ? " mac-titlebar" : ""}`}
        data-tauri-drag-region={useMacTitlebar ? "" : undefined}
      >
        <div className="brand">
          <img className="brand-mark" src="/ex-brand.png" alt="" draggable={false}/>
          <strong>Shell EX</strong>
          <span className="version-tag">{version}</span>
        </div>
        <button className="button secondary small manage-hosts-button" onClick={() => setManagerOpen(true)}>
          <Server size={15} />{tr("连接管理")}
        </button>
        {useMacTitlebar && <div className="titlebar-drag" data-tauri-drag-region="" aria-hidden="true" />}
        <div className="header-actions">
          <IconButton
            title={tr("快速查找主机和操作 ⌘K")}
            onClick={() => { setPalette(true); setPaletteQuery(""); }}
          >
            <Search size={16} />
          </IconButton>
          <span className={`environment-label${!native ? " preview" : ""}`}>
            {native ? (
              <>
                <LockKeyhole size={12} />{tr("本地工作台")}</>
            ) : (
              <>
                <Monitor size={12} />{tr("界面预览")}</>
            )}
          </span>
          <span className="toolbar-separator" />
          <IconButton title={tr("设置 ⌘,")} onClick={() => setSettingsOpen(true)}>
            <Settings size={17} />
          </IconButton>
        </div>
      </header>
      {nativeWorkspaceMode ? <NativeShellViewport snapshot={nativeSnapshot} windowId={windowId}
        onSelect={id => void selectSession(id)} onClose={session => void closeSession(session)} onReconnect={reconnectSession}
        onNew={() => setManagerOpen(true)} onMove={(id,target,before,dropPoint) => void moveNativeSession(id,target,before,dropPoint)}
        onSplit={split => void api<NativeWindowSnapshot>("workspace_native_split",{split}).then(applyNativeSnapshot).catch(e => notify(errorText(e),"error"))}
        notify={notify} connecting={connecting.size} pendingTabs={pendingTabs} pendingId={selectedAttempt}
        welcome={welcome} connectionPanel={connectionPanel}/> : <div className="workspace-shell" ref={mainArea}>
        {panelSessions.map(s => (
          <MonitorPanel key={s?.id ?? "__empty"}
            visible={workspace.monitorVisible && monitorMode === "docked" && (s?.id ?? null) === (active?.id ?? null)}
            width={actualMonitorWidth}
            onDetach={native ? () => void detachMonitor() : undefined}
            session={s}
            settings={settings}
            notify={notify}
            onClose={() => setWorkspace(w => ({ ...w, monitorVisible: false }))}
          />
        ))}
        {workspace.monitorVisible && monitorMode === "docked" && (
          <ResizeHandle label={tr("调整监控面板宽度")} value={actualMonitorWidth}
            min={240} max={maxMonitorWidth}
            onChange={width => setWorkspace(w => ({ ...w, monitorWidth: width }))}
            onReset={() => setWorkspace(w => ({ ...w, monitorWidth: defaultWorkspace.monitorWidth }))} />
        )}
        <main className="workbench">
          <div className="session-bar">
            <SessionTabStrip sessions={mergePendingTabs(orderedSessions,pendingTabs)} activeId={selectedAttempt||activeId} pendingIds={pendingIds}
              onSelect={id => void selectSession(id)}
              onClose={session => void closeSession(session)}
              onReconnect={reconnectSession} onReorder={reorderTab} />
            <IconButton
              title={tr("新建会话")}
              onClick={() => setManagerOpen(true)}
            >
              <Plus size={16} />
            </IconButton>
            <span className="toolbar-separator" />
            <IconButton
              title={tr("左右分屏")}
              active={workspace.split === "horizontal"}
              disabled={sessions.length < 2}
              onClick={() =>
                setWorkspace((w) => ({
                  ...w,
                  split: w.split === "horizontal" ? "none" : "horizontal",
                }))
              }
            >
              <Columns2 size={15} />
            </IconButton>
            <IconButton
              title={tr("上下分屏")}
              active={workspace.split === "vertical"}
              disabled={sessions.length < 2}
              onClick={() =>
                setWorkspace((w) => ({
                  ...w,
                  split: w.split === "vertical" ? "none" : "vertical",
                }))
              }
            >
              <Rows2 size={15} />
            </IconButton>
            <IconButton
              title={tr("专注模式")}
              onClick={async () => {
                if (
                  hasDirtyDrafts() &&
                  !(await confirmAction(
                    tr("专注模式将关闭文件面板并放弃当前未保存的修改。"),
                    tr("进入专注模式"),
                  ))
                )
                  return;
                setWorkspace((w) => ({
                  ...w,
                  filesVisible: false,
                  monitorVisible: false,
                }));
              }}
            >
              <Maximize2 size={14} />
            </IconButton>
          </div>
          <div className="workspace-main">
            <section className="terminal-column">
              {bootError && <ErrorBox message={bootError} />}
              <div
                className={`terminal-area ${splitEnabled ? "split-" + workspace.split : ""}`}
              >
                {activeAttempt?connectionPanel:sessions.length===0?welcome:null}
                {sessions.map((s) => (
                    <div
                      key={s.id}
                      className={`terminal-slot${activeAttempt?" hidden":s.id === activeId ? " primary" : splitEnabled && s.id === secondary?.id ? " secondary" : " hidden"}`}
                      onMouseDown={() => {
                        if (s.id !== activeId && workspace.split === "none")
                          setActiveId(s.id);
                      }}
                    >
                      <TerminalView
                        session={s}
                        settings={settings}
                        visible={
                          !activeAttempt && (s.id === activeId ||
                          (splitEnabled && s.id === secondary?.id))
                        }
                        notify={notify}
                        onTransportFailure={terminalTransportFailure}
                      />
                      {s.status !== "connected" && (
                        <div className="disconnected-banner">
                          <AlertCircle size={14} />
                          <span>
                            {labels[s.status] ? tr(labels[s.status]) : s.status} ·{" "}
                            {s.error || tr("重新连接将打开新会话")}
                          </span>
                          {canReconnect(s) && (
                            <button
                              className="text-button"
                              onClick={() => reconnectSession(s.id)}
                            >
                              <RefreshCw size={13} />{tr("重新连接")}</button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}

              </div>
            </section>
          </div>
              {workspace.filesVisible && (
                <>
                  <div
                    className="resize-handle horizontal"
                    onPointerDown={dragDimension}
                    role="separator"
                    aria-label={tr("调整文件面板高度")}
                    aria-orientation="horizontal"
                  />
                  <section
                    className="bottom-panel"
                    style={{ height: workspace.filesHeight }}
                  >
                    <header className="panel-tabs">
                      {panelItems.map((item) => (
                        <button
                          key={item.id}
                          className={panel === item.id ? "active" : ""}
                          onClick={async () => {
                            if (
                              hasDirtyDrafts() &&
                              !(await confirmAction(
                                tr("编辑器有未保存的修改。切换面板将暂时隐藏编辑器，返回文件面板可继续编辑。"),
                                tr("切换面板"),
                              ))
                            )
                              return;
                            setPanel(item.id);
                          }}
                        >
                          <item.icon size={14} />
                          {tr(item.name)}
                        </button>
                      ))}
                      <span className="flex-spacer" />
                      <IconButton
                        title={tr("隐藏工具面板")}
                        onClick={async () => {
                          if (
                            hasDirtyDrafts() &&
                            !(await confirmAction(
                              tr("隐藏面板将放弃当前编辑器未保存的修改。"),
                              tr("隐藏面板"),
                            ))
                          )
                            return;
                          setWorkspace((w) => ({ ...w, filesVisible: false }));
                        }}
                      >
                        <X size={14} />
                      </IconButton>
                    </header>
                    <div className="bottom-panel-content">
                      {panelSessions.map(s => {
                        const selected = (s?.id ?? null) === (active?.id ?? null);
                        const visible = selected && panel === "files";
                        return <div key={s?.id ?? "__empty"} data-session-id={s?.id}
                          className="persistent-file-panel"
                          style={{ display: visible ? "flex" : "none" }}>
                          <FilePanel
                            session={s}
                            active={selected}
                            visible={visible}
                            notify={notify}
                            onTransfer={() => {
                              if ((s?.id ?? null) === activeRef.current) setPanel("transfers");
                            }}
                            treeWidth={workspace.fileTreeWidth}
                            columnWidths={workspace.fileColumnWidths}
                            onTreeWidth={(width) => setWorkspace((w) => ({ ...w, fileTreeWidth: width }))}
                            onColumnWidths={(widths) => setWorkspace((w) => ({
                              ...w, fileColumnWidths: widths.map((width, i) =>
                                clampWidth(width, defaultWorkspace.fileColumnWidths[i], [120, 64, 64, 112, 90, 78][i], 1400)),
                            }))}
                          />
                        </div>;
                      })}
                      {panel === "transfers" && (
                        <TransferPanel notify={notify}
                          columnWidths={workspace.transferColumnWidths}
                          onColumnWidth={(index, width) => setWorkspace((w) => ({
                            ...w, transferColumnWidths: w.transferColumnWidths.map((v, i) => i === index ? width : v),
                          }))} />
                      )}
                      {panel === "snippets" && (
                        <SnippetPanel session={active} notify={notify} />
                      )}
                      {panel === "tunnels" && (
                        <TunnelPanel session={active} notify={notify} />
                      )}
                      {panelSessions.map(s => {
                        const visible = panel === "docker" && (s?.id ?? null) === (active?.id ?? null);
                        return <div key={s?.id ?? "__empty"} className="persistent-docker-panel"
                          data-session-id={s?.id} style={{ display: visible ? "flex" : "none" }}>
                          <DockerPanel session={s} notify={notify} visible={visible} />
                        </div>;
                      })}
                    </div>
                  </section>
                </>
              )}
        </main>
      </div>}
      {!nativeWorkspaceMode && <footer className="statusbar">
        <div>
          <ShieldCheck size={12} />
          <span>
            {sessions.filter((s) => s.status === "connected").length}{" "}{tr("个连接")}</span>
          <span className="status-separator" />
          {active ? (
            <>
              <span className={`status-dot ${active.status}`} />
              <span>
                {active.local ? tr("本地 PTY") : "SSH"} ·{" "}
                {labels[active.status] ? tr(labels[active.status]) : active.status}
              </span>
            </>
          ) : (
            <span>{native ? tr("就绪") : tr("预览模式 · SSH 功能需桌面应用")}</span>
          )}
        </div>
        <div>
          <span>UTF-8</span>
          <span>xterm-256color</span>
          <IconButton
            title={tr("显示工具面板")}
            active={workspace.filesVisible}
            onClick={async () => {
              if (
                workspace.filesVisible &&
                hasDirtyDrafts() &&
                !(await confirmAction(
                  tr("隐藏面板将放弃当前编辑器未保存的修改。"),
                  tr("隐藏面板"),
                ))
              )
                return;
              setWorkspace((w) => ({ ...w, filesVisible: !w.filesVisible }));
            }}
          >
            <PanelBottom size={13} />
          </IconButton>
          <IconButton
            title={monitorMode === "detached" ? tr("停靠监控面板") : tr("显示监控面板")}
            active={workspace.monitorVisible || monitorMode === "detached"}
            disabled={monitorMode === "opening" || monitorMode === "docking"}
            onClick={() => {
              if (monitorMode === "detached") void dockMonitor();
              else setWorkspace((w) => ({ ...w, monitorVisible: !w.monitorVisible }));
            }}
          >
            <PanelLeft size={13} />
          </IconButton>
        </div>
      </footer>}
      {managerOpen && (
        <HostManager
          hosts={hosts} groups={moveGroups} lastConnected={lastConnected}
          disabled={!ready || groupBusy} connecting={false}
          notify={notify}
          onClose={() => setManagerOpen(false)}
          onConnect={async targets => {
            if(!native){if(targets[0])await connectHost(targets[0]);return false;}
            for(const host of targets)void connectHost(host);
            setManagerOpen(false);
            return true;
          }}
          onCreate={group => { setNewHostGroup(group); setHostDialog(null); }}
          onEdit={host => setHostDialog(host)}
          onCopy={host => setHostDialog({ ...host, id: crypto.randomUUID(), name: tr("{0} 副本", host.name) })}
          onFavorite={toggleFavorite}
          onDelete={deleteHosts}
          onGroupCreate={() => openGroupDialog("create")}
          onGroupRename={group => openGroupDialog("rename", group, group)}
          onGroupDelete={deleteGroup}
          onMove={targets => openGroupDialog("move", targets[0].id, targets[0].group || "默认分组", targets.map(h => h.id))}
          onData={action => { setSettingsDataAction(action); setSettingsOpen(true); }}
          onLocal={() => void openLocal()}
          onHelp={() => setHelp(true)}
          onLinuxHelp={() => setLinuxHelp(true)}
        />
      )}
      {groupDialog && (
        <Modal
          title={tr(groupDialog.mode === "create" ? "新建分组" : groupDialog.mode === "rename" ? "重命名分组" : "移动到分组")}
          onClose={() => { if (!groupBusy) setGroupDialog(null); }}
          footer={<>
            <button className="button secondary" disabled={groupBusy} onClick={() => setGroupDialog(null)}>{tr("取消")}</button>
            <button className="button primary" disabled={groupBusy || !groupDialog.value.trim()
              || (groupDialog.mode === "rename" && groupDialog.value.trim() === groupDialog.name)}
              onClick={() => void saveGroup()}>{groupBusy ? <Busy /> : tr("确认")}</button>
          </>}
        >
          {groupError && <ErrorBox message={groupError} />}
          <Field label={tr(groupDialog.mode === "move" ? "目标分组" : "分组名称")}>
            {groupDialog.mode === "move" ? (
              <select value={groupDialog.value}
                onChange={(e) => setGroupDialog((d) => d ? { ...d, value: e.target.value } : null)}>
                {moveGroups.map((name) => <option key={name} value={name}>{name === "默认分组" ? tr("默认分组") : name}</option>)}
              </select>
            ) : (
              <input value={groupDialog.value} maxLength={200}
                onChange={(e) => setGroupDialog((d) => d ? { ...d, value: e.target.value } : null)}
                onKeyDown={(e) => { if (e.key === "Enter" && groupDialog.value.trim()
                  && (groupDialog.mode !== "rename" || groupDialog.value.trim() !== groupDialog.name)) void saveGroup(); }} />
            )}
          </Field>
        </Modal>
      )}
      {hostDialog !== undefined && (
        <HostDialog
          host={hostDialog}
          hosts={hosts}
          groups={allGroups}
          initialGroup={newHostGroup}
          notify={notify}
          onClose={() => {
            setHostDialog(undefined);
            setNewHostGroup(undefined);
            attemptEdit.current=false;
            void reloadHosts();
          }}
          onSaved={() => {
            setHostDialog(undefined);
            setNewHostGroup(undefined);
            if(!attemptEdit.current)setManagerOpen(true);
            attemptEdit.current=false;
            void reloadHosts();
            notify(tr("连接已保存。"), "success");
          }}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          settings={settings}
          hosts={hosts}
          onClose={() => { setSettingsOpen(false); setSettingsDataAction(undefined); }}
          initialDataAction={settingsDataAction}
          onSave={saveSettings}
          notify={notify}
          onHostsChanged={() => void reloadHosts()}
        />
      )}
      {trust && (
        <TrustDialog
          host={trust.host}
          info={trust.info}
          onClose={() => {
            trust.resolve(false);
            setTrust(current=>current===trust?null:current);
          }}
          onTrust={async () => {
            await api("ssh_trust", {
              hostId: trust.host.id,
              algorithm: trust.info.algorithm,
              fingerprint: trust.info.fingerprint,
              replace: trust.info.changed,
            });
            trust.resolve(true);
            setTrust(current=>current===trust?null:current);
          }}
        />
      )}
      {vaultPrompt && (
        <VaultDialog
          onClose={() => { vaultPrompt.resolve(false); setVaultPrompt(current=>current===vaultPrompt?null:current); }}
          onReady={() => { vaultPrompt.resolve(true); setVaultPrompt(current=>current===vaultPrompt?null:current); }}
        />
      )}
      {secretPrompt && (
        <CredentialPrompt
          prompt={secretPrompt}
          onDone={(secret) => {
            secretPrompt.resolve(secret);
            setSecretPrompt(current=>current===secretPrompt?null:current);
          }}
        />
      )}
      {authRequests[0] && (
        <AuthDialog
          request={authRequests[0]}
          onDone={async (responses) => {
            try {
              await api("ssh_auth_respond", {
                requestId: authRequests[0].requestId,
                responses,
              });
            } catch (e) {
              notify(errorText(e), "error");
            }
            setAuthRequests((r) => r.filter(request=>request.requestId!==authRequests[0].requestId));
          }}
        />
      )}
      {palette && (
        <Modal title={tr("快速连接")} onClose={() => setPalette(false)}>
          <div className="palette-input">
            <Search size={18} />
            <input
              autoFocus
              placeholder={tr("输入主机名称、地址或用户名…")}
              value={paletteQuery}
              onChange={(e) => setPaletteQuery(e.target.value)}
            />
            <kbd>ESC</kbd>
          </div>
          <div className="palette-results">
            {!sessions.length && remembered.length > 0 && !paletteQuery.trim() && (
              <button
                disabled={connecting.size > 0}
                onClick={async () => {
                  setPalette(false);
                  for (const h of remembered) void connectHost(h);
                  restoreRef.current = [];
                }}
              >
                <RefreshCw size={17} />
                <span>
                  <strong>{tr("恢复上次工作区")}</strong>
                  <small>{remembered.length} {tr("台主机")}</small>
                </span>
                <ArrowUpRight size={15} />
              </button>
            )}
            {hosts
              .filter((h) =>
                `${h.name} ${h.address} ${h.username}`
                  .toLowerCase()
                  .includes(paletteQuery.toLowerCase()),
              )
              .map((h) => (
                <button key={h.id} onClick={() => void connectHost(h)}>
                  <Server size={17} />
                  <span>
                    <strong>{h.name}</strong>
                    <small>
                      {h.username}@{h.address}:{h.port}
                    </small>
                  </span>
                  <ArrowUpRight size={15} />
                </button>
              ))}
            <button
              onClick={() => {
                setPalette(false);
                setHostDialog(null);
              }}
            >
              <Plus size={17} />
              <span>
                <strong>{tr("新建 SSH 连接")}</strong>
                <small>{tr("添加服务器到工作台")}</small>
              </span>
              <kbd>⌘⇧N</kbd>
            </button>
            <button onClick={() => { setPalette(false); setLinuxHelp(true); }}>
              <Code2 size={17} />
              <span>
                <strong>{tr("Linux 命令帮助")}</strong>
                <small>{tr("离线查阅常用命令、参数和示例")}</small>
              </span>
              <ArrowUpRight size={15} />
            </button>
            <button onClick={() => void openLocal()}>
              <TerminalSquare size={17} />
              <span>
                <strong>{tr("打开本地终端")}</strong>
                <small>{tr("使用本机默认 Shell")}</small>
              </span>
              <kbd>⌘⇧L</kbd>
            </button>
          </div>
        </Modal>
      )}
      {linuxHelp && <LinuxHelpDialog onClose={() => setLinuxHelp(false)} />}
      {help && (
        <Modal
          title={tr("使用指南")}
          subtitle={tr("Shell EX · 快捷上手")}
          onClose={() => setHelp(false)}
        >
          <div className="help-list">
            <section>
              <span>01</span>
              <div>
                <h3>{tr("添加并连接服务器")}</h3>
                <p>{tr("保存主机地址与认证方式，双击主机连接。首次连接请核对服务器指纹，再输入凭据。")}</p>
              </div>
            </section>
            <section>
              <span>02</span>
              <div>
                <h3>{tr("终端与文件一起工作")}</h3>
                <p>{tr("底部文件面板支持双击目录与文件。拖入本地文件开始上传；传输面板可查看进度、暂停和取消。")}</p>
              </div>
            </section>
            <section>
              <span>03</span>
              <div>
                <h3>{tr("配置自己的工作台")}</h3>
                <p>{tr("拖动面板边界调整尺寸。连接多个终端后可左右或上下分屏。快捷命令支持参数模板。")}</p>
              </div>
            </section>
            <section>
              <span>04</span>
              <div>
                <h3>{tr("备份与长期会话")}</h3>
                <p>{tr("在设置中导出加密备份。网络断开后重连会创建新会话，持续运行的远程任务建议放入 tmux。")}</p>
              </div>
            </section>
          </div>
          <div className="info-note">
            <Command size={17} />
            <p>{tr("macOS 使用 ⌘ 快捷键；Windows 与 Linux 使用 Ctrl。终端中的 Ctrl+C 保持发送中断信号。")}</p>
          </div>
          <button className="button secondary" onClick={() => { setHelp(false); setLinuxHelp(true); }}>
            <Code2 size={15} />{tr("Linux 命令帮助")}
          </button>
        </Modal>
      )}
      <div className="toast-stack" aria-live="polite">
        {toasts.map((t) => (
          <div className={`toast ${t.kind}`} key={t.id}>
            {t.kind === "error" ? (
              <AlertCircle size={16} />
            ) : t.kind === "success" ? (
              <Check size={16} />
            ) : (
              <CircleHelp size={16} />
            )}
            <span>{t.message}</span>
            <button
              aria-label={tr("关闭提示")}
              onClick={() =>
                setToasts((ts) => ts.filter((item) => item.id !== t.id))
              }
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
function CredentialPrompt({
  prompt,
  onDone,
}: {
  prompt: SecretPrompt;
  onDone: (answer: PromptAnswer | null) => void;
}) {
  const [value, setValue] = useState("");
  const canRemember = credentialStoreForHost(prompt.host) === "builtin";
  const [remember, setRemember] = useState(canRemember);
  function submit() {
    onDone({
      secret: prompt.host.authMethod === "key"
        ? { passphrase: value || null }
        : { password: value },
      remember: canRemember && remember && value.length > 0,
    });
    setValue("");
  }
  return (
    <Modal
      title={prompt.host.authMethod === "key" ? tr("私钥口令") : tr("登录凭据")}
      subtitle={`${prompt.host.username}@${prompt.host.address}`}
      onClose={() => {
        setValue("");
        onDone(null);
      }}
      footer={
        <>
          <button
            className="button secondary"
            onClick={() => {
              setValue("");
              onDone(null);
            }}
          >{tr("取消")}</button>
          <button
            className="button primary"
            onClick={submit}
          >{tr("连接")}</button>
        </>
      }
    >
      <Field
        label={
          prompt.host.authMethod === "key"
            ? tr("私钥口令（未加密私钥可留空）")
            : tr("密码")
        }
        hint={canRemember ? undefined : tr("只用于本次连接，不会保存。需要自动登录可在基本信息中选择应用内加密密码库。")}
      >
        <input
          autoFocus
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
          }}
        />
      </Field>
      {canRemember && <Toggle
        checked={remember}
        onChange={setRemember}
        label={tr("连接成功后本地加密保存")}
        description={tr("仅保存在 Shell EX 应用目录，不访问系统钥匙串。")}
      />}
    </Modal>
  );
}
function AuthDialog({
  request,
  onDone,
}: {
  request: AuthRequest;
  onDone: (responses: string[]) => Promise<void>;
}) {
  const [values, setValues] = useState(request.prompts.map(() => ""));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setValues(request.prompts.map(() => ""));
    setBusy(false);
  }, [request.requestId]);
  async function submit() {
    setBusy(true);
    await onDone(values);
    setValues([]);
  }
  return (
    <Modal
      title={request.name || tr("交互式认证")}
      subtitle={
        request.instructions || tr("请回答服务器的认证请求。回答不会保存。")
      }
      onClose={() => void onDone([])}
      footer={
        <>
          <button className="button secondary" onClick={() => void onDone([])}>{tr("取消认证")}</button>
          <button
            className="button primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            {busy ? <Busy /> : tr("提交认证")}
          </button>
        </>
      }
    >
      <div className="form-grid">
        {request.prompts.map((p, i) => (
          <Field label={p.prompt || tr("认证信息 {0}", i + 1)} key={i} full>
            <input
              type={p.echo ? "text" : "password"}
              autoComplete="off"
              value={values[i] || ""}
              onChange={(e) =>
                setValues((v) =>
                  v.map((s, j) => (j === i ? e.target.value : s)),
                )
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
            />
          </Field>
        ))}
      </div>
    </Modal>
  );
}
