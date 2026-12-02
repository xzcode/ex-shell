import ReactDOM from "react-dom/client";
import { lazy, Suspense } from "react";
const EditorWindow = lazy(() => import("./EditorWindow"));
import App from "./App";
import { DetachedMonitor } from "./DetachedMonitor";
import { api, native } from "./api";
import { NativeSessionWorkspace } from "./NativeWorkbench";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./styles.css";
// Suppress the browser/WebView context menu in every application window.
// Prevent only the native default; React and editor-specific context handlers
// continue receiving the event and can display their own menus.
document.addEventListener("contextmenu", (event) => event.preventDefault(), { capture: true });

const root = ReactDOM.createRoot(document.getElementById("root")!);
async function start() {
  const windowId = native ? getCurrentWindow().label : "main";
  const label = native ? getCurrentWebview().label : "main";
  if (label === "monitor") { root.render(<DetachedMonitor/>); return; }
  if (label === "remote-editor") {
    root.render(<Suspense fallback={<div className="native-view-loading">EX Shell</div>}><EditorWindow/></Suspense>);
    return;
  }
  if (label.startsWith("workspace-view-")) { root.render(<NativeSessionWorkspace/>); return; }
  if (native) {
    const enabled = await api<boolean>("workspace_enabled").catch(() => false);
    root.render(<App nativeWorkspaceMode={enabled === true} windowId={windowId}/>);
  } else root.render(<App/>);
}
void start();
