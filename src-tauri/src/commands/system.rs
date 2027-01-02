#![allow(unused_imports)]
use crate::{
    boilerplate, diagnostics, extensions, isolation, memory, persona, portable, providers,
    semantic_graph, skills, telemetry, terminal, tools, usage, vfs, workspace, AppState,
};
use crate::memory::MemoryService;
use crate::policy::{AgentMode, PolicyDecision, PolicyEngine};
use crate::providers::{
    stream_ollama_turn, ChatMessage, ConnectionTestResult, DispatchOptions, ProviderResponse,
    ProviderService,
};
use crate::terminal::{
    CommandResult, InteractiveSessionInfo, TerminalService,
};
use crate::usage::{TokenUsageRecord, TokenUsageStats, UsageService};
use crate::workspace::{FileDiff, FileReadResult, FileTreeNode, WorkspaceMeta};
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;

static DIALOG_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct DialogInFlightGuard;

impl Drop for DialogInFlightGuard {
    fn drop(&mut self) {
        DIALOG_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

fn try_acquire_dialog_guard() -> Option<DialogInFlightGuard> {
    if DIALOG_IN_FLIGHT
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_ok()
    {
        Some(DialogInFlightGuard)
    } else {
        None
    }
}

#[tauri::command]
pub async fn open_folder_dialog(app: AppHandle) -> Result<Option<String>, String> {
    let Some(_guard) = try_acquire_dialog_guard() else {
        return Ok(None);
    };

    let app_clone = app.clone();
    let result = tokio::task::spawn_blocking(move || -> Option<String> {
        let _keep_guard = _guard;
        use tauri_plugin_dialog::DialogExt;

        // Open exactly one native folder picker. Returning None means the user cancelled;
        // never fall through to another dialog implementation on Cancel.
        let picked = if let Some(win) = app_clone.get_webview_window("main") {
            win.dialog()
                .file()
                .set_title("Select Workspace Folder")
                .blocking_pick_folder()
        } else {
            app_clone
                .dialog()
                .file()
                .set_title("Select Workspace Folder")
                .blocking_pick_folder()
        };

        if let Some(file_path) = picked {
            if let Ok(pb) = file_path.into_path() {
                let clean = workspace::strip_verbatim_prefix(&pb);
                if clean.is_dir() {
                    return Some(clean.to_string_lossy().to_string());
                }
            }
        }

        None
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?;

    Ok(result)
}

/// Returns the global Orbital X core data directory (`C:\OrbitalX` on Windows,
/// falling back to `portable::orbital_data_dir()` if `C:` is unavailable).
pub fn orbital_core_dir() -> std::path::PathBuf {
    #[cfg(windows)]
    {
        let primary = std::path::PathBuf::from(r"C:\OrbitalX");
        if std::path::Path::new(r"C:\").exists() && std::fs::create_dir_all(&primary).is_ok() {
            return primary;
        }
    }
    portable::orbital_data_dir()
}

pub fn default_crash_log_dir() -> std::path::PathBuf {
    let dir = orbital_core_dir().join("crash-logs");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn default_daily_logs_dir() -> std::path::PathBuf {
    let dir = orbital_core_dir().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Loads global agent flags/config from `C:\OrbitalX\config.json`.
#[tauri::command]
pub fn load_global_agent_config() -> Result<serde_json::Value, String> {
    let path = orbital_core_dir().join("config.json");
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(_) => Ok(serde_json::Value::Null),
    }
}

/// Atomically persists global agent flags/config to `C:\OrbitalX\config.json`.
#[tauri::command]
pub fn save_global_agent_config(config: serde_json::Value) -> Result<(), String> {
    let dir = orbital_core_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("config.json");
    let serialized = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    portable::safe_atomic_write(&path, serialized.as_bytes())
        .map_err(|e| format!("Failed to save global agent config: {}", e))
}

fn keyring_entry(provider: &str) -> Result<keyring::Entry, String> {
    let account = format!("provider_{}", provider.trim().to_ascii_lowercase());
    keyring::Entry::new("orbital-x", &account).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_provider_api_key(provider: String, api_key: String) -> Result<String, String> {
    let clean_key = api_key.trim();
    if clean_key.is_empty() {
        return delete_provider_api_key(provider).map(|_| "deleted".to_string());
    }
    match keyring_entry(&provider).and_then(|entry| entry.set_password(clean_key).map_err(|e| e.to_string())) {
        Ok(_) => Ok("keyring".to_string()),
        Err(err) => {
            // Safe fallback if OS keyring daemon is restricted (e.g. headless CI)
            let path = orbital_core_dir().join("secrets.fallback.json");
            let mut map: serde_json::Map<String, serde_json::Value> = std::fs::read(&path)
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            map.insert(provider.trim().to_ascii_lowercase(), serde_json::Value::String(clean_key.to_string()));
            let serialized = serde_json::to_string_pretty(&serde_json::Value::Object(map)).map_err(|e| e.to_string())?;
            portable::safe_atomic_write(&path, serialized.as_bytes())
                .map_err(|e| format!("Keyring ({}) and fallback failed: {}", err, e))?;
            Ok("fallback".to_string())
        }
    }
}

#[tauri::command]
pub fn get_provider_api_key(provider: String) -> Result<Option<String>, String> {
    if let Ok(entry) = keyring_entry(&provider) {
        if let Ok(secret) = entry.get_password() {
            if !secret.is_empty() {
                return Ok(Some(secret));
            }
        }
    }
    let path = orbital_core_dir().join("secrets.fallback.json");
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(map) = serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes) {
            if let Some(val) = map.get(&provider.trim().to_ascii_lowercase()).and_then(|v| v.as_str()) {
                return Ok(Some(val.to_string()));
            }
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn delete_provider_api_key(provider: String) -> Result<(), String> {
    if let Ok(entry) = keyring_entry(&provider) {
        let _ = entry.delete_credential();
    }
    let path = orbital_core_dir().join("secrets.fallback.json");
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(mut map) = serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes) {
            map.remove(&provider.trim().to_ascii_lowercase());
            if let Ok(serialized) = serde_json::to_string_pretty(&serde_json::Value::Object(map)) {
                let _ = portable::safe_atomic_write(&path, serialized.as_bytes());
            }
        }
    }
    Ok(())
}

/// Save timestamped crash report directly to C:\OrbitalX\crash-logs (or custom directory)
#[tauri::command]
pub fn save_crash_report(entry: String, custom_dir: Option<String>) -> Result<String, String> {
    let base_dir = if let Some(custom) = custom_dir.filter(|s| !s.trim().is_empty()) {
        std::path::PathBuf::from(custom)
    } else {
        default_crash_log_dir()
    };

    if let Err(e) = std::fs::create_dir_all(&base_dir) {
        return Err(format!("Failed to create crash log directory {:?}: {}", base_dir, e));
    }

    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f");
    let file_path = base_dir.join(format!("crash-{}.log", ts));
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .map_err(|e| format!("Failed to open crash log file {:?}: {}", file_path, e))?;

    writeln!(file, "[{}] {}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"), entry)
        .map_err(|e| format!("Failed to write to crash log {:?}: {}", file_path, e))?;

    Ok(file_path.to_string_lossy().to_string())
}

/// Open a path or current workspace in the native OS File Explorer
#[tauri::command]
pub fn open_in_explorer(path: Option<String>, state: State<'_, AppState>) -> Result<(), String> {
    let target = if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
        std::path::PathBuf::from(p)
    } else {
        let ws = state.workspace.try_lock().map_err(|e| e.to_string())?;
        ws.get_root().unwrap_or_else(|| dirs::home_dir().unwrap_or_default())
    };

    #[cfg(windows)]
    {
        if target.is_file() {
            let _ = std::process::Command::new("explorer")
                .arg(format!("/select,{}", target.to_string_lossy()))
                .spawn();
        } else {
            let dir_to_open = if target.exists() {
                target
            } else {
                target.parent().map(|p| p.to_path_buf()).unwrap_or_else(default_crash_log_dir)
            };
            let _ = std::process::Command::new("explorer")
                .arg(dir_to_open.to_string_lossy().to_string())
                .spawn();
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(target).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(target).spawn();
    }
    Ok(())
}

#[tauri::command]
pub fn log_agentic_event(
    entry: crate::logger::AgenticLogEntry,
    flush_immediately: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let flush = flush_immediately.unwrap_or(false);
    if let Ok(mut dlog) = state.daily_logger.lock() {
        dlog.log_agentic(entry, flush);
    }
    Ok(())
}

#[tauri::command]
pub fn log_app_audit_event(
    category: String,
    action: String,
    details: Option<String>,
    flush_immediately: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let flush = flush_immediately.unwrap_or(false);
    if let Ok(mut dlog) = state.daily_logger.lock() {
        dlog.log_audit(&category, &action, details.as_deref(), flush);
    }
    Ok(())
}

#[tauri::command]
pub fn get_daily_log_status(state: State<'_, AppState>) -> Result<crate::logger::DailyLogStatus, String> {
    let dlog = state.daily_logger.lock().map_err(|e| e.to_string())?;
    Ok(dlog.status())
}

#[tauri::command]
pub fn open_daily_logs_folder(state: State<'_, AppState>) -> Result<String, String> {
    let today_dir = {
        let mut dlog = state.daily_logger.lock().map_err(|e| e.to_string())?;
        dlog.flush_all();
        dlog.today_dir()
    };
    let _ = std::fs::create_dir_all(&today_dir);
    let path_str = today_dir.to_string_lossy().to_string();
    open_in_explorer(Some(path_str.clone()), state)?;
    Ok(path_str)
}

#[tauri::command]
pub fn open_crash_logs_folder(state: State<'_, AppState>) -> Result<String, String> {
    let dir = default_crash_log_dir();
    let _ = std::fs::create_dir_all(&dir);
    let path_str = dir.to_string_lossy().to_string();
    open_in_explorer(Some(path_str.clone()), state)?;
    Ok(path_str)
}

#[tauri::command]
pub async fn pick_save_file(
    app: AppHandle,
    default_name: Option<String>,
    filter_name: Option<String>,
    filter_extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    let Some(_guard) = try_acquire_dialog_guard() else {
        return Ok(None);
    };

    let result = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
        let _keep_guard = _guard;
        // Open exactly one native save dialog. Returning None means the user cancelled;
        // never fall through to another dialog implementation on Cancel.
        let mut dialog = rfd::FileDialog::new();
        if let Some(name) = &default_name {
            dialog = dialog.set_file_name(name);
        }
        if let (Some(fname), Some(exts)) = (&filter_name, &filter_extensions) {
            let ext_refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
            dialog = dialog.add_filter(fname, &ext_refs);
        }
        if let Some(path_buf) = dialog.save_file() {
            let clean = workspace::strip_verbatim_prefix(&path_buf);
            return Ok(Some(clean.to_string_lossy().to_string()));
        }
        let _ = app;
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(result)
}


#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub fn is_portable_mode() -> bool {
    portable::is_portable()
}

#[tauri::command]
pub fn get_portable_status() -> Result<portable::PortableStatus, String> {
    Ok(portable::get_status())
}

#[tauri::command]
pub fn sync_project_memory_to_portable(workspace_path: String) -> Result<portable::ProjectSyncResult, String> {
    portable::sync_workspace_memory_to_portable(&workspace_path)
}

#[tauri::command]
pub fn sync_project_memory_from_portable(workspace_path: String) -> Result<portable::ProjectSyncResult, String> {
    portable::sync_workspace_memory_from_portable(&workspace_path)
}


#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vram_bytes: Option<u64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareInfo {
    pub total_ram_bytes: Option<u64>,
    pub gpus: Vec<GpuInfo>,
}

#[cfg(windows)]
fn detect_gpus() -> Vec<GpuInfo> {
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;

    let mut gpus = Vec::new();
    // Display adapter class {4d36e968-...}: each subkey 0000..000N is an
    // adapter with DriverDesc (name) and HardwareInformation.qwMemorySize
    // (QWORD VRAM in bytes — correct for >4GB cards, unlike AdapterRAM).
    let class_path = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
    let Ok(class) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(class_path) else {
        return gpus;
    };

    for idx in 0..=16 {
        let Ok(sub) = class.open_subkey(format!("{:04}", idx)) else { continue };
        let name: Option<String> = sub.get_value("DriverDesc").ok();
        let vram: Option<u64> = sub
            .open_subkey("HardwareInformation")
            .ok()
            .and_then(|hw| hw.get_value("qwMemorySize").ok());
        if let Some(name) = name {
            if !name.is_empty() {
                gpus.push(GpuInfo { name, vram_bytes: vram.filter(|v| *v > 0) });
            }
        }
    }
    gpus
}

#[cfg(not(windows))]
fn detect_gpus() -> Vec<GpuInfo> {
    Vec::new()
}

/// ============================================================================
/// Auto-Update System (v2.2.8)
/// ============================================================================

/// Check for available updates from GitHub releases.
#[tauri::command]
pub async fn check_for_updates() -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent("OrbitalX-IDE/2.3.8")
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .get("https://api.github.com/repos/daxp472/Orbital-X/releases/latest")
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .map_err(|e| format!("Release check failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub API returned HTTP {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;

    let tag = json.get("tag_name").and_then(|t| t.as_str()).unwrap_or_default();
    let download_url = json.get("html_url").and_then(|t| t.as_str()).unwrap_or_default();
    let body = json.get("body").and_then(|t| t.as_str()).unwrap_or("");

    // Current version from package
    let current = env!("CARGO_PKG_VERSION");

    let is_newer = tag.strip_prefix('v').map(|t| {
        let curr: Vec<u32> = current.split('.').filter_map(|p| p.parse().ok()).collect();
        let latest: Vec<u32> = t.split('.').filter_map(|p| p.parse().ok()).collect();
        latest.iter().enumerate().any(|(i, &v)| v > curr.get(i).copied().unwrap_or(0))
    }).unwrap_or(false);

    let mut asset_url = None;
    if let Some(assets) = json.get("assets").and_then(|a| a.as_array()) {
        for asset in assets {
            if let Some(name) = asset.get("name").and_then(|n| n.as_str()) {
                if name.ends_with(".exe") {
                    if name.contains("setup") || asset_url.is_none() {
                        asset_url = asset.get("browser_download_url").and_then(|u| u.as_str()).map(|s| s.to_string());
                    }
                }
            }
        }
    }
    let version = tag.trim_start_matches('v');
    let fallback = format!("https://github.com/daxp472/Orbital-X/releases/download/{}/Orbital.X_{}_x64-setup.exe", tag, version);
    let final_asset = asset_url.unwrap_or(fallback);

    Ok(serde_json::json!({
        "available": is_newer,
        "latest_version": tag,
        "current_version": current,
        "download_url": download_url,
        "changelog": body,
        "asset_url": final_asset,
    }))
}

/// Download update installer to a temp file with progress reporting.
#[tauri::command]
pub async fn download_update(
    url: String,
    progress_channel: Channel<serde_json::Value>,
) -> Result<String, String> {
    use std::io::Write;
    use futures_util::StreamExt;

    let client = reqwest::Client::builder()
        .user_agent("OrbitalX-IDE/2.3.8")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| format!("Download failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Download server returned HTTP {}", resp.status()));
    }

    let content_length = resp.content_length().unwrap_or(0);
    let temp_dir = std::env::temp_dir();
    let installer_path = temp_dir.join(format!("orbital-x-update-{}.exe", uuid::Uuid::new_v4()));

    let mut file = std::fs::File::create(&installer_path)
        .map_err(|e| format!("Could not create temp file: {}", e))?;

    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                downloaded += bytes.len() as u64;
                file.write_all(&bytes)
                    .map_err(|e| format!("Write failed: {}", e))?;

                let percent = if content_length > 0 {
                    (downloaded as f64 / content_length as f64 * 100.0).min(100.0)
                } else {
                    0.0
                };

                let _ = progress_channel.send(serde_json::json!({
                    "type": "progress",
                    "downloaded": downloaded,
                    "total": content_length,
                    "percent": percent
                }));
            }
            Err(e) => return Err(format!("Download error: {}", e)),
        }
    }

    let _ = progress_channel.send(serde_json::json!({
        "type": "complete",
        "path": installer_path.to_string_lossy().to_string()
    }));

    Ok(installer_path.to_string_lossy().to_string())
}

/// Install the downloaded update and restart the application.
#[tauri::command]
pub fn install_update(installer_path: String, app: AppHandle) -> Result<(), String> {

    let path = std::path::Path::new(&installer_path);
    if !path.exists() {
        return Err("Installer file not found".to_string());
    }

    // Windows UAC: launching via PowerShell Start-Process with -Verb runAs triggers the OS UAC prompt,
    // avoiding Windows error 740 (ERROR_ELEVATION_REQUIRED).
    #[cfg(windows)]
    {
        use std::process::Command;
        let escaped = path.to_string_lossy().replace('\'', "''");
        let status = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle", "Hidden",
                "-Command",
                &format!("Start-Process -FilePath '{}' -Verb runAs", escaped)
            ])
            .spawn();

        if let Err(e) = status {
            // Secondary fallback via cmd.exe /C start
            Command::new("cmd")
                .args(["/C", "start", "", &path.to_string_lossy()])
                .spawn()
                .map_err(|e2| format!("Failed to start installer: {} (fallback: {})", e, e2))?;
        }
    }

    #[cfg(not(windows))]
    {
        use std::process::Command;
        Command::new(&path)
            .spawn()
            .map_err(|e| format!("Failed to start installer: {}", e))?;
    }

    // Notify user that update is ready and exit
    let _ = app.emit("update-ready", serde_json::json!({
        "message": "Update downloaded. Restart the application to install."
    }));

    // Exit the current app process so the installer can modify files
    app.exit(0);

    Ok(())
}

/// Open a URL in the default browser.
#[tauri::command]
pub fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    let _ = app; // suppress unused warning
    if url.is_empty() {
        return Err("URL is empty".to_string());
    }
    // Use the webview's built-in external protocol handler
    #[cfg(windows)]
    {
        use std::process::Command;
        let _ = Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn();
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        use std::process::Command;
        let _ = Command::new("xdg-open")
            .arg(&url)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let _ = Command::new("open")
            .arg(&url)
            .spawn();
    }
    Ok(())
}

/// Open the Tauri DevTools window (only works in development mode).
/// In production builds, this shows a user-friendly message.
#[tauri::command]
pub fn open_dev_tools(app: AppHandle) -> Result<(), String> {
    let win = app.get_webview_window("main");
    if let Some(w) = win {
        w.open_devtools();
        Ok(())
    } else {
        Err("Main window not found".to_string())
    }
}

/// Reload the current window.
#[tauri::command]
pub fn reload(app: AppHandle) -> Result<(), String> {
    let win = app.get_webview_window("main");
    if let Some(w) = win {
        let _ = w.reload();
    }
    Ok(())
}

#[tauri::command]
pub fn window_close(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.minimize().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        let is_max = win.is_maximized().map_err(|e| e.to_string())?;
        if is_max {
            win.unmaximize().map_err(|e| e.to_string())?;
            Ok(false)
        } else {
            win.maximize().map_err(|e| e.to_string())?;
            Ok(true)
        }
    } else {
        Err("Main window not found".to_string())
    }
}

#[tauri::command]
pub fn window_is_maximized(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        win.is_maximized().map_err(|e| e.to_string())
    } else {
        Err("Main window not found".to_string())
    }
}

#[tauri::command]
pub fn window_toggle_fullscreen(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        let is_fs = win.is_fullscreen().map_err(|e| e.to_string())?;
        win.set_fullscreen(!is_fs).map_err(|e| e.to_string())?;
        Ok(!is_fs)
    } else {
        Err("Main window not found".to_string())
    }
}

/// K3: native OS notification through the Tauri notification plugin.
#[tauri::command]
pub fn notify_native(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("Native notification failed: {}", e))
}

/// P3: latest release tag from the GitHub API (server-side fetch keeps the
/// CSP tight — the webview never talks to api.github.com directly).
#[tauri::command]
pub async fn check_latest_release() -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent("OrbitalX-IDE/2.3.8")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://api.github.com/repos/daxp472/Orbital-X/releases/latest")
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .map_err(|e| format!("Release check failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub API returned HTTP {}", resp.status()));
    }
    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let tag = json.get("tag_name").and_then(|t| t.as_str()).unwrap_or_default();

    let mut asset_url = None;
    if let Some(assets) = json.get("assets").and_then(|a| a.as_array()) {
        for asset in assets {
            if let Some(name) = asset.get("name").and_then(|n| n.as_str()) {
                if name.ends_with(".exe") {
                    if name.contains("setup") || asset_url.is_none() {
                        asset_url = asset.get("browser_download_url").and_then(|u| u.as_str()).map(|s| s.to_string());
                    }
                }
            }
        }
    }
    let version = tag.trim_start_matches('v');
    let fallback = format!("https://github.com/daxp472/Orbital-X/releases/download/{}/Orbital.X_{}_x64-setup.exe", tag, version);
    let final_asset = asset_url.unwrap_or(fallback);

    Ok(serde_json::json!({
        "tag": tag,
        "current_version": env!("CARGO_PKG_VERSION"),
        "url": json.get("html_url").and_then(|t| t.as_str()).unwrap_or_default(),
        "name": json.get("name").and_then(|t| t.as_str()).unwrap_or_default(),
        "changelog": json.get("body").and_then(|t| t.as_str()).unwrap_or(""),
        "asset_url": final_asset,
    }))
}

/// M4: workspace statistics for the Overview panel.

#[tauri::command]
pub fn get_hardware_info() -> Result<HardwareInfo, String> {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let total_ram = sys.total_memory(); // bytes in sysinfo 0.30
    Ok(HardwareInfo {
        total_ram_bytes: if total_ram > 0 { Some(total_ram) } else { None },
        gpus: detect_gpus(),
    })
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemRamInfo {
    pub total_ram_gb: f64,
    pub available_ram_gb: f64,
    pub recommended_pool_gb: u32,
}

pub fn read_ram_cache_config_sync() -> (bool, u32) {
    let path = orbital_core_dir().join("config.json");
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            let enabled = val.get("ram_cache_enabled").and_then(|v| v.as_bool()).unwrap_or(false);
            let gb = val.get("ram_cache_gb").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
            return (enabled, gb.clamp(1, 4));
        }
    }
    (false, 1)
}

#[tauri::command]
pub fn get_system_ram_info() -> Result<SystemRamInfo, String> {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let total_bytes = sys.total_memory();
    let avail_bytes = sys.available_memory();
    let gb_div = 1024.0 * 1024.0 * 1024.0;
    let total_ram_gb = ((total_bytes as f64 / gb_div) * 10.0).round() / 10.0;
    let available_ram_gb = ((avail_bytes as f64 / gb_div) * 10.0).round() / 10.0;
    let recommended_pool_gb = if total_ram_gb >= 32.0 {
        4
    } else if total_ram_gb >= 20.0 {
        2
    } else if total_ram_gb >= 12.0 {
        1
    } else {
        0
    };
    Ok(SystemRamInfo {
        total_ram_gb,
        available_ram_gb,
        recommended_pool_gb,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn configure_ram_context_cache(
    enabled: bool,
    alloc_gb: u32,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ws_root = state.workspace.try_lock().ok().and_then(|w| w.get_root());
    let mut flush_report: Option<crate::context_cache::FlushReport> = None;

    {
        let mut guard = state.context_cache.write().map_err(|e| e.to_string())?;
        let was_enabled = guard.is_enabled();
        if was_enabled && !enabled {
            flush_report = guard.flush_to_knowledge_dir("ram_offload", ws_root.as_deref()).ok();
            guard.purge_and_shrink();
        }
        guard.configure(enabled, alloc_gb);
    }

    // Persist ram_cache_enabled & ram_cache_gb inside C:\OrbitalX\config.json
    let cfg_path = orbital_core_dir().join("config.json");
    let mut map: serde_json::Map<String, serde_json::Value> = std::fs::read(&cfg_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    map.insert("ram_cache_enabled".to_string(), serde_json::Value::Bool(enabled));
    map.insert("ram_cache_gb".to_string(), serde_json::json!(alloc_gb.clamp(1, 4)));
    if let Ok(bytes) = serde_json::to_vec_pretty(&serde_json::Value::Object(map)) {
        let _ = portable::safe_atomic_write(&cfg_path, &bytes);
    }

    let stats = state.context_cache.read().map_err(|e| e.to_string())?.stats();
    Ok(serde_json::json!({
        "stats": stats,
        "flushReport": flush_report,
    }))
}

#[tauri::command]
pub fn stash_and_clear_ram_context(
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ws_root = state.workspace.try_lock().ok().and_then(|w| w.get_root());
    let mut guard = state.context_cache.write().map_err(|e| e.to_string())?;
    let report = guard.flush_to_knowledge_dir("ram_offload", ws_root.as_deref())?;
    let (purged_chunks, freed_bytes) = guard.purge_and_shrink();
    Ok(serde_json::json!({
        "report": report,
        "purgedChunks": purged_chunks,
        "freedBytes": freed_bytes,
        "stats": guard.stats(),
    }))
}

#[tauri::command]
pub fn clear_ram_context_cache(
    state: State<'_, AppState>,
) -> Result<crate::context_cache::RamCacheStats, String> {
    let mut guard = state.context_cache.write().map_err(|e| e.to_string())?;
    guard.purge_and_shrink();
    Ok(guard.stats())
}

#[tauri::command]
pub fn frontend_shutdown_flushed(state: State<'_, AppState>) {
    state.shutdown_frontend_notify.notify_waiters();
}

#[tauri::command]
pub async fn execute_graceful_shutdown(app: AppHandle) -> Result<(), String> {
    crate::run_graceful_shutdown_sequence(app).await;
    Ok(())
}

#[tauri::command]
pub fn get_ram_context_stats(
    state: State<'_, AppState>,
) -> Result<crate::context_cache::RamCacheStats, String> {
    let guard = state.context_cache.read().map_err(|e| e.to_string())?;
    Ok(guard.stats())
}

#[tauri::command(rename_all = "camelCase")]
pub fn store_ram_context_chunk(
    session_id: String,
    chunk_id: String,
    kind: String,
    file_path: Option<String>,
    keywords: Vec<String>,
    summary: String,
    content: String,
    importance: Option<u8>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let mut guard = state.context_cache.write().map_err(|e| e.to_string())?;
    Ok(guard.store_chunk(
        session_id,
        chunk_id,
        kind,
        file_path,
        keywords,
        summary,
        content,
        importance.unwrap_or(3),
    ))
}

#[tauri::command(rename_all = "camelCase")]
pub fn recall_ram_context_chunks(
    query_or_path: String,
    session_id: Option<String>,
    limit: Option<usize>,
    exclude_chunk_ids: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<Vec<crate::context_cache::RamRecallHit>, String> {
    let mut guard = state.context_cache.write().map_err(|e| e.to_string())?;
    let excludes = exclude_chunk_ids.unwrap_or_default();
    Ok(guard.recall_with_exclusions(&query_or_path, session_id.as_deref(), limit.unwrap_or(4), &excludes))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareTierProfile {
    pub total_ram_gb: f64,
    pub available_ram_gb: f64,
    pub tier_label: String,
    pub num_ctx: u32,
    pub max_concurrent_subagents: u32,
    pub ram_cache_enabled: bool,
    pub ram_cache_gb: u32,
    pub keep_alive: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLmServerStatus {
    pub name: String,
    pub endpoint: String,
    pub online: bool,
    pub models: Vec<String>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLmServersReport {
    pub ollama: LocalLmServerStatus,
    pub lm_studio: LocalLmServerStatus,
}

#[tauri::command]
pub fn get_hardware_profile() -> Result<HardwareTierProfile, String> {
    let ram = get_system_ram_info()?;
    let (tier_label, num_ctx, max_concurrent_subagents, ram_cache_enabled, ram_cache_gb) =
        if ram.total_ram_gb >= 24.0 {
            (
                "24GB+ High-Throughput".to_string(),
                32768,
                4,
                true,
                if ram.total_ram_gb >= 32.0 { 4 } else { 2 },
            )
        } else if ram.total_ram_gb >= 14.0 {
            ("16GB Balanced".to_string(), 16384, 3, ram.total_ram_gb >= 20.0, 2)
        } else {
            ("8GB-12GB Laptop Safe".to_string(), 8192, 2, false, 1)
        };
    Ok(HardwareTierProfile {
        total_ram_gb: ram.total_ram_gb,
        available_ram_gb: ram.available_ram_gb,
        tier_label,
        num_ctx,
        max_concurrent_subagents,
        ram_cache_enabled,
        ram_cache_gb,
        keep_alive: "15m".to_string(),
    })
}

async fn probe_local_lm_endpoint(
    client: &reqwest::Client,
    name: &str,
    endpoint: &str,
    models_pointer: &str,
    name_key: &str,
) -> LocalLmServerStatus {
    let started = std::time::Instant::now();
    let mut online = false;
    let mut models = Vec::new();
    if let Ok(resp) = client.get(endpoint).send().await {
        if resp.status().is_success() {
            online = true;
            if let Ok(json) = resp.json::<serde_json::Value>().await {
                if let Some(arr) = json.pointer(models_pointer).and_then(|v| v.as_array()) {
                    for item in arr {
                        if let Some(id) = item.get(name_key).and_then(|v| v.as_str()) {
                            let trimmed = id.trim();
                            if !trimmed.is_empty() {
                                models.push(trimmed.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    LocalLmServerStatus {
        name: name.to_string(),
        endpoint: endpoint.to_string(),
        online,
        models,
        latency_ms: started.elapsed().as_millis() as u64,
    }
}

#[tauri::command]
pub async fn detect_local_lm_servers() -> Result<LocalLmServersReport, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(900))
        .build()
        .map_err(|e| format!("Failed to build probe HTTP client: {}", e))?;

    let (ollama, lm_studio) = tokio::join!(
        probe_local_lm_endpoint(
            &client,
            "Ollama",
            "http://127.0.0.1:11434/api/tags",
            "/models",
            "name"
        ),
        probe_local_lm_endpoint(
            &client,
            "LM Studio",
            "http://127.0.0.1:1234/v1/models",
            "/data",
            "id"
        ),
    );

    Ok(LocalLmServersReport { ollama, lm_studio })
}

#[tauri::command(rename_all = "camelCase")]
pub fn record_vm_vram_saved(
    tokens_saved: u64,
    state: State<'_, AppState>,
) -> Result<crate::context_cache::RamCacheStats, String> {
    let mut guard = state.context_cache.write().map_err(|e| e.to_string())?;
    guard.record_vram_tokens_saved(tokens_saved);
    Ok(guard.stats())
}

// ============================================================================
// Extension management (declarative packs — theme / prompt-pack / command-pack)
// ============================================================================

