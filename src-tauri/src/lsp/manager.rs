use super::client::LspClient;
use super::types::{
    detect_workspace_markers, file_uri_to_path, normalize_rel_path, path_to_file_uri,
    LspDiagnosticItem, LspLanguage, LspServerStatusDto,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

pub struct LspManager {
    workspace_root: RwLock<Option<PathBuf>>,
    detected_languages: RwLock<HashSet<LspLanguage>>,
    clients: Mutex<HashMap<LspLanguage, Arc<LspClient>>>,
    statuses: RwLock<HashMap<LspLanguage, LspServerStatusDto>>,
    diagnostics: Arc<RwLock<HashMap<String, Vec<LspDiagnosticItem>>>>,
    doc_versions: RwLock<HashMap<String, i32>>,
    app_handle: Arc<RwLock<Option<AppHandle>>>,
}

impl LspManager {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            workspace_root: RwLock::new(None),
            detected_languages: RwLock::new(HashSet::new()),
            clients: Mutex::new(HashMap::new()),
            statuses: RwLock::new(HashMap::new()),
            diagnostics: Arc::new(RwLock::new(HashMap::new())),
            doc_versions: RwLock::new(HashMap::new()),
            app_handle: Arc::new(RwLock::new(None)),
        })
    }

    pub fn set_app_handle(&self, app: AppHandle) {
        if let Ok(mut g) = self.app_handle.write() {
            *g = Some(app);
        }
    }

    fn emit_status_updated(&self) {
        if let Ok(g) = self.app_handle.read() {
            if let Some(ref app) = *g {
                let _ = app.emit("lsp-status-updated", self.list_statuses());
            }
        }
    }

    pub async fn set_workspace(&self, root: PathBuf) {
        self.shutdown_all().await;
        let detected = detect_workspace_markers(&root);

        if let Ok(mut wr) = self.workspace_root.write() {
            *wr = Some(root);
        }
        if let Ok(mut dl) = self.detected_languages.write() {
            *dl = detected.clone();
        }
        if let Ok(mut st) = self.statuses.write() {
            st.clear();
            for lang in detected {
                let (cmd, args) = lang.server_command();
                st.insert(
                    lang,
                    LspServerStatusDto {
                        language: lang,
                        server_name: lang.server_name().to_string(),
                        command: format!("{} {}", cmd, args.join(" ")).trim().to_string(),
                        status: "idle".to_string(),
                        error: None,
                        open_documents: 0,
                        diagnostic_count: 0,
                    },
                );
            }
        }
        self.emit_status_updated();
    }

    pub async fn shutdown_all(&self) {
        let mut clients = self.clients.lock().await;
        for (_, client) in clients.drain() {
            client.shutdown().await;
        }
        if let Ok(mut d) = self.diagnostics.write() {
            d.clear();
        }
        if let Ok(mut v) = self.doc_versions.write() {
            v.clear();
        }
    }

    fn resolve_path(&self, raw_path: &str) -> PathBuf {
        let p = PathBuf::from(raw_path);
        if p.is_absolute() {
            return p;
        }
        if let Ok(wr) = self.workspace_root.read() {
            if let Some(ref root) = *wr {
                return root.join(&p);
            }
        }
        p
    }

    fn set_status(&self, lang: LspLanguage, status: &str, error: Option<String>) {
        let (cmd, args) = lang.server_command();
        if let Ok(mut st) = self.statuses.write() {
            st.insert(
                lang,
                LspServerStatusDto {
                    language: lang,
                    server_name: lang.server_name().to_string(),
                    command: format!("{} {}", cmd, args.join(" ")).trim().to_string(),
                    status: status.to_string(),
                    error,
                    open_documents: self
                        .doc_versions
                        .read()
                        .map(|v| v.len())
                        .unwrap_or(0),
                    diagnostic_count: self
                        .diagnostics
                        .read()
                        .map(|d| d.values().map(|v| v.len()).sum())
                        .unwrap_or(0),
                },
            );
        }
        self.emit_status_updated();
    }

    pub async fn ensure_client_for_path(&self, path: &Path) -> Result<Arc<LspClient>, String> {
        let lang = LspLanguage::from_path(path)
            .ok_or_else(|| format!("No LSP language mapping for '{}'", path.display()))?
            .server_family();

        {
            let clients = self.clients.lock().await;
            if let Some(existing) = clients.get(&lang) {
                if existing.is_alive() {
                    return Ok(existing.clone());
                }
            }
        }

        self.set_status(lang, "starting", None);
        let ws_root = self.workspace_root.read().ok().and_then(|g| g.clone());

        match LspClient::spawn_and_initialize(
            lang,
            ws_root,
            self.diagnostics.clone(),
            self.app_handle.clone(),
        )
        .await
        {
            Ok(client) => {
                self.clients.lock().await.insert(lang, client.clone());
                self.set_status(lang, "ready", None);
                Ok(client)
            }
            Err(err) => {
                self.set_status(lang, "unavailable", Some(err.clone()));
                Err(err)
            }
        }
    }

    pub async fn sync_document_open(&self, raw_path: &str, content: &str) -> Result<(), String> {
        let abs = self.resolve_path(raw_path);
        let Some(_lang) = LspLanguage::from_path(&abs) else {
            return Ok(());
        };
        let client = self.ensure_client_for_path(&abs).await?;
        let uri = path_to_file_uri(&abs);

        let next_ver = {
            let mut v = self.doc_versions.write().map_err(|e| e.to_string())?;
            if let Some(cur) = v.get_mut(&uri) {
                *cur += 1;
                Some(*cur)
            } else {
                v.insert(uri.clone(), 1);
                None
            }
        };

        if let Some(ver) = next_ver {
            client
                .notify(
                    "textDocument/didChange",
                    serde_json::json!({
                        "textDocument": {
                            "uri": uri,
                            "version": ver
                        },
                        "contentChanges": [
                            { "text": content }
                        ]
                    }),
                )
                .await
        } else {
            client
                .notify(
                    "textDocument/didOpen",
                    serde_json::json!({
                        "textDocument": {
                            "uri": uri,
                            "languageId": LspLanguage::language_id_for_path(&abs),
                            "version": 1,
                            "text": content
                        }
                    }),
                )
                .await
        }
    }

    pub async fn sync_document_change(&self, raw_path: &str, content: &str) -> Result<(), String> {
        self.sync_document_open(raw_path, content).await
    }

    /// VFS Shadow Sync: pushes in-memory VfsEngine edits to the active LSP
    /// before committing to disk so type/compiler diagnostics update immediately.
    pub async fn sync_shadow_document(&self, raw_path: &str, content: &str) {
        let abs = self.resolve_path(raw_path);
        if LspLanguage::from_path(&abs).is_none() {
            return;
        }
        let _ = self.sync_document_change(raw_path, content).await;
    }

    pub async fn sync_document_save(&self, raw_path: &str) -> Result<(), String> {
        let abs = self.resolve_path(raw_path);
        if LspLanguage::from_path(&abs).is_none() {
            return Ok(());
        }
        let client = self.ensure_client_for_path(&abs).await?;
        let uri = path_to_file_uri(&abs);
        client
            .notify(
                "textDocument/didSave",
                serde_json::json!({
                    "textDocument": { "uri": uri }
                }),
            )
            .await
    }

    pub async fn sync_document_close(&self, raw_path: &str) -> Result<(), String> {
        let abs = self.resolve_path(raw_path);
        let Some(lang) = LspLanguage::from_path(&abs) else {
            return Ok(());
        };
        let family = lang.server_family();
        let uri = path_to_file_uri(&abs);
        if let Ok(mut v) = self.doc_versions.write() {
            v.remove(&uri);
        }
        let client_opt = self.clients.lock().await.get(&family).cloned();
        if let Some(client) = client_opt {
            let _ = client
                .notify(
                    "textDocument/didClose",
                    serde_json::json!({ "textDocument": { "uri": uri } }),
                )
                .await;
        }
        Ok(())
    }

    async fn ensure_file_synced_from_disk(&self, raw_path: &str) -> Result<(Arc<LspClient>, String), String> {
        let abs = self.resolve_path(raw_path);
        let client = self.ensure_client_for_path(&abs).await?;
        let uri = path_to_file_uri(&abs);
        let is_open = self
            .doc_versions
            .read()
            .map(|v| v.contains_key(&uri))
            .unwrap_or(false);
        if !is_open {
            if let Ok(content) = tokio::fs::read_to_string(&abs).await {
                let _ = self.sync_document_open(raw_path, &content).await;
            }
        }
        Ok((client, uri))
    }

    pub async fn completion(&self, raw_path: &str, line: u32, character: u32) -> Result<Value, String> {
        let (client, uri) = self.ensure_file_synced_from_disk(raw_path).await?;
        client
            .request(
                "textDocument/completion",
                serde_json::json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": character }
                }),
                5,
            )
            .await
    }

    pub async fn hover(&self, raw_path: &str, line: u32, character: u32) -> Result<Value, String> {
        let (client, uri) = self.ensure_file_synced_from_disk(raw_path).await?;
        client
            .request(
                "textDocument/hover",
                serde_json::json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": character }
                }),
                5,
            )
            .await
    }

    pub async fn goto_definition(&self, raw_path: &str, line: u32, character: u32) -> Result<Value, String> {
        let (client, uri) = self.ensure_file_synced_from_disk(raw_path).await?;
        let res = client
            .request(
                "textDocument/definition",
                serde_json::json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": character }
                }),
                8,
            )
            .await?;
        Ok(self.normalize_locations(res))
    }

    pub async fn references(&self, raw_path: &str, line: u32, character: u32) -> Result<Value, String> {
        let (client, uri) = self.ensure_file_synced_from_disk(raw_path).await?;
        let res = client
            .request(
                "textDocument/references",
                serde_json::json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": line, "character": character },
                    "context": { "includeDeclaration": true }
                }),
                10,
            )
            .await?;
        Ok(self.normalize_locations(res))
    }

    fn normalize_locations(&self, val: Value) -> Value {
        let ws_root = self.workspace_root.read().ok().and_then(|g| g.clone());
        let arr = match val {
            Value::Array(a) => a,
            Value::Object(_) => vec![val],
            _ => return Value::Array(vec![]),
        };
        let mapped: Vec<Value> = arr
            .into_iter()
            .filter_map(|item| {
                let uri = item
                    .get("uri")
                    .or_else(|| item.get("targetUri"))
                    .and_then(|u| u.as_str())?;
                let range = item
                    .get("range")
                    .or_else(|| item.get("targetSelectionRange"))
                    .or_else(|| item.get("targetRange"));
                let start_line = range
                    .and_then(|r| r.get("start"))
                    .and_then(|s| s.get("line"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let start_char = range
                    .and_then(|r| r.get("start"))
                    .and_then(|s| s.get("character"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let end_line = range
                    .and_then(|r| r.get("end"))
                    .and_then(|s| s.get("line"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(start_line);
                let raw_path = file_uri_to_path(uri);
                let rel_path = normalize_rel_path(ws_root.as_deref(), &raw_path);
                Some(serde_json::json!({
                    "uri": uri,
                    "path": rel_path,
                    "line": start_line + 1,
                    "column": start_char + 1,
                    "endLine": end_line + 1,
                }))
            })
            .collect();
        Value::Array(mapped)
    }

    pub fn get_diagnostics(&self, path_filter: Option<&str>) -> Vec<LspDiagnosticItem> {
        let Ok(guard) = self.diagnostics.read() else {
            return vec![];
        };
        if let Some(filter) = path_filter.filter(|s| !s.trim().is_empty()) {
            let norm = filter.replace('\\', "/");
            guard
                .iter()
                .filter(|(k, _)| k.ends_with(&norm) || norm.ends_with(k.as_str()) || *k == &norm)
                .flat_map(|(_, v)| v.clone())
                .collect()
        } else {
            guard.values().flat_map(|v| v.clone()).collect()
        }
    }

    pub fn list_statuses(&self) -> Vec<LspServerStatusDto> {
        let total_diags: usize = self
            .diagnostics
            .read()
            .map(|d| d.values().map(|v| v.len()).sum())
            .unwrap_or(0);
        let open_docs = self.doc_versions.read().map(|v| v.len()).unwrap_or(0);
        let mut out: Vec<LspServerStatusDto> = self
            .statuses
            .read()
            .map(|m| {
                m.values()
                    .cloned()
                    .map(|mut s| {
                        s.open_documents = open_docs;
                        s.diagnostic_count = total_diags;
                        s
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.sort_by(|a, b| a.server_name.cmp(&b.server_name));
        out
    }

    pub async fn restart_language(&self, lang: LspLanguage) -> Result<(), String> {
        let family = lang.server_family();
        if let Some(old) = self.clients.lock().await.remove(&family) {
            old.shutdown().await;
        }
        self.set_status(family, "starting", None);
        let ws_root = self.workspace_root.read().ok().and_then(|g| g.clone());
        match LspClient::spawn_and_initialize(
            family,
            ws_root,
            self.diagnostics.clone(),
            self.app_handle.clone(),
        )
        .await
        {
            Ok(client) => {
                self.clients.lock().await.insert(family, client);
                self.set_status(family, "ready", None);
                Ok(())
            }
            Err(err) => {
                self.set_status(family, "unavailable", Some(err.clone()));
                Err(err)
            }
        }
    }
}
