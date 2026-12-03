# Multi-window, multi-tab server workbenches (V3)

Status: design and integration plan; full workspace detachment is not shipped in v0.4.20.

Reference: the user-provided FinalShell screenshot dated 2026-11-30 shows two native windows, each with its own folder/connection entry, tab strip, plus button, left monitor and terminal. Adopt this window organization, not FinalShell's colors, icons or styling. The screenshot establishes layout only; the interactions below are EX Shell design decisions.

## User interaction

- Each live SSH session tab, including repeated connections to the same saved host, has a context-menu action "Detach to new window". Drag-to-detach and drag-to-dock are required interactions using the same native lifecycle; the context-menu action is a keyboard-accessible alternative.
- Detach moves the entire server workspace: terminal, monitoring, files, and server-scoped tools. It must not create another SSH connection or merely open the read-only monitor.
- Each native workbench is a full window, with the existing EX Shell connection-manager table entry, multi-tab strip and plus button, native window controls, left monitor, terminal and bottom tools. The original shell is the main window for application lifetime only; secondary windows are equivalent session containers.
- Each window can open new independent SSH or local sessions directly into its own tab group using the shared saved connection catalog. The same saved host may be opened in multiple windows, with distinct live session IDs.
- Every live session occupies exactly one window tab strip. Remove the old placeholder/duplicate detached tab in the source strip. An optional global window/session navigator may focus its owning window without creating a second terminal.
- Drag individual tabs between any two workbench windows, reorder within either window, or release outside existing workbench tab strips to create a new full workbench. Dock actions return one tab, or optionally all tabs in a window, to the main window. Native close of a nonempty secondary window defaults to docking its tabs to main; explicit disconnect and application exit remain separate confirmed operations. Automatically dispose an empty secondary window only after a successful move. The main shell stays open when empty.
- Dock returns the same live workspace. Repeated detach/dock, closing a different tab, and switching the main window's active tab cannot mutate another session's state.

## Architecture

The existing v0.4.19 implementation retains React component state per session ID in one main webview. A single React subtree cannot be moved to another native window by CSS or React keys.

Preferred development path: extract a session workspace into its own local Tauri child WebView and keep its identity stable. An application-wide coordinator owns the connection catalog, SSH/session inventory, settings and global tools. Each native window owns its own ordered tab group, active session, layout geometry, and connection-manager UI. Keep a unique session-to-window ownership registry and one workspace WebView per session; move that WebView between any workbench native windows with Tauri's WebView reparent API. This API requires the unstable multiwebview feature in the locked Tauri 2.x architecture and must be proven on all supported desktop targets before it becomes the default. If native reparenting cannot be supported reliably, use an explicit state/event handoff architecture instead; do not silently reconnect.

Use the live SSH session ID, never the saved host ID, as the unique key. Model a window as `{ windowId, orderedSessionIds, activeSessionId, layout }`. A live session belongs to exactly one window. Use an explicit ownership lifecycle: attached(source) -> moving(source,target) -> attached(target), with closing/error paths. Serialize per-session transitions, reject stale completions, and preserve the source workspace until a move has actually succeeded. Creating an SSH session records the initiating window as its destination, even if another window is focused before authentication completes.

## Data and transport invariants

- Keep one SSH transport and one PTY per live session throughout window moves. No new ssh_connect, terminal reset, or reconnect on detach/dock.
- Route output to exactly one terminal consumer and retain ordered output acknowledgement. Keep xterm's parser, scrollback, selection and shell state in the same WebView if possible. Only the owning window sends input and resize.
- Preserve the ordinary file browser path, directory tree, cached rows, filters, selection and scroll positions. Preserve monitor snapshot/history/pause and Docker/tool state. Do not use tab switches as a reason to reload.
- Keep sudo authorization explicitly session-scoped. A window move must either preserve a securely scoped capability with the same owner or revoke it and report the privilege transition; never copy passwords or elevated data into a different session.
- Keep transfer queue, saved command templates, credentials, connection catalog and settings globally owned, with window-local UI views. New connections can be launched in any workbench. Closing one workspace cannot stop unrelated jobs. Restrict each workspace WebView's IPC to its own authorized session and necessary shared operations; authorize window-shell actions separately. Do not expand the existing read-only monitor window's permissions.
- Workbench-window overlays must not be obscured by native child WebViews. Test focus, clipboard, editor drafts, native close handling and cleanup before enabling the feature.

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
- On successful detach, show the same workspace in a new full native workbench positioned near the pointer, clamped to the destination display work area. Remove the transferred tab from the source strip and insert it exactly once into the destination strip. Retain the original docking index as optional placement metadata. The last tab may leave a window; an empty secondary window closes, whereas the main shell stays open.
- A window title bar moves the native window normally. Drag the individual tab body, rather than the whole window title, to transfer one session between window tab strips. The destination highlights its insertion point. An explicit Move to window / Dock to main action is available as a fallback where a platform does not expose usable cross-window pointer/drop events. Native close is not an implicit SSH disconnect. Disconnect remains a separate confirmed command.
- Convert pointer, monitor and native-window bounds consistently for mixed DPI and multi-display setups (including negative screen coordinates). Use the actual pointer-up position and native hit-testing for final docking; do not infer target from a stale renderer position. Cross-window dragging requires native platform validation, especially Wayland.
- Keep the source visible until the destination has been created and ownership transferred; show a short transition indicator and serialize duplicate requests. If native creation, move or docking fails, restore source ownership, placement and focus, and show the error. Never recreate SSH to recover from a UI move.

Acceptance: ordinary click selects, horizontal drag reorders, dragging just outside does not accidentally detach, deliberate drag/release detaches, dragging back before release cancels detach, Escape cancels, drop at a target index docks, native close docks, two detached sessions remain independent, detach/dock preserves terminal output, remote directory, monitor samples and active tools, and repeated moves do not duplicate IPC consumers. Test macOS, Windows and Linux, including mixed DPI/multiple screens and overlay menus. A separate disconnect action closes only its own session.

## Full workbench acceptance (V3)

- Split a window containing A/B into window 1 containing A and window 2 containing B. Open C using window 2's plus button and D using window 1's connection manager. Verify window 1 owns A/D and window 2 owns B/C; the shared connection catalog remains consistent.
- Move B into window 1 between A and D, leaving C and its workbench open. Move C into window 1; window 2 becomes empty and closes only after successful transfer. The original main window remains available when its last tab is moved out.
- Native close of a populated secondary window docks its sessions as a group by default without a reconnect, preserves the order of moved tabs, and never disconnects sessions in another window. A failed move leaves the original window and tab ownership unchanged.
- All workbenches retain existing EX Shell title bars, gray/black/soft-white and other supported themes, approved monitor fill colors, capacity display, table-style connection manager and nonselectable chrome. Window geometry and active tab are independent; application-wide settings remain shared. Validate full lifecycle on macOS, Windows and Linux, including multiple displays. No fixed product-level window-count cap; native resource limits still apply.

## Implementation checkpoint — M1

The initial integration branch includes the verified monitor text-selection fix and v0.4.20 baseline. The single-window tab strip now uses an independent, session-ID-keyed order; mouse drag with a 6px threshold, insertion indicator, edge scrolling, Escape/outside cancellation and keyboard reorder. Reordering does not change selected session or remount the terminal/file/monitor views. Persisted workspace restore uses the displayed host order. Outside drops intentionally cancel in M1: no native detachment is exposed until the window coordinator and native ownership transfer are implemented. The pure window ownership transaction model and unit tests are M2 groundwork, not a native coordinator. Native workbench creation, cross-window ownership/IPC, drag-out and drag-back remain pending. Browser tests alone are insufficient to verify native reparenting.

## Experimental native integration

A separate native-workbench Cargo feature now wires a native ownership registry, session-specific child WebViews, full App connection-manager shells in each native window, tab movement requests and scoped terminal channels. It is not enabled in the normal desktop build. Frontend state is kept in each session WebView; moving a view does not deliberately reconnect. Native window migration, platform hit-testing, focus, security and actual remote acceptance remain gated on verified runs. The experimental path includes reconnect-source ownership checks and preserves its original tab slot, but does not yet expose the original terminal split or separate read-only-monitor controls; these must not be lost in a production release. Native closing and moving share a serialized transaction gate, and deactivating an elevated workspace with a dirty editor is rejected. Native close moves secondary-window tabs to main. Ordinary unsaved file editors are retained when inactive; elevated capability revocation remains subject to the previous policy. The native test and browser integration evidence must precede M5/M6.

### Existing feature compatibility

The native workbench path now retains horizontal/vertical **terminal-only** splitting: the primary view retains its monitor and file pane, reports a reserved terminal rectangle and the native coordinator positions the secondary session WebView there. The secondary renderer is hidden when a shell or primary modal would otherwise be occluded. Both terminal instances remain mounted. The existing app-wide read-only detached monitor is available from any active workbench; it follows the active connected SSH session in the workbench that opened it, not an arbitrary caller-supplied ID. Opening it from another workbench transfers its ownership. Ordinary and native workbench shells and session renderers use WebView-label capabilities rather than inheriting shell-only actions through a window match. Native acceptance, particularly z-order, focus and IPC after migration, remains mandatory before enabling by default.

### Native product acceptance entry point

The opt-in native-workbench-smoke build runs the actual desktop product with a separate identifier and a required existing empty temporary data directory. It uses actual local PTYs, the actual connection manager and tab menus, and checks output markers before/after native detach/dock, opens a third terminal in the secondary workbench, verifies one-owner registry state, closes the secondary native window and checks terminal split placement. It must preserve the same renderer boot marker and terminal delivery channel; no production data or remote credentials are used. This is separate from the standalone migration probe. Browser fixtures and this local-PTY lifecycle do not substitute for actual remote SSH/file/monitor drag-and-drop acceptance on each platform.

### Browser coverage of the opt-in renderer path

The native-shell and session-renderer browser fixtures use a mocked Tauri IPC bridge. They check shell window-target menu requests, geometry blocking under shell dialogs, split request wiring, and that changing a session's parent window ID keeps the actual mounted terminal DOM, ordinary file navigation and cached monitor data. The fixtures are not evidence of real OS reparent or IPC-channel behavior; those remain covered by the separate native workflows.

### 2026-12-01 native acceptance update

The macOS actual-product PTY lifecycle test passed at 227c271: three native terminals, unchanged renderer across detach/dock, continued output, secondary-window close and split. Linux and Windows reached the main UI but timed out before local PTY registration. The smoke harness previously waited for any enabled utility button; the Help buttons may be enabled before the local-terminal action. Wait for the actual local action to be enabled, and report the route registry and toast text on failure. The browser UI run was separately blocked by a font-package mirror outage, not a recorded test assertion. Continue functional tests after a bounded retry of the optional screenshot font installation. Remote SSH and physical cross-window pointer acceptance are still outstanding.

The drag-release IPC now includes the actual pointer-up viewport coordinates. Convert to physical desktop coordinates using the source native origin and scale before acquiring the mutation gate. Avoid docking to a strip underneath the focused source window; overlapping ambiguous destinations require the explicit Move to window action instead of selecting an arbitrary window. Browser coverage asserts that the captured release location reaches the native command. Real mixed-DPI and cross-window pointer testing remains required.

### Native SSH and physical drag gate

The Linux X11 job now runs the actual smoke binary within the existing loopback sshd/temporary key-agent fixture, with a 3000x1200 virtual display and Openbox. It opens two real SSH sessions via the product's shared saved-host UI, navigates to different fixture directories, pauses and captures the second monitor chart, writes terminal markers, and uses xdotool OS mouse events to tear off and dock the tab at a target insertion index. The fixture verifies the original renderer, SSH session, file list and cached curve survive the move, and that the empty secondary window is removed. This is an added release gate; it does not claim physical macOS/Windows drag or Wayland coverage. No production credentials or external servers are used.

### 2026-12-01 native lifecycle gate update

At c11666e, the local-terminal native lifecycle succeeded on all three OSes (including Windows WebView2). The same commit passed the core suite and 27 browser UI tests. Linux also connected a real remote SSH session and displayed Linux telemetry, but the remote fixture timed out at its first directory navigation before the physical drag. The subsequent change invalidates stale SFTP requests synchronously when navigation is submitted, preserves unsent path edits during canonicalization, and submits the actual form value. It exposes the last successfully loaded path to distinguish loaded directory state from input text. The native fixture now waits for initial SFTP readiness and requires the exact loaded directory; browser coverage delays the original home resolution until after another directory has loaded. These fixes need revalidation; the actual remote tear-off/docking gate has not yet passed.

### v0.4.21 production release candidate

The normal desktop build now selects the native workbench feature by default. A no-default-features compatibility build remains available and is checked separately. Drag release placement uses the captured physical point and the destination monitor work area and scale, including negative coordinates and a window larger than the available area. The shell reissues child layout when device pixel ratio changes, even when CSS geometry has not changed. Native lifecycle tests run on all three OS runners; actual physical mouse tear-off/dock with real SSH is covered on Linux X11. Mixed-DPI geometry is covered by deterministic tests, not a claim of physical mixed-DPI hardware or Wayland acceptance. Use explicit Move to window when the compositor does not support reliable cross-window drag. Release packaging is gated by successful exact-commit core/UI and native integration workflows.

### Post-v0.4.21 docking recovery

A reported tear-off/docking issue is addressed by explicitly exposing Merge back to main window in secondary workbenches and their tab context menus. Dragging uses the entire destination tab bar as a drop area; a release outside the source client is routed to native hit testing even inside the former 36px hysteresis. Capture begins on primary tab press and is retained across focus loss only while the WebView confirms pointer capture. A missed drop of the only tab in a secondary window does not create another equivalent window. The existing live-session reparenting transaction, rollback and capability ownership are retained. Native lifecycle smoke now uses the visible merge button on each OS; physical Linux X11 drag remains a separate test. Physical macOS/Windows multi-monitor pointer delivery still requires device verification. No change to the published v0.4.21 release.

### Welcome and pending connection UX (v0.4.22)

Both standard and native shells use the pinned product logo, centered welcome actions, feature cards and actual locally recorded recent hosts. Manual connections create window-local pending UI tabs before probe/authentication, close the manager immediately, expose stage messages and retain failures with retry/edit/close. Pending tab IDs are never passed as live SSH session IDs. Pending tabs are not movable until a successful native registration. Authentication/handshake jobs run serially per shell to avoid competing credential prompts; users may enqueue further connections or select existing sessions. Retry retains the pending ID and reloads the saved host configuration. Abort clears matching prompts/challenges and discards a late connection by closing its actual session; the existing SSH IPC cannot be interrupted during every network operation. A successful background registration does not select over a different live tab. Actual session state, terminal delivery, host-key verification and sudo ownership stay in the existing coordinator.

The first live session is always given a native active slot even when its attempt completed behind another selected pending tab. Closing the selected pending tab reveals an existing live session or the nearest remaining pending attempt. Explicit live activation cannot clear a newer pending selection when an IPC response arrives late. The pending-connection browser fixture covers delayed probe and handshake, a queued cancellation, failure/retry with the same pending ID, background success without focus theft, and closing a connection that succeeds after cancellation.

### v0.4.22 release verification

Development commit `01f71921a8a2135d8cf72a1362329720111a7853` passed Verify (46596964039) and Native workbench integration (46596964047, including the successful macOS retry). The versioned master commit is subject to the exact-source release gate and three-platform packaging. Physical macOS/Windows mixed-DPI docking and Wayland remain device acceptance items, not claims established by browser fixtures or native local PTY tests.

### v0.4.23 workbench fixes (development)

Use pinned EX Brand V1.0 artwork in the shell title, welcome screen and About. Detached macOS windows use the same integrated title bar and scoped dragging capability as main. Child bounds are applied atomically and clamped below the tab bar. Native reconnect requests derive the session and owning shell from the trusted renderer label; that shell runs the existing SSH trust and credential workflow. A reconnect overlays its original tab until success, when the native registry replaces the old disconnected session in its existing slot, closes its old renderer, and preserves unrelated sessions. Failed or cancelled attempts retain the old slot. Physical macOS acceptance remains separate from automated native smoke tests.

The reconnect regression fixture checks failed retries keep the original ID/slot, then replace just that session on success. The Linux native fixture ends a real isolated SSH shell, clicks its reconnect banner, verifies the slot count/order and writes to the replacement terminal. The native lifecycle fixture checks detached child positioning against its toolbar geometry.

Reconnect requests from the child renderer are now queued natively in the owning window's registry and consumed once by that window's normal snapshot loop. This avoids trusting renderer-supplied cross-window events or losing a reconnect click before the shell sees the terminal's latest disconnect status. Removed/replaced session IDs are cleared from the queue.

### Editable terminal paste preview and monitor endpoint

All explicit terminal paste paths (menu, shortcut, selected text, DOM paste) open a local editable textarea preview for single or multiple lines. Only confirmed edited content enters the existing xterm paste pipeline; cancelling, switching tabs or disconnecting never sends it. Full text is scrollable; the old multiline-only setting is retained in stored preferences for compatibility but is no longer a user-facing toggle. macOS uses fixed `/usr/bin/pbpaste` and `/usr/bin/pbcopy` subprocesses without shell evaluation, with clipboard text passed through stdin/stdout only. No clipboard polling or OSC 52 access. Read authorization is limited to visible registered terminal views in native mode; the detached monitor may copy its address but cannot read clipboard content. The other platforms retain their existing WebView clipboard path. Monitoring carries the configured SSH endpoint with each transport, rather than substituting the remote OS hostname.

### Terminal bottom-edge clipping

The pinned xterm FitAddon measures its parent computed CSS height and subtracts terminal-element padding only. A border-box parent with padding overstates the row budget. Move gutters outside the measured host, coalesce layout fits on animation frames, refit on visibility, dimensions, fonts and DPI changes, and report actual changed PTY dimensions. Preserve history position unless already at the live bottom. The bottom tools panel may shrink in short windows instead of pushing the terminal outside the workbench. Browser regression checks the actual xterm row and screen bounds at several heights and after hiding/restoring tools. Paste preview takes focus and handles Escape before xterm can consume the key.

Linux Wry's GTK fixed-parent `bounds()` implementation returns the allocated size without child position. The Linux native smoke therefore verifies that the merge toolbar can be physically clicked via X11 and that session ownership actually moves; the other platforms retain their native child-position check. This is an acceptance-method change, not an assertion that the Linux toolbar is already fixed.

### v0.4.23 release verification

Development source `4a653a205520397a172ddab5c6edfcae5a4f4e9c` passed Verify (46848809551) and Native workbench integration (46848809555), including the Linux X11 physical toolbar hit-target and real isolated SSH reconnect checks. Versioned master must pass the exact-source release gate again before installers can be published. macOS physical multi-display acceptance remains a separate device check.

### Prepared workbench handoff

New native renderers stay hidden, are allocated the real viewport where available, and acknowledge terminal initialization plus event subscription before the coordinator commits their tab. A bounded preparation wait releases the native mutation gate so existing tabs remain selectable. A connection guard prevents moving the staging window. Selection generation protects against a late registration stealing an explicitly selected live tab. During ordinary live-tab switching, present the target before hiding the old child. Monitor layout visibility is independent from sampling: inactive full-workbench renderers keep their monitor footprint and per-session cached telemetry while suspending collectors. Explicit monitor hide, detached monitor and terminal-only split behavior remain unchanged. Actual visual latency must still be verified on the target device.

The shell retains a noninteractive copy of its connecting/welcome placeholder until the unblocked native viewport layout is acknowledged for the selected live tab. Regression fixtures delay that acknowledgement and assert the placeholder remains visible, then verify inactive monitor and terminal rectangles stay unchanged with retained telemetry. Native lifecycle smoke rejects a registered local tab without the renderer-ready acknowledgement. Staged routes are not counted as committed tabs.
