use super::AppState;
use serde::{Deserialize, Serialize};
use shell_ex_core::{
    error::{AppError, Result},
    monitor::MonitorSnapshot,
};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "monitor";

#[derive(Clone, Serialize, Deserialize)]
pub struct MonitorSession {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    address: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorContext {
    session: Option<MonitorSession>,
    #[serde(default)]
    session_ids: Vec<String>,
    theme: String,
    monitor_interval: u32,
    language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_window: Option<String>,
}

impl MonitorContext {
    #[cfg(feature = "native-workbench")]
    pub(crate) fn for_workbench(
        owner_window: String,
        session: Option<(String, String, Option<String>)>,
        session_ids: Vec<String>,
        settings: &shell_ex_core::models::AppSettings,
        language: String,
    ) -> Self {
        Self {
            session: session.map(|(id, name, address)| MonitorSession { id, name, address }),
            session_ids,
            theme: settings.theme.clone(),
            monitor_interval: settings.monitor_interval,
            language,
            owner_window: Some(owner_window),
        }
    }

    fn validate(&self) -> Result<()> {
        if !shell_ex_core::models::is_supported_theme(&self.theme)
            || !["zh-CN", "en"].contains(&self.language.as_str())
            || !(2..=60).contains(&self.monitor_interval)
            || self
                .session_ids
                .iter()
                .any(|id| id.is_empty() || id.len() > 128)
            || self
                .session
                .as_ref()
                .is_some_and(|s| s.id.is_empty() || s.id.len() > 128 || s.name.len() > 4096)
        {
            return Err(AppError::new(
                "INVALID_MONITOR_CONTEXT",
                "Invalid monitor window context",
            ));
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct DetachedState {
    context: Mutex<Option<MonitorContext>>,
    gate: tokio::sync::Mutex<()>,
}

impl DetachedState {
    #[cfg(feature = "native-workbench")]
    pub(crate) fn belongs_to(&self, owner: &str) -> Result<bool> {
        Ok(self
            .context
            .lock()
            .map_err(AppError::internal)?
            .as_ref()
            .and_then(|context| context.owner_window.as_deref())
            == Some(owner))
    }
    fn update_active(&self, context: MonitorContext) -> Result<()> {
        context.validate()?;
        let mut current = self.context.lock().map_err(AppError::internal)?;
        // In-flight updates must not reopen a monitor which has been docked.
        if current.is_some() {
            *current = Some(context);
        }
        Ok(())
    }

    pub fn clear(&self) {
        if let Ok(mut value) = self.context.lock() {
            *value = None;
        }
    }
}

// Application-defined commands are otherwise available to every local webview.
// The detached monitor has read-only access to its selected SSH session, no
// terminal, credential, filesystem, transfer or process-mutation commands.
pub fn command_allowed(label: &str, command: &str) -> bool {
    label == "main"
        || (label == LABEL
            && matches!(
                command,
                "monitor_window_context"
                    | "monitor_window_snapshot"
                    | "monitor_window_dock"
                    | "native_clipboard_write_text"
            ))
}

#[tauri::command]
pub async fn monitor_window_open(
    app: AppHandle,
    state: State<'_, AppState>,
    context: MonitorContext,
) -> Result<()> {
    let _guard = state.detached_monitor.gate.lock().await;
    context.validate()?;
    *state
        .detached_monitor
        .context
        .lock()
        .map_err(AppError::internal)? = Some(context);
    if let Some(window) = app.get_webview_window(LABEL) {
        if let Err(error) = window.show() {
            state.detached_monitor.clear();
            return Err(AppError::internal(error));
        }
        // Focus is best-effort: the window is open even if the OS denies focus.
        let _ = window.set_focus();
        return Ok(());
    }
    // Tauri's async command avoids creating WebView2 windows in a synchronous
    // IPC event handler, which can deadlock on Windows.
    let result = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html".into()))
        .title("EX Shell · Monitor")
        .inner_size(560.0, 760.0)
        .min_inner_size(340.0, 420.0)
        .resizable(true)
        .build();
    match result {
        Ok(_) => Ok(()),
        Err(error) => {
            state.detached_monitor.clear();
            Err(AppError::internal(error))
        }
    }
}

#[tauri::command]
pub async fn monitor_window_update(
    app: AppHandle,
    state: State<'_, AppState>,
    context: MonitorContext,
) -> Result<()> {
    let _guard = state.detached_monitor.gate.lock().await;
    if app.get_webview_window(LABEL).is_some() {
        state.detached_monitor.update_active(context)?;
    }
    Ok(())
}

#[tauri::command]
pub fn monitor_window_is_open(app: AppHandle, state: State<'_, AppState>) -> Result<bool> {
    Ok(app.get_webview_window(LABEL).is_some()
        && state
            .detached_monitor
            .context
            .lock()
            .map_err(AppError::internal)?
            .is_some())
}

#[tauri::command]
pub fn monitor_window_context(state: State<'_, AppState>) -> Result<Option<MonitorContext>> {
    current_context(&state)
}

fn current_context(state: &AppState) -> Result<Option<MonitorContext>> {
    let context = state
        .detached_monitor
        .context
        .lock()
        .map_err(AppError::internal)?
        .clone();
    #[cfg(feature = "native-workbench")]
    if let Some(current) = &context {
        if let Some(owner) = &current.owner_window {
            return state.workbenches.monitor_context(
                owner,
                &state.store.settings()?,
                current.language.clone(),
            );
        }
    }
    Ok(context)
}

#[tauri::command]
pub async fn monitor_window_snapshot(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<MonitorSnapshot> {
    let current = current_context(&state)?;
    if !current
        .and_then(|c| c.session)
        .is_some_and(|s| s.id == session_id)
    {
        return Err(AppError::new(
            "MONITOR_SESSION_CHANGED",
            "The monitored session has changed or closed",
        ));
    }
    state.monitor.snapshot(&session_id).await
}

#[tauri::command]
pub async fn monitor_window_dock(app: AppHandle, state: State<'_, AppState>) -> Result<()> {
    let _guard = state.detached_monitor.gate.lock().await;
    hide_and_dock(&app, &state.detached_monitor)
}

/// Keep the webview alive while resolving its IPC response. Destroying the
/// calling webview (or an in-flight telemetry callback) can crash AppKit/WKWebView.
pub fn hide_and_dock(app: &AppHandle, state: &DetachedState) -> Result<()> {
    if let Some(window) = app.get_webview_window(LABEL) {
        window.hide().map_err(AppError::internal)?;
    }
    let owner = state
        .context
        .lock()
        .map_err(AppError::internal)?
        .as_ref()
        .and_then(|context| context.owner_window.clone());
    state.clear();
    if let Some(main) = app.get_webview_window(owner.as_deref().unwrap_or("main")) {
        let _ = main.set_focus();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delayed_context_update_does_not_reactivate_docked_window() {
        let state = DetachedState::default();
        let context = MonitorContext {
            session: Some(MonitorSession {
                id: "fixture".into(),
                name: "Host".into(),
                address: Some("192.0.2.10".into()),
            }),
            session_ids: vec!["fixture".into()],
            theme: "black".into(),
            monitor_interval: 3,
            language: "en".into(),
            owner_window: None,
        };
        *state.context.lock().unwrap() = Some(context.clone());
        state.update_active(context.clone()).unwrap();
        assert!(state.context.lock().unwrap().is_some());
        state.clear();
        state.update_active(context.clone()).unwrap();
        assert!(state.context.lock().unwrap().is_none());
        *state.context.lock().unwrap() = Some(context.clone());
        assert!(state.context.lock().unwrap().is_some());
        state.clear();
        assert!(state.context.lock().unwrap().is_none());
    }

    #[test]
    fn detached_monitor_only_allows_read_only_commands_and_docking() {
        for cmd in [
            "monitor_window_context",
            "monitor_window_snapshot",
            "monitor_window_dock",
            "native_clipboard_write_text",
        ] {
            assert!(command_allowed(LABEL, cmd));
        }
        for cmd in [
            "native_clipboard_read_text",
            "hosts_list",
            "host_secret_status",
            "host_save",
            "terminal_write",
            "sftp_remove_tree",
            "process_signal",
            "monitor_snapshot",
            "session_close",
            "monitor_window_open",
            "monitor_window_update",
        ] {
            assert!(!command_allowed(LABEL, cmd), "{cmd}");
            assert!(command_allowed("main", cmd));
        }
        assert!(!command_allowed("other", "monitor_window_snapshot"));
    }
}
