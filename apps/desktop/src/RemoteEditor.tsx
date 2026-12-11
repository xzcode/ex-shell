import { tr } from "./i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import Editor, { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import CssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import TsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";
import { Save, SaveAll, RefreshCw, FileCode2, CheckCircle2 } from "lucide-react";
import type { Notify, RemoteFile } from "./types";
import { api, bytes, confirmAction, errorText } from "./api";
import { Busy, Empty, ErrorBox, Field, Modal } from "./ui";
import { setDraftDirty } from "./drafts";
import { themePalettes, normalizeThemeId } from "./themePalettes";
import { FileSyncIndicator, saveFailure, verifySavedText, compareRemoteFile, type FileSync } from "./FileSyncStatus";
self.MonacoEnvironment = {
  getWorker(_id, label) {
    if (label === "json") return new JsonWorker();
    if (label === "css" || label === "scss" || label === "less")
      return new CssWorker();
    if (label === "html" || label === "handlebars") return new HtmlWorker();
    if (label === "typescript" || label === "javascript") return new TsWorker();
    return new EditorWorker();
  },
};
loader.config({ monaco });
for (const [id, { editor }] of Object.entries(themePalettes)) {
  monaco.editor.defineTheme("shell-ex-" + id, {
    base: editor.base,
    inherit: true,
    rules: [],
    colors: {
      "editor.background": editor.background,
      "editor.foreground": editor.foreground,
      "editorGutter.background": editor.background,
      "editorLineNumber.foreground": editor.lineNumber,
      "editorLineNumber.activeForeground": editor.foreground,
      "editor.lineHighlightBackground": editor.lineHighlight,
      "editor.selectionBackground": editor.selection,
      "editorIndentGuide.background1": editor.border,
      "editorCursor.foreground": editor.foreground,
    },
  });
}
export function useEditorTheme() {
  const [theme, setTheme] = useState(() => normalizeThemeId(document.documentElement.dataset.theme));
  useEffect(() => {
    const sync = () => setTheme(normalizeThemeId(document.documentElement.dataset.theme));
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    sync();
    return () => observer.disconnect();
  }, []);
  return "shell-ex-" + theme;
}

export function language(path: string) {
  const extension = path.split(".").pop()?.toLowerCase() || "";
  return (
    (
      {
        js: "javascript",
        jsx: "javascript",
        ts: "typescript",
        tsx: "typescript",
        json: "json",
        yml: "yaml",
        yaml: "yaml",
        sh: "shell",
        py: "python",
        rs: "rust",
        xml: "xml",
        html: "html",
        css: "css",
        md: "markdown",
        toml: "ini",
        conf: "ini",
        sql: "sql",
        java: "java",
        go: "go",
      } as Record<string, string>
    )[extension] || "plaintext"
  );
}
export default function RemoteEditor({
  sessionId,
  path,
  plainText = false,
  elevated = false,
  interactive = true,
  notify,
  onClose,
}: {
  sessionId: string;
  path: string;
  plainText?: boolean;
  elevated?: boolean;
  interactive?: boolean;
  notify: Notify;
  onClose: () => void;
}) {
  const editorTheme = useEditorTheme();
  const [targetPath, setTargetPath] = useState(path);
  const [saveAs, setSaveAll] = useState(false);
  const [saveAsPath, setSaveAllPath] = useState(path + ".copy");
  const [file, setFile] = useState<RemoteFile | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sync, setSync] = useState<FileSync>({});
  const dirty = !!file && text !== file.text;
  const draftId = sessionId + ":" + path;
  const mounted = useRef(false);
  const operation = useRef(false);
  const target = useRef(path);
  const draft = useRef({file,text});
  draft.current = {file,text};
  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  // Register an in-flight operation as protected even before React renders.
  // Native tab switching already guards protected elevated drafts.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setDraftDirty(draftId, false);
    };
  }, [draftId]);
  useLayoutEffect(() => {
    setDraftDirty(draftId, dirty || (elevated && operation.current));
  }, [draftId, dirty, elevated, busy]);
  const begin = useCallback(() => {
    if (!mounted.current || operation.current || !interactiveRef.current) return false;
    operation.current = true;
    if (elevated) setDraftDirty(draftId, true);
    setBusy(true);
    setError("");
    return true;
  }, [draftId, elevated]);
  const finish = useCallback(() => {
    operation.current = false;
    if (!mounted.current) return;
    const current = draft.current;
    setDraftDirty(draftId, !!current.file && current.text !== current.file.text);
    setBusy(false);
    setSync(s => ({...s, operation: undefined}));
  }, [draftId]);
  const applyFile = useCallback((next: RemoteFile) => {
    if (!mounted.current) return;
    draft.current = {file:next,text:next.text};
    setFile(next);
    setText(next.text);
  }, []);
  const load = useCallback(async (confirmDiscard = false) => {
    if (!begin()) return;
    try {
      const current = draft.current;
      if (confirmDiscard && current.file && current.text !== current.file.text &&
          !(await confirmAction(tr("将放弃本地修改，重新读取远程文件。"), tr("重新载入")))) return;
      if (!mounted.current || !interactiveRef.current) return;
      setSync(s => ({...s, operation: "read"}));
      const next = await api<RemoteFile>("file_read", {
        sessionId,
        path: target.current,
      });
      applyFile(next);
      if (mounted.current) setSync({});
    } catch (e) {
      if (mounted.current) {
        setError(errorText(e));
        setSync(s => ({...s, failure: "read-error"}));
      }
    } finally { finish(); }
  }, [sessionId, begin, finish, applyFile]);
  useEffect(() => { void load(); }, [load]);
  const close = useCallback(async () => {
    if (saveAs || !begin()) return;
    try {
      const current = draft.current;
      if (current.file && current.text !== current.file.text &&
          !(await confirmAction(tr("尚有未保存的修改。关闭将放弃这些修改。"), tr("关闭编辑器")))) return;
      if (mounted.current && interactiveRef.current) onClose();
    } catch (e) {
      if (mounted.current) setError(errorText(e));
    } finally { finish(); }
  }, [saveAs, begin, finish, onClose]);
  async function verifyRemote() {
    const current = draft.current;
    if (saveAs || !current.file || !begin()) return;
    setSync(s => ({...s, operation: "verify", failure: undefined}));
    try {
      const next = await api<RemoteFile>("file_read", {sessionId, path: current.file.path});
      if (!mounted.current) return;
      const result = compareRemoteFile(next, current.file, current.text);
      if (result === "verified") {
        applyFile(next);
        setSync({verifiedAt: Date.now()});
      } else if (result === "dirty") {
        setSync({});
      } else {
        setError(tr("服务端文件已变化，当前内容已保留。"));
        setSync({failure: "conflict"});
      }
    } catch (e) {
      if (mounted.current) {
        setError(errorText(e));
        setSync(s => ({...s, failure: "verify-error"}));
      }
    } finally { finish(); }
  }
  async function saveFile() {
    const current = draft.current;
    if (saveAs || !current.file || current.text === current.file.text || !begin()) return;
    setSync(s => ({...s, operation: "save", failure: undefined}));
    try {
      const next = await api<RemoteFile>("file_save", {
        sessionId,
        path: current.file.path,
        text: current.text,
        expectedVersion: current.file.version,
      });
      verifySavedText(next.text, current.text);
      if (mounted.current) {
        applyFile(next);
        setSync({savedAt: Date.now()});
        notify(tr("文件已安全保存。"), "success");
      }
    } catch (e) {
      if (mounted.current) {
        setError(errorText(e));
        setSync(s => ({...s, failure: saveFailure(e)}));
      }
    } finally { finish(); }
  }
  async function saveCopy() {
    const current = draft.current;
    if (!current.file || !saveAsPath.trim() || !begin()) return;
    setSync(s => ({...s, operation: "copy"}));
    try {
      const next = await api<RemoteFile>("file_save", {
        sessionId,
        path: saveAsPath.trim(),
        text: current.text,
        expectedVersion: "missing",
      });
      verifySavedText(next.text, current.text);
      if (!mounted.current) return;
      applyFile(next);
      setSync({savedAt: Date.now()});
      target.current = next.path;
      setTargetPath(next.path);
      setSaveAll(false);
      notify(tr("已保存为新文件。"), "success");
    } catch (e) {
      if (mounted.current) setError(errorText(e));
    } finally { finish(); }
  }
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!interactive || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      if (!saveAs && !operation.current) void saveFile();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  });
  return (
    <Modal
      title={`${elevated ? "[sudo] " : ""}${dirty ? "● " : ""}${targetPath.split("/").pop()}`}
      subtitle={file?.path || targetPath}
      onClose={() => void close()}
      wide
      footer={
        <>
          <span className="footer-note remote-editor-sync">
            <FileSyncIndicator sync={sync} dirty={dirty} loaded={!!file} error={error}/>
            <span>UTF-8 · {file ? bytes(file.size) : tr("读取中")}</span>
          </span>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => void load(true)}
          >
            <RefreshCw size={14} />{tr("重新载入")}</button>
          <button
            className="button secondary"
            disabled={!file || busy || !interactive || saveAs}
            title={tr("只读取服务端文件并比较内容，不上传或丢弃修改。")}
            onClick={() => void verifyRemote()}
          ><CheckCircle2 size={14} />{tr("校验服务端")}</button>
          <button
            className="button secondary"
            disabled={!file || busy}
            onClick={() => {
              setSaveAllPath(targetPath + ".copy");
              setSaveAll(true);
            }}
          >
            <SaveAll size={14} />{tr("另存为")}</button>
          <button
            className="button primary"
            disabled={!file || busy || !dirty}
            onClick={() => void saveFile()}
          >
            {busy ? (
              <Busy />
            ) : (
              <>
                <Save size={14} />{tr("保存")}{" "}<kbd>⌘S</kbd>
              </>
            )}
          </button>
        </>
      }
    >
      {error && <ErrorBox message={error} />}
      <div className="remote-editor">
        {file ? (
          <Editor
            height="100%"
            language={plainText ? "plaintext" : language(targetPath)}
            value={text}
            theme={editorTheme}
            onChange={(value) => {
              if (operation.current || !interactiveRef.current) return;
              const next = value ?? "";
              draft.current = {...draft.current,text:next};
              setDraftDirty(draftId, !!draft.current.file && next !== draft.current.file.text);
              setText(next);
            }}
            options={{
              fontSize: 13,
              readOnly: busy || !interactive,
              minimap: { enabled: false },
              padding: { top: 12 },
              scrollBeyondLastLine: false,
              automaticLayout: true,
              wordWrap: "off",
              tabSize: 2,
              renderWhitespace: "selection",
            }}
          />
        ) : error ? (
          <Empty
            icon={<FileCode2 size={24} />}
            title={tr("无法读取文件")}
            text={tr("请检查文件大小、类型和访问权限。")}
          />
        ) : (
          <div className="empty">
            <Busy text={tr("读取远程文件…")} />
          </div>
        )}
      </div>
      {saveAs && (
        <Modal
          title={tr("另存为远程文件")}
          subtitle={tr("仅写入不存在的新路径，已有文件不会被覆盖。")}
          onClose={() => { if (!operation.current) setSaveAll(false); }}
          footer={
            <>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => { if (!operation.current) setSaveAll(false); }}
              >{tr("取消")}</button>
              <button
                className="button primary"
                disabled={busy || !saveAsPath.trim()}
                onClick={() => void saveCopy()}
              >
                {busy ? <Busy /> : tr("保存新文件")}
              </button>
            </>
          }
        >
          <Field label={tr("远程路径")}>
            <input
              value={saveAsPath}
              disabled={busy}
              onChange={(e) => setSaveAllPath(e.target.value)}
            />
          </Field>
          {error && <ErrorBox message={error} />}
        </Modal>
      )}
    </Modal>
  );
}
