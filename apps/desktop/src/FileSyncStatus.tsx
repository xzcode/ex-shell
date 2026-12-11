import { AlertCircle, AlertTriangle, CheckCircle2, Circle, RefreshCw } from "lucide-react";
import { tr, useLocale } from "./i18n";
import type { RemoteFile } from "./types";

export type FileSync = {
  operation?: "read" | "save" | "copy" | "verify";
  savedAt?: number;
  verifiedAt?: number;
  failure?: "conflict" | "failed" | "read-error" | "verify-error";
  copySaved?: boolean;
};

export type FileSyncState = "reading" | "saving" | "copying" | "verifying" | "conflict" | "failed" | "dirty" | "saved" | "verified" | "loaded" | "read-error" | "verify-error";

export function saveFailure(error: unknown): "conflict" | "failed" {
  return error !== null && typeof error === "object" && "code" in error && error.code === "FILE_CONFLICT"
    ? "conflict" : "failed";
}

// A successful remote replacement is followed by a server read. Do not mark
// a draft synchronized if that read contains different content.
export function verifySavedText(actual: string, submitted: string) {
  if (actual !== submitted) {
    throw { code: "FILE_CONFLICT", message: tr("远程文件内容与本次保存不一致，请检查服务端文件。") };
  }
}

// A read-only verification may recover an uncertain save without writing again.
// Never adopt a changed remote baseline while local content differs from it.
export function compareRemoteFile(remote: RemoteFile, baseline: RemoteFile, localText: string): "verified" | "dirty" | "conflict" {
  if (remote.text === localText) return "verified";
  return remote.version === baseline.version && remote.text === baseline.text ? "dirty" : "conflict";
}

export function fileSyncState(sync: FileSync, dirty: boolean, loaded: boolean, error: string): FileSyncState {
  if (sync.operation === "save") return "saving";
  if (sync.operation === "copy") return "copying";
  if (sync.operation === "read") return "reading";
  if (sync.operation === "verify") return "verifying";
  if (sync.failure) return sync.failure;
  if (dirty) return "dirty";
  if (!loaded) return error ? "read-error" : "reading";
  if (sync.verifiedAt !== undefined) return "verified";
  if (sync.savedAt !== undefined) return "saved";
  return "loaded";
}

export function FileSyncIndicator({ sync, dirty, loaded, error, compact = false }: {
  sync: FileSync; dirty: boolean; loaded: boolean; error: string; compact?: boolean;
}) {
  const locale = useLocale();
  const state = fileSyncState(sync, dirty, loaded, error);
  const formatTime = (time: number) => new Date(time).toLocaleTimeString(locale, {
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  let label: string;
  switch (state) {
    case "reading": label = tr("读取远程文件…"); break;
    case "saving": label = tr("正在同步至服务器…"); break;
    case "copying": label = tr("正在保存远程副本…"); break;
    case "verifying": label = tr("正在校验服务端内容…"); break;
    case "verify-error": label = tr("校验失败，当前内容已保留"); break;
    case "conflict": label = tr("服务端文件冲突，修改已保留"); break;
    case "failed": label = tr("同步失败，修改已保留"); break;
    case "dirty": label = tr("本地修改未同步"); break;
    case "saved": label = tr("已同步至服务器 · {0}", formatTime(sync.savedAt!)); break;
    case "verified": label = tr("已校验服务端内容 · {0}", formatTime(sync.verifiedAt!)); break;
    case "read-error": label = tr("无法读取文件"); break;
    case "loaded": label = tr("已从服务器读取"); break;
  }
  const Icon = state === "saved" || state === "verified" ? CheckCircle2
    : state === "conflict" ? AlertTriangle
    : state === "failed" || state === "read-error" || state === "verify-error" ? AlertCircle
    : state === "reading" || state === "saving" || state === "copying" || state === "verifying" ? RefreshCw : Circle;
  return <span className="file-sync-indicator" data-sync-state={state} title={label}
    role={compact ? "img" : "status"} aria-label={label}>
    <Icon size={13} aria-hidden="true"/>{!compact && label}
  </span>;
}
