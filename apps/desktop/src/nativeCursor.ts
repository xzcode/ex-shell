import { useEffect, type RefObject } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api, native } from "./api";

// AppKit can ask both a child WKWebView and its underlying host to set
// NSCursor (wry#1763). Mirror the child's CSS cursor on the covered region
// of the underlying renderer, without changing keyboard focus or hit testing.
const CURSORS = new Set([
  "auto", "default", "pointer", "text", "vertical-text", "not-allowed",
  "wait", "progress", "crosshair", "move", "grab", "grabbing", "col-resize",
  "row-resize", "ew-resize", "ns-resize", "nesw-resize", "nwse-resize",
  "e-resize", "w-resize", "n-resize", "s-resize", "ne-resize", "nw-resize",
  "se-resize", "sw-resize", "all-scroll", "help", "context-menu", "cell",
  "copy", "alias", "no-drop", "zoom-in", "zoom-out",
]);
const macNative = native && (/^Mac/i.test(navigator.platform) || /Macintosh/.test(navigator.userAgent));
const EVENT = "workspace-native-cursor";
type Sample = { cursor: string; x: number; y: number };
type Mirror = { sourceId: string; cursor: string };

export function cursorAt(element: Element): string {
  const cursor = getComputedStyle(element).cursor;
  if (cursor === "auto" && element.closest("textarea, input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]):not([type=reset]), [contenteditable=true]")) {
    return "text";
  }
  // Custom URL cursors are deliberately not transferred between webviews.
  return CURSORS.has(cursor) ? cursor : "auto";
}

/** Report transitions only; coalesce high-frequency pointer events and
 * keep at most one IPC call outstanding. No timers or forced focus. */
export function useNativeCursorReporter(enabled: boolean, windowId?: string, scope?: string) {
  useEffect(() => {
    if (!macNative || !enabled || !windowId) return;
    let disposed = false, frame = 0, inFlight = false;
    let last = "", point: { x: number; y: number } | null = null;
    let queued: Sample | null = null;
    function flush() {
      if (disposed || inFlight || !queued) return;
      const next = queued;
      queued = null;
      inFlight = true;
      void api<boolean>("workspace_native_cursor", { windowId, ...next })
        .then(accepted => { if (!accepted && last === next.cursor) last = ""; })
        .catch(() => { if (last === next.cursor) last = ""; })
        .finally(() => { inFlight = false; flush(); });
    }
    function sample() {
      frame = 0;
      if (disposed || !point) return;
      const target = document.elementFromPoint(point.x, point.y);
      // The secondary terminal owns its native rectangle. The primary's
      // placeholder must never compete with it.
      if (!target || target.closest(".native-split-gap")) { last = ""; queued = null; return; }
      const cursor = cursorAt(target);
      if (last === cursor) return;
      last = cursor;
      queued = { cursor, ...point };
      flush();
    }
    function schedule() { if (!disposed && !frame) frame = requestAnimationFrame(sample); }
    function move(event: PointerEvent) {
      if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
      point = { x: event.clientX, y: event.clientY };
      schedule();
    }
    function leave(event: PointerEvent) {
      if (event.relatedTarget) return;
      point = null; last = ""; queued = null;
    }
    for (const event of ["pointermove", "pointerover", "pointerdown", "pointerup"] as const)
      document.addEventListener(event, move, true);
    document.addEventListener("pointerout", leave, true);
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    return () => {
      disposed = true; queued = null; cancelAnimationFrame(frame);
      for (const event of ["pointermove", "pointerover", "pointerdown", "pointerup"] as const)
        document.removeEventListener(event, move, true);
      document.removeEventListener("pointerout", leave, true);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
    };
  }, [enabled, windowId, scope]);
}

/** Only the noninteractive underlay is updated. Shell tabs, inputs, modal
 * controls and the real file/terminal DOM keep their own cursor styles. */
export function useNativeCursorMirror(
  target: RefObject<HTMLDivElement | null>, enabled: boolean, primaryId?: string | null,
  secondaryId?: string | null,
) {
  useEffect(() => {
    if (!macNative || !enabled || !primaryId || !target.current) return;
    const element = target.current;
    let disposed = false, unlisten: (() => void) | undefined;
    void getCurrentWebview().listen<Mirror>(EVENT, ({ payload }) => {
      if (disposed || !CURSORS.has(payload.cursor) ||
          (payload.sourceId !== primaryId && payload.sourceId !== secondaryId)) return;
      if (element.style.cursor !== payload.cursor) element.style.cursor = payload.cursor;
    }).then(stop => {
      if (disposed) stop(); else unlisten = stop;
    }).catch(() => { /* ordinary CSS cursors remain the fallback */ });
    return () => {
      disposed = true; unlisten?.(); element.style.removeProperty("cursor");
    };
  }, [target, enabled, primaryId, secondaryId]);
}
