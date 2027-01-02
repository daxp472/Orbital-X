//! Orbital X — Persistent Project Specification Tree & Dependency-Ordered Task DAG Engine
//!
//! Persists architectural module metadata, cross-module dependencies, verification proofs,
//! and dependency-ordered implementation DAGs to:
//!   - `<state_root>/<workspace_hash>/spec_tree.json` (e.g. `C:\OrbitalX\workspace_state\...`)
//!   - `<workspace_root>/.orbital/spec_tree.json` (repo mirror when workspace exists)
//!
//! Ensures zero architectural or task amnesia across context compactions, model switches,
//! and full IDE restarts.

use crate::engines::index_engine::WorkspaceIndexEngine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModuleNodeStatus {
    Verified,
    ModifiedPendingReview,
    FailingTests,
    Unverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModuleLayer {
    Database,
    Shared,
    Backend,
    TauriRust,
    Frontend,
    Tests,
    Config,
    Docs,
}

impl ModuleLayer {
    pub fn as_str(&self) -> &'static str {
        match self {
            ModuleLayer::Database => "database",
            ModuleLayer::Shared => "shared",
            ModuleLayer::Backend => "backend",
            ModuleLayer::TauriRust => "tauri_rust",
            ModuleLayer::Frontend => "frontend",
            ModuleLayer::Tests => "tests",
            ModuleLayer::Config => "config",
            ModuleLayer::Docs => "docs",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecModuleNode {
    pub module_id: String,
    pub name: String,
    pub layer: ModuleLayer,
    pub root_path: String,
    pub files: Vec<String>,
    pub public_exports: Vec<String>,
    pub dependencies: Vec<String>,
    pub status: ModuleNodeStatus,
    pub last_updated_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskLayer {
    Db,
    Types,
    Backend,
    Frontend,
    Tests,
    Docs,
}

impl TaskLayer {
    pub fn order_rank(&self) -> u8 {
        match self {
            TaskLayer::Db => 0,
            TaskLayer::Types => 1,
            TaskLayer::Backend => 2,
            TaskLayer::Frontend => 3,
            TaskLayer::Tests => 4,
            TaskLayer::Docs => 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskNodeStatus {
    Pending,
    Ready,
    InProgress,
    Verifying,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskVerificationProof {
    pub lsp_errors: usize,
    pub test_pass_summary: Option<String>,
    pub diff_hash: Option<String>,
    pub verified_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDagNode {
    pub id: String,
    pub title: String,
    pub layer: TaskLayer,
    pub depends_on: Vec<String>,
    pub target_files: Vec<String>,
    pub status: TaskNodeStatus,
    pub verification_proof: Option<TaskVerificationProof>,
    pub failure_reason: Option<String>,
    pub retries: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDag {
    pub dag_id: String,
    pub goal: String,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
    pub nodes: Vec<TaskDagNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDagSummary {
    pub dag_id: String,
    pub goal: String,
    pub completed_nodes: usize,
    pub total_nodes: usize,
    pub finished_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSpecTree {
    pub version: u32,
    pub workspace_hash: String,
    pub workspace_root: String,
    pub modules: Vec<SpecModuleNode>,
    pub active_dag: Option<TaskDag>,
    pub completed_dag_history: Vec<TaskDagSummary>,
    pub invariants: Vec<String>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomDagNodeInput {
    pub id: Option<String>,
    pub title: String,
    pub layer: TaskLayer,
    pub depends_on: Option<Vec<String>>,
    pub target_files: Option<Vec<String>>,
}

pub struct SpecTreeEngine {
    workspace_root: PathBuf,
    state_dir: PathBuf,
    mirror_in_workspace: bool,
    tree: ProjectSpecTree,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn compute_workspace_hash(root: &Path) -> String {
    let norm = root
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase();
    let mut hasher = Sha256::new();
    hasher.update(norm.as_bytes());
    let digest = hasher.finalize();
    format!("{:x}", digest)[..16].to_string()
}

fn classify_file_layer(rel_path: &str) -> (String, ModuleLayer, String) {
    let norm = rel_path.replace('\\', "/");
    let lower = norm.to_lowercase();
    let parts: Vec<&str> = norm.split('/').filter(|s| !s.is_empty()).collect();

    if lower.contains("/migrations/")
        || lower.ends_with(".sql")
        || lower.contains("schema")
        || lower.ends_with("prisma")
    {
        let root_dir = parts.first().copied().unwrap_or("db");
        return (
            format!("db:{}", root_dir),
            ModuleLayer::Database,
            root_dir.to_string(),
        );
    }
    if lower.contains(".test.")
        || lower.contains(".spec.")
        || lower.starts_with("tests/")
        || lower.contains("/tests/")
        || lower.starts_with("src-tauri/tests/")
    {
        let bucket = parts.iter().take(2).copied().collect::<Vec<_>>().join("/");
        return (format!("tests:{}", bucket), ModuleLayer::Tests, bucket);
    }
    if lower.starts_with("src-tauri/src/") {
        let mod_name = parts.get(2).copied().unwrap_or("core");
        return (
            format!("rust:{}", mod_name),
            ModuleLayer::TauriRust,
            format!("src-tauri/src/{}", mod_name),
        );
    }
    if lower.ends_with(".md") || lower.starts_with("docs/") {
        return ("docs:root".to_string(), ModuleLayer::Docs, "docs".to_string());
    }
    if lower.contains("/routes/")
        || lower.contains("/controllers/")
        || lower.contains("/services/")
        || lower.contains("/api/")
        || lower.contains("/backend/")
        || lower.contains("/server/")
    {
        let bucket = parts.iter().take(2).copied().collect::<Vec<_>>().join("/");
        return (format!("backend:{}", bucket), ModuleLayer::Backend, bucket);
    }
    if lower.contains("/types/") || lower.contains("/models/") || lower.ends_with(".d.ts") {
        let bucket = parts.iter().take(2).copied().collect::<Vec<_>>().join("/");
        return (format!("shared:{}", bucket), ModuleLayer::Shared, bucket);
    }
    if lower.ends_with(".json") || lower.ends_with(".toml") || lower.ends_with(".yaml") || lower.ends_with(".yml") {
        let bucket = if parts.len() > 1 { parts[0] } else { "root" };
        return (
            format!("config:{}", bucket),
            ModuleLayer::Config,
            bucket.to_string(),
        );
    }
    let bucket = parts.iter().take(2).copied().collect::<Vec<_>>().join("/");
    let fallback_root = if bucket.is_empty() { "src".to_string() } else { bucket };
    (
        format!("frontend:{}", fallback_root),
        ModuleLayer::Frontend,
        fallback_root,
    )
}

fn classify_file_task_layer(rel_path: &str) -> TaskLayer {
    let lower = rel_path.replace('\\', "/").to_lowercase();
    if lower.contains("migration") || lower.ends_with(".sql") || lower.contains("schema") {
        TaskLayer::Db
    } else if lower.contains("types") || lower.contains("model") || lower.ends_with(".d.ts") {
        TaskLayer::Types
    } else if lower.contains(".test.") || lower.contains(".spec.") || lower.contains("/tests/") || lower.starts_with("tests/") {
        TaskLayer::Tests
    } else if lower.ends_with(".md") || lower.starts_with("docs/") {
        TaskLayer::Docs
    } else if lower.starts_with("src-tauri/")
        || lower.contains("controller")
        || lower.contains("service")
        || lower.contains("route")
        || lower.contains("backend")
        || lower.contains("server")
        || lower.ends_with(".py")
        || lower.ends_with(".go")
        || lower.ends_with(".rs")
    {
        TaskLayer::Backend
    } else {
        TaskLayer::Frontend
    }
}

fn atomic_write_json<T: Serialize>(path: &Path, val: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed creating dir {:?}: {}", parent, e))?;
    }
    let json = serde_json::to_string_pretty(val).map_err(|e| format!("JSON serialize error: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("Temp write failed {:?}: {}", tmp, e))?;
    fs::rename(&tmp, path).or_else(|_| {
        let _ = fs::remove_file(path);
        fs::rename(&tmp, path)
    }).map_err(|e| format!("Atomic rename failed {:?}: {}", path, e))
}

impl SpecTreeEngine {
    pub fn new(workspace_root: PathBuf, base_state_dir: PathBuf) -> Self {
        let ws_hash = compute_workspace_hash(&workspace_root);
        let state_dir = base_state_dir.join(&ws_hash);
        let state_file = state_dir.join("spec_tree.json");
        let mirror_file = workspace_root.join(".orbital").join("spec_tree.json");

        let mut tree = Self::load_existing(&state_file)
            .or_else(|| Self::load_existing(&mirror_file))
            .unwrap_or_else(|| ProjectSpecTree {
                version: 1,
                workspace_hash: ws_hash.clone(),
                workspace_root: workspace_root.to_string_lossy().replace('\\', "/"),
                modules: Vec::new(),
                active_dag: None,
                completed_dag_history: Vec::new(),
                invariants: Vec::new(),
                updated_at_ms: now_ms(),
            });

        // Normalize workspace identity after loading
        tree.workspace_hash = ws_hash.clone();
        tree.workspace_root = workspace_root.to_string_lossy().replace('\\', "/");

        Self {
            workspace_root,
            state_dir,
            mirror_in_workspace: true,
            tree,
        }
    }

    pub fn set_mirror_in_workspace(&mut self, mirror: bool) {
        self.mirror_in_workspace = mirror;
    }

    fn load_existing(path: &Path) -> Option<ProjectSpecTree> {
        let bytes = fs::read(path).ok()?;
        serde_json::from_slice::<ProjectSpecTree>(&bytes).ok()
    }

    pub fn persist(&self) -> Result<(), String> {
        let primary = self.state_dir.join("spec_tree.json");
        atomic_write_json(&primary, &self.tree)?;
        if self.mirror_in_workspace && self.workspace_root.exists() {
            let mirror = self.workspace_root.join(".orbital").join("spec_tree.json");
            let _ = atomic_write_json(&mirror, &self.tree);
        }
        Ok(())
    }

    pub fn snapshot(&self) -> ProjectSpecTree {
        self.tree.clone()
    }

    pub fn add_invariant(&mut self, invariant: &str) -> Result<bool, String> {
        let clean = invariant.trim();
        if clean.is_empty() {
            return Ok(false);
        }
        if !self.tree.invariants.iter().any(|x| x.eq_ignore_ascii_case(clean)) {
            self.tree.invariants.push(clean.to_string());
            self.tree.updated_at_ms = now_ms();
            self.persist()?;
            return Ok(true);
        }
        Ok(false)
    }

    /// Maps indexed workspace symbols & imports into `SpecModuleNode` entries
    /// while preserving existing verification status badges (`verified`, `failing_tests`, etc.).
    pub fn scan_and_sync_modules(&mut self, index: Option<&WorkspaceIndexEngine>) -> Result<ProjectSpecTree, String> {
        let existing_statuses: HashMap<String, ModuleNodeStatus> = self
            .tree
            .modules
            .iter()
            .map(|m| (m.module_id.clone(), m.status))
            .collect();

        let files_meta = if let Some(idx) = index {
            idx.export_file_summaries()
        } else {
            Self::fallback_walk_files(&self.workspace_root)
        };

        struct Bucket {
            module_id: String,
            name: String,
            layer: ModuleLayer,
            root_path: String,
            files: BTreeSet<String>,
            exports: BTreeSet<String>,
            imports: BTreeSet<String>,
        }

        let mut buckets: BTreeMap<String, Bucket> = BTreeMap::new();
        let mut file_to_module: HashMap<String, String> = HashMap::new();

        for (rel_path, exports, imports) in &files_meta {
            let (mod_id, layer, root_dir) = classify_file_layer(rel_path);
            file_to_module.insert(rel_path.to_string(), mod_id.clone());

            let entry = buckets.entry(mod_id.clone()).or_insert_with(|| Bucket {
                module_id: mod_id.clone(),
                name: format!("{} ({})", root_dir, layer.as_str()),
                layer,
                root_path: root_dir,
                files: BTreeSet::new(),
                exports: BTreeSet::new(),
                imports: BTreeSet::new(),
            });
            entry.files.insert(rel_path.to_string());
            for exp in exports.iter().take(24) {
                entry.exports.insert(exp.clone());
            }
            for imp in imports {
                entry.imports.insert(imp.clone());
            }
        }

        let now = now_ms();
        let mut modules = Vec::with_capacity(buckets.len());

        for (mod_id, b) in buckets {
            let mut deps: BTreeSet<String> = BTreeSet::new();
            for imp in &b.imports {
                let imp_clean = imp
                    .trim()
                    .trim_start_matches("./")
                    .trim_start_matches("../")
                    .replace('\\', "/");
                if imp_clean.is_empty() {
                    continue;
                }
                for (f, target_mod) in &file_to_module {
                    if target_mod != &mod_id && (f.ends_with(&imp_clean) || f.contains(&imp_clean)) {
                        deps.insert(target_mod.clone());
                        break;
                    }
                }
            }

            let status = existing_statuses
                .get(&mod_id)
                .copied()
                .unwrap_or(ModuleNodeStatus::Unverified);

            modules.push(SpecModuleNode {
                module_id: b.module_id,
                name: b.name,
                layer: b.layer,
                root_path: b.root_path,
                files: b.files.into_iter().take(48).collect(),
                public_exports: b.exports.into_iter().take(24).collect(),
                dependencies: deps.into_iter().take(16).collect(),
                status,
                last_updated_ms: now,
            });
        }

        self.tree.modules = modules;
        self.tree.updated_at_ms = now;
        self.persist()?;
        Ok(self.tree.clone())
    }

    fn fallback_walk_files(root: &Path) -> Vec<(String, Vec<String>, Vec<String>)> {
        let mut out = Vec::new();
        for entry in walkdir::WalkDir::new(root)
            .max_depth(5)
            .into_iter()
            .filter_entry(|e| {
                let n = e.file_name().to_string_lossy();
                n != ".git" && n != "node_modules" && n != "target" && n != "dist" && n != ".orbital"
            })
            .filter_map(|e| e.ok())
            .take(400)
        {
            if entry.file_type().is_file() {
                if let Ok(rel) = entry.path().strip_prefix(root) {
                    out.push((
                        rel.to_string_lossy().replace('\\', "/"),
                        Vec::new(),
                        Vec::new(),
                    ));
                }
            }
        }
        out
    }

    /// Updates module status (`verified` | `modified_pending_review` | `failing_tests`) for any module owning `rel_path`.
    pub fn mark_file_status(&mut self, rel_path: &str, status: ModuleNodeStatus) -> Result<bool, String> {
        let norm = rel_path.trim().replace('\\', "/").to_lowercase();
        let mut changed = false;
        let now = now_ms();
        for m in &mut self.tree.modules {
            if m.files.iter().any(|f| {
                let fnm = f.to_lowercase();
                fnm == norm || norm.ends_with(&format!("/{}", fnm)) || fnm.ends_with(&format!("/{}", norm))
            }) {
                m.status = status;
                m.last_updated_ms = now;
                changed = true;
            }
        }
        if !changed && !norm.is_empty() {
            let clean_rel = rel_path.trim().replace('\\', "/");
            let (mod_id, layer, root_dir) = classify_file_layer(&clean_rel);
            self.tree.modules.push(SpecModuleNode {
                module_id: mod_id,
                name: format!("{} ({})", root_dir, layer.as_str()),
                layer,
                root_path: root_dir,
                files: vec![clean_rel],
                public_exports: Vec::new(),
                dependencies: Vec::new(),
                status,
                last_updated_ms: now,
            });
            changed = true;
        }
        if changed {
            self.tree.updated_at_ms = now;
            self.persist()?;
        }
        Ok(changed)
    }

    /// Decomposes a user goal + candidate files (or explicit custom nodes) into a
    /// verified acyclic dependency DAG ordered cleanly (`Db -> Types -> Backend -> Frontend -> Tests -> Docs`).
    pub fn decompose_goal_into_dag(
        &mut self,
        goal: &str,
        candidate_files: &[String],
        custom_nodes: Option<Vec<CustomDagNodeInput>>,
    ) -> Result<TaskDag, String> {
        if let Some(prev) = self.tree.active_dag.take() {
            let completed = prev
                .nodes
                .iter()
                .filter(|n| n.status == TaskNodeStatus::Completed)
                .count();
            if completed > 0 {
                self.tree.completed_dag_history.push(TaskDagSummary {
                    dag_id: prev.dag_id,
                    goal: prev.goal,
                    completed_nodes: completed,
                    total_nodes: prev.nodes.len(),
                    finished_at_ms: now_ms(),
                });
                if self.tree.completed_dag_history.len() > 24 {
                    let excess = self.tree.completed_dag_history.len() - 24;
                    self.tree.completed_dag_history.drain(0..excess);
                }
            }
        }

        let mut nodes: Vec<TaskDagNode> = if let Some(custom) = custom_nodes {
            custom
                .into_iter()
                .enumerate()
                .map(|(i, c)| TaskDagNode {
                    id: c.id.unwrap_or_else(|| format!("task_{}", i + 1)),
                    title: c.title,
                    layer: c.layer,
                    depends_on: c.depends_on.unwrap_or_default(),
                    target_files: c.target_files.unwrap_or_default(),
                    status: TaskNodeStatus::Pending,
                    verification_proof: None,
                    failure_reason: None,
                    retries: 0,
                })
                .collect()
        } else {
            Self::synthesize_layered_nodes(goal, candidate_files)
        };

        // Ensure cycle-free topological order and mark initial Ready nodes (in-degree == 0)
        nodes = Self::topological_sort_and_validate(nodes)?;
        Self::recompute_ready_states(&mut nodes);

        let now = now_ms();
        let dag = TaskDag {
            dag_id: format!("dag_{}", now),
            goal: goal.trim().chars().take(240).collect(),
            created_at_ms: now,
            updated_at_ms: now,
            nodes,
        };

        self.tree.active_dag = Some(dag.clone());
        self.tree.updated_at_ms = now;
        self.persist()?;
        Ok(dag)
    }

    fn synthesize_layered_nodes(goal: &str, candidate_files: &[String]) -> Vec<TaskDagNode> {
        let mut by_layer: BTreeMap<TaskLayer, Vec<String>> = BTreeMap::new();
        for f in candidate_files {
            let clean = f.trim().replace('\\', "/");
            if clean.is_empty() {
                continue;
            }
            let layer = classify_file_task_layer(&clean);
            by_layer.entry(layer).or_default().push(clean);
        }

        // If no concrete file paths were supplied yet, derive layers from goal keywords
        if by_layer.is_empty() {
            let low = goal.to_lowercase();
            if low.contains("schema") || low.contains("database") || low.contains("sql") || low.contains("table") {
                by_layer.insert(TaskLayer::Db, Vec::new());
            }
            if low.contains("type") || low.contains("interface") || low.contains("struct") || low.contains("model") {
                by_layer.insert(TaskLayer::Types, Vec::new());
            }
            if low.contains("api") || low.contains("backend") || low.contains("route") || low.contains("service") || low.contains("rust") {
                by_layer.insert(TaskLayer::Backend, Vec::new());
            }
            if low.contains("ui") || low.contains("frontend") || low.contains("component") || low.contains("css") || low.contains("html") {
                by_layer.insert(TaskLayer::Frontend, Vec::new());
            }
            if low.contains("test") || low.contains("spec") || by_layer.len() >= 2 {
                by_layer.insert(TaskLayer::Tests, Vec::new());
            }
            if by_layer.is_empty() {
                by_layer.insert(TaskLayer::Backend, Vec::new());
                by_layer.insert(TaskLayer::Tests, Vec::new());
            }
        }

        let mut layers: Vec<(TaskLayer, Vec<String>)> = by_layer.into_iter().collect();
        layers.sort_by_key(|(l, _)| l.order_rank());

        let mut nodes = Vec::with_capacity(layers.len());
        let mut prev_id: Option<String> = None;

        for (layer, files) in layers {
            let (id, title) = match layer {
                TaskLayer::Db => ("dag_db".to_string(), "Schema & Persistence Models".to_string()),
                TaskLayer::Types => ("dag_types".to_string(), "Shared Types & Data Contracts".to_string()),
                TaskLayer::Backend => ("dag_backend".to_string(), "Core Services, Routes & Engine Logic".to_string()),
                TaskLayer::Frontend => ("dag_frontend".to_string(), "UI Components & Interactive Wiring".to_string()),
                TaskLayer::Tests => ("dag_tests".to_string(), "Automated Tests & Verification".to_string()),
                TaskLayer::Docs => ("dag_docs".to_string(), "Documentation Updates".to_string()),
            };
            let deps = prev_id.as_ref().map(|p| vec![p.clone()]).unwrap_or_default();
            prev_id = Some(id.clone());
            nodes.push(TaskDagNode {
                id,
                title,
                layer,
                depends_on: deps,
                target_files: files,
                status: TaskNodeStatus::Pending,
                verification_proof: None,
                failure_reason: None,
                retries: 0,
            });
        }
        nodes
    }

    fn topological_sort_and_validate(mut nodes: Vec<TaskDagNode>) -> Result<Vec<TaskDagNode>, String> {
        let valid_ids: HashSet<String> = nodes.iter().map(|n| n.id.clone()).collect();
        for n in &mut nodes {
            n.depends_on.retain(|d| valid_ids.contains(d) && d != &n.id);
        }

        let mut in_deg: HashMap<String, usize> = HashMap::new();
        let mut adj: HashMap<String, Vec<String>> = HashMap::new();
        let mut map: HashMap<String, TaskDagNode> = HashMap::new();

        for n in nodes {
            in_deg.insert(n.id.clone(), n.depends_on.len());
            for dep in &n.depends_on {
                adj.entry(dep.clone()).or_default().push(n.id.clone());
            }
            map.insert(n.id.clone(), n);
        }

        let mut q: VecDeque<String> = in_deg
            .iter()
            .filter(|(_, deg)| **deg == 0)
            .map(|(k, _)| k.clone())
            .collect();

        let mut ordered = Vec::with_capacity(map.len());
        while let Some(id) = q.pop_front() {
            if let Some(node) = map.remove(&id) {
                ordered.push(node);
            }
            if let Some(children) = adj.get(&id) {
                for child in children {
                    if let Some(d) = in_deg.get_mut(child) {
                        *d = d.saturating_sub(1);
                        if *d == 0 {
                            q.push_back(child.clone());
                        }
                    }
                }
            }
        }

        if !map.is_empty() {
            return Err("Cycle detected in Task DAG dependencies".to_string());
        }
        Ok(ordered)
    }

    fn recompute_ready_states(nodes: &mut [TaskDagNode]) {
        let completed_ids: HashSet<String> = nodes
            .iter()
            .filter(|n| n.status == TaskNodeStatus::Completed)
            .map(|n| n.id.clone())
            .collect();
        for node in nodes.iter_mut() {
            if node.status == TaskNodeStatus::Pending
                && node.depends_on.iter().all(|d| completed_ids.contains(d))
            {
                node.status = TaskNodeStatus::Ready;
            }
        }
    }

    pub fn ready_nodes(&self) -> Vec<TaskDagNode> {
        let Some(dag) = &self.tree.active_dag else {
            return Vec::new();
        };
        let completed_ids: HashSet<&str> = dag
            .nodes
            .iter()
            .filter(|n| n.status == TaskNodeStatus::Completed)
            .map(|n| n.id.as_str())
            .collect();
        dag.nodes
            .iter()
            .filter(|n| {
                matches!(n.status, TaskNodeStatus::Ready | TaskNodeStatus::Pending)
                    && n.depends_on.iter().all(|d| completed_ids.contains(d.as_str()))
            })
            .cloned()
            .collect()
    }

    pub fn update_task_status(
        &mut self,
        node_id: &str,
        status: TaskNodeStatus,
        proof: Option<TaskVerificationProof>,
        failure_reason: Option<String>,
    ) -> Result<Option<TaskDag>, String> {
        let Some(dag) = &mut self.tree.active_dag else {
            return Err("No active Task DAG".to_string());
        };

        let completed_ids: HashSet<String> = dag
            .nodes
            .iter()
            .filter(|n| n.status == TaskNodeStatus::Completed)
            .map(|n| n.id.clone())
            .collect();

        let target = dag
            .nodes
            .iter_mut()
            .find(|n| n.id == node_id)
            .ok_or_else(|| format!("DAG node '{}' not found", node_id))?;

        if matches!(status, TaskNodeStatus::InProgress | TaskNodeStatus::Completed) {
            let blocked_by: Vec<&String> = target
                .depends_on
                .iter()
                .filter(|d| !completed_ids.contains(*d))
                .collect();
            if !blocked_by.is_empty() {
                return Err(format!(
                    "DAG node '{}' blocked by incomplete dependencies: {}",
                    node_id,
                    blocked_by.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
                ));
            }
        }

        target.status = status;
        if let Some(p) = proof {
            target.verification_proof = Some(p);
        }
        if status == TaskNodeStatus::Failed {
            target.retries += 1;
            target.failure_reason = failure_reason;
        } else if status == TaskNodeStatus::Completed {
            target.failure_reason = None;
        }

        Self::recompute_ready_states(&mut dag.nodes);
        let now = now_ms();
        dag.updated_at_ms = now;
        self.tree.updated_at_ms = now;
        let out = Some(dag.clone());
        self.persist()?;
        Ok(out)
    }

    /// Crisp prompt summary injected into dynamic prompt tail so post-compaction / new sessions
    /// preserve exact architecture + verified Task DAG state without token bloat.
    pub fn render_compact_prompt_summary(&self) -> String {
        let mut lines = Vec::new();
        if !self.tree.modules.is_empty() {
            let mod_summary: Vec<String> = self
                .tree
                .modules
                .iter()
                .take(8)
                .map(|m| {
                    let st = match m.status {
                        ModuleNodeStatus::Verified => "verified",
                        ModuleNodeStatus::ModifiedPendingReview => "modified",
                        ModuleNodeStatus::FailingTests => "failing",
                        ModuleNodeStatus::Unverified => "unverified",
                    };
                    format!("{} [{}·{}f]", m.module_id, st, m.files.len())
                })
                .collect();
            lines.push(format!("Modules: {}", mod_summary.join(", ")));
        }

        if let Some(dag) = &self.tree.active_dag {
            let done = dag
                .nodes
                .iter()
                .filter(|n| n.status == TaskNodeStatus::Completed)
                .count();
            lines.push(format!(
                "Active Task DAG ({}/{} complete): {}",
                done,
                dag.nodes.len(),
                dag.goal
            ));
            for n in &dag.nodes {
                let mark = match n.status {
                    TaskNodeStatus::Completed => "✓",
                    TaskNodeStatus::InProgress | TaskNodeStatus::Verifying => "→",
                    TaskNodeStatus::Ready => "◎",
                    TaskNodeStatus::Failed => "✗",
                    TaskNodeStatus::Pending => "○",
                };
                let deps = if n.depends_on.is_empty() {
                    String::new()
                } else {
                    format!(" (after: {})", n.depends_on.join(","))
                };
                let proof = n
                    .verification_proof
                    .as_ref()
                    .map(|p| format!(" [LSP:{}{}]", p.lsp_errors, p.test_pass_summary.as_deref().map(|t| format!(" · {}", t)).unwrap_or_default()))
                    .unwrap_or_default();
                lines.push(format!("{} {} [{:?}]{}{}", mark, n.title, n.status, deps, proof));
            }
        }

        if !self.tree.invariants.is_empty() {
            lines.push(format!(
                "Invariants: {}",
                self.tree.invariants.iter().take(5).cloned().collect::<Vec<_>>().join(" | ")
            ));
        }

        if lines.is_empty() {
            String::new()
        } else {
            format!("## [PERSISTENT SPEC TREE & TASK DAG]\n{}", lines.join("\n"))
        }
    }
}
