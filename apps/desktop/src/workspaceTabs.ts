/** Tab order and ownership are keyed by the live session ID, never a saved host ID. */
export function reconcileTabIds(previous: readonly string[], live: readonly string[]): string[] {
  const allowed = new Set(live);
  const result = [...new Set(previous.filter(id => allowed.has(id)))];
  const seen = new Set(result);
  for (const id of live) if (!seen.has(id)) { seen.add(id); result.push(id); }
  return result;
}

/** Insert before an existing tab, or append when the anchor is null.
 * Reject stale anchors instead of unexpectedly moving the session. */
export function moveTabBefore(order: readonly string[], id: string, before: string | null): string[] {
  if (!order.includes(id) || id === before || (before !== null && !order.includes(before))) return [...order];
  const next = order.filter(value => value !== id);
  next.splice(before === null ? next.length : next.indexOf(before), 0, id);
  return next;
}

export type TabRect = { id: string; left: number; right: number };
export type StripRect = { left: number; right: number; top: number; bottom: number };
export const TAB_DRAG_THRESHOLD = 6;
export const TAB_EXIT_MARGIN = 36;

export function tabDropTarget(strip: StripRect, tabs: readonly TabRect[], id: string, x: number, y: number, viewport?: {width:number;height:number}) {
  // A pointer released outside the native source client must be hit-tested
  // against other windows even when it is within the local strip's hysteresis.
  const leftViewport = !!viewport && (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height);
  const outside = leftViewport || x < strip.left - TAB_EXIT_MARGIN || x > strip.right + TAB_EXIT_MARGIN
    || y < strip.top - TAB_EXIT_MARGIN || y > strip.bottom + TAB_EXIT_MARGIN;
  const others = tabs.filter(tab => tab.id !== id);
  const before = others.find(tab => x < (tab.left + tab.right) / 2);
  const marker = before?.left ?? others.at(-1)?.right ?? tabs.find(tab => tab.id === id)?.left ?? strip.left;
  return { outside, before: before?.id ?? null, markerX: Math.max(strip.left + 1, Math.min(strip.right - 1, marker)) };
}

/** M2 foundation: immutable ownership transaction model.
 * The native coordinator must complete the actual view move before committing
 * this model. No native windows are created by these pure functions. */
export type WorkbenchWindow = { id: string; tabs: readonly string[]; active: string | null };
export type WindowRegistry = { mainId: string; windows: readonly WorkbenchWindow[] };
export type MoveRequest = { sessionId: string; sourceId: string; targetId: string; before: string | null; createTarget?: boolean };

export function moveOwnedTab(registry: WindowRegistry, request: MoveRequest): WindowRegistry {
  const { sessionId, sourceId, targetId, before, createTarget } = request;
  const source = registry.windows.find(w => w.id === sourceId);
  const owners = registry.windows.filter(w => w.tabs.includes(sessionId));
  if (!source || owners.length !== 1 || owners[0].id !== sourceId) return registry;
  const existingTarget = registry.windows.find(w => w.id === targetId);
  if ((!existingTarget && (!createTarget || targetId === registry.mainId || !targetId || before !== null))
    || (existingTarget && createTarget)
    || (before !== null && !existingTarget?.tabs.includes(before))) return registry;
  if (sourceId === targetId) {
    const tabs = moveTabBefore(source.tabs, sessionId, before);
    return { ...registry, windows: registry.windows.map(w => w.id === sourceId ? { ...w, tabs } : w) };
  }
  const target = existingTarget ?? { id: targetId, tabs: [], active: null };
  const remaining = source.tabs.filter(id => id !== sessionId);
  const targetTabs = [...target.tabs];
  targetTabs.splice(before === null ? targetTabs.length : targetTabs.indexOf(before), 0, sessionId);
  const sourceNext = { ...source, tabs: remaining, active: source.active === sessionId
    ? remaining[Math.min(source.tabs.indexOf(sessionId), remaining.length - 1)] ?? null : source.active };
  const targetNext = { ...target, tabs: targetTabs, active: sessionId };
  const windows = registry.windows.map(w => w.id === sourceId ? sourceNext : w.id === targetId ? targetNext : w)
    .filter(w => w.id !== sourceId || w.id === registry.mainId || w.tabs.length > 0);
  if (!existingTarget) windows.push(targetNext);
  return { ...registry, windows };
}
