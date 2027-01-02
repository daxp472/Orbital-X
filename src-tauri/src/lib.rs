#![recursion_limit = "512"]

pub mod boilerplate;
pub mod commands;
pub mod context_cache;
pub mod diagnostics;
pub mod engines;
pub mod isolation;
pub mod logger;
pub mod lsp;
pub mod mcp;
pub mod persona;
pub mod portable;
pub mod semantic_graph;
pub mod tools;
pub mod vfs;
mod extensions;
mod memory;
mod policy;
mod providers;
mod skills;
mod telemetry;
mod terminal;
mod usage;
mod websearch;
mod workspace;

use policy::AgentMode;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager};
use terminal::{AgentTerminalRegistry, InteractiveTerminalManager};
use tokio_util::sync::CancellationToken;
use workspace::WorkspaceService;

pub struct AppState {
    pub workspace: Arc<Mutex<WorkspaceService>>,
    pub active_mode: Arc<RwLock<AgentMode>>,
    pub terminal_mgr: InteractiveTerminalManager,
    pub agent_terminals: Arc<AgentTerminalRegistry>,
    /// Cancellation tokens for cancellable long-running operations (agent
    /// turns, model pulls), keyed by an id supplied by the frontend.
    pub active_ops: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pub isolation_engine: Arc<RwLock<Option<isolation::IsolationEngine>>>,
    pub semantic_graph: Arc<RwLock<Option<semantic_graph::SemanticGraphEngine>>>,
    pub workspace_index: Arc<RwLock<Option<engines::index_engine::WorkspaceIndexEngine>>>,
    pub diagnostics_service: Arc<RwLock<Option<diagnostics::DiagnosticService>>>,
    pub vfs: Arc<RwLock<Option<vfs::VfsEngine>>>,
    pub agent_working_dir: Arc<RwLock<Option<PathBuf>>>,
    pub workspace_watcher_abort: Arc<Mutex<Option<tokio::task::AbortHandle>>>,
    pub tool_registry: Arc<tools::ToolRegistry>,
    pub mcp_manager: Arc<mcp::McpManager>,
    pub lsp_manager: Arc<lsp::LspManager>,
    pub context_cache: Arc<RwLock<context_cache::RamContextStore>>,
    pub daily_logger: Arc<Mutex<logger::DailyLogManager>>,
    pub engines: Arc<RwLock<engines::EnginePipelineState>>,
    pub spec_tree: Arc<RwLock<Option<engines::spec_tree_engine::SpecTreeEngine>>>,
    pub memory_graph: Arc<RwLock<Option<engines::memory_graph_engine::MemoryGraphEngine>>>,
    pub orchestrator: Arc<Mutex<engines::orchestrator_engine::OrchestratorEngine>>,
    pub sync_bus: Arc<Mutex<engines::sync_bus::SyncBusState>>,
    pub speculative_telemetry: Arc<RwLock<engines::speculative_engine::SpeculativeTelemetry>>,
    pub turn_checkpoints: Arc<Mutex<vfs::checkpoints::CheckpointStore>>,
    pub is_shutting_down: Arc<AtomicBool>,
    pub shutdown_complete: Arc<AtomicBool>,
    pub shutdown_frontend_notify: Arc<tokio::sync::Notify>,
}

impl AppState {
    pub fn new() -> Self {
        let tool_registry = Arc::new(tools::ToolRegistry::with_builtin_handlers());
        let mcp_manager = mcp::McpManager::new(tool_registry.clone());
        let lsp_manager = lsp::LspManager::new();
        let (ram_enabled, ram_gb) = commands::system::read_ram_cache_config_sync();
        let context_cache = Arc::new(RwLock::new(context_cache::RamContextStore::new(ram_enabled, ram_gb)));
        let daily_logger = Arc::new(Mutex::new(logger::DailyLogManager::new(
            commands::system::default_daily_logs_dir(),
            commands::system::default_crash_log_dir(),
        )));
        Self {
            workspace: Arc::new(Mutex::new(WorkspaceService::new())),
            active_mode: Arc::new(RwLock::new(AgentMode::Dev)),
            terminal_mgr: InteractiveTerminalManager::new(),
            agent_terminals: Arc::new(AgentTerminalRegistry::new()),
            active_ops: Arc::new(Mutex::new(HashMap::new())),
            isolation_engine: Arc::new(RwLock::new(None)),
            semantic_graph: Arc::new(RwLock::new(None)),
            workspace_index: Arc::new(RwLock::new(None)),
            diagnostics_service: Arc::new(RwLock::new(None)),
            vfs: Arc::new(RwLock::new(None)),
            agent_working_dir: Arc::new(RwLock::new(None)),
            workspace_watcher_abort: Arc::new(Mutex::new(None)),
            tool_registry,
            mcp_manager,
            lsp_manager,
            context_cache,
            daily_logger,
            engines: Arc::new(RwLock::new(engines::EnginePipelineState::new())),
            spec_tree: Arc::new(RwLock::new(None)),
            memory_graph: Arc::new(RwLock::new(None)),
            orchestrator: Arc::new(Mutex::new(engines::orchestrator_engine::OrchestratorEngine::new())),
            sync_bus: Arc::new(Mutex::new(engines::sync_bus::SyncBusState::new())),
            speculative_telemetry: Arc::new(RwLock::new(engines::speculative_engine::SpeculativeTelemetry::default())),
            turn_checkpoints: Arc::new(Mutex::new(vfs::checkpoints::CheckpointStore::new())),
            is_shutting_down: Arc::new(AtomicBool::new(false)),
            shutdown_complete: Arc::new(AtomicBool::new(false)),
            shutdown_frontend_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub fn tool_context(&self, app: AppHandle, mode: AgentMode) -> tools::ToolContext {
        tools::ToolContext {
            app,
            mode,
            cancel_token: CancellationToken::new(),
            workspace: self.workspace.clone(),
            active_mode: self.active_mode.clone(),
            active_ops: self.active_ops.clone(),
            isolation_engine: self.isolation_engine.clone(),
            semantic_graph: self.semantic_graph.clone(),
            workspace_index: self.workspace_index.clone(),
            diagnostics_service: self.diagnostics_service.clone(),
            vfs: self.vfs.clone(),
            agent_working_dir: self.agent_working_dir.clone(),
            lsp_manager: self.lsp_manager.clone(),
            turn_checkpoints: self.turn_checkpoints.clone(),
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

pub async fn run_graceful_shutdown_sequence(app: AppHandle) {
    let state = app.state::<AppState>();
    let _ = tokio::time::timeout(std::time::Duration::from_millis(3500), async {
        // Step A: Cancel active agent ops & allow frontend 600ms max to flush sessions/config
        let notify_fut = state.shutdown_frontend_notify.notified();
        if let Ok(mut ops) = state.active_ops.lock() {
            for (_, tok) in ops.drain() {
                tok.cancel();
            }
        }
        let _ = app.emit("orbital:app-shutting-down", ());
        let _ = tokio::time::timeout(std::time::Duration::from_millis(1500), notify_fut).await;

        // Step B & C: Flush RAM Context Pool to Knowledge Directory & free/shrink RAM to 0 MB
        let ws_root = state.workspace.try_lock().ok().and_then(|w| w.get_root());
        if let Ok(mut cache) = state.context_cache.write() {
            let _ = cache.flush_to_knowledge_dir("session_snapshots", ws_root.as_deref());
            cache.purge_and_shrink();
        }

        // Flush daily logs and run 7-day retention cleanup (crash-logs untouched)
        if let Ok(mut dlog) = state.daily_logger.lock() {
            dlog.log_audit("APP", "Graceful IDE shutdown completed", None, false);
            dlog.cleanup_expired_daily_logs();
            dlog.flush_all();
        }

        // Step D: Tear down child LSP servers, stdio MCP servers, and PTY terminals cleanly
        let lsp = state.lsp_manager.clone();
        let mcp = state.mcp_manager.clone();
        let _ = tokio::join!(
            lsp.shutdown_all(),
            mcp.shutdown_all(),
            state.terminal_mgr.close_all_sessions(),
        );
    })
    .await;

    // Step E: Mark complete and exit cleanly
    state.shutdown_complete.store(true, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.destroy();
    }
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // True Portable Mode: detect sibling Data/ directory, PORTABLE marker, or --portable flag
    // and initialize storage / WEBVIEW2_USER_DATA_FOLDER before Tauri/WebView2 starts
    portable::init_portable_mode();

    // P1: catch Rust panics into portable/user storage so a crash leaves a trace
    let log_dir = portable::orbital_data_dir();
    let _ = std::fs::create_dir_all(&log_dir);
    let panic_log = log_dir.join("orbital.log");
    std::panic::set_hook(Box::new(move |info| {
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&panic_log)
            .and_then(|mut f| std::io::Write::write_all(&mut f, format!("[{ts}] PANIC: {info}\n").as_bytes()));
    }));

    tauri::Builder::default()
        .manage(AppState::new())
        .setup(|app| {
            let state = app.state::<AppState>();
            state.mcp_manager.set_app_handle(app.handle().clone());
            state.lsp_manager.set_app_handle(app.handle().clone());
            logger::spawn_background_flush_task(state.daily_logger.clone());
            if let Ok(mut dlog) = state.daily_logger.lock() {
                dlog.log_audit("APP", "Orbital X IDE started", None, true);
            }
            mcp::McpManager::spawn_health_monitor(state.mcp_manager.clone());
            let mcp_mgr = state.mcp_manager.clone();
            tauri::async_runtime::spawn(async move {
                mcp_mgr.reload_from_disk(None).await;
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle().clone();
                let state = app.state::<AppState>();
                if state.shutdown_complete.load(Ordering::SeqCst) {
                    return;
                }
                api.prevent_close();
                if !state.is_shutting_down.swap(true, Ordering::SeqCst) {
                    tauri::async_runtime::spawn(async move {
                        run_graceful_shutdown_sequence(app).await;
                    });
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            commands::system::open_url,
            commands::system::open_dev_tools,
            commands::system::reload,
            commands::system::window_close,
            commands::system::window_minimize,
            commands::system::window_toggle_maximize,
            commands::system::window_is_maximized,
            commands::system::window_toggle_fullscreen,

            commands::workspace::set_workspace,
            commands::vfs::isolation_execute_command,
            commands::vfs::isolation_stage_write,
            commands::vfs::isolation_validate_staged,
            commands::vfs::isolation_get_status,
            commands::vfs::diagnostics_run_check,
            commands::vfs::diagnostics_run_compiler_check,
            commands::vfs::diagnostics_get_status,
            commands::vfs::diagnostics_reset_loop,
            commands::vfs::diagnostics_evaluate_healing,
            commands::vfs::vfs_read_file,
            commands::vfs::vfs_write_file,
            commands::vfs::vfs_delete_file,
            commands::vfs::vfs_get_all_diffs,
            commands::vfs::vfs_get_status,
            commands::vfs::vfs_get_pending_diffs,
            commands::vfs::vfs_commit_all,
            commands::vfs::vfs_rollback_all,
            commands::vfs::vfs_create_checkpoint,
            commands::vfs::vfs_rollback_checkpoint,
            commands::vfs::vfs_commit_transaction,
            commands::vfs::vfs_discard_changes,
            commands::vfs::vfs_commit_file,
            commands::vfs::vfs_rollback_file,
            commands::vfs::revert_file_to_baseline,
            commands::vfs::begin_turn_checkpoint,
            commands::vfs::record_file_baseline_snapshot,
            commands::vfs::list_turn_checkpoints,
            commands::vfs::restore_turn_checkpoint,
            commands::vfs::reject_all_turn_changes,
            commands::agent::graph_get_callers,
            commands::agent::graph_get_callees,
            commands::agent::graph_get_dependencies,
            commands::agent::graph_get_focused_context,
            commands::agent::graph_get_stats,
            commands::workspace::get_workspace_meta,
            commands::workspace::get_file_tree,
            commands::workspace::read_file,
            commands::workspace::save_file,
            commands::workspace::create_directory,
            commands::workspace::copy_workspace_entry,
            commands::workspace::move_workspace_entry,
            commands::workspace::get_file_diff,
            commands::workspace::undo_agent_change,
            commands::workspace::search_workspace,
            commands::workspace::search_workspace_advanced,
            commands::agent::complete_code,
            commands::workspace::run_git_command,
            commands::terminal::run_command,
            commands::terminal::create_interactive_terminal,
            commands::terminal::send_terminal_input,
            commands::terminal::poll_terminal_output,
            commands::terminal::close_interactive_terminal,
            commands::terminal::list_terminal_sessions,
            commands::agent::record_token_usage,
            commands::agent::get_token_usage_stats,
            commands::agent::clear_token_usage,
            commands::system::open_folder_dialog,
            commands::system::pick_save_file,
            commands::system::save_crash_report,
            commands::system::load_global_agent_config,
            commands::system::save_global_agent_config,
            commands::system::save_provider_api_key,
            commands::system::get_provider_api_key,
            commands::system::delete_provider_api_key,
            commands::system::open_in_explorer,
            commands::agent::test_provider_connection,
            commands::policy::set_active_agent_mode,
            commands::policy::evaluate_tool_policy,
            commands::policy::get_available_tools,
            commands::agent::agent_dispatch_turn,
            commands::agent::cancel_agent_operation,
            commands::policy::execute_tool,
            commands::terminal::kill_bash_command,
            commands::terminal::get_agent_terminal_slots,
            commands::terminal::kill_agent_terminal_slot,
            commands::agent::save_memory_entry,
            commands::agent::list_memories,
            commands::agent::delete_memory,
            commands::agent::clear_all_project_memory,
            commands::agent::set_memory_importance,
            commands::agent::get_information_directory,
            commands::workspace::list_checkpoints,
            commands::system::notify_native,
            commands::system::get_app_version,
            commands::system::check_latest_release,
            commands::system::check_for_updates,
            commands::system::is_portable_mode,
            commands::system::get_portable_status,
            commands::system::sync_project_memory_to_portable,
            commands::system::sync_project_memory_from_portable,
            commands::system::download_update,
            commands::system::install_update,
            commands::workspace::get_workspace_stats,
            commands::workspace::restore_checkpoint,
            commands::workspace::get_git_status,
            commands::workspace::git_stage_and_commit,
            commands::workspace::get_git_diff,
            commands::agent::get_ollama_models,
            commands::agent::load_chat_sessions,
            commands::agent::save_chat_sessions,
            commands::agent::ollama_pull_model,
            commands::agent::ollama_delete_model,
            commands::agent::ollama_model_info,
            commands::agent::ollama_running_models,
            commands::system::get_hardware_info,
            commands::system::get_system_ram_info,
            commands::system::get_hardware_profile,
            commands::system::detect_local_lm_servers,
            commands::system::configure_ram_context_cache,
            commands::system::stash_and_clear_ram_context,
            commands::system::clear_ram_context_cache,
            commands::system::frontend_shutdown_flushed,
            commands::system::execute_graceful_shutdown,
            commands::system::get_ram_context_stats,
            commands::system::store_ram_context_chunk,
            commands::system::recall_ram_context_chunks,
            commands::system::record_vm_vram_saved,
            commands::agent::list_installed_extensions,
            commands::agent::install_extension_from_manifest,
            commands::agent::install_extension_from_folder,
            commands::agent::uninstall_extension,
            commands::agent::set_extension_enabled,
            commands::agent::list_skills,
            commands::agent::read_skill,
            commands::agent::list_community_skills,
            commands::agent::skills_fetch_community_registry,
            commands::agent::skills_install_from_url,
            commands::agent::skills_import_local_folder,
            commands::agent::install_community_skill,
            commands::agent::create_custom_skill,
            commands::agent::install_skill_from_folder,
            commands::agent::delete_skill,
            commands::agent::set_skill_enabled,
            commands::workspace::verify_workspace_build,
            commands::workspace::render_file_boilerplate,
            commands::workspace::get_boilerplate_settings,
            commands::workspace::save_boilerplate_settings,
            commands::agent::speculative_complete_code,
            commands::agent::auto_detect_draft_model,
            commands::agent::get_live_telemetry,
            commands::agent::record_tokens_speed,
            commands::workspace::record_agent_turn_start,
            commands::workspace::record_agent_turn_end,
            commands::workspace::list_agent_turns,
            commands::workspace::get_agent_turn_diff,
            commands::workspace::time_travel_rollback,
            commands::workspace::save_editor_drafts,
            commands::workspace::load_editor_drafts,
            commands::workspace::clear_editor_drafts,
            commands::agent::persona_get_state,
            commands::agent::persona_set_active,
            commands::agent::persona_record_feedback,
            commands::agent::persona_toggle_surveys,
            commands::agent::persona_submit_survey,
            commands::agent::persona_synthesize_deep_profile,
            commands::agent::persona_reset_auto,
            commands::agent::persona_record_turn_completed,
            commands::mcp::mcp_list_servers,
            commands::doctor::run_orbital_doctor,
            commands::mcp::mcp_reload_servers,
            commands::mcp::mcp_add_or_update_server,
            commands::mcp::mcp_update_server,
            commands::mcp::mcp_reveal_server_secret,
            commands::mcp::mcp_remove_server,
            commands::mcp::mcp_toggle_server,
            commands::mcp::mcp_restart_server,
            commands::mcp::mcp_get_server_logs,
            commands::mcp::mcp_import_external_config,
            commands::mcp::mcp_list_all_resources,
            commands::mcp::mcp_list_all_prompts,
            commands::mcp::mcp_read_resource,
            commands::mcp::mcp_get_prompt,
            commands::mcp::mcp_is_tool_auto_approved,
            commands::lsp::lsp_did_open,
            commands::lsp::lsp_did_change,
            commands::lsp::lsp_did_save,
            commands::lsp::lsp_did_close,
            commands::lsp::lsp_completion,
            commands::lsp::lsp_hover,
            commands::lsp::lsp_goto_definition,
            commands::lsp::lsp_references,
            commands::lsp::lsp_get_status,
            commands::lsp::lsp_get_diagnostics,
            commands::lsp::lsp_restart_server,
            commands::lsp::detect_ridx,
            commands::lsp::set_ridx_preference,
            commands::system::log_agentic_event,
            commands::system::log_app_audit_event,
            commands::system::get_daily_log_status,
            commands::system::open_daily_logs_folder,
            commands::system::open_crash_logs_folder,
            commands::engines::engine_init_turn,
            commands::engines::engine_check_convention_and_collision,
            commands::engines::engine_record_step_and_check_loop,
            commands::engines::engine_extract_and_validate_code,
            commands::engines::engine_repair_json_args,
            commands::engines::engine_format_recovery,
            commands::engines::engine_reconcile_tasks,
            commands::engines::refactor_preview_symbol_rename,
            commands::engines::refactor_apply_symbol_rename,
            commands::engines::fast_index_search,
            commands::engines::get_workspace_index_stats,
            commands::engines::get_spec_tree_snapshot,
            commands::engines::sync_spec_tree_modules,
            commands::engines::decompose_goal_task_dag,
            commands::engines::update_dag_task_status,
            commands::engines::mark_spec_file_status,
            commands::engines::orchestrator_start_next_node,
            commands::engines::orchestrator_record_verification,
            commands::engines::get_orchestrator_snapshot,
            commands::engines::query_hybrid_memory,
            commands::engines::upsert_hybrid_memory,
            commands::engines::list_hybrid_memories,
            commands::engines::pin_hybrid_memory,
            commands::engines::delete_hybrid_memory,
            commands::engines::update_memory_file_edges,
            commands::engines::record_user_rejection_feedback,
            commands::engines::get_speculative_pairing,
            commands::engines::prefetch_speculative_context_cmd,
            commands::engines::get_speculative_telemetry,
            commands::engines::record_speculative_metrics,
            commands::engines::get_sync_bus_history,
            commands::engines::emit_frontend_sync_event,
            commands::git::git_analyze_changes,
            commands::git::git_smart_commit,
            commands::git::git_create_worktree,
            commands::git::git_list_worktrees,
            commands::git::git_cleanup_worktree,
            commands::git::git_generate_pr_brief,
            commands::git::git_bind_worktree_session
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
