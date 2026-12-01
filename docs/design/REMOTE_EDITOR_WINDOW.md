# Standalone remote text editor

Reference: the supplied FinalShell screenshot shows a separate editor window, file/search controls and a tab for the opened remote file. Shell EX adopts this organization, not FinalShell's visual assets or local temporary-file scheme.

- Double-click or choose code/plain-text editing on an ordinary remote file to open the native editor window. Reuse one application-wide editor with multiple tabs; canonical path plus live SSH session ID deduplicates a document. A file on a different live session is independent even if its name/path is the same.
- Reuse Monaco syntax highlighting, undo/redo, selection, find/replace, and all current Shell EX themes. Save, save all, reload and save copy are explicit. Ctrl/Cmd+S saves, Ctrl/Cmd+Shift+S saves all. The native title and tab tooltip expose remote server/path, not a local temporary path.
- File content stays in memory. Use the existing UTF-8 text limits, atomic remote replacement, expected-version conflict checks and metadata preservation. A remote copy is created only at a missing path and does not change or clear the original draft. No automatic saving.
- The native editor can access only registered document IDs; it cannot open arbitrary SSH connections or use generic file/terminal/credential commands. Opening validates the ordinary live SSH session; sudo capabilities stay in the existing revocable inline editor. Disconnection does not discard drafts or silently rebind them to a new SSH session. Users can copy text or reconnect and reopen; save fails explicitly if the original session ended.
- Native close requests are routed to the editor for unsaved-change confirmation. Close only the document IDs shown in that confirmation, keeping any newly opened tab. Hide and reuse the native window after the last tab closes. Main application exit includes the detached editor in its confirmation. Ordinary file-list refresh remains explicit.
- This feature is independent of the experimental native workbench build flag. Existing browser preview and elevated editor retain the original modal. Native builds, browser regressions and real server saving must pass before release.

## Acceptance

The previous multi-workbench baseline 40501c6 passed native local-terminal lifecycle on all three platforms, real remote SSH SFTP/monitor and physical X11 drag/dock on Linux, and all 28 browser tests. The editor branch adds independent document registry and command-scope tests, a browser renderer fixture covering two same-name documents on different sessions, conflict retention, save copy and close confirmation, and an actual Linux native editor open/duplicate-open/keyboard/save/close check against the isolated SSH fixture. Run the integration workflow for the editor branch before release. No real user server or saved credential is used.

### Batch-save and close protection

Save all snapshots the currently dirty document IDs and serializes the batch. Duplicate save shortcuts, reloads, close requests and editor modifications cannot interrupt it. The result reports the successful and failed file counts; failed documents retain their drafts and show a separate error indicator even when inactive. Native close during a batch is rejected visibly, and can be retried after completion. Closing a confirmed document also removes its cached cursor position. The existing Playwright editor fixture now covers delayed saves, repeated shortcuts, native close during a batch and partial save failures. This change does not add automatic directory reloads or grant the standalone editor elevated privileges.
