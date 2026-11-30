# Independent server workspace windows

Status: design and integration plan; not shipped in v0.4.19.

## User interaction

- Each live SSH session tab, including repeated connections to the same saved host, has a context-menu action "Detach to new window". Drag-to-detach is a subsequent interaction using the same operation.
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
