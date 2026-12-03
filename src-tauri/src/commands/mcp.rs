use crate::mcp::config::{
    import_external_configs, load_merged_config, remove_server_config, save_server_config,
};
use crate::mcp::types::{
    McpImportResult, McpPromptInfo, McpResourceInfo, McpServerConfig, McpServerSnapshot,
    MASKED_SECRET_SENTINEL,
};
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::State;

fn current_workspace_root(state: &State<'_, AppState>) -> Option<PathBuf> {
    state.workspace.lock().ok().and_then(|w| w.get_root())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceListingItem {
    pub server: String,
    #[serde(flatten)]
    pub resource: McpResourceInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPromptListingItem {
    pub server: String,
    #[serde(flatten)]
    pub prompt: McpPromptInfo,
}

#[tauri::command]
pub fn mcp_list_servers(state: State<'_, AppState>) -> Vec<McpServerSnapshot> {
    state.mcp_manager.list_snapshots()
}

#[tauri::command]
pub async fn mcp_reload_servers(state: State<'_, AppState>) -> Result<Vec<McpServerSnapshot>, String> {
    let ws_root = current_workspace_root(&state);
    state.mcp_manager.reload_from_disk(ws_root).await;
    Ok(state.mcp_manager.list_snapshots())
}

fn is_masked_secret(val: &str) -> bool {
    val == MASKED_SECRET_SENTINEL || (!val.is_empty() && val.chars().all(|c| c == '•' || c == '*'))
}

fn merge_masked_secrets(new_cfg: &mut McpServerConfig, existing: Option<&McpServerConfig>) {
    let Some(prev) = existing else { return };
    for (k, v) in new_cfg.env.iter_mut() {
        if is_masked_secret(v) {
            if let Some(orig) = prev.env.get(k) {
                *v = orig.clone();
            }
        }
    }
    for (k, v) in new_cfg.headers.iter_mut() {
        if is_masked_secret(v) {
            if let Some(orig) = prev.headers.get(k) {
                *v = orig.clone();
            }
        }
    }
}

#[tauri::command]
pub async fn mcp_add_or_update_server(
    name: String,
    mut config: McpServerConfig,
    scope: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<McpServerSnapshot>, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err("MCP server name cannot be empty.".into());
    }
    let ws_root = current_workspace_root(&state);
    let existing = load_merged_config(ws_root.as_deref());
    merge_masked_secrets(&mut config, existing.mcp_servers.get(&trimmed));

    let target_scope = scope.unwrap_or_else(|| "global".to_string());
    save_server_config(ws_root.as_deref(), &target_scope, &trimmed, config.clone())?;
    let _ = state
        .mcp_manager
        .connect_or_update_server_with_scope(&trimmed, config, &target_scope)
        .await;
    Ok(state.mcp_manager.list_snapshots())
}

#[tauri::command]
pub async fn mcp_update_server(
    name: String,
    original_name: Option<String>,
    mut config: McpServerConfig,
    scope: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<McpServerSnapshot>, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err("MCP server name cannot be empty.".into());
    }
    let prev_name = original_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| trimmed.clone());
    let ws_root = current_workspace_root(&state);
    let existing = load_merged_config(ws_root.as_deref());
    merge_masked_secrets(
        &mut config,
        existing
            .mcp_servers
            .get(&prev_name)
            .or_else(|| existing.mcp_servers.get(&trimmed)),
    );

    let target_scope = scope.unwrap_or_else(|| "global".to_string());
    if prev_name != trimmed {
        state.mcp_manager.disconnect_server(&prev_name).await;
        state.mcp_manager.remove_from_memory(&prev_name);
    }
    // Remove previous entry from both scopes if renamed or scope changed cleanly
    let _ = remove_server_config(ws_root.as_deref(), &prev_name);
    let _ = remove_server_config(ws_root.as_deref(), &trimmed);

    save_server_config(ws_root.as_deref(), &target_scope, &trimmed, config.clone())?;
    let _ = state
        .mcp_manager
        .connect_or_update_server_with_scope(&trimmed, config, &target_scope)
        .await;
    Ok(state.mcp_manager.list_snapshots())
}

#[tauri::command]
pub fn mcp_reveal_server_secret(
    name: String,
    kind: String,
    key: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state
        .mcp_manager
        .reveal_secret(&name, &kind, &key)
        .ok_or_else(|| format!("Secret '{}' not found for MCP server '{}'", key, name))
}

#[tauri::command]
pub async fn mcp_remove_server(
    name: String,
    state: State<'_, AppState>,
) -> Result<Vec<McpServerSnapshot>, String> {
    let ws_root = current_workspace_root(&state);
    state.mcp_manager.disconnect_server(&name).await;
    state.mcp_manager.remove_from_memory(&name);
    remove_server_config(ws_root.as_deref(), &name)?;
    Ok(state.mcp_manager.list_snapshots())
}

#[tauri::command]
pub async fn mcp_toggle_server(
    name: String,
    disabled: bool,
    state: State<'_, AppState>,
) -> Result<Vec<McpServerSnapshot>, String> {
    let ws_root = current_workspace_root(&state);
    let merged = load_merged_config(ws_root.as_deref());
    let mut cfg = merged
        .mcp_servers
        .get(&name)
        .cloned()
        .ok_or_else(|| format!("MCP server '{}' not found in config", name))?;
    cfg.disabled = disabled;

    // Persist in workspace config if it exists there, otherwise global.
    let scope = if let Some(ref root) = ws_root {
        let ws_cfg = crate::mcp::config::read_config_file(
            &crate::mcp::config::workspace_mcp_config_path(root),
        );
        if ws_cfg.mcp_servers.contains_key(&name) {
            "workspace"
        } else {
            "global"
        }
    } else {
        "global"
    };

    save_server_config(ws_root.as_deref(), scope, &name, cfg.clone())?;
    let _ = state.mcp_manager.connect_or_update_server(&name, cfg).await;
    Ok(state.mcp_manager.list_snapshots())
}

#[tauri::command]
pub async fn mcp_restart_server(
    name: String,
    state: State<'_, AppState>,
) -> Result<Vec<McpServerSnapshot>, String> {
    state.mcp_manager.restart_server(&name).await?;
    Ok(state.mcp_manager.list_snapshots())
}

#[tauri::command]
pub fn mcp_get_server_logs(name: String, state: State<'_, AppState>) -> Vec<String> {
    state.mcp_manager.get_server_logs(&name)
}

#[tauri::command]
pub async fn mcp_import_external_config(
    overwrite: Option<bool>,
    state: State<'_, AppState>,
) -> Result<McpImportResult, String> {
    let ws_root = current_workspace_root(&state);
    let result = import_external_configs(ws_root.as_deref(), overwrite.unwrap_or(false))?;
    if !result.imported_servers.is_empty() {
        state.mcp_manager.reload_from_disk(ws_root).await;
    }
    Ok(result)
}

#[tauri::command]
pub fn mcp_list_all_resources(state: State<'_, AppState>) -> Vec<McpResourceListingItem> {
    let mut out = Vec::new();
    for srv in state.mcp_manager.list_snapshots() {
        if srv.disabled {
            continue;
        }
        for res in srv.resources {
            out.push(McpResourceListingItem {
                server: srv.name.clone(),
                resource: res,
            });
        }
    }
    out
}

#[tauri::command]
pub fn mcp_list_all_prompts(state: State<'_, AppState>) -> Vec<McpPromptListingItem> {
    let mut out = Vec::new();
    for srv in state.mcp_manager.list_snapshots() {
        if srv.disabled {
            continue;
        }
        for prompt in srv.prompts {
            out.push(McpPromptListingItem {
                server: srv.name.clone(),
                prompt,
            });
        }
    }
    out
}

#[tauri::command]
pub async fn mcp_read_resource(
    server_name: String,
    uri: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state.mcp_manager.read_resource(&server_name, &uri).await
}

#[tauri::command]
pub async fn mcp_get_prompt(
    server_name: String,
    prompt_name: String,
    arguments: Option<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    state
        .mcp_manager
        .get_prompt(&server_name, &prompt_name, arguments.unwrap_or_else(|| serde_json::json!({})))
        .await
}

#[tauri::command]
pub fn mcp_is_tool_auto_approved(tool_name: String, state: State<'_, AppState>) -> bool {
    state.mcp_manager.is_tool_auto_approved(&tool_name)
}
