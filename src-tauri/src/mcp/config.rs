use super::types::{McpConfigFile, McpImportResult, McpServerConfig};
use crate::portable;
use std::path::{Path, PathBuf};

pub fn global_mcp_config_path() -> PathBuf {
    portable::orbital_data_dir().join("mcp.json")
}

pub fn workspace_mcp_config_path(workspace_root: &Path) -> PathBuf {
    workspace_root.join(".orbital").join("mcp.json")
}

pub fn read_config_file(path: &Path) -> McpConfigFile {
    if !path.exists() {
        return McpConfigFile::default();
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return McpConfigFile::default();
    };
    parse_mcp_config_json(&raw).unwrap_or_default()
}

pub fn parse_mcp_config_json(raw: &str) -> Result<McpConfigFile, String> {
    let val: serde_json::Value = serde_json::from_str(raw).map_err(|e| format!("Invalid MCP JSON: {}", e))?;
    if let Ok(cfg) = serde_json::from_value::<McpConfigFile>(val.clone()) {
        if !cfg.mcp_servers.is_empty() || val.get("mcpServers").is_some() || val.get("servers").is_some() {
            return Ok(cfg);
        }
    }
    // Support VS Code `{ "mcp": { "servers": { ... } } }` wrapper
    if let Some(servers_val) = val.get("mcp").and_then(|m| m.get("servers")) {
        let map = serde_json::from_value(servers_val.clone()).map_err(|e| e.to_string())?;
        return Ok(McpConfigFile { mcp_servers: map });
    }
    Ok(McpConfigFile::default())
}

pub fn load_merged_config(workspace_root: Option<&Path>) -> McpConfigFile {
    let mut merged = read_config_file(&global_mcp_config_path());
    if let Some(root) = workspace_root {
        let ws_cfg = read_config_file(&workspace_mcp_config_path(root));
        for (name, srv) in ws_cfg.mcp_servers {
            merged.mcp_servers.insert(name, srv);
        }
    }
    merged
}

pub fn write_config_file(path: &Path, cfg: &McpConfigFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed to create config dir: {}", e))?;
    }
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    portable::safe_atomic_write(path, json.as_bytes()).map_err(|e| format!("Failed to write mcp.json: {}", e))
}

pub fn save_server_config(
    workspace_root: Option<&Path>,
    scope: &str,
    name: &str,
    cfg: McpServerConfig,
) -> Result<PathBuf, String> {
    let target_path = if scope == "workspace" {
        let root = workspace_root.ok_or_else(|| "No workspace open for workspace-scoped MCP config".to_string())?;
        workspace_mcp_config_path(root)
    } else {
        global_mcp_config_path()
    };
    let mut file_cfg = read_config_file(&target_path);
    file_cfg.mcp_servers.insert(name.to_string(), cfg);
    write_config_file(&target_path, &file_cfg)?;
    Ok(target_path)
}

pub fn remove_server_config(workspace_root: Option<&Path>, name: &str) -> Result<bool, String> {
    let mut removed = false;
    let global_path = global_mcp_config_path();
    if global_path.exists() {
        let mut g = read_config_file(&global_path);
        if g.mcp_servers.remove(name).is_some() {
            write_config_file(&global_path, &g)?;
            removed = true;
        }
    }
    if let Some(root) = workspace_root {
        let ws_path = workspace_mcp_config_path(root);
        if ws_path.exists() {
            let mut w = read_config_file(&ws_path);
            if w.mcp_servers.remove(name).is_some() {
                write_config_file(&ws_path, &w)?;
                removed = true;
            }
        }
    }
    Ok(removed)
}

pub fn candidate_external_config_paths(workspace_root: Option<&Path>) -> Vec<(&'static str, PathBuf)> {
    let mut candidates = Vec::new();
    if let Some(root) = workspace_root {
        candidates.push(("Cursor (Workspace)", root.join(".cursor").join("mcp.json")));
        candidates.push(("VS Code (Workspace)", root.join(".vscode").join("mcp.json")));
    }
    if let Some(home) = dirs::home_dir() {
        candidates.push(("Cursor (Global)", home.join(".cursor").join("mcp.json")));
    }
    if let Some(cfg_dir) = dirs::config_dir() {
        candidates.push(("Claude Desktop", cfg_dir.join("Claude").join("claude_desktop_config.json")));
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = dirs::home_dir() {
        candidates.push((
            "Claude Desktop",
            home.join("Library")
                .join("Application Support")
                .join("Claude")
                .join("claude_desktop_config.json"),
        ));
    }
    candidates
}

pub fn import_external_configs(
    workspace_root: Option<&Path>,
    overwrite: bool,
) -> Result<McpImportResult, String> {
    let candidates = candidate_external_config_paths(workspace_root);
    let global_path = global_mcp_config_path();
    let mut target_cfg = read_config_file(&global_path);

    let mut sources_checked = Vec::new();
    let mut sources_found = Vec::new();
    let mut imported_servers = Vec::new();

    for (label, path) in candidates {
        sources_checked.push(format!("{}: {}", label, path.display()));
        if !path.exists() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(parsed) = parse_mcp_config_json(&raw) else {
            continue;
        };
        if parsed.mcp_servers.is_empty() {
            continue;
        }
        sources_found.push(format!("{} ({})", label, path.display()));
        for (name, srv) in parsed.mcp_servers {
            if overwrite || !target_cfg.mcp_servers.contains_key(&name) {
                target_cfg.mcp_servers.insert(name.clone(), srv);
                imported_servers.push(name);
            }
        }
    }

    if !imported_servers.is_empty() {
        write_config_file(&global_path, &target_cfg)?;
    }

    Ok(McpImportResult {
        imported_count: imported_servers.len(),
        sources_checked,
        sources_found,
        imported_servers,
    })
}
