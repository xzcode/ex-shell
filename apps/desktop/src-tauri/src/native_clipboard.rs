//! Explicit local clipboard actions on macOS; no shell or remote clipboard access.
use shell_ex_core::error::{AppError, Result};

#[tauri::command]
pub async fn native_clipboard_read_text() -> Result<String> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(|| {
            let output = std::process::Command::new("/usr/bin/pbpaste")
                .env("LC_CTYPE", "UTF-8")
                .output()
                .map_err(|_| AppError::new("CLIPBOARD_READ", "无法读取系统剪贴板。"))?;
            if !output.status.success() {
                return Err(AppError::new("CLIPBOARD_READ", "无法读取系统剪贴板。"));
            }
            String::from_utf8(output.stdout)
                .map_err(|_| AppError::new("CLIPBOARD_READ", "无法读取系统剪贴板。"))
        })
        .await
        .map_err(|_| AppError::new("CLIPBOARD_READ", "无法读取系统剪贴板。"))?
    }
    #[cfg(not(target_os = "macos"))]
    Err(AppError::new(
        "CLIPBOARD_UNAVAILABLE",
        "当前平台不支持此原生剪贴板接口。",
    ))
}

#[tauri::command]
pub async fn native_clipboard_write_text(text: String) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(move || {
            use std::{io::Write, process::Stdio};
            let mut child = std::process::Command::new("/usr/bin/pbcopy")
                .env("LC_CTYPE", "UTF-8")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| AppError::new("CLIPBOARD_WRITE", "无法写入系统剪贴板。"))?;
            let result = child
                .stdin
                .take()
                .ok_or_else(|| AppError::new("CLIPBOARD_WRITE", "无法写入系统剪贴板。"))
                .and_then(|mut stdin| {
                    stdin
                        .write_all(text.as_bytes())
                        .map_err(|_| AppError::new("CLIPBOARD_WRITE", "无法写入系统剪贴板。"))
                });
            let status = child
                .wait()
                .map_err(|_| AppError::new("CLIPBOARD_WRITE", "无法写入系统剪贴板。"))?;
            result?;
            if !status.success() {
                return Err(AppError::new("CLIPBOARD_WRITE", "无法写入系统剪贴板。"));
            }
            Ok(())
        })
        .await
        .map_err(|_| AppError::new("CLIPBOARD_WRITE", "无法写入系统剪贴板。"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Err(AppError::new(
            "CLIPBOARD_UNAVAILABLE",
            "当前平台不支持此原生剪贴板接口。",
        ))
    }
}
