import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { LoaderCircle, RefreshCw, TerminalSquare, X } from "lucide-react";
import { tr } from "./i18n";
import type { Session } from "./types";
import { TAB_DRAG_THRESHOLD, tabDropTarget } from "./workspaceTabs";
import { canReconnect } from "./ConnectionViews";

type Drag = { id: string; name: string; pointerId: number; startX: number; startY: number; x: number; y: number; moved: boolean; node: HTMLElement };
type Preview = ReturnType<typeof tabDropTarget> & { id: string; name: string; x: number; y: number; top: number; height: number };

export function SessionTabStrip({ sessions, activeId, onSelect, onClose, onReorder, onDetach, onMove, windows = [], pendingIds, onReconnect }: {
  sessions: readonly Session[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (session: Session) => void;
  onReorder: (id: string, before: string | null) => void;
  onDetach?: (id: string, point: {x:number;y:number}) => void;
  onMove?: (id: string, target: string) => void;
  windows?: {id:string;title:string}[];
  pendingIds?: ReadonlySet<string>;
  onReconnect?: (id:string)=>void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const candidate = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const reorder = useRef(onReorder);
  reorder.current = onReorder;
  const detach = useRef(onDetach);
  detach.current = onDetach;
  const [menu, setMenu] = useState<{id:string;x:number;y:number} | null>(null);
  const menuSession=menu?sessions.find(session=>session.id===menu.id):undefined;
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => { if (!(e.target instanceof Element) || !e.target.closest(".session-tab-menu")) setMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setMenu(null); };
    window.addEventListener("pointerdown",close,true); window.addEventListener("keydown",key);
    return () => { window.removeEventListener("pointerdown",close,true); window.removeEventListener("keydown",key); };
  }, [menu]);
  const [preview, setPreview] = useState<Preview | null>(null);

  useEffect(() => {
    let frame = 0;
    function measure(drag: Drag): Preview | null {
      const element = strip.current;
      if (!element || !drag.node.isConnected) return null;
      const bounds = element.getBoundingClientRect();
      const tabs = Array.from(element.querySelectorAll<HTMLElement>("[data-session-tab-id]")).map(tab => {
        const rect = tab.getBoundingClientRect();
        return { id: tab.dataset.sessionTabId!, left: rect.left, right: rect.right };
      });
      const viewport = detach.current ? {width:window.innerWidth,height:window.innerHeight} : undefined;
      return { ...tabDropTarget(bounds, tabs, drag.id, drag.x, drag.y, viewport),
        id: drag.id, name: drag.name, x: drag.x, y: drag.y, top: bounds.top + 3, height: Math.max(0, bounds.height - 6) };
    }
    function stop(commit: boolean) {
      const drag = candidate.current;
      if (!drag) return;
      candidate.current = null;
      cancelAnimationFrame(frame);
      frame = 0;
      if (drag.moved) {
        suppressClick.current = true;
        const target = commit ? measure(drag) : null;
        if (target && !target.outside) reorder.current(drag.id, target.before);
        else if (target?.outside) detach.current?.(drag.id, {x:drag.x,y:drag.y});
      }
      try { if (drag.node.hasPointerCapture(drag.pointerId)) drag.node.releasePointerCapture(drag.pointerId); } catch { /* Node may have closed. */ }
      setPreview(null);
    }
    function scrollEdge() {
      frame = 0;
      const drag = candidate.current;
      const element = strip.current;
      if (!drag?.moved || !element) return;
      const target = measure(drag);
      if (!target) { stop(false); return; }
      if (!target.outside) {
        const bounds = element.getBoundingClientRect();
        const delta = drag.x < bounds.left + 24 ? -12 : drag.x > bounds.right - 24 ? 12 : 0;
        if (delta) {
          element.scrollLeft += delta;
          setPreview(measure(drag));
        }
      }
      frame = requestAnimationFrame(scrollEdge);
    }
    function move(event: PointerEvent) {
      const drag = candidate.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (!drag.node.isConnected || (event.buttons & 1) === 0) { stop(false); return; }
      drag.x = event.clientX; drag.y = event.clientY;
      if (!drag.moved) {
        if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < TAB_DRAG_THRESHOLD) return;
        drag.moved = true;
        suppressClick.current = true;
        try { drag.node.setPointerCapture(drag.pointerId); } catch { /* Window listeners are the fallback. */ }
        frame = requestAnimationFrame(scrollEdge);
      }
      event.preventDefault();
      setPreview(measure(drag));
    }
    function end(event: PointerEvent) {
      const drag = candidate.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      drag.x = event.clientX; drag.y = event.clientY;
      stop(true);
    }
    function cancel(event: PointerEvent) { if (candidate.current?.pointerId === event.pointerId) stop(false); }
    function blur() {
      const drag = candidate.current;
      // Some desktop WebViews lose focus as a captured pointer crosses native
      // windows. Keep the gesture only while capture is demonstrably alive;
      // pointercancel/lostcapture still cancel it rather than guessing a drop.
      if (!drag?.moved || !drag.node.hasPointerCapture(drag.pointerId)) stop(false);
    }
    function key(event: KeyboardEvent) {
      if (event.key === "Escape" && candidate.current?.moved) {
        event.preventDefault(); event.stopPropagation(); stop(false);
      }
    }
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("lostpointercapture", cancel);
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", key, true);
    return () => {
      const drag = candidate.current;
      candidate.current = null;
      cancelAnimationFrame(frame);
      try { if (drag?.node.hasPointerCapture(drag.pointerId)) drag.node.releasePointerCapture(drag.pointerId); } catch { /* Window is closing. */ }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("lostpointercapture", cancel);
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", key, true);
    };
  }, []);
  function start(event: ReactPointerEvent<HTMLDivElement>, session: Session) {
    if (pendingIds?.has(session.id) || !event.isPrimary || event.button !== 0 || candidate.current
      || (event.target instanceof Element && event.target.closest("button"))) return;
    const { clientX: x, clientY: y, pointerId, currentTarget: node } = event;
    candidate.current = { id: session.id, name: session.name, pointerId, startX: x, startY: y, x, y, moved: false, node };
    if (detach.current) {
      try { node.setPointerCapture(pointerId); } catch { /* Keep window listeners as fallback. */ }
    }
  }
  return <div ref={strip} className="session-tabs" onPointerDownCapture={() => { suppressClick.current = false; }}
    onClickCapture={event => {
      if (suppressClick.current && event.detail !== 0) {
        suppressClick.current = false; event.preventDefault(); event.stopPropagation();
      }
    }}>
    {!sessions.length ? <div className="session-tab selected welcome-tab"><TerminalSquare size={14} />{tr("工作台")}</div> :
      sessions.map((session, index) => <div key={session.id} data-session-tab-id={session.id}
        className={"session-tab" + (session.id === activeId ? " selected" : "") + (preview?.id === session.id ? " dragging" : "")}
        tabIndex={0} onPointerDown={event => start(event, session)} onClick={() => onSelect(session.id)}
        onContextMenu={event => { if ((onMove&&!pendingIds?.has(session.id))||(onReconnect&&canReconnect(session))) { event.preventDefault(); setMenu({id:session.id,x:event.clientX,y:event.clientY}); } }}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(session.id); }
          if (pendingIds?.has(session.id))return;
          if (event.altKey && event.shiftKey && event.key === "ArrowLeft" && index > 0) {
            event.preventDefault(); onReorder(session.id, sessions[index - 1].id);
          }
          if (event.altKey && event.shiftKey && event.key === "ArrowRight" && index < sessions.length - 1) {
            event.preventDefault(); onReorder(session.id, sessions[index + 2]?.id ?? null);
          }
        }}>
        {pendingIds?.has(session.id)&&session.status!=="failed"?<LoaderCircle className="spin pending-tab-icon" size={12}/>:<span className={"status-dot " + session.status} />}<span>{session.name}</span>
        {pendingIds?.has(session.id)&&<small className="pending-tab-label">{tr(session.status==="failed"?"连接失败":session.status==="reconnecting"?"重连中":"连接中")}</small>}
        {session.local && <small>{tr("本地")}</small>}
        {onReconnect&&canReconnect(session)&&<button className="tab-reconnect" data-action="tab-reconnect"
          title={tr("重新连接")} aria-label={tr("重新连接 {0}",session.name)} onClick={event=>{event.stopPropagation();onReconnect(session.id);}}><RefreshCw size={12}/></button>}
        <button aria-label={tr("关闭 {0}", session.name)} onClick={event => { event.stopPropagation(); onClose(session); }}><X size={12}/></button>
      </div>)}
    {preview && createPortal(<>
      {!preview.outside && <div className="session-tab-insertion" aria-hidden="true"
        style={{ left: preview.markerX, top: preview.top, height: preview.height }}/>}
      <div className="session-tab-drag-preview" aria-hidden="true"
        style={{ left: Math.max(4, Math.min(preview.x + 14, window.innerWidth - 240)), top: Math.max(4, Math.min(preview.y + 15, window.innerHeight - 55)) }}>
        <span>{preview.name}</span>{preview.outside && <small>{tr(onDetach ? "拖到其他窗口标签栏合并，或松开分离" : "移回标签栏继续排序")}</small>}
      </div>
    </>, document.body)}
    {menu && menuSession && createPortal(<div className="context-menu session-tab-menu" style={{position:"fixed",left:Math.max(4,Math.min(menu.x,window.innerWidth-230)),top:Math.max(4,Math.min(menu.y,window.innerHeight-200))}}>
      {onReconnect&&canReconnect(menuSession)&&<button data-action="menu-reconnect" onClick={()=>{setMenu(null);onReconnect(menu.id);}}><RefreshCw size={13}/>{tr("重新连接")}</button>}
      {onMove&&!pendingIds?.has(menu.id)&&<>
        <button data-window-target="new" onClick={() => { const id=menu.id;setMenu(null);onMove(id,"new"); }}>{tr("分离到新窗口")}</button>
        {windows.map(w => <button key={w.id} data-window-target={w.id} onClick={() => { const id=menu.id;setMenu(null);onMove(id,w.id); }}>{w.id === "main" ? tr("合并回主窗口") : tr("移动到 {0}",w.title)}</button>)}
      </>}
    </div>,document.body)}
  </div>;
}
