# Independent server workspace windows

Status: design and integration plan; not shipped in v0.4.19.

## User interaction

- Each live SSH session tab, including repeated connections to the same saved host, has a context-menu action "Detach to new window". Drag-to-detach and drag-to-dock are required interactions using the same native lifecycle; the context-menu action is a keyboard-accessible alternative.
- Detach moves the entire server workspace: terminal, monitoring, files, and server-scoped tools. It must not create another SSH connection or merely open the read-only monitor.
- The detached window has a native title, resize/minimize/maximize controls and a "Dock to main window" action. Its native close button docks by default; disconnect is a separate confirmed action.
- Multiple server windows can coexist and operate independently. A detached tab is represented once in the main session list; clicking it focuses its window, not a duplicate terminal.
- Dock returns the same live workspace. Repeated detach/dock, closing a different tab, and switching the main window's active tab cannot mutate another session's state.

## Architecture

The existing v0.4.19 implementation retains React component state per session ID in one main webview. A single React subtree cannot be moved to another native window by CSS or React keys.

Preferred development path: extract a session workspace into its own local Tauri child WebView and keep its identity stable. The main shell owns connection management, session inventory, settings, and global tools. The native coordinator owns one workspace WebView per session and moves it between the main native window and a separate native window with Tauri's WebView reparent API. This API requires the unstable multiwebview feature in the locked Tauri 2.x architecture and must be proven on all supported desktop targets before it becomes the default. If native reparenting cannot be supported reliably, use an explicit state/event handoff architecture instead; do not silently reconnect.

Use the live SSH session ID, never the saved host ID, as the unique key. Use an explicit lifecycle: docked -> detaching -> detached -> docking -> docked, with closing/error paths. Serialize per-session transitions, reject stale completions, and preserve the source workspace until a move has actually succeeded.

## Data and transport invariants

- Keep one SSH transport and one PTY per live session throughout window moves. No new ssh_connect, terminal reset, or reconnect on detach/dock.
- Route output to exactly one terminal consumer and retain ordered output acknowledgement. Keep xterm's parser, scrollback, selection and shell state in the same WebView if possible. Only the owning window sends input and resize.
- Preserve the ordinary file browser path, directory tree, cached rows, filters, selection and scroll positions. Preserve monitor snapshot/history/pause and Docker/tool state. Do not use tab switches as a reason to reload.
- Keep sudo authorization explicitly session-scoped. A window move must either preserve a securely scoped capability with the same owner or revoke it and report the privilege transition; never copy passwords or elevated data into a different session.
- Keep transfer queue, saved command templates and connection management globally owned; closing one workspace cannot stop unrelated jobs. Restrict secondary WebView IPC to its own authorized session and necessary shared operations. Do not expand the existing read-only monitor window's permissions.
- Main-window overlays must not be obscured by native child WebViews. Test focus, clipboard, editor drafts, native close handling and cleanup before enabling the feature.

## Implementation gates

1. Extract a reusable per-session workspace and a single-owner output/ack route; retain browser fallback.
2. Implement native workspace creation, placement, show/hide, reparent, dock, and failure rollback; wire tab actions and detached window title/controls.
3. Validate ordinary/elevated file ownership, transfer isolation, reconnect ownership, settings/theme synchronization, dirty drafts and global dialogs.
4. Real native acceptance on macOS, Windows and Linux: repeatedly detach/dock two sessions, type and resize during continuous output, confirm unchanged session identity and no duplicate output/ack, compare file/monitor state before and after, close windows in different orders. Existing CI and browser tests alone cannot certify native WebView reparenting.

Reference: https://docs.rs/tauri/latest/tauri/webview/struct.Webview.html (reparent, set_bounds, set_auto_resize); https://docs.rs/tauri/latest/tauri/window/struct.Window.html (add_child and async creation caveats).

## Tab drag interaction (V2)

- On primary-pointer press on the tab body, start a drag candidate (never on the close button). A movement threshold of 6 logical pixels prevents accidental movement from a normal click. Capture the pointer for the in-window phase.
- While the pointer stays within the tab-strip region, reorder by tab midpoints and show a narrow insertion marker. Support automatic scrolling at strip edges. Keep the selected terminal and its existing view alive.
- Outside the strip, use an approximately 36 logical-pixel vertical exit margin and hysteresis to distinguish intentional detachment from a reorder. Show a compact floating tab preview and a detach indicator. Release outside the docking zone commits detachment; moving back inside before release restores reorder behavior. Escape cancels. No remote connection or window creation on a mere hover. Distances are initial tunable defaults, not user-facing settings.
- On successful detach, show the same workspace in a native window positioned near the pointer, clamped to the destination display work area. Retain an original docking index and a main-window session-list representation with a detached indicator; clicking it focuses the existing detached window. Multiple windows may remain detached. The last docked tab may detach; the main shell stays open.
- The detached title/drag handle supports normal window movement. Dropping it in the main window's tab strip (or another supported Shell EX docking target) shows a docking highlight and insertion marker and docks the workspace. The explicit Dock button and native close-to-dock action remain available when platform window dragging does not expose a usable drop event. Native close is not an implicit SSH disconnect. Disconnect remains a separate confirmed command.
- Convert pointer, monitor and native-window bounds consistently for mixed DPI and multi-display setups (including negative screen coordinates). Use the actual pointer-up position and native hit-testing for final docking; do not infer target from a stale renderer position. Cross-window dragging requires native platform validation, especially Wayland.
- Keep the source visible until the destination has been created and ownership transferred; show a short transition indicator and serialize duplicate requests. If native creation, move or docking fails, restore source ownership, placement and focus, and show the error. Never recreate SSH to recover from a UI move.

Acceptance: ordinary click selects, horizontal drag reorders, dragging just outside does not accidentally detach, deliberate drag/release detaches, dragging back before release cancels detach, Escape cancels, drop at a target index docks, native close docks, two detached sessions remain independent, detach/dock preserves terminal output, remote directory, monitor samples and active tools, and repeated moves do not duplicate IPC consumers. Test macOS, Windows and Linux, including mixed DPI/multiple screens and overlay menus. A separate disconnect action closes only its own session.
