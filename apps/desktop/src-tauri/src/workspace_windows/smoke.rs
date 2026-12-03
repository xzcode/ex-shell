//! Opt-in actual product WebView + local PTY acceptance, never used in a release.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::PathBuf;

pub(crate) fn data_dir() -> Result<PathBuf> {
    let path = std::env::var_os("SHELL_EX_NATIVE_SMOKE_DIR")
        .map(PathBuf::from)
        .ok_or_else(|| failure("SHELL_EX_NATIVE_SMOKE_DIR is required"))?;
    if !path.is_absolute() || !path.is_dir() || std::fs::read_dir(&path)?.next().is_some() {
        return Err(failure(
            "Smoke data directory must be an existing empty absolute path",
        ));
    }
    Ok(path)
}

async fn evaluate(view: &Webview, script: &str) -> std::result::Result<serde_json::Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    view.eval_with_callback(script.to_owned(), move |value| {
        if let Ok(mut tx) = tx.lock() {
            if let Some(tx) = tx.take() {
                let _ = tx.send(value);
            }
        }
    })
    .map_err(|e| e.to_string())?;
    let raw = tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .map_err(|_| format!("Evaluation timed out in {}", view.label()))?
        .map_err(|e| e.to_string())?;
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if let Some(text) = value.as_str() {
        serde_json::from_str(text).or(Ok(value))
    } else {
        Ok(value)
    }
}

async fn until<T>(
    description: &str,
    mut check: impl FnMut() -> std::result::Result<Option<T>, String>,
) -> std::result::Result<T, String> {
    let deadline = Instant::now() + Duration::from_secs(18);
    loop {
        if let Some(value) = check()? {
            return Ok(value);
        }
        if Instant::now() >= deadline {
            return Err(format!("Timed out: {description}"));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn dom(view: &Webview, predicate: &str) -> std::result::Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(18);
    loop {
        let diagnostic = match evaluate(view, predicate).await {
            Ok(value) if value == true => return Ok(()),
            Ok(value) => value.to_string(),
            Err(error) => error,
        };
        if Instant::now() >= deadline {
            let page = evaluate(view, "({url:location.href,title:document.title,body:document.body?.innerText?.slice(0,600),filePath:document.querySelector('.path-form input')?.value,loadedPath:document.querySelector('.file-panel')?.dataset.loadedPath,currentPath:document.querySelector('.file-panel')?.dataset.currentPath,fileBusy:document.querySelector('.file-panel')?.getAttribute('aria-busy'),fileText:document.querySelector('.file-panel')?.innerText?.slice(0,1400),treePending:document.querySelectorAll('.folder-tree-loading').length})").await;
            return Err(format!(
                "DOM predicate failed in {}: {predicate}; {diagnostic}; {page:?}",
                view.label()
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn open_local(shell: &Webview, app: &AppHandle) -> std::result::Result<String, String> {
    let state = app.state::<AppState>();
    let before = state
        .workbenches
        .snapshot(shell.label())
        .map_err(|e| e.to_string())?
        .sessions
        .len();
    shell
        .eval("document.querySelector('.manage-hosts-button')?.click()")
        .map_err(|e| e.to_string())?;
    dom(
        shell,
        "!!document.querySelector('[data-action=open-local]:not(:disabled)')",
    )
    .await?;
    println!("Local terminal action is ready in {}", shell.label());
    shell
        .eval("document.querySelector('[data-action=open-local]:not(:disabled)')?.click()")
        .map_err(|e| e.to_string())?;
    let result = until("local PTY registration", || {
        let snapshot = state
            .workbenches
            .snapshot(shell.label())
            .map_err(|e| e.to_string())?;
        Ok((snapshot.sessions.len() == before + 1)
            .then_some(snapshot.active_id)
            .flatten())
    })
    .await;
    let id = match result {
        Ok(id) => id,
        Err(error) => {
            let page = evaluate(shell, "({body:document.body?.innerText?.slice(0,1500),localDisabled:document.querySelector('[data-action=open-local]')?.disabled,toast:document.querySelector('.toast-stack')?.innerText})").await;
            let registry = state.workbenches.lock().map_err(|e| e.to_string())?;
            let routes: Vec<_> = registry
                .routes
                .iter()
                .map(|(id, route)| {
                    (
                        id,
                        &route.window,
                        route.bound,
                        route.failed,
                        route.info.is_some(),
                    )
                })
                .collect();
            return Err(format!(
                "{error}; shell={}; routes={routes:?}; page={page:?}",
                shell.label()
            ));
        }
    };
    #[cfg(target_os = "macos")]
    {
        let registry = state.workbenches.lock().map_err(|e| e.to_string())?;
        if !registry
            .routes
            .get(&id)
            .is_some_and(|route| route.renderer_ready && route.channel.is_some())
        {
            return Err("Unprepared AppKit terminal was committed to the tab strip".into());
        }
    }
    let view = app
        .get_webview(&view_label(&id))
        .ok_or("Local workspace WebView missing")?;
    dom(
        &view,
        "(()=>{const root=document.querySelector('.native-session-view[data-session-active=true][data-session-visible=true]');const rows=root?.querySelector('.xterm-rows');return !!rows&&rows.getBoundingClientRect().width>100&&rows.getBoundingClientRect().height>50})()",
    )
    .await?;
    until("local terminal channel", || {
        let registry = state.workbenches.lock().map_err(|e| e.to_string())?;
        Ok(registry
            .routes
            .get(&id)
            .filter(|route| route.renderer_ready && route.channel.is_some() && !route.failed)
            .map(|_| ()))
    })
    .await?;
    println!("Opened actual local PTY {id} in {}", shell.label());
    Ok(id)
}

async fn echo_marker(view: &Webview, id: &str, suffix: &str) -> std::result::Result<(), String> {
    echo_marker_for(view, id, suffix, true).await
}

async fn echo_marker_for(
    view: &Webview,
    id: &str,
    suffix: &str,
    local: bool,
) -> std::result::Result<(), String> {
    // The marker is assembled by the shell, so the echoed input alone cannot
    // satisfy the check. No network access, files or credentials are used.
    let command = if cfg!(windows) && local {
        format!("echo SHELL_EX_NATIVE_^{}\r", suffix)
    } else {
        format!("printf '%s%s\\n' SHELL_EX_NATIVE_ {}\r", suffix)
    };
    let args = serde_json::json!({"sessionId":id,"local":local,"data":STANDARD.encode(command)});
    view.eval(format!(
        "window.__shellExSmokeWrite='pending'; window.__TAURI_INTERNALS__.invoke('terminal_write', {args}).then(()=>window.__shellExSmokeWrite='ok',e=>window.__shellExSmokeWrite=String(e?.message??e))"
    )).map_err(|e| e.to_string())?;
    dom(view, "window.__shellExSmokeWrite==='ok'").await?;
    let marker =
        serde_json::to_string(&format!("SHELL_EX_NATIVE_{suffix}")).map_err(|e| e.to_string())?;
    dom(
        view,
        &format!("document.querySelector('.xterm-rows')?.innerText.includes({marker})===true"),
    )
    .await
}

async fn move_by_menu(
    shell: &Webview,
    id: &str,
    destination: &str,
) -> std::result::Result<(), String> {
    let id = serde_json::to_string(id).map_err(|e| e.to_string())?;
    let destination = serde_json::to_string(destination).map_err(|e| e.to_string())?;
    shell.eval(format!(
        "Array.from(document.querySelectorAll('[data-session-tab-id]')).find(el=>el.dataset.sessionTabId==={id})?.dispatchEvent(new MouseEvent('contextmenu',{{bubbles:true,clientX:150,clientY:60}}))"
    )).map_err(|e| e.to_string())?;
    dom(
        shell,
        "!!document.querySelector('.session-tab-menu button')",
    )
    .await?;
    shell.eval(format!(
        "Array.from(document.querySelectorAll('.session-tab-menu button')).find(el=>el.dataset.windowTarget==={destination})?.click()"
    )).map_err(|e| e.to_string())?;
    Ok(())
}

async fn exercise(app: &AppHandle) -> std::result::Result<(), String> {
    let main = app.get_webview(MAIN).ok_or("Main shell missing")?;
    dom(&main, "!!document.querySelector('.native-workbench-shell')").await?;
    let a = open_local(&main, app).await?;
    let b = open_local(&main, app).await?;
    let state = app.state::<AppState>();
    let coordinator = &state.workbenches;
    let view = app
        .get_webview(&view_label(&b))
        .ok_or("Second workspace missing")?;
    echo_marker(&view, &b, "BEFORE_MOVE").await?;
    let boot = evaluate(
        &view,
        "window.__shellExSmokeBoot=String(Math.random()); window.__shellExSmokeBoot",
    )
    .await?;
    move_by_menu(&main, &b, "new").await?;
    let target = until("new window ownership", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        Ok(r.routes
            .get(&b)
            .filter(|route| route.window != MAIN)
            .map(|route| route.window.clone()))
    })
    .await?;
    let shell = until("secondary workbench shell", || Ok(app.get_webview(&target))).await?;
    dom(&shell, "!!document.querySelector('.native-workbench-shell .manage-hosts-button') || (!!document.querySelector('.native-workbench-shell') && !!document.querySelector('.manage-hosts-button'))").await?;
    dom(
        &view,
        &format!(
            "document.querySelector('.native-session-view')?.dataset.windowId==={}",
            serde_json::to_string(&target).unwrap()
        ),
    )
    .await?;
    if view.window().label() != target
        || evaluate(&view, "window.__shellExSmokeBoot").await? != boot
    {
        return Err("Reparent changed the actual terminal renderer".into());
    }
    // GTK's fixed-parent Wry bounds getter only returns allocated size.
    // On Linux validate the actual native hit target via a physical click.
    #[cfg(not(target_os = "linux"))]
    until("native child does not overlap detached tab toolbar", || {
        let bottom = {
            let r = coordinator.lock().map_err(|e| e.to_string())?;
            let Some(layout) = r.groups[&target].layout.as_ref() else {
                return Ok(None);
            };
            if layout.blocked {
                return Ok(None);
            }
            layout.strip.y + layout.strip.height
        };
        // Do not hold the registry mutex during synchronous native UI queries.
        let expected = bottom * shell.window().scale_factor().map_err(|e| e.to_string())?;
        let position = view.position().map_err(|e| e.to_string())?;
        Ok((position.y as f64 + 2.0 >= expected).then_some(()))
    })
    .await?;
    dom(&shell, "(()=>{const button=document.querySelector('[data-action=dock-main]');const bar=document.querySelector('.session-bar');if(!button||!bar)return false;const b=button.getBoundingClientRect(),r=bar.getBoundingClientRect();return b.height>20&&b.top>=r.top&&b.bottom<=r.bottom})()").await?;
    echo_marker(&view, &b, "AFTER_DETACH").await?;
    let c = open_local(&shell, app).await?;
    {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        if r.groups[MAIN].tabs != [a.clone()] || r.groups[&target].tabs != [b.clone(), c.clone()] {
            return Err("New connection was registered in the wrong workbench".into());
        }
    }
    // The explicit button must work on every native OS even when cross-window
    // pointer delivery is unavailable. Select b without disturbing c.
    shell.eval(format!(
        "Array.from(document.querySelectorAll('[data-session-tab-id]')).find(el=>el.dataset.sessionTabId==={})?.click()",
        serde_json::to_string(&b).unwrap()
    )).map_err(|e| e.to_string())?;
    until("select tab for explicit docking", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        Ok((r.groups[&target].active.as_ref() == Some(&b)).then_some(()))
    })
    .await?;
    dom(
        &shell,
        "!!document.querySelector('[data-action=dock-main]:not(:disabled)')",
    )
    .await?;
    // The shell snapshot is asynchronous; wait for its selected tab as well.
    dom(
        &shell,
        &format!(
            "document.querySelector('.session-tab.selected')?.dataset.sessionTabId==={}",
            serde_json::to_string(&b).unwrap()
        ),
    )
    .await?;
    #[cfg(target_os = "linux")]
    {
        shell.window().set_focus().map_err(|e| e.to_string())?;
        tokio::time::sleep(Duration::from_millis(250)).await;
        let button = evaluate(&shell, "(()=>{const r=document.querySelector('[data-action=dock-main]:not(:disabled)')?.getBoundingClientRect();return r?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()").await?;
        let origin = shell.window().inner_position().map_err(|e| e.to_string())?;
        let scale = shell.window().scale_factor().map_err(|e| e.to_string())?;
        let x = origin.x + (button["x"].as_f64().ok_or("Missing merge x")? * scale).round() as i32;
        let y = origin.y + (button["y"].as_f64().ok_or("Missing merge y")? * scale).round() as i32;
        let output = tokio::task::spawn_blocking(move || {
            std::process::Command::new("xdotool")
                .args(["mousemove", &x.to_string(), &y.to_string(), "click", "1"])
                .output()
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        if !output.status.success() {
            return Err("Physical click on detached merge button failed".into());
        }
    }
    #[cfg(not(target_os = "linux"))]
    shell
        .eval("document.querySelector('[data-action=dock-main]:not(:disabled)')?.click()")
        .map_err(|e| e.to_string())?;
    let docking_result = until("dock tab back into main", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        Ok(r.routes
            .get(&b)
            .filter(|route| route.window == MAIN)
            .map(|_| ()))
    })
    .await;
    if let Err(error) = docking_result {
        let page = evaluate(&shell, "({body:document.body?.innerText?.slice(0,1000),mergeDisabled:document.querySelector('[data-action=dock-main]')?.disabled,mergeRect:document.querySelector('[data-action=dock-main]')?.getBoundingClientRect()?.toJSON(),overlay:!!document.querySelector('.modal-scrim')})").await;
        let snapshot = coordinator.snapshot(&target).map_err(|e| e.to_string())?;
        return Err(format!(
            "{error}; active={:?}; windowError={:?}; shell={page:?}",
            snapshot.active_id, snapshot.window_error
        ));
    }
    dom(
        &view,
        "document.querySelector('.native-session-view')?.dataset.windowId==='main'",
    )
    .await?;
    if evaluate(&view, "window.__shellExSmokeBoot").await? != boot {
        return Err("Docking reloaded the terminal renderer".into());
    }
    echo_marker(&view, &b, "AFTER_DOCK").await?;
    // Closing a populated secondary workbench must dock its remaining session.
    let native_window = app
        .get_window(&target)
        .ok_or("Secondary native window missing")?;
    native_window.close().map_err(|e| e.to_string())?;
    until("secondary close docks remaining session", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        Ok((!r.groups.contains_key(&target)
            && r.groups[MAIN].tabs == [a.clone(), b.clone(), c.clone()])
        .then_some(()))
    })
    .await?;
    // A real split reserves a native sibling rectangle in the primary view.
    main.eval("Array.from(document.querySelectorAll('.session-bar button')).find(el=>/Split side by side|左右分屏/.test(el.title))?.click()").map_err(|e| e.to_string())?;
    until("terminal-only native split", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        let group = &r.groups[MAIN];
        Ok((group.split == SplitMode::Horizontal
            && group
                .secondary()
                .and_then(|id| group.view_area(id))
                .is_some())
        .then_some(()))
    })
    .await?;
    {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        if r.routes.len() != 3
            || r.routes
                .values()
                .any(|route| route.failed || route.channel.is_none())
        {
            return Err("Unexpected reconnect, duplicate or failed terminal delivery".into());
        }
    }
    println!(
        "LOCAL_WORKBENCH_SMOKE_OK: actual local terminals, window ownership, dock, close and split"
    );
    #[cfg(target_os = "linux")]
    if std::env::var("SHELL_EX_NATIVE_SMOKE_REMOTE").as_deref() == Ok("1") {
        remote::exercise(app, &main).await?;
    }
    println!("NATIVE_WORKBENCH_SMOKE_OK: required native lifecycle checks passed");
    Ok(())
}

#[cfg(target_os = "linux")]
mod remote;

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let result = tokio::time::timeout(Duration::from_secs(270), exercise(&app)).await;
        match result {
            Ok(Ok(())) => app.exit(0),
            Ok(Err(error)) => {
                eprintln!("Native workbench smoke failed: {error}");
                app.exit(1);
            }
            Err(_) => {
                eprintln!("Native workbench smoke timed out");
                app.exit(2);
            }
        }
    });
}
