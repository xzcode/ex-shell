import { tr } from "./i18n";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder, AlertCircle } from "lucide-react";
import type { FileEntry } from "./types";
import { api, errorText } from "./api";

export type TreeRefresh = { sessionId: string; paths: string[]; removed?: string[]; expand?: string };
export function withinDirectory(path: string, directory: string) {
  return path === directory || path.startsWith(directory === "/" ? "/" : directory + "/");
}

/** Lazy SFTP folder tree. Only directories that are expanded or in the active path are queried. */
export function DirectoryTree({
  sessionId, currentPath, onNavigate, onContextMenu, contextPath, refresh, width,
}: { sessionId: string; currentPath: string; onNavigate: (path: string) => void;
  onContextMenu: (x: number, y: number, path: string, entry?: FileEntry) => void;
  contextPath?: string; refresh: TreeRefresh | null; width: number }) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["/"]));
  const [nodes, setNodes] = useState<Record<string, FileEntry[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const loaded = useRef(new Set<string>());
  const pending = useRef(new Map<string, number>());
  const serial = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadDir = useCallback(async (dir: string, force = false) => {
    if (!force && (loaded.current.has(dir) || pending.current.has(dir))) return;
    const token = ++serial.current;
    pending.current.set(dir, token);
    try {
      const items = await api<FileEntry[]>("sftp_list", { sessionId, path: dir });
      if (!mounted.current || pending.current.get(dir) !== token) return;
      setNodes((old) => ({ ...old, [dir]: items.filter((item) => item.isDir && !item.isSymlink).slice(0, 200) }));
      loaded.current.add(dir);
      setErrors((old) => {
        if (!(dir in old)) return old;
        const copy = { ...old }; delete copy[dir]; return copy;
      });
    } catch (e) {
      if (mounted.current && pending.current.get(dir) === token) {
        loaded.current.delete(dir);
        setNodes(old => { const next = {...old}; delete next[dir]; return next; });
        setErrors((old) => ({ ...old, [dir]: errorText(e) }));
      }
    } finally {
      if (pending.current.get(dir) === token) pending.current.delete(dir);
    }
  }, [sessionId]);

  useEffect(() => {
    // "dot" means the remote home directory before canonicalization.
    if (!currentPath.startsWith("/")) return;
    const parts = currentPath.split("/").filter(Boolean);
    const dirs = ["/"];
    let prefix = "";
    for (const part of parts) {
      prefix += "/" + part;
      dirs.push(prefix);
    }
    setExpanded((old) => new Set([...old, ...dirs]));
    for (const dir of dirs) void loadDir(dir);
  }, [currentPath, loadDir]);

  // A mutation invalidates only the affected subtree and parent listings.
  // Tokens prevent a pre-mutation response from restoring deleted paths.
  useEffect(() => {
    if (!refresh || refresh.sessionId !== sessionId) return;
    const removed = refresh.removed || [];
    const stale = (dir: string) => removed.some(path => withinDirectory(dir, path));
    if (removed.length) {
      for (const dir of loaded.current) if (stale(dir)) loaded.current.delete(dir);
      for (const dir of pending.current.keys()) if (stale(dir)) pending.current.delete(dir);
      setExpanded(old => new Set([...old].filter(dir => !stale(dir))));
      setNodes(old => Object.fromEntries(Object.entries(old)
        .filter(([dir]) => !stale(dir))
        .map(([dir, items]) => [dir, items.filter(item => !stale(item.path))])));
      setErrors(old => Object.fromEntries(Object.entries(old).filter(([dir]) => !stale(dir))));
    }
    if (refresh.expand) setExpanded(old => new Set([...old, refresh.expand!]));
    for (const dir of new Set(refresh.paths)) if (!stale(dir)) void loadDir(dir, true);
  }, [refresh, sessionId, loadDir]);

  function toggle(dir: string) {
    if (expanded.has(dir)) {
      setExpanded((old) => { const next = new Set(old); next.delete(dir); return next; });
    } else {
      setExpanded((old) => new Set([...old, dir]));
      void loadDir(dir);
    }
  }

  function renderChildren(parent: string, depth: number): ReactNode {
    if (!expanded.has(parent) || depth > 20) return null;
    const children = nodes[parent];
    if (!children) return errors[parent] ? (
      <div className="folder-tree-error" title={errors[parent]}>
        <AlertCircle size={12} />{" "}{tr("无法读取此目录")}<button onClick={() => { void loadDir(parent); }}>{tr("重试")}</button>
      </div>
    ) : <div className="folder-tree-loading">{tr("读取中…")}</div>;
    return children.map((item) => (
      <div key={item.path}>
        <div className={`folder-tree-row${item.path === currentPath ? " selected" : ""}${contextPath === item.path ? " context-target" : ""}`}
          style={{ paddingLeft: 10 + depth * 13 }}
          onClick={() => onNavigate(item.path)}
          onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onContextMenu(e.clientX, e.clientY, item.path, item); }}
          title={item.path}
          role="treeitem"
          aria-selected={item.path === currentPath}
          aria-expanded={expanded.has(item.path)}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
              e.preventDefault(); const rect = e.currentTarget.getBoundingClientRect();
              onContextMenu(rect.left + 16, rect.bottom, item.path, item); return;
            }
            if (e.key === "Enter") onNavigate(item.path);
            if (e.key === "ArrowRight") { e.preventDefault(); toggle(item.path); }
            if (e.key === "ArrowLeft" && expanded.has(item.path)) { e.preventDefault(); toggle(item.path); }
          }}
        >
          <button aria-label={expanded.has(item.path) ? tr("收起 {0}", item.name) : tr("展开 {0}", item.name)}
            onClick={(e) => { e.stopPropagation(); toggle(item.path); }}>
            {expanded.has(item.path) ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          <Folder size={14} className="folder-icon" />
          <span>{item.name}</span>
        </div>
        {renderChildren(item.path, depth + 1)}
      </div>
    ));
  }

  return (
    <aside className="directory-tree scroll-area" style={{ flexBasis: width }} aria-label={tr("远程目录树")}>
      <div className={`folder-tree-row${currentPath === "/" ? " selected" : ""}${contextPath === "/" ? " context-target" : ""}`}
        role="treeitem" aria-expanded={expanded.has("/")} aria-selected={currentPath === "/"} tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
            e.preventDefault(); const rect = e.currentTarget.getBoundingClientRect();
            onContextMenu(rect.left + 16, rect.bottom, "/"); return;
          }
          if (e.key === "Enter") onNavigate("/");
        }}
        onContextMenu={e => { e.preventDefault(); e.stopPropagation(); onContextMenu(e.clientX, e.clientY, "/"); }}
        onClick={() => onNavigate("/")}>
        <button aria-label={expanded.has("/") ? tr("收起根目录") : tr("展开根目录")}
          onClick={(e) => { e.stopPropagation(); toggle("/"); }}>
          {expanded.has("/") ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        <Folder size={14} className="folder-icon" /> <span>/</span>
      </div>
      {renderChildren("/", 1)}
    </aside>
  );
}
