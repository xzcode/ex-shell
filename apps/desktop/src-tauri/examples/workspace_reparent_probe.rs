//! Native-only opt-in experiment. No production AppState or SSH commands.
use std::{
    sync::{Mutex, OnceLock},
    time::Duration,
};
use tauri::{
    webview::WebviewBuilder, AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition,
    State, WebviewUrl, Window,
};

const SOURCE: &str = "probe-source";
const TARGET: &str = "probe-target";
const VIEW: &str = "probe-view";
const MOVES: u32 = 8;

#[derive(Default)]
struct Progress {
    boot: Option<String>,
    sequence: u32,
}

#[derive(Default)]
struct ProbeState {
    progress: Mutex<Progress>,
    // The result is set only by the first successful completion or failure.
    finished: OnceLock<i32>,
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
async fn probe_tick(
    app: AppHandle,
    state: State<'_, ProbeState>,
    boot: String,
    sequence: u32,
    draft: String,
) -> Result<(), String> {
    println!("IPC tick {sequence}");
    let result = (|| {
        let mut progress = state.progress.lock().map_err(|e| e.to_string())?;
        if let Some(original) = &progress.boot {
            if original != &boot {
                return Err("Renderer reloaded after reparenting".into());
            }
        } else {
            progress.boot = Some(boot.clone());
        }
        if sequence != progress.sequence + 1 || draft != format!("fixture-draft:{boot}") {
            return Err("In-memory counter or DOM input state was lost".into());
        }
        let view = app.get_webview(VIEW).ok_or("Missing probe webview")?;
        let expected = if progress.sequence % 2 == 0 {
            SOURCE
        } else {
            TARGET
        };
        if view.window().label() != expected {
            return Err(format!("Unexpected webview parent; expected {expected}"));
        }
        progress.sequence = sequence;
        if sequence > MOVES {
            return Ok(true);
        }
        let destination = if expected == SOURCE { TARGET } else { SOURCE };
        let window = app
            .get_window(destination)
            .ok_or("Missing destination window")?;
        view.reparent(&window).map_err(|e| e.to_string())?;
        view.set_position(PhysicalPosition::new(0, 0))
            .map_err(|e| e.to_string())?;
        view.set_size(window.inner_size().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        view.set_auto_resize(true).map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        println!("move {sequence}: {expected} -> {destination}");
        Ok(false)
    })();
    match result {
        Ok(true) => {
            finish(
                &app,
                0,
                "WORKSPACE_REPARENT_OK: eight native moves preserved renderer and DOM state",
            );
            Ok(())
        }
        Ok(false) => Ok(()),
        Err(error) => {
            finish(&app, 1, &error);
            Err(error)
        }
    }
}

fn create_fixture(app: &AppHandle) -> tauri::Result<()> {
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
        WebviewBuilder::new(VIEW, WebviewUrl::App("index.html".into()))
            .on_page_load(|webview, payload| {
                println!("Page {:?}: {}", payload.event(), payload.url());
                if payload.event() == tauri::webview::PageLoadEvent::Finished {
                    // The fixture runs via eval as well as the embedded JS path.
                    // The JS guard ensures only one counter is ever started.
                    if let Err(error) = webview.eval(include_str!("../probe-web/probe.js")) {
                        eprintln!("Fixture script evaluation failed: {error}");
                    }
                }
            }),
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(680.0, 440.0),
    )?;
    println!("Child webview created: {}", view.label());
    view.show()?;
    source.show()?;
    source.set_focus()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(ProbeState::default())
        .invoke_handler(tauri::generate_handler![probe_tick])
        .setup(|app| {
            // Creation must not block the platform's synchronous window event.
            let handle = app.handle().clone();
            if handle.asset_resolver().get("index.html".into()).is_none()
                || handle.asset_resolver().get("probe.js".into()).is_none()
            {
                return Err("Embedded probe assets are missing".into());
            }
            println!("Embedded assets verified");
            let watchdog = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(45));
                finish(&watchdog, 2, "Native migration probe timed out");
            });
            tauri::async_runtime::spawn(async move {
                if let Err(error) = create_fixture(&handle) {
                    finish(&handle, 1, &error.to_string());
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!("tauri.workspace-probe.conf.json"))
        .expect("Could not start the isolated native workspace probe");
}
