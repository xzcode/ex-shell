//! A shared native text editor. No local plaintext copies and no delegated sudo capability.
use super::AppState;
use serde::Serialize;
use shell_ex_core::{
    error::{AppError, Result},
    files::EditorFile,
};
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "remote-editor";

fn failure(message: impl Into<String>) -> AppError {
    AppError::new("EDITOR_WINDOW", message)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Document {
    id: String,
    session_id: String,
    host_name: String,
    path: String,
    plain_text: bool,
}

#[derive(Default)]
struct Registry {
    documents: Vec<Document>,
    active_id: Option<String>,
    close_requested: u64,
}
impl Registry {
    fn insert(&mut self, session_id: String, host_name: String, path: String, plain_text: bool) {
        let id = if let Some(existing) = self
            .documents
            .iter()
            .find(|doc| doc.session_id == session_id && doc.path == path)
        {
            existing.id.clone()
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            self.documents.push(Document {
                id: id.clone(),
                session_id,
                host_name,
                path,
                plain_text,
            });
            id
        };
        self.active_id = Some(id);
    }
    fn select(&mut self, id: &str) -> Result<()> {
        if !self.documents.iter().any(|doc| doc.id == id) {
            return Err(failure("Editor document is no longer open"));
        }
        self.active_id = Some(id.to_owned());
        Ok(())
    }
    fn remove(&mut self, ids: &[String]) {
        let active_index = self
            .active_id
            .as_ref()
            .and_then(|id| self.documents.iter().position(|doc| &doc.id == id));
        self.documents.retain(|doc| !ids.contains(&doc.id));
        if self.active_id.as_ref().is_some_and(|id| ids.contains(id)) {
            self.active_id = active_index
                .and_then(|index| {
                    self.documents
                        .get(index.min(self.documents.len().saturating_sub(1)))
                })
                .map(|doc| doc.id.clone());
        }
    }
    fn title(&self) -> String {
        self.documents
            .iter()
            .find(|doc| Some(&doc.id) == self.active_id.as_ref())
            .map_or_else(
                || "Shell EX · Editor".to_owned(),
                |doc| format!("Shell EX · {} · {}", doc.host_name, doc.path),
            )
    }
}

#[derive(Default)]
pub struct EditorState {
    registry: Mutex<Registry>,
    gate: tokio::sync::Mutex<()>,
}
impl EditorState {
    fn lock(&self) -> Result<MutexGuard<'_, Registry>> {
        self.registry.lock().map_err(AppError::internal)
    }
    fn document(&self, id: &str) -> Result<Document> {
        self.lock()?
            .documents
            .iter()
            .find(|doc| doc.id == id)
            .cloned()
            .ok_or_else(|| failure("Editor document is no longer open"))
    }
    pub fn request_close(&self) {
        if let Ok(mut registry) = self.lock() {
            registry.close_requested = registry.close_requested.wrapping_add(1);
        }
    }
    pub fn clear(&self) {
        if let Ok(mut registry) = self.lock() {
            registry.documents.clear();
            registry.active_id = None;
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorSnapshot {
    documents: Vec<Document>,
    active_id: Option<String>,
    close_requested: u64,
    theme: String,
}

// A detached editor may only use already registered document capabilities,
// not the generic SSH, SFTP, terminal, credential or file-management commands.
pub fn command_allowed(command: &str) -> bool {
    matches!(
        command,
        "editor_window_snapshot"
            | "editor_window_select"
            | "editor_window_read"
            | "editor_window_save"
            | "editor_window_save_copy"
            | "editor_window_close"
    )
}

fn update_title(app: &AppHandle, registry: &Registry) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.set_title(&registry.title());
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryChanged {
    session_id: String,
    directory: String,
}

fn remote_parent(path: &str) -> &str {
    match path.rsplit_once('/') {
        Some(("", _)) => "/",
        Some((parent, _)) => parent,
        None => ".",
    }
}

// Only report a confirmed write to the owning file renderer. A notification
// failure must not turn an already committed remote write into a save error.
async fn notify_directory_changed(
    app: &AppHandle,
    state: &AppState,
    session_id: &str,
    path: &str,
) {
    let Ok(directory) = state
        .files
        .canonicalize(session_id, remote_parent(path))
        .await
    else {
        return;
    };
    #[cfg(feature = "native-workbench")]
    let target = format!("{}{}", super::workspace_windows::VIEW_PREFIX, session_id);
    #[cfg(not(feature = "native-workbench"))]
    let target = "main".to_owned();
    let _ = app.emit_to(
        EventTarget::webview(target),
        "remote-editor-directory-changed",
        DirectoryChanged {
            session_id: session_id.to_owned(),
            directory,
        },
    );
}

#[tauri::command]
pub fn editor_window_enabled() -> bool {
    true
}

#[tauri::command]
pub fn editor_window_count(state: State<'_, AppState>) -> Result<usize> {
    Ok(state.editors.lock()?.documents.len())
}

#[tauri::command]
pub async fn editor_window_open(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    host_name: String,
    plain_text: bool,
) -> Result<()> {
    if host_name.len() > 4096 {
        return Err(failure("Invalid editor host name"));
    }
    // A sudo context is also a UUID, so verify against the ordinary SSH
    // registry rather than relying on an identifier format.
    state.ssh.require_ordinary_session(&session_id).await?;
    let path = state.files.canonicalize(&session_id, &path).await?;
    let _gate = state.editors.gate.lock().await;
    let window = if let Some(window) = app.get_webview_window(LABEL) {
        window
    } else {
        WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html".into()))
            .title("Shell EX · Editor")
            .inner_size(1060.0, 700.0)
            .min_inner_size(560.0, 380.0)
            .visible(false)
            .build()
            .map_err(AppError::internal)?
    };
    // Do not register a document if its native window cannot be shown.
    window.show().map_err(AppError::internal)?;
    {
        let mut registry = state.editors.lock()?;
        registry.insert(session_id, host_name, path, plain_text);
        update_title(&app, &registry);
    }
    let _ = window.set_focus();
    Ok(())
}

#[tauri::command]
pub fn editor_window_snapshot(state: State<'_, AppState>) -> Result<EditorSnapshot> {
    let registry = state.editors.lock()?;
    Ok(EditorSnapshot {
        documents: registry.documents.clone(),
        active_id: registry.active_id.clone(),
        close_requested: registry.close_requested,
        theme: state.store.settings()?.theme,
    })
}

#[tauri::command]
pub fn editor_window_select(
    app: AppHandle,
    state: State<'_, AppState>,
    document_id: String,
) -> Result<()> {
    let mut registry = state.editors.lock()?;
    registry.select(&document_id)?;
    update_title(&app, &registry);
    Ok(())
}

#[tauri::command]
pub async fn editor_window_read(
    state: State<'_, AppState>,
    document_id: String,
) -> Result<EditorFile> {
    let _gate = state.editors.gate.lock().await;
    let doc = state.editors.document(&document_id)?;
    state.ssh.require_ordinary_session(&doc.session_id).await?;
    let file = state.files.read(&doc.session_id, &doc.path).await?;
    if file.path != doc.path {
        return Err(failure(
            "Remote file target changed; reopen it from the file browser",
        ));
    }
    Ok(file)
}

#[tauri::command]
pub async fn editor_window_save(
    app: AppHandle,
    state: State<'_, AppState>,
    document_id: String,
    text: String,
    expected_version: String,
) -> Result<EditorFile> {
    let _gate = state.editors.gate.lock().await;
    let doc = state.editors.document(&document_id)?;
    state.ssh.require_ordinary_session(&doc.session_id).await?;
    if expected_version.is_empty() || expected_version == "missing" {
        return Err(failure("Read the remote file before saving"));
    }
    let file = state
        .files
        .save(&doc.session_id, &doc.path, &text, &expected_version)
        .await?;
    notify_directory_changed(&app, &state, &doc.session_id, &file.path).await;
    Ok(file)
}

#[tauri::command]
pub async fn editor_window_save_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    document_id: String,
    path: String,
    text: String,
) -> Result<EditorFile> {
    let _gate = state.editors.gate.lock().await;
    let doc = state.editors.document(&document_id)?;
    state.ssh.require_ordinary_session(&doc.session_id).await?;
    // Copy uses the same ordinary session and existing exclusive-create
    // conflict checks. It never replaces the original document binding.
    let file = state
        .files
        .save(&doc.session_id, &path, &text, "missing")
        .await?;
    notify_directory_changed(&app, &state, &doc.session_id, &file.path).await;
    Ok(file)
}

#[tauri::command]
pub async fn editor_window_close(
    app: AppHandle,
    state: State<'_, AppState>,
    document_ids: Vec<String>,
) -> Result<()> {
    let _gate = state.editors.gate.lock().await;
    let mut registry = state.editors.lock()?;
    let empty = registry
        .documents
        .iter()
        .all(|doc| document_ids.contains(&doc.id));
    // Only close the explicitly confirmed documents. A new file opened
    // while the confirmation dialog is visible must not be discarded.
    if empty {
        if let Some(window) = app.get_webview_window(LABEL) {
            window.hide().map_err(AppError::internal)?;
        }
    }
    registry.remove(&document_ids);
    update_title(&app, &registry);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_parent_uses_sftp_paths_on_all_desktops() {
        assert_eq!(remote_parent("/file.txt"), "/");
        assert_eq!(remote_parent("/app/config/file.txt"), "/app/config");
        assert_eq!(remote_parent("file.txt"), ".");
        assert_eq!(remote_parent("relative/file.txt"), "relative");
    }

    #[test]
    fn duplicate_paths_are_scoped_to_live_session() {
        let mut registry = Registry::default();
        registry.insert("one".into(), "host".into(), "/a.txt".into(), true);
        let first = registry.active_id.clone().unwrap();
        registry.insert("one".into(), "host".into(), "/a.txt".into(), false);
        assert_eq!(registry.documents.len(), 1);
        assert_eq!(registry.active_id.as_deref(), Some(first.as_str()));
        registry.insert("two".into(), "host".into(), "/a.txt".into(), true);
        let second = registry.active_id.clone().unwrap();
        assert_ne!(first, second);
        registry.remove(&[first]);
        assert_eq!(registry.active_id.as_deref(), Some(second.as_str()));
        registry.remove(&[second]);
        assert!(registry.documents.is_empty());
        assert!(registry.active_id.is_none());
    }

    #[test]
    fn editor_cannot_open_unregistered_files_or_control_other_sessions() {
        for command in [
            "ssh_connect",
            "terminal_write",
            "file_read",
            "file_save",
            "editor_window_open",
            "sftp_sudo_enable",
            "host_secret_status",
        ] {
            assert!(!command_allowed(command));
        }
        for command in [
            "editor_window_read",
            "editor_window_save",
            "editor_window_close",
        ] {
            assert!(command_allowed(command));
        }
        assert!(EditorState::default().document("unknown").is_err());
    }
}
