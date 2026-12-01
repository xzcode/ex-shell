//! Native-only experiment: inspect document evaluation and IPC separately.
use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tauri::{
    ipc::Channel, webview::WebviewBuilder, AppHandle, LogicalPosition, LogicalSize, Manager,
    PhysicalPosition, State, Webview, WebviewUrl, Window,
};

const SOURCE: &str = "probe-source";
const TARGET: &str = "probe-target";
const VIEW: &str = "probe-view";
const MOVES: u32 = 8;

#[derive(Default)]
struct ProbeState {
    finished: OnceLock<i32>,
    channel: Mutex<Option<Channel<u32>>>,
}

fn finish(app: &AppHandle, code: i32, message: &str) {
    if app.state::<ProbeState>().finished.set(code).is_ok() {
        if code == 0 {
            println!("{message}");
        } else {
            eprintln!("{message}");
        }
        app.exit(code);
    }
}

#[tauri::command]
fn probe_ping(webview: Webview, sequence: u32) -> Result<u32, String> {
    if webview.label() != VIEW {
        return Err("Unexpected fixture renderer".into());
    }
    println!("IPC ping {sequence} from {}", webview.label());
    Ok(sequence)
}

#[tauri::command]
fn probe_subscribe(
    webview: Webview,
    state: State<'_, ProbeState>,
    on_event: Channel<u32>,
) -> Result<(), String> {
    if webview.label() != VIEW {
        return Err("Unexpected fixture renderer".into());
    }
    let mut channel = state.channel.lock().map_err(|e| e.to_string())?;
    if channel.is_some() {
        return Err("Duplicate terminal-like channel".into());
    }
    on_event.send(0).map_err(|e| e.to_string())?;
    *channel = Some(on_event);
    Ok(())
}

async fn evaluate(view: &Webview, script: &str) -> Result<serde_json::Value, String> {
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
        .map_err(|_| "JavaScript evaluation callback timed out".to_string())?
        .map_err(|e| e.to_string())?;
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Could not parse evaluation callback: {e}; value={raw}"))?;
    // Some platform adapters return JSON encoded inside a string.
    if let Some(text) = value.as_str() {
        serde_json::from_str(text).or(Ok(value))
    } else {
        Ok(value)
    }
}

async fn wait_for(
    view: &Webview,
    predicate: impl Fn(&serde_json::Value) -> bool,
) -> Result<serde_json::Value, String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(18);
    loop {
        // A child can exist before its document/process is ready. The runtime
        // may drop an evaluation callback during that startup interval.
        let result = evaluate(view, "window.__shellExProbeReport ? window.__shellExProbeReport() : ({ready:false, url:location.href, title:document.title, bridge:typeof window.__TAURI_INTERNALS__, body:document.body?.innerText?.slice(0,300)})").await;
        let diagnostic = match result {
            Ok(value) => {
                if value.get("error").is_some_and(|value| !value.is_null()) {
                    return Err(format!("Renderer reported an error: {value}"));
                }
                if predicate(&value) {
                    return Ok(value);
                }
                value.to_string()
            }
            Err(error) => format!("Evaluation not ready: {error}"),
        };
        if std::time::Instant::now() >= deadline {
            return Err(format!(
                "Renderer did not reach expected state: {diagnostic}"
            ));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn exercise(app: &AppHandle, view: &Webview) -> Result<(), String> {
    // First assert the correct document exists without depending on IPC.
    let ready = wait_for(view, |v| v["ready"] == true).await?;
    println!("Initial document: {ready}");
    let initial = wait_for(view, |v| v["subscribed"] == true && v["lastChannel"] == 0).await?;
    let boot = initial["boot"]
        .as_str()
        .ok_or("Missing boot identity")?
        .to_owned();
    let draft = format!("fixture-draft:{boot}");
    for sequence in 1..=MOVES {
        let destination = if sequence % 2 == 0 { SOURCE } else { TARGET };
        let window = app
            .get_window(destination)
            .ok_or("Missing destination window")?;
        view.reparent(&window).map_err(|e| e.to_string())?;
        if view.window().label() != destination {
            return Err(format!("Unexpected native parent after move {sequence}"));
        }
        view.set_position(PhysicalPosition::new(0, 0))
            .map_err(|e| e.to_string())?;
        view.set_size(window.inner_size().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        view.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        app.state::<ProbeState>()
            .channel
            .lock()
            .map_err(|e| e.to_string())?
            .as_ref()
            .ok_or("Missing persistent channel")?
            .send(sequence)
            .map_err(|e| e.to_string())?;
        view.eval(format!("window.__shellExProbePing?.({sequence})"))
            .map_err(|e| e.to_string())?;
        let report = wait_for(view, |v| {
            v["lastPing"] == sequence && v["lastChannel"] == sequence
        })
        .await?;
        if report["boot"] != boot || report["draft"] != draft || report["moves"] != sequence {
            return Err(format!(
                "Renderer state was lost or duplicated after move {sequence}: {report}"
            ));
        }
        println!("move {sequence}: {destination} — DOM, IPC and persistent channel retained");
    }
    Ok(())
}

fn create_fixture(app: &AppHandle) -> tauri::Result<Webview> {
    let source = Window::builder(app, SOURCE)
        .title("Shell EX probe A")
        .inner_size(680.0, 440.0)
        .position(60.0, 60.0)
        .build()?;
    let _target = Window::builder(app, TARGET)
        .title("Shell EX probe B")
        .inner_size(680.0, 440.0)
        .position(220.0, 160.0)
        .build()?;
    println!("Native fixture windows created");
    let view = source.add_child(
        WebviewBuilder::new(VIEW, WebviewUrl::App("workspace-probe.html".into())).on_page_load(
            |_, payload| {
                println!("Page {:?}: {}", payload.event(), payload.url());
            },
        ),
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(680.0, 440.0),
    )?;
    println!("Child webview created: {}", view.label());
    view.show()?;
    source.show()?;
    source.set_focus()?;
    Ok(view)
}

fn main() {
    // Use the exact production asset pipeline. The test-only HTML and JS
    // are copied into frontendDist before compiling this example.
    let mut context = tauri::generate_context!();
    // Keep one initial window alive so that Windows cannot exit its event
    // loop before the async fixture creates its two actual test windows.
    // The hidden bootstrap is a static test-only page, not the product UI.
    for window in &mut context.config_mut().app.windows {
        window.visible = false;
        window.url = WebviewUrl::App("workspace-probe-bootstrap.html".into());
    }
    context.config_mut().identifier = "com.xzcode.shell-ex.workspace-probe".into();
    println!("Starting isolated native migration application");
    tauri::Builder::default()
        .manage(ProbeState::default())
        .invoke_handler(tauri::generate_handler![probe_ping, probe_subscribe])
        .setup(|app| {
            let handle = app.handle().clone();
            let html = handle
                .asset_resolver()
                .get("workspace-probe.html".into())
                .ok_or("Embedded probe document missing")?;
            if !String::from_utf8_lossy(html.bytes.as_ref())
                .contains("SHELL_EX_WORKSPACE_PROBE_DOCUMENT")
            {
                return Err("Unexpected embedded probe document".into());
            }
            println!("Embedded fixture identity verified");
            let watchdog = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(85));
                finish(&watchdog, 2, "Native migration probe timed out");
            });
            tauri::async_runtime::spawn(async move {
                let result = match create_fixture(&handle) {
                    Ok(view) => exercise(&handle, &view).await,
                    Err(error) => Err(error.to_string()),
                };
                match result {
                    Ok(()) => finish(
                        &handle,
                        0,
                        "WORKSPACE_REPARENT_OK: eight native moves preserved DOM, IPC and channel",
                    ),
                    Err(error) => finish(&handle, 1, &error),
                }
            });
            Ok(())
        })
        .run(context)
        .expect("Could not start the isolated native workspace probe");
}
