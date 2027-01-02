use crate::engines::git_engine::{
    self, GitChangeAnalysis, GitCommitResult, GitWorktreeInfo, PrBriefOutput,
};
use crate::logger::AgenticLogEntry;
use crate::AppState;
use tauri::State;

fn log_git_engine(state: &State<AppState>, action: &str, outcome: &str, details: String) {
    if let Ok(mut logger) = state.daily_logger.lock() {
        logger.log_agentic(
            AgenticLogEntry {
                event_type: "ENGINE:GIT".to_string(),
                tool_name: Some(action.to_string()),
                outcome: Some(outcome.to_string()),
                details: Some(details),
                ..Default::default()
            },
            true,
        );
    }
}

fn workspace_root(state: &State<AppState>) -> Result<std::path::PathBuf, String> {
    state
        .workspace
        .lock()
        .map_err(|e| e.to_string())?
        .get_root()
        .ok_or_else(|| "No workspace folder is currently open".to_string())
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_analyze_changes(state: State<AppState>) -> Result<GitChangeAnalysis, String> {
    let root = workspace_root(&state)?;
    let res = git_engine::analyze_git_changes(&root)?;
    log_git_engine(
        &state,
        "analyze_git_changes",
        "OK",
        format!(
            "branch={} files={} +{} -{}",
            res.branch,
            res.files.len(),
            res.total_insertions,
            res.total_deletions
        ),
    );
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_smart_commit(
    state: State<AppState>,
    message: String,
    paths: Option<Vec<String>>,
    allow_secrets: Option<bool>,
) -> Result<GitCommitResult, String> {
    let root = workspace_root(&state)?;
    let res = git_engine::smart_git_commit(&root, &message, paths, allow_secrets.unwrap_or(false))?;
    log_git_engine(
        &state,
        "smart_git_commit",
        "COMMITTED",
        format!("{} ({}) {}", res.commit_hash, res.branch, res.summary),
    );
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_create_worktree(
    state: State<AppState>,
    slug: String,
) -> Result<GitWorktreeInfo, String> {
    let root = workspace_root(&state)?;
    let res = git_engine::create_agent_worktree(&root, &slug)?;
    log_git_engine(
        &state,
        "create_agent_worktree",
        "CREATED",
        format!("path={} branch={}", res.path, res.branch),
    );
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_list_worktrees(state: State<AppState>) -> Result<Vec<GitWorktreeInfo>, String> {
    let root = workspace_root(&state)?;
    git_engine::list_git_worktrees(&root)
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_cleanup_worktree(
    state: State<AppState>,
    slug_or_path: String,
    action: String,
) -> Result<String, String> {
    let root = workspace_root(&state)?;
    let msg = git_engine::merge_or_cleanup_worktree(&root, &slug_or_path, &action)?;
    log_git_engine(&state, "merge_or_cleanup_worktree", &action.to_uppercase(), msg.clone());
    Ok(msg)
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_generate_pr_brief(
    state: State<AppState>,
    base_branch: Option<String>,
) -> Result<PrBriefOutput, String> {
    let root = workspace_root(&state)?;
    let res = git_engine::generate_pr_brief(&root, base_branch.as_deref())?;
    log_git_engine(
        &state,
        "generate_pr_brief",
        "OK",
        format!("{} -> {} ({} commits)", res.branch, res.base_branch, res.commit_count),
    );
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub fn git_bind_worktree_session(
    state: State<AppState>,
    worktree_path: String,
) -> Result<crate::workspace::WorkspaceMeta, String> {
    let meta = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.set_root(&worktree_path)?
    };
    let root_buf = std::path::PathBuf::from(&meta.root_path);
    if let Ok(mut guard) = state.agent_working_dir.write() {
        *guard = Some(root_buf.clone());
    }
    if let Ok(mut vfs_guard) = state.vfs.write() {
        *vfs_guard = Some(crate::vfs::VfsEngine::new(root_buf.clone()));
    }
    if let Ok(mut idx_guard) = state.workspace_index.write() {
        let engine = crate::engines::index_engine::WorkspaceIndexEngine::new(root_buf);
        engine.start_background_indexing();
        *idx_guard = Some(engine);
    }
    log_git_engine(
        &state,
        "bind_worktree_session",
        "BOUND",
        format!("Bound active workspace + VFS to {}", meta.root_path),
    );
    Ok(meta)
}
