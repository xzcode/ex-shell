import { AlertCircle, AlertTriangle, CheckCircle2, Circle, RefreshCw } from "lucide-react";
import { tr, useLocale } from "./i18n";

export type FileSync = {
  operation?: "read" | "save" | "copy";
  savedAt?: number;
  failure?: "conflict" | "failed";
  copySaved?: boolean;
};

export type FileSyncState = "reading" | "saving" | "copying" | "conflict" | "failed" | "dirty" | "saved" | "loaded" | "read-error";

export function saveFailure(error: unknown): NonNullable<FileSync["failure"]> {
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

export function fileSyncState(sync: FileSync, dirty: boolean, loaded: boolean, error: string): FileSyncState {
  if (sync.operation === "save") return "saving";
  if (sync.operation === "copy") return "copying";
  if (sync.operation === "read") return "reading";
  if (sync.failure) return sync.failure;
  if (dirty) return "dirty";
  if (!loaded) return error ? "read-error" : "reading";
  if (sync.savedAt !== undefined) return "saved";
  return "loaded";
}

export function FileSyncIndicator({ sync, dirty, loaded, error, compact = false }: {
  sync: FileSync; dirty: boolean; loaded: boolean; error: string; compact?: boolean;
}) {
  const locale = useLocale();
  const state = fileSyncState(sync, dirty, loaded, error);
  let label: string;
  switch (state) {
    case "reading": label = tr("读取远程文件…"); break;
    case "saving": label = tr("正在同步至服务器…"); break;
    case "copying": label = tr("正在保存远程副本…"); break;
    case "conflict": label = tr("服务端文件冲突，修改已保留"); break;
    case "failed": label = tr("同步失败，修改已保留"); break;
    case "dirty": label = tr("本地修改未同步"); break;
    case "saved": label = tr("已同步至服务器 · {0}", new Date(sync.savedAt!).toLocaleTimeString(locale, {
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    })); break;
    case "read-error": label = tr("无法读取文件"); break;
    case "loaded": label = tr("已从服务器读取"); break;
  }
  const Icon = state === "saved" ? CheckCircle2
    : state === "conflict" ? AlertTriangle
    : state === "failed" || state === "read-error" ? AlertCircle
    : state === "reading" || state === "saving" || state === "copying" ? RefreshCw : Circle;
  return <span className="file-sync-indicator" data-sync-state={state} title={label}
    role={compact ? "img" : "status"} aria-label={label}>
    <Icon size={13} aria-hidden="true"/>{!compact && label}
  </span>;
}
