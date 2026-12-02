import { AlertCircle, ArrowUpRight, Clock3, FileInput, Folder, LoaderCircle, Monitor, Plus, RefreshCw, Server, TerminalSquare, X } from "lucide-react";
import { tr } from "./i18n";
import type { Host, Session } from "./types";
const logo = "/ex-brand.png";

export type ConnectionAttempt = {
  id: string;
  host: Host;
  name: string;
  status: "queued" | "connecting" | "reconnecting" | "failed";
  stage: string;
  error?: string;
  createdAt: number;
  replacesSessionId?: string;
};

export function attemptSession(attempt: ConnectionAttempt): Session {
  return { id:attempt.id, hostId:attempt.host.id, address:attempt.host.address, name:attempt.name, local:false,
    status:attempt.status === "queued" ? (attempt.replacesSessionId?"reconnecting":"connecting") : attempt.status, error:attempt.error,
    connectedAt:attempt.createdAt };
}

export function mergePendingTabs(sessions: readonly Session[], pending: readonly Session[]): Session[] {
  const ids=new Set(sessions.map(session=>session.id));
  const byId=new Map(pending.map(session=>[session.id,session]));
  return [...sessions.map(session=>byId.get(session.id)??session),...pending.filter(session=>!ids.has(session.id))];
}

export function canReconnect(session: Session | undefined): boolean {
  return !!session && !session.local && !!session.hostId && ["disconnected","closed","error","failed"].includes(session.status);
}

export function WorkspaceWelcome({recent,onManage,onCreate,onImport,onConnect,canImport}:{
  recent:Host[]; onManage:()=>void; onCreate:()=>void; onImport:()=>void;
  onConnect:(host:Host)=>void; canImport:boolean;
}) {
  return <div className="workspace-idle welcome-screen">
    <div className="welcome-content">
      <img className="welcome-logo" src={logo} alt="EX Shell" draggable={false}/>
      <h1>EX Shell</h1>
      <p className="welcome-description">{tr("统一管理服务器、终端、文件与监控的 SSH 工作台")}</p>
      <button className="button primary welcome-manage" data-action="welcome-manage" onClick={onManage}><Server size={17}/>{tr("连接管理器")}</button>
      <div className="welcome-actions">
        <button className="button secondary" onClick={onCreate}><Plus size={15}/>{tr("新建连接")}</button>
        {canImport&&<button className="button secondary" onClick={onImport}><FileInput size={15}/>{tr("导入 SSH 配置")}</button>}
      </div>
      <div className="welcome-features">
        <div><TerminalSquare size={21}/><strong>{tr("终端")}</strong><small>SSH · {tr("分屏")}</small></div>
        <div><Folder size={21}/><strong>{tr("远程文件")}</strong><small>SFTP · sudo</small></div>
        <div><Monitor size={21}/><strong>{tr("服务器监控")}</strong><small>CPU · RAM · Disk</small></div>
      </div>
      {recent.length>0&&<section className="welcome-recent">
        <h2><Clock3 size={14}/>{tr("最近连接")}</h2>
        <div>{recent.map(host=><button className="button secondary small" key={host.id} title={host.username+"@"+host.address+":"+host.port} onClick={()=>onConnect(host)}>
          <Server size={13}/><span>{host.name}</span><ArrowUpRight size={12}/>
        </button>)}</div>
      </section>}
      <small className="welcome-footnote">{tr("本地工作台 · 无需注册账号")}</small>
    </div>
  </div>;
}

export function ConnectionStatusPanel({attempt,onCancel,onRetry,onEdit}:{
  attempt:ConnectionAttempt;onCancel:()=>void;onRetry:()=>void;onEdit:()=>void;
}) {
  const failed=attempt.status==="failed";
  return <div className="connection-status-screen">
    <section className={"connection-status-card"+(failed?" connection-failed":"")} aria-label={tr(failed?"连接失败":"连接中")} data-attempt-id={attempt.id}>
      <div className="connection-state-icon">{failed?<AlertCircle size={34}/>:<LoaderCircle size={34} className="spin"/>}</div>
      <h2>{failed?tr("连接失败"):tr(attempt.status==="reconnecting"?"正在重新连接 {0}":"正在连接到 {0}",attempt.name)}</h2>
      <dl><div><dt>{tr("主机地址")}</dt><dd>{attempt.host.address}</dd></div><div><dt>{tr("SSH 端口")}</dt><dd>{attempt.host.port}</dd></div><div><dt>{tr("用户名")}</dt><dd>{attempt.host.username}</dd></div></dl>
      {failed?<><p>{tr("无法建立连接，请检查服务器地址、网络或认证信息。")}</p><div className="connection-error-detail" role="alert">{attempt.error||tr("连接已取消或未完成。")}</div></>:<p role="status">{tr(attempt.stage)}</p>}
      <div className="connection-state-actions">
        {failed?<><button className="button primary" data-action="retry-connection" onClick={onRetry}><RefreshCw size={15}/>{tr("重新连接")}</button><button className="button secondary" onClick={onEdit}>{tr("编辑连接")}</button></>:null}
        <button className="button secondary" data-action="cancel-connection" onClick={onCancel}><X size={15}/>{tr(failed?"关闭 Tab":"取消连接")}</button>
      </div>
    </section>
  </div>;
}
