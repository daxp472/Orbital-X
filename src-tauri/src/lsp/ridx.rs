//! Opt-in Rust Intelligence (`ridx`) detection and preference.
//!
//! Scope is deliberately narrow: only the `ridx` executable is looked up, only in
//! absolute PATH entries and the trusted user install dirs (`~/.local/bin`,
//! `~/.cargo/bin`). Nothing project-relative is probed and the frontend cannot
//! supply a command.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const RIDX_SERVER_NAME: &str = "ridx (Rust Intelligence)";
pub const RIDX_INSTALL_HINT: &str =
    "Install Rust Intelligence so that `ridx` is on your PATH, ~/.local/bin or ~/.cargo/bin.";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const PREFS_FILE: &str = "lsp_prefs.json";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RidxDetection {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
    pub install_hint: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LspPrefs {
    #[serde(default)]
    use_ridx_for_rust: bool,
}

fn exe_name() -> &'static str {
    if cfg!(windows) { "ridx.exe" } else { "ridx" }
}

/// Absolute PATH entries first, then trusted user install dirs. Relative PATH
/// entries are ignored so a project directory can never shadow the binary.
pub fn candidate_dirs(path_env: Option<&std::ffi::OsStr>, home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = path_env
        .map(|p| std::env::split_paths(p).filter(|d| d.is_absolute()).collect())
        .unwrap_or_default();
    if let Some(h) = home {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".cargo").join("bin"));
    }
    dirs
}

pub fn find_in(dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(exe_name())).find(|p| p.is_file())
}

pub fn resolve_ridx() -> Option<PathBuf> {
    let path_env = std::env::var_os("PATH");
    let home = dirs::home_dir().filter(|p| p.is_absolute());
    find_in(&candidate_dirs(path_env.as_deref(), home.as_deref()))
}

/// Runs `<exe> --version` without a shell, bounded by a timeout; the child is
/// killed if it does not finish in time.
pub async fn probe_version(exe: &Path, timeout: Duration) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let child = cmd.spawn().map_err(|e| format!("failed to start ridx: {e}"))?;
    // On timeout the wait future (owning the child) is dropped, and kill_on_drop kills it.
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Err(_) => Err("ridx --version timed out".to_string()),
        Ok(Err(e)) => Err(format!("ridx --version failed: {e}")),
        Ok(Ok(out)) if !out.status.success() => Err("ridx --version exited with an error".to_string()),
        Ok(Ok(out)) => {
            let text = String::from_utf8_lossy(&out.stdout);
            let line = text.lines().next().unwrap_or("").trim();
            if line.is_empty() {
                Err("ridx --version printed nothing".to_string())
            } else {
                Ok(line.chars().take(120).collect())
            }
        }
    }
}

fn prefs_path() -> PathBuf {
    crate::portable::orbital_data_dir().join(PREFS_FILE)
}

pub fn load_pref_from(path: &Path) -> bool {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<LspPrefs>(&s).ok())
        .map(|p| p.use_ridx_for_rust)
        .unwrap_or(false)
}

pub fn save_pref_to(path: &Path, enabled: bool) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(&LspPrefs { use_ridx_for_rust: enabled })
        .map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn pref_enabled() -> bool {
    load_pref_from(&prefs_path())
}

pub fn set_pref(enabled: bool) -> Result<(), String> {
    save_pref_to(&prefs_path(), enabled)
}

/// Resolved executable when the user opted in AND the binary exists right now.
/// A missing binary silently falls back to the default rust-analyzer path.
pub fn active_executable() -> Option<PathBuf> {
    if pref_enabled() { resolve_ridx() } else { None }
}

pub async fn detect() -> RidxDetection {
    let enabled = pref_enabled();
    let Some(exe) = resolve_ridx() else {
        return RidxDetection {
            available: false,
            path: None,
            version: None,
            error: None,
            install_hint: Some(RIDX_INSTALL_HINT.to_string()),
            enabled,
        };
    };
    let (version, error) = match probe_version(&exe, PROBE_TIMEOUT).await {
        Ok(v) => (Some(v), None),
        Err(e) => (None, Some(e)),
    };
    RidxDetection {
        available: version.is_some(),
        path: Some(exe.to_string_lossy().to_string()),
        version,
        install_hint: if error.is_some() { Some(RIDX_INSTALL_HINT.to_string()) } else { None },
        error,
        enabled,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("orbital-ridx-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn candidate_dirs_skip_relative_and_add_user_dirs() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let abs = std::env::temp_dir();
        let path = std::ffi::OsString::from(format!("rel/bin{}{}", sep, abs.display()));
        let home = PathBuf::from(if cfg!(windows) { "C:\\home" } else { "/home/u" });
        let dirs = candidate_dirs(Some(&path), Some(&home));
        assert_eq!(dirs[0], abs);
        assert!(!dirs.iter().any(|d| d.starts_with("rel")));
        assert!(dirs.contains(&home.join(".local").join("bin")));
        assert!(dirs.contains(&home.join(".cargo").join("bin")));
    }

    #[test]
    fn missing_binary_is_not_found() {
        let d = scratch("missing");
        assert!(find_in(&[d.clone()]).is_none());
        std::fs::write(d.join(exe_name()), b"x").unwrap();
        assert_eq!(find_in(&[d.clone()]), Some(d.join(exe_name())));
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn pref_roundtrip_and_corrupt_defaults_off() {
        let d = scratch("pref");
        let f = d.join(PREFS_FILE);
        assert!(!load_pref_from(&f));
        save_pref_to(&f, true).unwrap();
        assert!(load_pref_from(&f));
        save_pref_to(&f, false).unwrap();
        assert!(!load_pref_from(&f));
        std::fs::write(&f, "{not json").unwrap();
        assert!(!load_pref_from(&f));
        let _ = std::fs::remove_dir_all(d);
    }

    #[cfg(unix)]
    fn script(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("ridx");
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_reads_version_and_times_out() {
        let d = scratch("probe");
        let ok = script(&d, "echo 'ridx 1.2.3'");
        assert_eq!(probe_version(&ok, Duration::from_secs(5)).await.unwrap(), "ridx 1.2.3");
        let slow = script(&d, "exec sleep 30");
        let err = probe_version(&slow, Duration::from_millis(200)).await.unwrap_err();
        assert!(err.contains("timed out"));
        let bad = script(&d, "exit 3");
        assert!(probe_version(&bad, Duration::from_secs(5)).await.is_err());
        let _ = std::fs::remove_dir_all(d);
    }
}
