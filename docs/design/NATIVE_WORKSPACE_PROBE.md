# Isolated native reparent feasibility probe

This is an optional development example, not the product's native workspace coordinator. It runs in a separate local Tauri application with no production AppState, credentials, SSH sessions or file operations. The production desktop executable does not enable the optional native-workspace-probe feature.

`cargo run --locked -p shell-ex --example workspace_reparent_probe --features native-workspace-probe`

Build the normal UI assets first (npm ci and npm run build under apps/desktop), and install the platform's Tauri prerequisites. The example creates two native windows and one child WebView with a local fixture. It moves that WebView eight times, checking the native parent and requiring the same JavaScript boot identity, monotonically increasing in-memory sequence and unchanged input value on the subsequent IPC call. A reload, parent mismatch, stalled response, or timeout fails the probe. No state is restored from disk or storage.

The dedicated Linux workflow runs the real GTK/WebKit path under Xvfb (X11). It does not prove Windows WebView2, macOS WKWebView, Wayland, focus/clipboard behavior, xterm parsing, session ownership, or production overlay geometry. Those still need dedicated native validation and actual workbench integration. Keep unstable multiwebview APIs out of the default build until the platform evidence supports the chosen architecture.

API reference: https://docs.rs/tauri/latest/tauri/webview/struct.Webview.html#method.reparent and https://docs.rs/tauri/latest/tauri/window/struct.Window.html#method.add_child

The first Linux attempt compiled successfully but timed out before the first observed IPC tick. The second iteration explicitly embeds the custom protocol assets, logs native window creation, page-load milestones and received IPC ticks, and uses the same fixture on the three hosted desktop runner platforms. Linux uses Xvfb with a window manager. A failed runner GUI environment is not evidence of application-level support or failure until the relevant event is observed.

Third iteration: use a unique embedded document path and verify its identity, enable the supported global Tauri API in the isolated fixture, inspect document and JavaScript state with native evaluation callbacks, and separate the initial IPC subscription from actual reparent calls. Each native move tests both a new invoke round trip and the same original Channel (ordered delivery). Report missing bridge, bad document, IPC errors, callback timeout and renderer reload separately. Windows captures the GUI executable's stdout/stderr using Start-Process with an explicit timeout. No production app permissions are changed by this fixture.

The third run caught an asset mismatch before any migration: the resolved document did not contain the fixture marker. The fourth iteration deliberately uses the normal desktop frontendDist and default generate_context macro, copies the two test-only fixture assets into the built dist directory, and clears configured initial windows in the isolated example. Run python scripts/prepare_workspace_probe.py after building the desktop UI and before compiling the example. No release workflow copies these files. The probe still requires genuine persistent DOM and ordered Channel evidence across all eight moves.

The fourth Linux run verified the fixture's embedded identity, but the first evaluation was attempted before page loading and its callback was dropped (channel closed). The next iteration retries transient document evaluation failures within a bounded startup window; any reported JS error, missing IPC or lost state still fails. This change is not a successful migration result.

The subsequent run loaded the correct document on macOS and Linux but exposed a missing optional global Tauri object. Changing `with_global_tauri` on an already-generated context does not embed the compile-time JavaScript bundle. Use the same locked `@tauri-apps/api/core` module as the product, bundled by the existing esbuild dependency. The product's macOS native lifecycle test already passed independently; the isolated probe is a narrower supplemental test.
