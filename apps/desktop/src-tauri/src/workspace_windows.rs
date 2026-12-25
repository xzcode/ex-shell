//! Native workbench coordinator, behind the explicit native-workbench feature.
//! Native window/view changes commit ownership only after reparent succeeds.
use super::{AppState, SessionOwner};
use serde::{Deserialize, Serialize};
use shell_ex_core::{
    error::{AppError, Result},
    models::{AppSettings, EventSink, TerminalEvent, Workspace},
};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tauri::{
    ipc::{Channel, InvokeBody},
    webview::WebviewBuilder,
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, PhysicalPosition,
    PhysicalSize, Rect, State, Webview, WebviewUrl, WebviewWindowBuilder,
};

const MAIN: &str = "main";
pub const WINDOW_PREFIX: &str = "workbench-";
pub const VIEW_PREFIX: &str = "workspace-view-";
const MAX_PENDING_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_EVENTS: usize = 4096;

fn failure(message: impl Into<String>) -> AppError {
    AppError::new("WORKSPACE_WINDOW", message)
}
fn native_error(error: tauri::Error) -> AppError {
    failure(error.to_string())
}
fn windows_in_restore_order(registry: &Registry) -> Vec<String> {
    let mut windows: Vec<_> = registry.groups.iter().collect();
    windows.sort_by(|a, b| (a.0 != MAIN).cmp(&(b.0 != MAIN)).then(a.0.cmp(b.0)));
    windows
        .into_iter()
        .flat_map(|(_, group)| group.tabs.iter())
        .filter_map(|id| registry.routes.get(id)?.info.as_ref()?.host_id.clone())
        .collect()
}

fn detached_position(
    point: PhysicalPosition<f64>,
    origin: PhysicalPosition<i32>,
    area: PhysicalSize<u32>,
    outer: PhysicalSize<u32>,
    scale: f64,
) -> PhysicalPosition<i32> {
    let x = point.x - 100.0 * scale;
    let y = point.y - 30.0 * scale;
    PhysicalPosition::new(
        x.clamp(
            origin.x as f64,
            origin.x as f64 + area.width.saturating_sub(outer.width) as f64,
        )
        .round() as i32,
        y.clamp(
            origin.y as f64,
            origin.y as f64 + area.height.saturating_sub(outer.height) as f64,
        )
        .round() as i32,
    )
}

fn view_label(id: &str) -> String {
    format!("{VIEW_PREFIX}{id}")
}

fn valid_session_id(id: &str, local: bool) -> bool {
    let raw = if local {
        let Some(raw) = id.strip_prefix("local-") else {
            return false;
        };
        raw
    } else {
        id
    };
    uuid::Uuid::parse_str(raw).is_ok()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    id: String,
    host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    address: Option<String>,
    name: String,
    local: bool,
    status: String,
    error: Option<String>,
    terminal_failure: Option<String>,
    connected_at: u64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Area {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
impl Area {
    fn valid(self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|v| v.is_finite() && v.abs() <= 100_000.0)
            && self.width >= 0.0
            && self.height >= 0.0
    }
    fn contains(self, x: f64, y: f64) -> bool {
        x >= self.x && x <= self.x + self.width && y >= self.y && y <= self.y + self.height
    }
}

#[derive(Debug, Clone, Deserialize)]
struct TabArea {
    id: String,
    area: Area,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Layout {
    area: Area,
    strip: Area,
    tabs: Vec<TabArea>,
    blocked: bool,
}
impl Layout {
    fn valid(&self) -> bool {
        self.area.valid() && self.strip.valid() && self.tabs.iter().all(|tab| tab.area.valid())
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SplitMode {
    #[default]
    None,
    Horizontal,
    Vertical,
}

#[derive(Clone)]
struct Group {
    tabs: Vec<String>,
    active: Option<String>,
    activation_generation: u64,
    layout: Option<Layout>,
    title: String,
    connecting: usize,
    reconnect_requests: HashSet<String>,
    error: Option<String>,
    split: SplitMode,
    split_area: Option<(String, Area)>,
}
impl Group {
    fn new(title: String) -> Self {
        Self {
            tabs: Vec::new(),
            active: None,
            activation_generation: 0,
            layout: None,
            title,
            connecting: 0,
            reconnect_requests: HashSet::new(),
            error: None,
            split: SplitMode::None,
            split_area: None,
        }
    }
    fn secondary(&self) -> Option<&str> {
        if self.split == SplitMode::None {
            return None;
        }
        self.tabs
            .iter()
            .rev()
            .find(|id| Some(id.as_str()) != self.active.as_deref())
            .map(String::as_str)
    }
    fn set_active(&mut self, id: String) {
        self.activation_generation = self.activation_generation.wrapping_add(1);
        if self.active.as_ref() != Some(&id) {
            self.split_area = None;
        }
        self.active = Some(id);
    }
    fn viewport(&self) -> Option<Area> {
        let layout = self.layout.as_ref()?;
        let top = layout.area.y.max(layout.strip.y + layout.strip.height);
        let viewport = Area {
            y: top,
            height: (layout.area.y + layout.area.height - top).max(0.0),
            ..layout.area
        };
        (viewport.width > 1.0 && viewport.height > 1.0).then_some(viewport)
    }
    fn view_area(&self, id: &str) -> Option<Area> {
        let layout = self.layout.as_ref()?;
        let viewport = self.viewport()?;
        if layout.blocked {
            return None;
        }
        if self.active.as_deref() == Some(id) {
            return Some(viewport);
        }
        if self.secondary() != Some(id) {
            return None;
        }
        let (secondary, area) = self.split_area.as_ref()?;
        if secondary != id {
            return None;
        }
        // The secondary terminal occupies a reserved rectangle inside the
        // primary workspace. Clamp it to the primary viewport, not the shell.
        let x = area.x.clamp(0.0, viewport.width);
        let y = area.y.clamp(0.0, viewport.height);
        let width = area.width.min(viewport.width - x);
        let height = area.height.min(viewport.height - y);
        (width > 1.0 && height > 1.0).then_some(Area {
            x: viewport.x + x,
            y: viewport.y + y,
            width,
            height,
        })
    }
    // Coordinates are local to the sender. A hidden view, a blocked
    // workspace, or the primary under its secondary cannot own the cursor.
    fn cursor_source_allowed(&self, id: &str, x: f64, y: f64) -> bool {
        let Some(area) = self.view_area(id) else {
            return false;
        };
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x >= area.width
            || y >= area.height
        {
            return false;
        }
        if self.active.as_deref() == Some(id) {
            if let Some(secondary) = self.secondary().and_then(|id| self.view_area(id)) {
                if secondary.contains(area.x + x, area.y + y) {
                    return false;
                }
            }
        }
        true
    }
    fn remove(&mut self, id: &str) {
        self.reconnect_requests.remove(id);
        let index = self.tabs.iter().position(|value| value == id);
        let previous_secondary = self.secondary().map(str::to_owned);
        self.tabs.retain(|value| value != id);
        if self.active.as_deref() == Some(id) {
            self.split_area = None;
            self.active = index
                .and_then(|i| self.tabs.get(i.min(self.tabs.len().saturating_sub(1))))
                .cloned();
        }
        if self.tabs.len() < 2 {
            self.split = SplitMode::None;
        }
        if self.secondary() != previous_secondary.as_deref() {
            self.split_area = None;
        }
    }
    fn replace(&mut self, old: &str, id: String, select: bool) -> Result<()> {
        if self.tabs.contains(&id) {
            return Err(failure("Replacement session already exists"));
        }
        let index = self
            .tabs
            .iter()
            .position(|tab| tab == old)
            .ok_or_else(|| failure("Reconnect source no longer exists"))?;
        let was_active = self.active.as_deref() == Some(old);
        self.reconnect_requests.remove(old);
        self.tabs[index] = id.clone();
        if was_active || select {
            self.set_active(id);
        }
        self.split_area = None;
        Ok(())
    }
    fn insert(&mut self, id: String, before: Option<&str>) -> Result<()> {
        if before == Some(id.as_str()) {
            return Ok(());
        }
        if before.is_some_and(|anchor| !self.tabs.iter().any(|value| value == anchor)) {
            return Err(failure("Stale tab insertion target"));
        }
        let previous_secondary = self.secondary().map(str::to_owned);
        self.tabs.retain(|value| value != &id);
        let index = before
            .and_then(|anchor| self.tabs.iter().position(|value| value == anchor))
            .unwrap_or(self.tabs.len());
        self.tabs.insert(index, id);
        if self.secondary() != previous_secondary.as_deref() {
            self.split_area = None;
        }
        Ok(())
    }
}

struct Route {
    window: String,
    owner: SessionOwner,
    local: bool,
    info: Option<SessionInfo>,
    renderer_ready: bool,
    status: Option<(String, Option<String>)>,
    channel: Option<Channel<TerminalEvent>>,
    pending: VecDeque<TerminalEvent>,
    pending_bytes: usize,
    failed: bool,
    bound: bool,
    dirty: bool,
    created: Instant,
    sudo: HashSet<String>,
    plans: HashSet<String>,
}
impl Route {
    fn new(window: String, owner: SessionOwner, local: bool) -> Self {
        Self {
            window,
            owner,
            local,
            info: None,
            renderer_ready: false,
            status: None,
            channel: None,
            pending: VecDeque::new(),
            pending_bytes: 0,
            failed: false,
            bound: false,
            dirty: false,
            created: Instant::now(),
            sudo: HashSet::new(),
            plans: HashSet::new(),
        }
    }
    fn update_status(&mut self, event: &TerminalEvent) {
        let status = match event {
            TerminalEvent::State { state, message, .. } => Some((state.clone(), message.clone())),
            TerminalEvent::Exit { .. } => Some(("closed".into(), None)),
            _ => None,
        };
        if let Some((status, error)) = status {
            if let Some(info) = self.info.as_mut() {
                if info.terminal_failure.is_none() {
                    info.status = status.clone();
                    info.error = error.clone();
                }
            }
            self.status = Some((status, error));
        }
    }
    fn push(&mut self, event: TerminalEvent) -> bool {
        if self.failed {
            return false;
        }
        if let Some(channel) = &self.channel {
            return channel.send(event).is_ok();
        }
        let bytes = match &event {
            TerminalEvent::Data { data, .. } => data.len(),
            _ => 256,
        };
        if self.pending_bytes.saturating_add(bytes) > MAX_PENDING_BYTES
            || self.pending.len() >= MAX_PENDING_EVENTS
        {
            return false;
        }
        self.pending_bytes += bytes;
        self.pending.push_back(event);
        true
    }
    fn fail(&mut self, message: &str) -> bool {
        if self.failed {
            return false;
        }
        self.failed = true;
        self.pending.clear();
        self.pending_bytes = 0;
        self.channel = None;
        if let Some(info) = self.info.as_mut() {
            info.status = "error".into();
            info.error = Some(message.into());
            info.terminal_failure = Some(message.into());
        }
        true
    }
}

struct Registry {
    groups: HashMap<String, Group>,
    routes: HashMap<String, Route>,
    retired: HashSet<String>,
    revision: u64,
    next_window: u64,
}
impl Default for Registry {
    fn default() -> Self {
        Self {
            groups: HashMap::from([(MAIN.into(), Group::new("EX Shell".into()))]),
            routes: HashMap::new(),
            retired: HashSet::new(),
            revision: 0,
            next_window: 1,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSummary {
    id: String,
    title: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSnapshot {
    revision: u64,
    sessions: Vec<SessionInfo>,
    active_id: Option<String>,
    windows: Vec<WindowSummary>,
    total_sessions: usize,
    global_host_ids: Vec<String>,
    window_error: Option<String>,
    reconnect_requests: Vec<String>,
    split: SplitMode,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewContext {
    session: SessionInfo,
    active: bool,
    visible: bool,
    terminal_only: bool,
    split: SplitMode,
    secondary_id: Option<String>,
    monitor_detached: bool,
    window_id: String,
    settings: AppSettings,
    workspace: Workspace,
}

#[derive(Default)]
pub struct NativeWorkspaces {
    registry: Mutex<Registry>,
    gate: tokio::sync::Mutex<()>,
}
impl NativeWorkspaces {
    fn lock(&self) -> Result<MutexGuard<'_, Registry>> {
        self.registry.lock().map_err(AppError::internal)
    }
    fn shell(&self, label: &str) -> bool {
        self.lock().is_ok_and(|r| r.groups.contains_key(label))
    }
    fn snapshot(&self, label: &str) -> Result<WindowSnapshot> {
        let r = self.lock()?;
        let group = r
            .groups
            .get(label)
            .ok_or_else(|| failure("Window is no longer registered"))?;
        let mut windows: Vec<_> = r
            .groups
            .iter()
            .map(|(id, group)| WindowSummary {
                id: id.clone(),
                title: group.title.clone(),
            })
            .collect();
        windows.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(WindowSnapshot {
            revision: r.revision,
            sessions: group
                .tabs
                .iter()
                .filter_map(|id| r.routes.get(id)?.info.clone())
                .collect(),
            active_id: group.active.clone(),
            windows,
            total_sessions: r.groups.values().map(|group| group.tabs.len()).sum(),
            global_host_ids: windows_in_restore_order(&r),
            window_error: group.error.clone(),
            reconnect_requests: group.reconnect_requests.iter().cloned().collect(),
            split: group.split,
        })
    }
    pub(crate) fn monitor_context(
        &self,
        label: &str,
        settings: &AppSettings,
        language: String,
    ) -> Result<Option<super::monitor_window::MonitorContext>> {
        let r = self.lock()?;
        let Some(group) = r.groups.get(label) else {
            return Ok(None);
        };
        let connected: Vec<_> = group
            .tabs
            .iter()
            .filter_map(|id| r.routes.get(id)?.info.as_ref())
            .filter(|info| !info.local && info.status == "connected")
            .collect();
        let session = connected
            .iter()
            .find(|info| group.active.as_ref() == Some(&info.id))
            .map(|info| (info.id.clone(), info.name.clone(), info.address.clone()));
        Ok(Some(super::monitor_window::MonitorContext::for_workbench(
            label.to_owned(),
            session,
            connected.iter().map(|info| info.id.clone()).collect(),
            settings,
            language,
        )))
    }
    fn session_for_view<'a>(r: &'a Registry, label: &str) -> Option<(&'a str, &'a Route)> {
        let id = label.strip_prefix(VIEW_PREFIX)?;
        let (id, route) = r.routes.get_key_value(id)?;
        route.info.as_ref()?;
        Some((id.as_str(), route))
    }
    pub fn begin_connection(self: &Arc<Self>, label: &str) -> Result<ConnectionGuard> {
        let mut r = self.lock()?;
        let group = r
            .groups
            .get_mut(label)
            .ok_or_else(|| failure("Unknown connection window"))?;
        group.connecting += 1;
        Ok(ConnectionGuard {
            coordinator: self.clone(),
            window: label.into(),
        })
    }
    pub fn bind(&self, id: &str, label: &str, owner: SessionOwner, local: bool) -> Result<()> {
        let mut r = self.lock()?;
        if !r.groups.contains_key(label) {
            return Err(failure("Connection window closed before registration"));
        }
        let route = r
            .routes
            .entry(id.into())
            .or_insert_with(|| Route::new(label.into(), owner, local));
        if route.window != label || route.local != local || route.failed {
            return Err(failure("Terminal delivery could not be registered"));
        }
        route.bound = true;
        Ok(())
    }
    pub fn event_sink(
        self: &Arc<Self>,
        window: &str,
        owner: SessionOwner,
        local: bool,
        auth: EventSink,
    ) -> EventSink {
        let coordinator = Arc::downgrade(self);
        let source = window.to_owned();
        Arc::new(move |event| {
            if matches!(event, TerminalEvent::Auth { .. }) {
                auth(event);
                return;
            }
            let Some(coordinator) = coordinator.upgrade() else {
                return;
            };
            let id = match &event {
                TerminalEvent::Data { session_id, .. }
                | TerminalEvent::State { session_id, .. }
                | TerminalEvent::Exit { session_id, .. } => session_id.clone(),
                TerminalEvent::Auth { .. } => unreachable!(),
            };
            let mut pre_registration = false;
            let mut close = false;
            if let Ok(mut registry) = coordinator.lock() {
                // Drop only stale, unregistered terminal routes. Never expire a
                // mounted session or a pending active connection.
                registry.routes.retain(|_, route| {
                    route.info.is_some()
                        || route.bound
                        || !route.failed && route.created.elapsed() < Duration::from_secs(300)
                });
                if registry.retired.contains(&id) {
                    return;
                }
                // Pre-auth failures are delivered to the initiating shell but
                // do not create a registered terminal route.
                if !registry.routes.contains_key(&id)
                    && matches!(&event, TerminalEvent::State { state, .. }
                        if !matches!(state.as_str(), "connected" | "disconnected"))
                {
                    drop(registry);
                    auth(event);
                    return;
                }
                let route = registry
                    .routes
                    .entry(id.clone())
                    .or_insert_with(|| Route::new(source.clone(), owner.clone(), local));
                if route.failed {
                    return;
                }
                route.update_status(&event);
                pre_registration =
                    route.info.is_none() && !matches!(event, TerminalEvent::Data { .. });
                if !route.push(event.clone()) {
                    close = route.fail("Workspace terminal output delivery failed");
                }
                if close || !matches!(&event, TerminalEvent::Data { .. }) {
                    registry.revision = registry.revision.wrapping_add(1);
                }
            }
            if pre_registration && !close {
                auth(event);
            }
            if close {
                let owner = owner.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = owner.close(id).await;
                });
            }
        })
    }
    pub fn authorize(&self, label: &str, command: &str, payload: &InvokeBody) -> bool {
        let Ok(r) = self.lock() else {
            return false;
        };
        let args = match payload {
            InvokeBody::Json(value) => Some(value),
            _ => None,
        };
        let string = |key: &str| args.and_then(|v| v.get(key)).and_then(|v| v.as_str());
        if r.groups.contains_key(label) {
            if command == "session_close" {
                return string("sessionId")
                    .and_then(|id| r.routes.get(id))
                    .is_some_and(|route| {
                        route.window == label
                            && args.and_then(|v| v.get("local")).and_then(|v| v.as_bool())
                                == Some(route.local)
                    });
            }
            return matches!(
                command,
                "workspace_enabled"
                    | "editor_window_enabled"
                    | "editor_window_count"
                    | "workspace_native_snapshot"
                    | "workspace_native_register"
                    | "workspace_native_take_reconnect_requests"
                    | "workspace_native_layout"
                    | "workspace_native_activate"
                    | "workspace_native_move"
                    | "workspace_native_split"
                    | "hosts_list"
                    | "host_groups_list"
                    | "host_group_change"
                    | "host_save"
                    | "host_delete"
                    | "host_secret_status"
                    | "host_secret_delete"
                    | "vault_status"
                    | "vault_initialize"
                    | "vault_unlock"
                    | "vault_lock"
                    | "vault_change_password"
                    | "ssh_probe"
                    | "ssh_trust"
                    | "ssh_connect"
                    | "ssh_auth_respond"
                    | "local_open"
                    | "settings_get"
                    | "settings_save"
                    | "workspace_get"
                    | "workspace_save"
                    | "ssh_config_import"
                    | "hosts_import"
                    | "backup_export"
                    | "backup_import"
                    | "update_config"
            );
        }
        let Some((id, route)) = Self::session_for_view(&r, label) else {
            return false;
        };
        if command == "workspace_native_request_reconnect" {
            return !route.local;
        }
        if matches!(
            command,
            "native_clipboard_read_text"
                | "native_clipboard_write_text"
                | "workspace_native_cursor"
        ) {
            // Only registered visible session renderers may use the local clipboard
            // or mirror a cursor to their underlying workspace shell.
            return r
                .groups
                .get(&route.window)
                .is_some_and(|group| group.view_area(id).is_some());
        }
        if matches!(
            command,
            "workspace_native_context"
                | "workspace_native_subscribe"
                | "workspace_native_ready"
                | "workspace_native_dirty"
                | "workspace_native_split_geometry"
                | "workspace_native_monitor_open"
                | "workspace_native_monitor_dock"
                | "workspace_native_failure"
                | "transfers_list"
                | "transfer_control"
                | "transfer_open_local"
                | "download_destination_exists"
                | "snippets_list"
                | "snippet_save"
                | "snippet_delete"
                | "tunnels_list"
                | "tunnel_stop"
        ) {
            return true;
        }
        if command == "transfer_start_directory" {
            return string("planId").is_some_and(|plan| route.plans.contains(plan));
        }
        let requested = string("sessionId");
        if matches!(
            command,
            "terminal_write" | "terminal_resize" | "terminal_ack"
        ) {
            return requested == Some(id)
                && args.and_then(|v| v.get("local")).and_then(|v| v.as_bool())
                    == Some(route.local);
        }
        if route.local {
            return false;
        }
        if command == "editor_window_enabled" {
            return true;
        }
        if command == "editor_window_open" {
            return requested == Some(id);
        }
        if command == "sftp_sudo_disable" {
            return requested == Some(id)
                && string("contextId").is_some_and(|ctx| route.sudo.contains(ctx));
        }
        if matches!(
            command,
            "sftp_realpath"
                | "sftp_list"
                | "sftp_mkdir"
                | "sftp_create_file"
                | "sftp_remove_tree"
                | "sftp_rename"
                | "sftp_remove"
                | "sftp_chmod"
                | "file_read"
                | "file_save"
                | "transfer_start"
                | "transfer_start_archive"
                | "transfer_plan_directory"
        ) {
            return requested.is_some_and(|session| session == id || route.sudo.contains(session));
        }
        requested == Some(id)
            && matches!(
                command,
                "sftp_sudo_enable"
                    | "monitor_snapshot"
                    | "process_signal"
                    | "docker_list"
                    | "docker_images"
                    | "docker_action"
                    | "docker_logs"
                    | "tunnel_start"
            )
    }
    pub fn record_sudo(&self, session_id: &str, context: String) -> Result<()> {
        let mut r = self.lock()?;
        r.routes
            .get_mut(session_id)
            .ok_or_else(|| failure("Sudo owner no longer exists"))?
            .sudo
            .insert(context);
        Ok(())
    }
    pub fn remove_sudo(&self, session_id: &str, context: &str) {
        if let Ok(mut r) = self.lock() {
            if let Some(route) = r.routes.get_mut(session_id) {
                route.sudo.remove(context);
            }
        }
    }
    pub fn record_plan(&self, label: &str, plan: String) -> Result<()> {
        let mut r = self.lock()?;
        let id = label
            .strip_prefix(VIEW_PREFIX)
            .ok_or_else(|| failure("Invalid workspace renderer"))?;
        r.routes
            .get_mut(id)
            .ok_or_else(|| failure("Workspace no longer exists"))?
            .plans
            .insert(plan);
        Ok(())
    }
    pub fn consume_plan(&self, label: &str, plan: &str) -> Result<()> {
        let mut r = self.lock()?;
        let id = label
            .strip_prefix(VIEW_PREFIX)
            .ok_or_else(|| failure("Invalid workspace renderer"))?;
        if !r
            .routes
            .get_mut(id)
            .is_some_and(|route| route.plans.remove(plan))
        {
            return Err(failure("Directory plan does not belong to this workspace"));
        }
        Ok(())
    }
    fn apply(&self, app: &AppHandle, label: &str) -> Result<()> {
        let group = self
            .lock()?
            .groups
            .get(label)
            .cloned()
            .ok_or_else(|| failure("Window is not registered"))?;
        let window = app
            .get_window(label)
            .ok_or_else(|| failure("Native window is missing"))?;
        let scale = window.scale_factor().map_err(native_error)?;
        let size = window.inner_size().map_err(native_error)?;
        // AppKit can present a prepared replacement before hiding the old
        // child. GTK/WebView2 need their established hide-first stacking order
        // to avoid covering sibling controls or leaving stale native surfaces.
        // Both orders retain mounted renderers and their cached layout.
        let mut ordered = group.tabs.clone();
        ordered.sort_by_key(|id| {
            if group.active.as_ref() == Some(id) {
                1
            } else if group.secondary() == Some(id.as_str()) {
                2
            } else if cfg!(target_os = "macos") {
                3
            } else {
                0
            }
        });
        for id in &ordered {
            let Some(view) = app.get_webview(&view_label(id)) else {
                continue;
            };
            if view.window().label() != label {
                return Err(failure("Workspace native parent does not match ownership"));
            }
            if let Some(area) = group.view_area(id) {
                let max_width = size.width as f64 / scale;
                let max_height = size.height as f64 / scale;
                let x = area.x.clamp(0.0, max_width);
                let y = area.y.clamp(0.0, max_height);
                let width = area.width.min(max_width - x);
                let height = area.height.min(max_height - y);
                if width < 1.0 || height < 1.0 {
                    view.hide().map_err(native_error)?;
                    continue;
                }
                view.set_bounds(Rect {
                    position: LogicalPosition::new(x, y).into(),
                    size: LogicalSize::new(width, height).into(),
                })
                .map_err(native_error)?;
                view.show().map_err(native_error)?;
            } else {
                view.hide().map_err(native_error)?;
            }
        }
        Ok(())
    }
    fn create_window(
        &self,
        app: &AppHandle,
        source: &str,
        release: Option<PhysicalPosition<f64>>,
    ) -> Result<String> {
        let id = format!("{WINDOW_PREFIX}{}", uuid::Uuid::new_v4());
        let title = {
            let mut r = self.lock()?;
            r.next_window += 1;
            let title = format!("EX Shell · {}", r.next_window);
            r.groups.insert(id.clone(), Group::new(title.clone()));
            title
        };
        let builder = WebviewWindowBuilder::new(app, &id, WebviewUrl::App("index.html".into()))
            .title(title)
            .inner_size(1200.0, 800.0)
            .min_inner_size(840.0, 520.0)
            .visible(false);
        #[cfg(target_os = "macos")]
        let builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(LogicalPosition::new(14.0, 14.0));
        match builder.build() {
            Ok(window) => {
                // Use the captured release point, not a later pointer position.
                // Placement is best effort on compositors that deny it.
                if let Some(source) = app.get_window(source) {
                    if let Some(point) = release.or_else(|| source.cursor_position().ok()) {
                        let monitor = source
                            .monitor_from_point(point.x, point.y)
                            .ok()
                            .flatten()
                            .or_else(|| source.current_monitor().ok().flatten());
                        if let Some(monitor) = monitor {
                            let work = monitor.work_area();
                            let scale = monitor.scale_factor();
                            let current_scale = window.scale_factor().unwrap_or(1.0);
                            let outer = window.outer_size().unwrap_or(PhysicalSize::new(1200, 800));
                            let ratio = scale / current_scale.max(0.01);
                            let expected = PhysicalSize::new(
                                (outer.width as f64 * ratio).ceil() as u32,
                                (outer.height as f64 * ratio).ceil() as u32,
                            );
                            let (origin, size) = if work.size.width > 0 && work.size.height > 0 {
                                (work.position, work.size)
                            } else {
                                (*monitor.position(), *monitor.size())
                            };
                            let position = detached_position(point, origin, size, expected, scale);
                            let _ = window.set_position(position);
                        }
                    }
                }
                Ok(id)
            }
            Err(error) => {
                self.lock()?.groups.remove(&id);
                Err(native_error(error))
            }
        }
    }
    fn retire_empty(&self, app: &AppHandle, label: &str) {
        if label == MAIN {
            return;
        }
        let retired = if let Ok(mut r) = self.lock() {
            let empty = r
                .groups
                .get(label)
                .is_some_and(|g| g.tabs.is_empty() && g.connecting == 0)
                && !r.routes.values().any(|route| route.window == label);
            if empty {
                r.groups.remove(label);
                r.revision = r.revision.wrapping_add(1);
            }
            empty
        } else {
            false
        };
        if retired {
            let state = app.state::<AppState>();
            if state.detached_monitor.belongs_to(label).unwrap_or(false) {
                let _ = super::monitor_window::hide_and_dock(app, &state.detached_monitor);
            }
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.hide();
                // Let the move invocation resolve before destroying its shell.
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    let _ = window.destroy();
                });
            }
        }
    }
    fn target_at_point(
        &self,
        app: &AppHandle,
        source: &str,
        point: PhysicalPosition<f64>,
    ) -> Result<Option<(String, Option<String>)>> {
        let groups = self.lock()?.groups.clone();
        // The source is usually frontmost during a captured drag. Do not
        // dock into a covered tab strip in another workbench underneath it.
        let source_covers_point = app.get_window(source).is_some_and(|window| {
            if !window.is_focused().unwrap_or(false) {
                return false;
            }
            let (Ok(origin), Ok(size)) = (window.inner_position(), window.inner_size()) else {
                return false;
            };
            point.x >= origin.x as f64
                && point.y >= origin.y as f64
                && point.x < origin.x as f64 + size.width as f64
                && point.y < origin.y as f64 + size.height as f64
        });
        let mut matches = Vec::new();
        for (id, group) in groups {
            if id == source || source_covers_point {
                continue;
            }
            let Some(layout) = group.layout else {
                continue;
            };
            if layout.blocked {
                continue;
            }
            let Some(target) = app.get_window(&id) else {
                continue;
            };
            if !target.is_visible().unwrap_or(false) || target.is_minimized().unwrap_or(false) {
                continue;
            }
            let (Ok(origin), Ok(scale)) = (target.inner_position(), target.scale_factor()) else {
                continue;
            };
            if !scale.is_finite() || scale <= 0.0 {
                continue;
            }
            let x = (point.x - origin.x as f64) / scale;
            let y = (point.y - origin.y as f64) / scale;
            if layout.strip.contains(x, y) {
                let before = layout
                    .tabs
                    .iter()
                    .find(|tab| {
                        group.tabs.contains(&tab.id) && x < tab.area.x + tab.area.width / 2.0
                    })
                    .map(|tab| tab.id.clone());
                matches.push((target.is_focused().unwrap_or(false), id, before));
            }
        }
        if matches.len() > 1 && matches.iter().filter(|item| item.0).count() != 1 {
            return Err(failure(
                "Overlapping tab strips have an ambiguous drop target; choose Move to window",
            ));
        }
        matches.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(matches
            .into_iter()
            .next()
            .map(|(_, id, before)| (id, before)))
    }
    fn move_one(
        &self,
        app: &AppHandle,
        source: &str,
        id: &str,
        target: &str,
        before: Option<&str>,
    ) -> Result<()> {
        let (source_original, target_original) = {
            let r = self.lock()?;
            if !r
                .routes
                .get(id)
                .is_some_and(|route| route.window == source && route.info.is_some())
            {
                return Err(failure("Session is not owned by the source window"));
            }
            let a = r
                .groups
                .get(source)
                .cloned()
                .ok_or_else(|| failure("Source window is missing"))?;
            let b = r
                .groups
                .get(target)
                .cloned()
                .ok_or_else(|| failure("Target window is missing"))?;
            if source != target
                && b.active.as_deref().is_some_and(|active| {
                    active != id
                        && r.routes
                            .get(active)
                            .is_some_and(|route| route.dirty && !route.sudo.is_empty())
                })
            {
                return Err(failure(
                    "Save or close the elevated file editor in the target window first",
                ));
            }
            if a.connecting > 0 || b.connecting > 0 {
                return Err(failure(
                    "Complete the current connection before moving tabs",
                ));
            }
            (a, b)
        };
        if source == target {
            let mut r = self.lock()?;
            r.groups
                .get_mut(source)
                .unwrap()
                .insert(id.into(), before)?;
            r.revision = r.revision.wrapping_add(1);
            return Ok(());
        }
        let mut source_next = source_original.clone();
        let mut target_next = target_original.clone();
        source_next.remove(id);
        target_next.insert(id.into(), before)?;
        target_next.set_active(id.into());
        let view = app
            .get_webview(&view_label(id))
            .ok_or_else(|| failure("Workspace view is missing"))?;
        let old_window = app
            .get_window(source)
            .ok_or_else(|| failure("Source native window is missing"))?;
        let new_window = app
            .get_window(target)
            .ok_or_else(|| failure("Target native window is missing"))?;
        if view.window().label() != source {
            return Err(failure("Native view ownership mismatch"));
        }
        if let Err(error) = view.reparent(&new_window) {
            let _ = view.reparent(&old_window);
            return Err(native_error(error));
        }
        {
            let mut r = self.lock()?;
            r.routes.get_mut(id).unwrap().window = target.into();
            r.groups.insert(source.into(), source_next);
            r.groups.insert(target.into(), target_next);
            r.revision = r.revision.wrapping_add(1);
        }
        let result = self
            .apply(app, source)
            .and_then(|_| self.apply(app, target));
        if let Err(error) = result {
            if view.reparent(&old_window).is_ok() {
                let mut r = self.lock()?;
                r.routes.get_mut(id).unwrap().window = source.into();
                r.groups.insert(source.into(), source_original);
                r.groups.insert(target.into(), target_original);
                r.revision = r.revision.wrapping_add(1);
                drop(r);
                let _ = self.apply(app, source);
                let _ = self.apply(app, target);
                return Err(error);
            }
            // Reparent succeeded but layout and rollback failed. Do not
            // destroy either window or reconnect; leave the native owner recorded.
            let _ = new_window.show();
            return Err(failure(
                "Workspace moved but native layout recovery failed; both windows retained",
            ));
        }
        let _ = new_window.show();
        let _ = new_window.set_focus();
        self.retire_empty(app, source);
        Ok(())
    }
    pub async fn close_owned(
        &self,
        app: &AppHandle,
        label: &str,
        id: &str,
        local: bool,
    ) -> Result<()> {
        let _gate = self.gate.lock().await;
        let owner = {
            let r = self.lock()?;
            let route = r
                .routes
                .get(id)
                .ok_or_else(|| failure("Session is no longer registered"))?;
            if route.window != label || route.local != local {
                return Err(failure("Session belongs to another window"));
            }
            route.owner.clone()
        };
        owner.close(id.to_owned()).await?;
        self.forget_locked(app, id);
        Ok(())
    }
    fn forget_locked(&self, app: &AppHandle, id: &str) {
        let window = if let Ok(mut r) = self.lock() {
            r.retired.insert(id.to_owned());
            let window = r.routes.remove(id).map(|route| route.window);
            if let Some(label) = &window {
                if let Some(group) = r.groups.get_mut(label) {
                    group.remove(id);
                }
                r.revision = r.revision.wrapping_add(1);
            }
            window
        } else {
            None
        };
        if let Some(view) = app.get_webview(&view_label(id)) {
            let _ = view.close();
        }
        if let Some(label) = window {
            let _ = self.apply(app, &label);
            self.retire_empty(app, &label);
        }
    }
    pub fn report_error(&self, label: &str, message: String) {
        if let Ok(mut r) = self.lock() {
            if let Some(group) = r.groups.get_mut(label) {
                group.error = Some(message);
                r.revision = r.revision.wrapping_add(1);
            }
        }
    }
    pub async fn dock_all(&self, app: &AppHandle, label: &str) -> Result<()> {
        let _gate = self.gate.lock().await;
        let group = self
            .lock()?
            .groups
            .get(label)
            .cloned()
            .ok_or_else(|| failure("Window is not registered"))?;
        if group.connecting > 0
            || self
                .lock()?
                .routes
                .values()
                .any(|r| r.window == label && r.info.is_none())
        {
            return Err(failure(
                "Complete the current connection before closing this window",
            ));
        }
        for id in group.tabs {
            self.move_one(app, label, &id, MAIN, None)?;
        }
        self.retire_empty(app, label);
        Ok(())
    }
}

pub struct ConnectionGuard {
    coordinator: Arc<NativeWorkspaces>,
    window: String,
}
impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        if let Ok(mut r) = self.coordinator.lock() {
            if let Some(group) = r.groups.get_mut(&self.window) {
                group.connecting = group.connecting.saturating_sub(1);
            }
        }
    }
}

#[tauri::command]
pub fn workspace_native_snapshot(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<WindowSnapshot> {
    state.workbenches.snapshot(webview.label())
}

#[tauri::command]
pub async fn workspace_native_register(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    mut session: SessionInfo,
    replaces_session_id: Option<String>,
    activate: Option<bool>,
) -> Result<WindowSnapshot> {
    let coordinator = &state.workbenches;
    let gate = coordinator.gate.lock().await;
    let label = webview.label().to_owned();
    if !coordinator.shell(&label)
        || !valid_session_id(&session.id, session.local)
        || session.name.len() > 4096
    {
        return Err(failure("Invalid workspace registration"));
    }
    let id = session.id.clone();
    #[cfg(target_os = "macos")]
    let preparing = coordinator.begin_connection(&label)?;
    let (old_owner, selection_generation, initial_area) = {
        let mut r = coordinator.lock()?;
        let group = r
            .groups
            .get(&label)
            .ok_or_else(|| failure("Window is not registered"))?;
        let selection_generation = group.activation_generation;
        let initial_area = group.viewport();
        let old_owner = if let Some(old) = &replaces_session_id {
            let old_route = r
                .routes
                .get(old)
                .filter(|route| route.window == label && !route.local && !route.dirty)
                .ok_or_else(|| failure("Reconnect source is unavailable or has unsaved changes"))?;
            let info = old_route
                .info
                .as_ref()
                .ok_or_else(|| failure("Reconnect source is not registered"))?;
            if old == &id
                || session.local
                || info.host_id != session.host_id
                || info.host_id.is_none()
                || !matches!(
                    info.status.as_str(),
                    "disconnected" | "closed" | "error" | "failed"
                )
                || !r.groups[&label].tabs.contains(old)
            {
                return Err(failure("Invalid reconnect source"));
            }
            Some(old_route.owner.clone())
        } else {
            None
        };
        let route = r
            .routes
            .get_mut(&id)
            .ok_or_else(|| failure("Terminal route is missing"))?;
        if route.window != label
            || route.local != session.local
            || route.info.is_some()
            || !route.bound
            || route.failed
        {
            return Err(failure("Terminal route is not available for this window"));
        }
        if let Some((status, error)) = route.status.clone() {
            session.status = status;
            session.error = error;
        }
        route.info = Some(session);
        (old_owner, selection_generation, initial_area)
    };
    let window = app
        .get_window(&label)
        .ok_or_else(|| failure("Source native window is missing"))?;
    let builder = WebviewBuilder::new(view_label(&id), WebviewUrl::App("index.html".into()));
    #[cfg(target_os = "macos")]
    let builder = builder.focused(false);
    let child = window.add_child(
        builder,
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(1.0, 1.0),
    );
    if let Err(error) = child {
        if let Some(route) = coordinator.lock()?.routes.get_mut(&id) {
            route.info = None;
        }
        return Err(native_error(error));
    }
    let child = child.unwrap();
    // WebView2/GTK need their established visible-first registration path:
    // waiting for an initialized hidden renderer can leave its surface stale.
    // AppKit alone supports the prepared, hidden handoff.
    let _ = child.hide();
    #[cfg(not(target_os = "macos"))]
    let _ = initial_area;
    #[cfg(not(target_os = "macos"))]
    let _gate = gate;
    #[cfg(target_os = "macos")]
    let _gate =
        {
            if let Some(area) = initial_area {
                child
                    .set_bounds(Rect {
                        position: LogicalPosition::new(area.x, area.y).into(),
                        size: LogicalSize::new(area.width, area.height).into(),
                    })
                    .map_err(native_error)?;
            }
            // Let layout changes and selection of existing tabs continue during boot.
            // The connection guard prevents closing/moving the preparing workbench.
            drop(gate);
            tokio::time::timeout(Duration::from_secs(12), async {
                loop {
                    {
                        let r = coordinator.lock()?;
                        let route = r
                            .routes
                            .get(&id)
                            .filter(|route| route.window == label)
                            .ok_or_else(|| failure("Preparing session was closed"))?;
                        if route.failed {
                            return Err(failure("Terminal preparation failed"));
                        }
                        if route.renderer_ready && route.channel.is_some() {
                            return Ok(());
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .map_err(|_| failure("Terminal renderer did not become ready"))??;
            let gate = coordinator.gate.lock().await;
            {
                let r = coordinator.lock()?;
                if !r.routes.get(&id).is_some_and(|route| {
                    route.window == label && route.renderer_ready && !route.failed
                }) {
                    return Err(failure("Preparing session is no longer available"));
                }
                if let Some(old) = &replaces_session_id {
                    if !r.routes.get(old).is_some_and(|route| {
                        route.window == label && route.info.is_some() && !route.dirty
                    }) {
                        return Err(failure("Reconnect source changed during preparation"));
                    }
                }
            }
            gate
        };
    if let (Some(old), Some(owner)) = (&replaces_session_id, old_owner) {
        owner.close(old.clone()).await?;
    }
    {
        let mut r = coordinator.lock()?;
        let active = r.groups.get(&label).and_then(|group| group.active.clone());
        let protected = active
            .as_ref()
            .and_then(|id| r.routes.get(id))
            .is_some_and(|route| route.dirty && !route.sudo.is_empty());
        let group = r
            .groups
            .get_mut(&label)
            .ok_or_else(|| failure("Window closed during registration"))?;
        let select = group.activation_generation == selection_generation
            && activate.unwrap_or_else(|| {
                replaces_session_id
                    .as_ref()
                    .map_or(true, |old| active.as_ref() == Some(old))
            });
        if let Some(old) = &replaces_session_id {
            group.replace(old, id, select && !protected)?;
            r.routes.remove(old);
            r.retired.insert(old.clone());
        } else {
            group.insert(id.clone(), None)?;
            if (select || active.is_none()) && !protected {
                group.set_active(id);
            }
        }
        r.revision = r.revision.wrapping_add(1);
    }
    if let Some(old) = &replaces_session_id {
        if let Some(view) = app.get_webview(&view_label(old)) {
            let _ = view.hide();
            let _ = view.close();
        }
        if let Err(error) = coordinator.apply(&app, &label) {
            coordinator.report_error(&label, error.message);
        }
    } else {
        coordinator.apply(&app, &label)?;
    }
    #[cfg(target_os = "macos")]
    drop(preparing);
    coordinator.snapshot(&label)
}

#[tauri::command]
pub async fn workspace_native_layout(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    layout: Layout,
) -> Result<()> {
    if !layout.valid() {
        return Err(failure("Invalid native workspace geometry"));
    }
    let coordinator = &state.workbenches;
    let _gate = coordinator.gate.lock().await;
    let label = webview.label();
    coordinator
        .lock()?
        .groups
        .get_mut(label)
        .ok_or_else(|| failure("Window is not registered"))?
        .layout = Some(layout);
    coordinator.apply(&app, label)
}

#[tauri::command]
pub async fn workspace_native_activate(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<WindowSnapshot> {
    let coordinator = &state.workbenches;
    let _gate = coordinator.gate.lock().await;
    let label = webview.label();
    {
        let mut r = coordinator.lock()?;
        let active = r.groups.get(label).and_then(|group| group.active.as_ref());
        if active.is_some_and(|id| {
            id != &session_id
                && r.routes
                    .get(id)
                    .is_some_and(|route| route.dirty && !route.sudo.is_empty())
        }) {
            return Err(failure(
                "Save or close the elevated file editor before switching tabs",
            ));
        }
        let group = r
            .groups
            .get_mut(label)
            .ok_or_else(|| failure("Window is not registered"))?;
        if !group.tabs.contains(&session_id) {
            return Err(failure("Session belongs to another window"));
        }
        group.set_active(session_id);
        r.revision = r.revision.wrapping_add(1);
    }
    coordinator.apply(&app, label)?;
    coordinator.snapshot(label)
}

#[derive(Deserialize)]
pub struct DropPoint {
    x: f64,
    y: f64,
}

impl DropPoint {
    fn physical(&self, origin: PhysicalPosition<i32>, scale: f64) -> Result<PhysicalPosition<f64>> {
        if !self.x.is_finite()
            || !self.y.is_finite()
            || self.x.abs() > 100_000.0
            || self.y.abs() > 100_000.0
            || !scale.is_finite()
            || scale <= 0.0
        {
            return Err(failure("Invalid tab release position"));
        }
        Ok(PhysicalPosition::new(
            origin.x as f64 + self.x * scale,
            origin.y as f64 + self.y * scale,
        ))
    }
}

#[tauri::command]
pub async fn workspace_native_move(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    session_id: String,
    target: Option<String>,
    before: Option<String>,
    drop_point: Option<DropPoint>,
) -> Result<()> {
    let coordinator = &state.workbenches;
    let source = webview.label();
    // Snapshot the release position and source DPI before waiting for the
    // mutation gate. The pointer may already have moved when the gate opens.
    let physical = if target.is_none() {
        let window = app
            .get_window(source)
            .ok_or_else(|| failure("Source window is missing"))?;
        let point = drop_point.ok_or_else(|| failure("Missing tab release position"))?;
        Some(point.physical(
            window.inner_position().map_err(native_error)?,
            window.scale_factor().map_err(native_error)?,
        )?)
    } else {
        None
    };
    let _gate = coordinator.gate.lock().await;
    if !coordinator
        .lock()?
        .routes
        .get(&session_id)
        .is_some_and(|route| route.window == source && route.info.is_some())
    {
        return Err(failure("Session belongs to another window"));
    }
    let hit = if let Some(point) = physical {
        coordinator.target_at_point(&app, source, point)?
    } else {
        None
    };
    // Dragging the sole tab of a secondary workbench without hitting another
    // workbench must not spawn an identical new window. The explicit docking
    // action remains available even when the compositor cannot deliver a drop.
    if source != MAIN
        && target.is_none()
        && hit.is_none()
        && coordinator
            .lock()?
            .groups
            .get(source)
            .is_some_and(|group| group.tabs.len() == 1)
    {
        return Err(failure(
            "No docking target found; use Merge back to main window or move the window by its title bar",
        ));
    }
    let (target, before, created) = match (target, hit) {
        (Some(target), _) if target != "new" => (target, before, false),
        (None, Some((target, before))) => (target, before, false),
        _ => (
            coordinator.create_window(&app, source, physical)?,
            None,
            true,
        ),
    };
    let result = coordinator.move_one(&app, source, &session_id, &target, before.as_deref());
    if result.is_err() && created {
        coordinator.retire_empty(&app, &target);
    }
    result
}

#[tauri::command]
pub async fn workspace_native_split(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    split: SplitMode,
) -> Result<WindowSnapshot> {
    let coordinator = &state.workbenches;
    let _gate = coordinator.gate.lock().await;
    let label = webview.label();
    {
        let mut r = coordinator.lock()?;
        let group = r
            .groups
            .get_mut(label)
            .ok_or_else(|| failure("Window is not registered"))?;
        group.split = if group.tabs.len() < 2 {
            SplitMode::None
        } else {
            split
        };
        group.split_area = None;
        r.revision = r.revision.wrapping_add(1);
    }
    coordinator.apply(&app, label)?;
    coordinator.snapshot(label)
}

#[tauri::command]
pub async fn workspace_native_split_geometry(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    secondary_id: Option<String>,
    area: Option<Area>,
) -> Result<()> {
    if area.is_some_and(|rect| !rect.valid()) {
        return Err(failure("Invalid split terminal geometry"));
    }
    let coordinator = &state.workbenches;
    let _gate = coordinator.gate.lock().await;
    let owner = {
        let mut r = coordinator.lock()?;
        let (id, route) = NativeWorkspaces::session_for_view(&r, webview.label())
            .ok_or_else(|| failure("Workspace renderer is not registered"))?;
        let id = id.to_owned();
        let owner = route.window.clone();
        let group = r
            .groups
            .get_mut(&owner)
            .ok_or_else(|| failure("Workspace owner is missing"))?;
        if group.active.as_deref() != Some(&id) || group.secondary() != secondary_id.as_deref() {
            return Ok(()); // A delayed observer from an old primary view.
        }
        group.split_area = secondary_id.zip(area);
        owner
    };
    coordinator.apply(&app, &owner)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CursorMirror {
    source_id: String,
    cursor: String,
}

fn allowed_cursor(cursor: &str) -> bool {
    matches!(
        cursor,
        "auto"
            | "default"
            | "pointer"
            | "text"
            | "vertical-text"
            | "not-allowed"
            | "wait"
            | "progress"
            | "crosshair"
            | "move"
            | "grab"
            | "grabbing"
            | "col-resize"
            | "row-resize"
            | "ew-resize"
            | "ns-resize"
            | "nesw-resize"
            | "nwse-resize"
            | "e-resize"
            | "w-resize"
            | "n-resize"
            | "s-resize"
            | "ne-resize"
            | "nw-resize"
            | "se-resize"
            | "sw-resize"
            | "all-scroll"
            | "help"
            | "context-menu"
            | "cell"
            | "copy"
            | "alias"
            | "no-drop"
            | "zoom-in"
            | "zoom-out"
    )
}

/// Work around overlapping WKWebViews competing for NSCursor (wry#1763).
/// A renderer can mirror only a standard CSS cursor to its own underlay.
#[tauri::command]
pub fn workspace_native_cursor(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    window_id: String,
    cursor: String,
    x: f64,
    y: f64,
) -> Result<bool> {
    if !cfg!(target_os = "macos") || !allowed_cursor(&cursor) {
        return Ok(false);
    }
    let (owner, primary, payload) = {
        let r = state.workbenches.lock()?;
        let Some((id, route)) = NativeWorkspaces::session_for_view(&r, webview.label()) else {
            return Ok(false);
        };
        let Some(group) = r.groups.get(&route.window) else {
            return Ok(false);
        };
        if route.window != window_id || !group.cursor_source_allowed(id, x, y) {
            return Ok(false);
        }
        (
            route.window.clone(),
            if group.secondary() == Some(id) {
                group.active.as_deref().map(view_label)
            } else {
                None
            },
            CursorMirror {
                source_id: id.to_owned(),
                cursor,
            },
        )
    };
    app.emit_to(
        EventTarget::webview(owner),
        "workspace-native-cursor",
        payload.clone(),
    )
    .map_err(native_error)?;
    if let Some(primary) = primary {
        app.emit_to(
            EventTarget::webview(primary),
            "workspace-native-cursor",
            payload,
        )
        .map_err(native_error)?;
    }
    Ok(true)
}

#[tauri::command]
pub fn workspace_native_request_reconnect(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<()> {
    let mut r = state.workbenches.lock()?;
    let (id, route) = NativeWorkspaces::session_for_view(&r, webview.label())
        .ok_or_else(|| failure("Workspace renderer is not registered"))?;
    let info = route.info.as_ref().unwrap();
    if route.local
        || info.host_id.is_none()
        || !matches!(
            info.status.as_str(),
            "disconnected" | "closed" | "failed" | "error"
        )
    {
        return Err(failure("Only a disconnected SSH session can reconnect"));
    }
    let id = id.to_owned();
    let window = route.window.clone();
    let group = r
        .groups
        .get_mut(&window)
        .ok_or_else(|| failure("Workspace owner is missing"))?;
    if group.reconnect_requests.insert(id) {
        r.revision = r.revision.wrapping_add(1);
    }
    Ok(())
}

#[tauri::command]
pub fn workspace_native_take_reconnect_requests(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<Vec<String>> {
    let mut r = state.workbenches.lock()?;
    let group = r
        .groups
        .get_mut(webview.label())
        .ok_or_else(|| failure("Window is not registered"))?;
    // Requests are queued by a session-scoped native command, not a
    // renderer-supplied cross-window event. Consume each request once.
    let mut requests: Vec<_> = group.reconnect_requests.drain().collect();
    requests.sort();
    if !requests.is_empty() {
        r.revision = r.revision.wrapping_add(1);
    }
    Ok(requests)
}

#[tauri::command]
pub async fn workspace_native_monitor_open(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
    language: String,
) -> Result<()> {
    let owner = {
        let r = state.workbenches.lock()?;
        let (id, route) = NativeWorkspaces::session_for_view(&r, webview.label())
            .ok_or_else(|| failure("Workspace renderer is not registered"))?;
        if r.groups
            .get(&route.window)
            .and_then(|g| g.active.as_deref())
            != Some(id)
        {
            return Err(failure("Only the active workspace can detach its monitor"));
        }
        route.window.clone()
    };
    let context = state
        .workbenches
        .monitor_context(&owner, &state.store.settings()?, language)?
        .ok_or_else(|| failure("Workspace owner is missing"))?;
    super::monitor_window::monitor_window_open(app, state, context).await
}

#[tauri::command]
pub async fn workspace_native_monitor_dock(
    app: AppHandle,
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<()> {
    let owner = {
        let r = state.workbenches.lock()?;
        NativeWorkspaces::session_for_view(&r, webview.label())
            .ok_or_else(|| failure("Workspace renderer is not registered"))?
            .1
            .window
            .clone()
    };
    if !state.detached_monitor.belongs_to(&owner)? {
        return Err(failure("Detached monitor belongs to another workspace"));
    }
    super::monitor_window::monitor_window_dock(app, state).await
}

#[tauri::command]
pub fn workspace_native_context(
    webview: Webview,
    state: State<'_, AppState>,
) -> Result<ViewContext> {
    let r = state.workbenches.lock()?;
    let (id, route) = NativeWorkspaces::session_for_view(&r, webview.label())
        .ok_or_else(|| failure("Workspace renderer is not registered"))?;
    let group = r
        .groups
        .get(&route.window)
        .ok_or_else(|| failure("Workspace owner is missing"))?;
    let active = group.active.as_deref() == Some(id);
    let visible = group.view_area(id).is_some();
    let terminal_only = group.secondary() == Some(id);
    let secondary_id = if active {
        group.secondary().map(str::to_owned)
    } else {
        None
    };
    Ok(ViewContext {
        session: route.info.clone().unwrap(),
        active,
        visible,
        terminal_only,
        split: if secondary_id.is_some() {
            group.split
        } else {
            SplitMode::None
        },
        secondary_id,
        monitor_detached: state.detached_monitor.belongs_to(&route.window)?,
        window_id: route.window.clone(),
        settings: state.store.settings()?,
        workspace: state.store.preference("workspace")?,
    })
}

#[tauri::command]
pub fn workspace_native_subscribe(
    webview: Webview,
    state: State<'_, AppState>,
    on_event: Channel<TerminalEvent>,
) -> Result<()> {
    let mut r = state.workbenches.lock()?;
    let id = webview
        .label()
        .strip_prefix(VIEW_PREFIX)
        .ok_or_else(|| failure("Invalid renderer"))?;
    let route = r
        .routes
        .get_mut(id)
        .ok_or_else(|| failure("Unknown terminal route"))?;
    if route.info.is_none() || route.channel.is_some() || route.failed {
        return Err(failure("Terminal consumer already assigned or closed"));
    }
    while let Some(event) = route.pending.pop_front() {
        if on_event.send(event).is_err() {
            let owner = route.owner.clone();
            let id = id.to_owned();
            route.fail("Terminal subscription delivery failed");
            tauri::async_runtime::spawn(async move {
                let _ = owner.close(id).await;
            });
            return Err(failure("Terminal subscription failed"));
        }
    }
    route.pending_bytes = 0;
    route.channel = Some(on_event);
    Ok(())
}

#[tauri::command]
pub fn workspace_native_ready(webview: Webview, state: State<'_, AppState>) -> Result<()> {
    let mut r = state.workbenches.lock()?;
    let id = webview
        .label()
        .strip_prefix(VIEW_PREFIX)
        .ok_or_else(|| failure("Invalid renderer"))?;
    let route = r
        .routes
        .get_mut(id)
        .filter(|route| route.info.is_some() && route.channel.is_some() && !route.failed)
        .ok_or_else(|| failure("Terminal renderer is not subscribed"))?;
    route.renderer_ready = true;
    Ok(())
}

#[tauri::command]
pub fn workspace_native_dirty(
    webview: Webview,
    state: State<'_, AppState>,
    dirty: bool,
) -> Result<()> {
    let id = webview
        .label()
        .strip_prefix(VIEW_PREFIX)
        .ok_or_else(|| failure("Invalid renderer"))?;
    let mut r = state.workbenches.lock()?;
    r.routes
        .get_mut(id)
        .ok_or_else(|| failure("Unknown terminal route"))?
        .dirty = dirty;
    Ok(())
}

#[tauri::command]
pub async fn workspace_native_failure(
    webview: Webview,
    state: State<'_, AppState>,
    message: String,
) -> Result<()> {
    let (id, owner) = {
        let mut r = state.workbenches.lock()?;
        let id = webview
            .label()
            .strip_prefix(VIEW_PREFIX)
            .ok_or_else(|| failure("Invalid renderer"))?
            .to_owned();
        let route = r
            .routes
            .get_mut(&id)
            .ok_or_else(|| failure("Unknown terminal route"))?;
        if !route.fail(&message.chars().take(1000).collect::<String>()) {
            return Ok(());
        }
        let owner = route.owner.clone();
        r.revision = r.revision.wrapping_add(1);
        (id, owner)
    };
    owner.close(id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_renderer_cannot_operate_another_session() {
        let state = NativeWorkspaces::default();
        let owner = SessionOwner::Local(std::sync::Weak::new());
        let make = |id: &str| SessionInfo {
            id: id.into(),
            host_id: None,
            address: None,
            name: id.into(),
            local: true,
            status: "connected".into(),
            error: None,
            terminal_failure: None,
            connected_at: 1,
        };
        {
            let mut registry = state.lock().unwrap();
            for id in ["a", "b"] {
                let mut route = Route::new(MAIN.into(), owner.clone(), true);
                route.info = Some(make(id));
                route.bound = true;
                registry.routes.insert(id.into(), route);
                registry
                    .groups
                    .get_mut(MAIN)
                    .unwrap()
                    .insert(id.into(), None)
                    .unwrap();
            }
        }
        let args = |id: &str, local: bool| {
            InvokeBody::Json(serde_json::json!({"sessionId":id,"local":local}))
        };
        assert!(state.authorize("workspace-view-a", "terminal_write", &args("a", true)));
        assert!(!state.authorize("workspace-view-a", "terminal_write", &args("b", true)));
        assert!(!state.authorize("workspace-view-a", "terminal_write", &args("a", false)));
        assert!(!state.authorize("workspace-view-a", "host_secret_status", &args("a", true)));
        assert!(!state.authorize(
            "workspace-view-a",
            "workspace_native_request_reconnect",
            &args("a", true)
        ));
        assert!(!state.authorize(
            "main",
            "workspace_native_request_reconnect",
            &args("a", true)
        ));
        assert!(!state.authorize("main", "native_clipboard_read_text", &args("a", true)));
        assert!(!state.authorize(
            "unregistered-window",
            "native_clipboard_read_text",
            &args("a", true)
        ));
        assert!(state.authorize(
            "workspace-view-a",
            "workspace_native_ready",
            &args("a", true)
        ));
        assert!(!state.authorize("main", "workspace_native_ready", &args("a", true)));
        assert!(!state.authorize("main", "terminal_ack", &args("a", true)));
        // A renderer cannot drive the shell cursor without a visible area.
        assert!(!state.authorize("main", "workspace_native_cursor", &args("a", true)));
        assert!(!state.authorize(
            "workspace-view-a",
            "workspace_native_cursor",
            &args("a", true)
        ));
        assert!(state.authorize("main", "session_close", &args("a", true)));
        assert!(!state.authorize("unregistered-window", "session_close", &args("a", true)));
    }

    #[test]
    fn split_geometry_is_scoped_and_clamped_to_primary_viewport() {
        let mut group = Group::new("Fixture".into());
        group.insert("a".into(), None).unwrap();
        group.insert("b".into(), None).unwrap();
        group.set_active("a".into());
        group.split = SplitMode::Horizontal;
        group.layout = Some(Layout {
            area: Area {
                x: 10.0,
                y: 80.0,
                width: 900.0,
                height: 700.0,
            },
            strip: Area {
                x: 0.0,
                y: 40.0,
                width: 900.0,
                height: 40.0,
            },
            tabs: vec![],
            blocked: false,
        });
        assert!(group.view_area("b").is_none());
        group.split_area = Some((
            "b".into(),
            Area {
                x: 600.0,
                y: 0.0,
                width: 600.0,
                height: 400.0,
            },
        ));
        let area = group.view_area("b").unwrap();
        assert_eq!(
            (area.x, area.y, area.width, area.height),
            (610.0, 80.0, 300.0, 400.0)
        );
        assert!(group.cursor_source_allowed("a", 10.0, 10.0));
        assert!(!group.cursor_source_allowed("a", 650.0, 10.0));
        assert!(group.cursor_source_allowed("b", 10.0, 10.0));
        assert!(!group.cursor_source_allowed("b", 300.0, 10.0));
        assert!(!group.cursor_source_allowed("b", f64::NAN, 0.0));
        assert!(!group.cursor_source_allowed("missing", 0.0, 0.0));
        group.layout.as_mut().unwrap().blocked = true;
        assert!(group.view_area("a").is_none() && group.view_area("b").is_none());
        assert!(!group.cursor_source_allowed("a", 10.0, 10.0));
        group.layout.as_mut().unwrap().blocked = false;
        group.set_active("b".into());
        assert!(group.view_area("a").is_none());
        assert!(group.view_area("b").is_some());
        group.remove("a");
        assert!(group.secondary().is_none());
    }

    #[test]
    fn cursor_mirror_accepts_only_standard_css_keywords() {
        for cursor in [
            "pointer",
            "text",
            "auto",
            "default",
            "col-resize",
            "not-allowed",
        ] {
            assert!(allowed_cursor(cursor));
        }
        for cursor in [
            "none",
            "url(https://example.test/cursor), auto",
            "pointer; color:red",
            "",
        ] {
            assert!(!allowed_cursor(cursor));
        }
    }

    #[test]
    fn detached_window_respects_negative_monitor_origin_work_area_and_scale() {
        let origin = PhysicalPosition::new(-2560, 40);
        let area = PhysicalSize::new(2560, 1400);
        let outer = PhysicalSize::new(1800, 1200);
        assert_eq!(
            detached_position(
                PhysicalPosition::new(-20.0, 1400.0),
                origin,
                area,
                outer,
                1.5
            ),
            PhysicalPosition::new(-1800, 240)
        );
        assert_eq!(
            detached_position(
                PhysicalPosition::new(-2500.0, 45.0),
                origin,
                area,
                outer,
                1.5
            ),
            origin
        );
        assert_eq!(
            detached_position(
                PhysicalPosition::new(-20.0, 1400.0),
                origin,
                area,
                PhysicalSize::new(3000, 2000),
                2.0
            ),
            origin
        );
    }

    #[test]
    fn tab_release_uses_source_origin_and_dpi_including_negative_displays() {
        let point = DropPoint { x: 120.0, y: -40.0 };
        let physical = point
            .physical(PhysicalPosition::new(-1920, 100), 1.5)
            .unwrap();
        assert_eq!((physical.x, physical.y), (-1740.0, 40.0));
        assert!(point.physical(PhysicalPosition::new(0, 0), 0.0).is_err());
        assert!(DropPoint {
            x: f64::NAN,
            y: 0.0
        }
        .physical(PhysicalPosition::new(0, 0), 1.0)
        .is_err());
    }

    #[test]
    fn accepts_actual_local_and_remote_session_ids() {
        let id = uuid::Uuid::new_v4().to_string();
        let local = format!("local-{id}");
        assert!(valid_session_id(&id, false));
        assert!(valid_session_id(&local, true));
        assert!(!valid_session_id(&id, true));
        assert!(!valid_session_id(&local, false));
        assert!(!valid_session_id("local-../bad", true));
    }

    #[test]
    fn child_viewport_cannot_overlap_tab_bar() {
        let mut group = Group::new("Fixture".into());
        group.insert("a".into(), None).unwrap();
        group.set_active("a".into());
        group.layout = Some(Layout {
            area: Area {
                x: 0.0,
                y: 60.0,
                width: 800.0,
                height: 600.0,
            },
            strip: Area {
                x: 0.0,
                y: 42.0,
                width: 800.0,
                height: 38.0,
            },
            tabs: vec![],
            blocked: false,
        });
        let area = group.view_area("a").unwrap();
        assert_eq!((area.y, area.height), (80.0, 580.0));
    }

    #[test]
    fn replacement_keeps_slot_and_selection_without_duplicate_tabs() {
        let mut group = Group::new("Fixture".into());
        for id in ["a", "b", "c"] {
            group.insert(id.into(), None).unwrap();
        }
        group.set_active("c".into());
        group.replace("b", "new-b".into(), false).unwrap();
        assert_eq!(group.tabs, ["a", "new-b", "c"]);
        assert_eq!(group.active.as_deref(), Some("c"));
        group.replace("c", "new-c".into(), false).unwrap();
        assert_eq!(group.active.as_deref(), Some("new-c"));
        assert!(group.replace("missing", "d".into(), true).is_err());
        assert!(group.replace("a", "new-b".into(), true).is_err());
    }

    #[test]
    fn groups_keep_unique_tabs_and_neighbor_on_removal() {
        let mut group = Group::new("Fixture".into());
        group.insert("a".into(), None).unwrap();
        group.insert("b".into(), None).unwrap();
        group.insert("c".into(), Some("b")).unwrap();
        assert_eq!(group.tabs, ["a", "c", "b"]);
        group.active = Some("c".into());
        group.remove("c");
        assert_eq!(group.active.as_deref(), Some("b"));
        assert!(group.insert("a".into(), Some("missing")).is_err());
        assert_eq!(group.tabs, ["a", "b"]);
        group.insert("a".into(), None).unwrap();
        assert_eq!(group.tabs, ["b", "a"]);
    }
}

#[cfg(feature = "native-workbench-smoke")]
pub(crate) mod smoke;
