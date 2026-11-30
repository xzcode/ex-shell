const dirtyDrafts = new Set<string>();
const listeners = new Set<() => void>();
export function subscribeDirtyDrafts(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export function setDraftDirty(id: string, dirty: boolean) {
  if (dirty) dirtyDrafts.add(id);
  else dirtyDrafts.delete(id);
  listeners.forEach(listener => listener());
}
export function hasDirtyDrafts() {
  return dirtyDrafts.size > 0;
}
