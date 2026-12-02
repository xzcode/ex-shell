//! Linux/X11 native pointer and real loopback SSH acceptance.
//! Run only under the existing isolated SSH fixture and smoke feature.
use super::*;

const FIXTURE_HOST: &str = "8e7b1ab0-31f1-4dc6-9d28-f2a6d4b6878e";

fn environment(name: &str) -> std::result::Result<String, String> {
    std::env::var(name).map_err(|_| format!("Missing loopback fixture variable {name}"))
}

async fn prepare(app: &AppHandle) -> std::result::Result<PathBuf, String> {
    if environment("SHELL_EX_TEST_HOST")? != "127.0.0.1"
        || environment("SHELL_EX_TEST_AGENT")? != "1"
    {
        return Err("An isolated loopback SSH agent fixture is required".into());
    }
    let root = PathBuf::from(environment("SHELL_EX_TEST_ROOT")?);
    if !root.is_absolute() || !root.is_dir() {
        return Err("Invalid fixture directory".into());
    }
    let directory = root.join("native-workbench");
    std::fs::create_dir(&directory).map_err(|e| e.to_string())?;
    for (name, file) in [("one", "first-fixture.txt"), ("two", "second-fixture.txt")] {
        let child = directory.join(name);
        std::fs::create_dir(&child).map_err(|e| e.to_string())?;
        std::fs::write(child.join(file), name).map_err(|e| e.to_string())?;
    }
    let state = app.state::<AppState>();
    let host = shell_ex_core::models::Host {
        id: FIXTURE_HOST.into(),
        name: "Isolated native SSH".into(),
        address: "127.0.0.1".into(),
        port: environment("SHELL_EX_TEST_PORT")?
            .parse()
            .map_err(|_| "Invalid loopback fixture port")?,
        username: environment("SHELL_EX_TEST_USER")?,
        group: "Native fixture".into(),
        auth_method: "agent".into(),
        credential_store: "session".into(),
        private_key_path: None,
        proxy: None,
        jump_host_id: None,
        startup_directory: Some(directory.to_string_lossy().into_owned()),
        keep_alive_seconds: 10,
        connect_timeout_seconds: 10,
        favorite: false,
        color: "#123456".into(),
        notes: String::new(),
    };
    let key = state.ssh.probe(&host).await.map_err(|e| e.to_string())?;
    state
        .store
        .save_host(host.clone())
        .map_err(|e| e.to_string())?;
    state
        .store
        .trust(&host, &key.algorithm, &key.fingerprint, false)
        .map_err(|e| e.to_string())?;
    Ok(directory)
}

async fn open_remote(app: &AppHandle, shell: &Webview) -> std::result::Result<String, String> {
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
    let selector = format!("[data-host-id=\"{FIXTURE_HOST}\"]");
    let selector = serde_json::to_string(&selector).map_err(|e| e.to_string())?;
    dom(shell, &format!("!!document.querySelector({selector}) && !!document.querySelector('[data-action=open-local]:not(:disabled)')")).await?;
    shell.eval(format!("document.querySelector({selector})?.dispatchEvent(new MouseEvent('dblclick',{{bubbles:true}}))"))
        .map_err(|e| e.to_string())?;
    let id = until("native SSH registration", || {
        let snapshot = state
            .workbenches
            .snapshot(shell.label())
            .map_err(|e| e.to_string())?;
        Ok((snapshot.sessions.len() == before + 1)
            .then_some(snapshot.active_id)
            .flatten())
    })
    .await?;
    let view = app
        .get_webview(&view_label(&id))
        .ok_or("SSH workspace is missing")?;
    dom(&view, "!!document.querySelector('.native-session-view[data-session-active=true] .xterm-rows') && !!document.querySelector('.path-form input')").await?;
    println!("Opened actual isolated SSH session {id}");
    Ok(id)
}

async fn navigate(
    view: &Webview,
    path: &std::path::Path,
    file: &str,
) -> std::result::Result<(), String> {
    // A mounted input is not evidence that the initial SFTP request finished.
    dom(view, "!!document.querySelector('.file-panel[data-loaded-path]') && document.querySelector('.file-panel')?.getAttribute('aria-busy')==='false'").await?;
    let path = serde_json::to_string(&path.to_string_lossy()).map_err(|e| e.to_string())?;
    view.eval(format!("(()=>{{const input=document.querySelector('.path-form input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,{path});input.dispatchEvent(new Event('input',{{bubbles:true}}));}})()"))
        .map_err(|e| e.to_string())?;
    dom(
        view,
        &format!("document.querySelector('.path-form input')?.value==={path}"),
    )
    .await?;
    view.eval("document.querySelector('.path-form')?.requestSubmit()")
        .map_err(|e| e.to_string())?;
    let file = serde_json::to_string(file).map_err(|e| e.to_string())?;
    dom(view, &format!("document.querySelector('.file-panel')?.dataset.loadedPath==={path} && document.querySelector('.file-list tbody')?.innerText.includes({file})===true && !document.querySelector('.folder-tree-loading')")).await
}

async fn freeze_monitor(view: &Webview) -> std::result::Result<serde_json::Value, String> {
    dom(view, "!!document.querySelector('[data-chart=cpu] polyline')?.getAttribute('points') && document.querySelector('.monitor-uptime')?.innerText!=='—'").await?;
    view.eval("Array.from(document.querySelectorAll('.monitor-panel button')).find(b=>/Pause monitoring|暂停监控/.test(b.title))?.click()")
        .map_err(|e| e.to_string())?;
    dom(view, "Array.from(document.querySelectorAll('.monitor-panel button')).some(b=>/Resume monitoring|恢复监控/.test(b.title))").await?;
    evaluate(
        view,
        "document.querySelector('[data-chart=cpu] polyline')?.getAttribute('points')",
    )
    .await
}

async fn physical_point(
    shell: &Webview,
    selector: &str,
    fraction_x: f64,
    fraction_y: f64,
) -> std::result::Result<PhysicalPosition<i32>, String> {
    let selector = serde_json::to_string(selector).map_err(|e| e.to_string())?;
    let value = evaluate(shell, &format!("(()=>{{const r=document.querySelector({selector})?.getBoundingClientRect();return r?{{x:r.left+r.width*{fraction_x},y:r.top+r.height*{fraction_y}}}:null;}})()")).await?;
    let origin = shell.window().inner_position().map_err(|e| e.to_string())?;
    let scale = shell.window().scale_factor().map_err(|e| e.to_string())?;
    let x = value["x"].as_f64().ok_or("Missing tab position")?;
    let y = value["y"].as_f64().ok_or("Missing tab position")?;
    Ok(PhysicalPosition::new(
        (origin.x as f64 + x * scale).round() as i32,
        (origin.y as f64 + y * scale).round() as i32,
    ))
}

async fn drag(
    source: &Webview,
    from: PhysicalPosition<i32>,
    to: PhysicalPosition<i32>,
) -> std::result::Result<(), String> {
    source.window().set_focus().map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let result = tokio::task::spawn_blocking(move || {
        let mut command = std::process::Command::new("xdotool");
        command.args([
            "mousemove",
            &from.x.to_string(),
            &from.y.to_string(),
            "sleep",
            "0.15",
            "mousedown",
            "1",
            "sleep",
            "0.15",
        ]);
        for step in 1..=16 {
            let x = from.x + (to.x - from.x) * step / 16;
            let y = from.y + (to.y - from.y) * step / 16;
            command.args([
                "mousemove",
                &x.to_string(),
                &y.to_string(),
                "sleep",
                "0.035",
            ]);
        }
        command.args(["sleep", "0.2", "mouseup", "1"]);
        command.output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    if !result.status.success() {
        return Err(format!(
            "X11 pointer drag failed: {}",
            String::from_utf8_lossy(&result.stderr)
        ));
    }
    Ok(())
}

pub(super) async fn exercise(app: &AppHandle, main: &Webview) -> std::result::Result<(), String> {
    let root = prepare(app).await?;
    let state = app.state::<AppState>();
    let coordinator = &state.workbenches;
    main.eval("Array.from(document.querySelectorAll('.session-bar button')).find(b=>/Split side by side|左右分屏/.test(b.title))?.click()")
        .map_err(|e| e.to_string())?;
    until("leave local split", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        Ok((r.groups[MAIN].split == SplitMode::None).then_some(()))
    })
    .await?;
    main.window()
        .set_position(PhysicalPosition::new(25, 40))
        .map_err(|e| e.to_string())?;
    let first = open_remote(app, main).await?;
    let first_view = app
        .get_webview(&view_label(&first))
        .ok_or("First remote view missing")?;
    navigate(&first_view, &root.join("one"), "first-fixture.txt").await?;
    let second = open_remote(app, main).await?;
    let view = app
        .get_webview(&view_label(&second))
        .ok_or("Second remote view missing")?;
    navigate(&view, &root.join("two"), "second-fixture.txt").await?;
    let curve = freeze_monitor(&view).await?;
    echo_marker_for(&view, &second, "REMOTE_BEFORE", false).await?;
    let boot = evaluate(
        &view,
        "window.__shellExSmokeBoot=String(Math.random()); window.__shellExSmokeBoot",
    )
    .await?;
    let tab = format!("[data-session-tab-id=\"{second}\"]");
    dom(
        main,
        &format!(
            "!!document.querySelector({}) && !document.querySelector('.modal-scrim')",
            serde_json::to_string(&tab).unwrap()
        ),
    )
    .await?;
    let from = physical_point(main, &tab, 0.5, 0.5).await?;
    let to = PhysicalPosition::new(from.x, from.y + 160);
    drag(main, from, to).await?;
    let target = until("physical remote tab tear-off", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        Ok(r.routes
            .get(&second)
            .filter(|route| route.window != MAIN)
            .map(|route| route.window.clone()))
    })
    .await?;
    let shell = app.get_webview(&target).ok_or("Remote workbench missing")?;
    dom(
        &view,
        &format!(
            "document.querySelector('.native-session-view')?.dataset.windowId==={}",
            serde_json::to_string(&target).unwrap()
        ),
    )
    .await?;
    shell
        .window()
        .set_position(PhysicalPosition::new(1600, 40))
        .map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let path =
        serde_json::to_string(&root.join("two").to_string_lossy()).map_err(|e| e.to_string())?;
    dom(&view, &format!("document.querySelector('.path-form input')?.value==={path} && document.querySelector('.file-list tbody')?.innerText.includes('second-fixture.txt')===true")).await?;
    if evaluate(&view, "window.__shellExSmokeBoot").await? != boot
        || evaluate(
            &view,
            "document.querySelector('[data-chart=cpu] polyline')?.getAttribute('points')",
        )
        .await?
            != curve
    {
        return Err("Physical tear-off lost the remote renderer or cached monitor".into());
    }
    echo_marker_for(&view, &second, "REMOTE_DETACHED", false).await?;
    dom(&first_view, "document.querySelector('.file-list tbody')?.innerText.includes('first-fixture.txt')===true").await?;
    let first_tab = format!("[data-session-tab-id=\"{first}\"]");
    let from = physical_point(&shell, &tab, 0.5, 0.5).await?;
    let to = physical_point(main, &first_tab, 0.2, 0.5).await?;
    if from.x < 1500 || to.x >= 1500 {
        return Err("X11 workbenches are not on separate visible screen regions".into());
    }
    drag(&shell, from, to).await?;
    until("physical remote tab docking", || {
        let r = coordinator.lock().map_err(|e| e.to_string())?;
        let tabs = &r.groups[MAIN].tabs;
        let inserted = tabs
            .windows(2)
            .any(|pair| pair[0] == second && pair[1] == first);
        Ok((inserted
            && !r.groups.contains_key(&target)
            && r.routes
                .get(&second)
                .is_some_and(|route| route.window == MAIN && !route.failed))
        .then_some(()))
    })
    .await?;
    dom(
        &view,
        "document.querySelector('.native-session-view')?.dataset.windowId==='main'",
    )
    .await?;
    if evaluate(&view, "window.__shellExSmokeBoot").await? != boot {
        return Err("Physical docking reloaded the remote renderer".into());
    }
    dom(&view, &format!("document.querySelector('.path-form input')?.value==={path} && document.querySelector('.file-list tbody')?.innerText.includes('second-fixture.txt')===true")).await?;
    echo_marker_for(&view, &second, "REMOTE_DOCKED", false).await?;
    exercise_editor(app, &view, &root.join("two/second-fixture.txt")).await?;
    let before = coordinator
        .snapshot(MAIN)
        .map_err(|e| e.to_string())?
        .sessions;
    let index = before
        .iter()
        .position(|session| session.id == second)
        .ok_or("Remote reconnect source missing")?;
    let args =
        serde_json::json!({"sessionId":second,"local":false,"data":STANDARD.encode("exit\r")});
    view.eval(format!(
        "window.__TAURI_INTERNALS__.invoke('terminal_write',{args})"
    ))
    .map_err(|e| e.to_string())?;
    dom(
        &view,
        "!!document.querySelector('[data-action=reconnect-session]')",
    )
    .await?;
    view.eval("document.querySelector('[data-action=reconnect-session]')?.click()")
        .map_err(|e| e.to_string())?;
    let replacement = until("real SSH reconnect replaces original tab", || {
        let snapshot = coordinator.snapshot(MAIN).map_err(|e| e.to_string())?;
        Ok((snapshot.sessions.len() == before.len()
            && snapshot.sessions.get(index).is_some_and(|session| {
                session.id != second
                    && session.name == before[index].name
                    && session.status == "connected"
            })
            && !snapshot.sessions.iter().any(|session| session.id == second))
        .then(|| snapshot.sessions[index].id.clone()))
    })
    .await?;
    let new_view = app
        .get_webview(&view_label(&replacement))
        .ok_or("Reconnected native renderer is missing")?;
    dom(&new_view, "!!document.querySelector('.xterm-rows')").await?;
    echo_marker_for(&new_view, &replacement, "REMOTE_RECONNECTED", false).await?;
    println!("REMOTE_WORKBENCH_SMOKE_OK: real SSH, physical X11 tear-off/docking, editor and in-place reconnect");
    Ok(())
}

async fn exercise_editor(
    app: &AppHandle,
    view: &Webview,
    path: &std::path::Path,
) -> std::result::Result<(), String> {
    view.eval("Array.from(document.querySelectorAll('.file-list tbody tr')).find(row=>row.innerText.includes('second-fixture.txt'))?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))")
        .map_err(|e| e.to_string())?;
    let editor = until("standalone remote editor window", || {
        Ok(app.get_webview(crate::editor_window::LABEL))
    })
    .await?;
    dom(&editor, "document.querySelectorAll('.editor-window-tabs [role=tab]').length===1 && document.querySelector('.editor-window-pane .view-lines')?.innerText.includes('two')===true").await?;
    // Open the same file again; the existing document and renderer are reused.
    view.eval("Array.from(document.querySelectorAll('.file-list tbody tr')).find(row=>row.innerText.includes('second-fixture.txt'))?.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))")
        .map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(350)).await;
    dom(
        &editor,
        "document.querySelectorAll('.editor-window-tabs [role=tab]').length===1",
    )
    .await?;
    let point = physical_point(&editor, ".editor-window-monaco .view-lines", 0.12, 0.12).await?;
    editor.window().set_focus().map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let result = tokio::task::spawn_blocking(move || {
        std::process::Command::new("xdotool")
            .args([
                "mousemove",
                &point.x.to_string(),
                &point.y.to_string(),
                "click",
                "1",
                "key",
                "ctrl+a",
                "type",
                "--clearmodifiers",
                "shell-ex-native-edited",
            ])
            .output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    if !result.status.success() {
        return Err("Native editor keyboard input failed".into());
    }
    dom(&editor, "!!document.querySelector('.editor-window-dirty') && document.querySelector('.editor-window-pane .view-lines')?.innerText.includes('shell-ex-native-edited')===true").await?;
    editor.eval("Array.from(document.querySelectorAll('.editor-window-menu button')).find(b=>/^(Save|保存)$/.test(b.innerText.trim()))?.click()")
        .map_err(|e| e.to_string())?;
    until("remote editor saved actual fixture file", || {
        let text = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        Ok((text == "shell-ex-native-edited").then_some(()))
    })
    .await?;
    dom(&editor, "!document.querySelector('.editor-window-dirty')").await?;
    editor.window().close().map_err(|e| e.to_string())?;
    dom(
        &editor,
        "document.querySelectorAll('.editor-window-tabs [role=tab]').length===0",
    )
    .await?;
    println!("REMOTE_EDITOR_SMOKE_OK: native editor reused document, accepted keyboard input and saved actual SSH file");
    Ok(())
}
