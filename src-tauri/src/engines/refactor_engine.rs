use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use walkdir::WalkDir;

use crate::lsp::LspManager;
use crate::vfs::checkpoints::{normalize_rel_path, CheckpointStore};
use crate::vfs::VfsEngine;

const MAX_SCAN_FILE_BYTES: u64 = 1_500_000;

const ALWAYS_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".nuxt",
    ".svelte-kit",
    ".venv",
    "venv",
    "__pycache__",
    "release",
    ".orbital",
];

const SUPPORTED_EXTENSIONS: &[&str] = &[
    "rs", "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "py", "go", "java", "kt",
    "swift", "c", "cpp", "cc", "h", "hpp", "cs", "rb", "php", "vue", "svelte", "astro",
];

const RESERVED_KEYWORDS: &[&str] = &[
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "crate", "debugger", "default", "def", "delete", "do", "else", "enum", "export", "extends",
    "false", "finally", "fn", "for", "from", "function", "if", "impl", "import", "in",
    "instanceof", "interface", "let", "loop", "match", "mod", "move", "mut", "new", "null",
    "package", "private", "protected", "pub", "public", "ref", "return", "self", "static",
    "struct", "super", "switch", "this", "throw", "trait", "true", "try", "type", "typeof",
    "undefined", "unsafe", "use", "var", "void", "where", "while", "with", "yield",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefactorHunk {
    pub line_number: usize,
    pub old_line: String,
    pub new_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefactorFileChange {
    pub file_path: String,
    pub occurrences_count: usize,
    pub line_numbers: Vec<usize>,
    pub preview_hunks: Vec<RefactorHunk>,
    pub old_content: String,
    pub new_content: String,
    pub import_updated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefactorPlanResult {
    pub old_name: String,
    pub new_name: String,
    pub total_occurrences: usize,
    pub files_affected: usize,
    pub dry_run: bool,
    pub used_lsp: bool,
    pub staged_in_vfs: bool,
    pub checkpoint_id: Option<String>,
    pub files: Vec<RefactorFileChange>,
    pub warnings: Vec<String>,
}

#[inline]
fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

#[inline]
fn is_ident_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == '$'
}

pub fn validate_identifier(name: &str, label: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(format!("[ENGINE:REFACTOR] {} cannot be empty.", label));
    }
    if trimmed != name {
        return Err(format!(
            "[ENGINE:REFACTOR] {} ('{}') cannot have leading or trailing whitespace.",
            label, name
        ));
    }
    if trimmed.len() > 128 {
        return Err(format!(
            "[ENGINE:REFACTOR] {} exceeds maximum identifier length (128).",
            label
        ));
    }
    let mut chars = trimmed.chars();
    let first = chars.next().unwrap();
    if !is_ident_start(first) || !chars.all(is_ident_char) {
        return Err(format!(
            "[ENGINE:REFACTOR] Invalid {} '{}'. Must match [A-Za-z_$][A-Za-z0-9_$]*.",
            label, trimmed
        ));
    }
    if label == "new_name" && RESERVED_KEYWORDS.contains(&trimmed) {
        return Err(format!(
            "[ENGINE:REFACTOR] Cannot rename symbol to reserved keyword '{}'.",
            trimmed
        ));
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct GitignoreRule {
    pattern: String,
    dir_only: bool,
    is_extension: bool,
}

fn load_gitignore_rules(workspace_root: &Path) -> Vec<GitignoreRule> {
    let gi_path = workspace_root.join(".gitignore");
    let raw = match fs::read_to_string(&gi_path) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    raw.lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
                return None;
            }
            let dir_only = trimmed.ends_with('/');
            let norm = trimmed.trim_start_matches('/').trim_end_matches('/').replace('\\', "/");
            if norm.is_empty() {
                return None;
            }
            let is_extension = norm.starts_with("*.") && !norm.contains('/');
            Some(GitignoreRule {
                pattern: norm,
                dir_only,
                is_extension,
            })
        })
        .collect()
}

fn is_ignored_rel_path(rel: &str, is_dir: bool, rules: &[GitignoreRule]) -> bool {
    let norm = rel.replace('\\', "/");
    for seg in norm.split('/') {
        if ALWAYS_SKIP_DIRS.iter().any(|d| seg.eq_ignore_ascii_case(d)) {
            return true;
        }
    }
    for rule in rules {
        if rule.dir_only && !is_dir && !norm.starts_with(&(rule.pattern.clone() + "/")) {
            continue;
        }
        if rule.is_extension {
            let ext = rule.pattern.trim_start_matches('*');
            if norm.ends_with(ext) {
                return true;
            }
        } else if norm == rule.pattern
            || norm.starts_with(&(rule.pattern.clone() + "/"))
            || norm.split('/').any(|seg| seg == rule.pattern)
        {
            return true;
        }
    }
    false
}

fn has_supported_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| SUPPORTED_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn collect_candidate_files(workspace_root: &Path, extra_rel_paths: &[String]) -> Vec<PathBuf> {
    let rules = load_gitignore_rules(workspace_root);
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut files: Vec<PathBuf> = Vec::new();

    for extra in extra_rel_paths {
        let rel = normalize_rel_path(workspace_root, extra);
        if rel.is_empty() || is_ignored_rel_path(&rel, false, &rules) {
            continue;
        }
        let abs = workspace_root.join(&rel);
        if abs.is_file() && seen.insert(rel.to_ascii_lowercase()) {
            files.push(abs);
        }
    }

    let walker = WalkDir::new(workspace_root).into_iter().filter_entry(|entry| {
        if entry.depth() == 0 {
            return true;
        }
        let rel = entry
            .path()
            .strip_prefix(workspace_root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        !is_ignored_rel_path(&rel, entry.file_type().is_dir(), &rules)
    });

    for entry in walker.filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        if !has_supported_extension(entry.path()) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.len() > MAX_SCAN_FILE_BYTES {
                continue;
            }
        }
        let rel = entry
            .path()
            .strip_prefix(workspace_root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if !rel.is_empty() && seen.insert(rel.to_ascii_lowercase()) {
            files.push(entry.path().to_path_buf());
        }
    }

    files
}

fn line_declares_symbol(trimmed: &str, sym: &str) -> bool {
    let without_export = trimmed
        .strip_prefix("export default ")
        .or_else(|| trimmed.strip_prefix("export "))
        .or_else(|| trimmed.strip_prefix("pub(crate) "))
        .or_else(|| trimmed.strip_prefix("pub(super) "))
        .or_else(|| trimmed.strip_prefix("pub "))
        .unwrap_or(trimmed)
        .trim_start();
    let without_async = without_export
        .strip_prefix("async ")
        .unwrap_or(without_export)
        .trim_start();

    let prefixes = [
        "function ",
        "fn ",
        "class ",
        "abstract class ",
        "struct ",
        "enum ",
        "trait ",
        "interface ",
        "type ",
        "const ",
        "let mut ",
        "let ",
        "var ",
        "def ",
    ];

    for p in prefixes {
        if let Some(rest) = without_async.strip_prefix(p) {
            let ident: String = rest
                .trim_start()
                .chars()
                .take_while(|c| is_ident_char(*c))
                .collect();
            if ident == sym {
                return true;
            }
        }
    }
    false
}

fn check_scope_collision(content: &str, file_path: &str, new_name: &str) -> Result<(), String> {
    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }
        // Only check top-level declarations (indentation <= 2 spaces) or direct exports
        let indent = line.len().saturating_sub(trimmed.len());
        if indent <= 2 && line_declares_symbol(trimmed, new_name) {
            return Err(format!(
                "[ENGINE:REFACTOR] Collision detected: symbol '{}' is already declared in '{}' at line {}.",
                new_name,
                file_path,
                idx + 1
            ));
        }
    }
    Ok(())
}

fn is_import_or_export_line(trimmed: &str) -> bool {
    trimmed.starts_with("import ")
        || trimmed.starts_with("import{")
        || trimmed.starts_with("export ")
        || trimmed.starts_with("export{")
        || trimmed.starts_with("use ")
        || trimmed.starts_with("pub use ")
        || trimmed.starts_with("from ")
        || trimmed.contains("require(")
}

/// Replaces exact identifier-boundary matches of `old_name` with `new_name` in one line,
/// respecting single-line string literals (unless inside JS template `${...}` expressions)
/// and trailing `//` / `#` comments.
fn replace_identifier_in_line(line: &str, old_name: &str, new_name: &str) -> (String, usize) {
    let mut out = String::with_capacity(line.len());
    let mut count = 0usize;
    let bytes = line.as_bytes();
    let old_bytes = old_name.as_bytes();
    let mut i = 0usize;
    let mut in_quote: Option<u8> = None;
    let mut template_expr_depth = 0usize;

    while i < bytes.len() {
        let b = bytes[i];

        if let Some(q) = in_quote {
            if b == b'\\' && i + 1 < bytes.len() {
                out.push(b as char);
                out.push(bytes[i + 1] as char);
                i += 2;
                continue;
            }
            if q == b'`' && b == b'$' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                in_quote = None;
                template_expr_depth += 1;
                out.push_str("${");
                i += 2;
                continue;
            }
            if b == q {
                in_quote = None;
            }
            out.push(b as char);
            i += 1;
            continue;
        }

        if template_expr_depth > 0 && b == b'}' {
            template_expr_depth -= 1;
            in_quote = Some(b'`');
            out.push('}');
            i += 1;
            continue;
        }

        // Line comments
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            out.push_str(&line[i..]);
            break;
        }
        if b == b'#' && line[..i].trim().is_empty() {
            out.push_str(&line[i..]);
            break;
        }

        if b == b'\'' || b == b'"' || b == b'`' {
            in_quote = Some(b);
            out.push(b as char);
            i += 1;
            continue;
        }

        if i + old_bytes.len() <= bytes.len() && &bytes[i..i + old_bytes.len()] == old_bytes {
            let prev_ok = i == 0
                || !line[..i]
                    .chars()
                    .next_back()
                    .map(is_ident_char)
                    .unwrap_or(false);
            let next_ok = i + old_bytes.len() == bytes.len()
                || !line[i + old_bytes.len()..]
                    .chars()
                    .next()
                    .map(is_ident_char)
                    .unwrap_or(false);

            if prev_ok && next_ok {
                out.push_str(new_name);
                count += 1;
                i += old_bytes.len();
                continue;
            }
        }

        // Copy UTF-8 char safely
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

/// Core pure/sync planner + optional VFS preview calculator.
/// Scans workspace files honoring `.gitignore` and validates identifier boundaries & collisions.
pub fn plan_symbol_rename(
    workspace_root: &Path,
    file_path: Option<&str>,
    old_name: &str,
    new_name: &str,
    extra_rel_paths: &[String],
    used_lsp: bool,
) -> Result<RefactorPlanResult, String> {
    validate_identifier(old_name, "old_name")?;
    validate_identifier(new_name, "new_name")?;
    if old_name == new_name {
        return Err("[ENGINE:REFACTOR] New symbol name must differ from old symbol name.".into());
    }
    if !workspace_root.is_dir() {
        return Err(format!(
            "[ENGINE:REFACTOR] Workspace root '{}' does not exist.",
            workspace_root.display()
        ));
    }

    let mut extras: Vec<String> = extra_rel_paths.to_vec();
    if let Some(fp) = file_path {
        let rel_anchor = normalize_rel_path(workspace_root, fp);
        if !rel_anchor.is_empty() {
            let abs_anchor = workspace_root.join(&rel_anchor);
            if abs_anchor.is_file() {
                if let Ok(anchor_content) = fs::read_to_string(&abs_anchor) {
                    check_scope_collision(&anchor_content, &rel_anchor, new_name)?;
                }
            }
            extras.push(rel_anchor);
        }
    }

    let candidates = collect_candidate_files(workspace_root, &extras);
    let mut file_changes: Vec<RefactorFileChange> = Vec::new();
    let mut total_occurrences = 0usize;
    let mut warnings: Vec<String> = Vec::new();

    for abs_path in candidates {
        let content = match fs::read_to_string(&abs_path) {
            Ok(c) => c,
            Err(_) => continue,
        };
        if !content.contains(old_name) {
            continue;
        }
        let rel_path = normalize_rel_path(workspace_root, &abs_path.to_string_lossy());

        let has_eol_crlf = content.contains("\r\n");
        let ends_with_newline = content.ends_with('\n');
        let mut new_lines: Vec<String> = Vec::new();
        let mut line_numbers: Vec<usize> = Vec::new();
        let mut hunks: Vec<RefactorHunk> = Vec::new();
        let mut file_occurrences = 0usize;
        let mut import_updated = false;
        let mut in_block_comment = false;

        for (idx, raw_line) in content.lines().enumerate() {
            let line_no = idx + 1;
            let trimmed = raw_line.trim();
            if in_block_comment {
                if trimmed.contains("*/") {
                    in_block_comment = false;
                }
                new_lines.push(raw_line.to_string());
                continue;
            }
            if trimmed.starts_with("/*") && !trimmed.contains("*/") {
                in_block_comment = true;
                new_lines.push(raw_line.to_string());
                continue;
            }

            let (replaced, count) = replace_identifier_in_line(raw_line, old_name, new_name);
            if count > 0 {
                file_occurrences += count;
                line_numbers.push(line_no);
                if is_import_or_export_line(trimmed) {
                    import_updated = true;
                }
                if hunks.len() < 40 {
                    hunks.push(RefactorHunk {
                        line_number: line_no,
                        old_line: raw_line.to_string(),
                        new_line: replaced.clone(),
                    });
                }
                new_lines.push(replaced);
            } else {
                new_lines.push(raw_line.to_string());
            }
        }

        if file_occurrences > 0 {
            if let Err(col_err) = check_scope_collision(&content, &rel_path, new_name) {
                return Err(col_err);
            }
            let eol = if has_eol_crlf { "\r\n" } else { "\n" };
            let mut updated = new_lines.join(eol);
            if ends_with_newline && !updated.ends_with('\n') {
                updated.push_str(eol);
            }
            total_occurrences += file_occurrences;
            file_changes.push(RefactorFileChange {
                file_path: rel_path,
                occurrences_count: file_occurrences,
                line_numbers,
                preview_hunks: hunks,
                old_content: content,
                new_content: updated,
                import_updated,
            });
        }
    }

    if file_changes.is_empty() {
        warnings.push(format!(
            "No identifier occurrences of '{}' were found in workspace.",
            old_name
        ));
    }

    Ok(RefactorPlanResult {
        old_name: old_name.to_string(),
        new_name: new_name.to_string(),
        total_occurrences,
        files_affected: file_changes.len(),
        dry_run: true,
        used_lsp,
        staged_in_vfs: false,
        checkpoint_id: None,
        files: file_changes,
        warnings,
    })
}

/// Full hybrid preview/apply entry point:
/// 1. Queries active Rust LSP `textDocument/references` when a file path + line are given.
/// 2. Scans workspace respecting `.gitignore` & token boundaries.
/// 3. When `dry_run == false`, records pre-edit baselines in `CheckpointStore`, creates a VFS
///    checkpoint, and stages all rewritten files inside `VfsEngine` for atomic review/rollback.
pub async fn preview_or_apply_symbol_rename(
    workspace_root: &Path,
    file_path: Option<&str>,
    line: Option<u32>,
    old_name: &str,
    new_name: &str,
    dry_run: bool,
    lsp_manager: Option<&LspManager>,
    vfs_engine: Option<&VfsEngine>,
    checkpoint_store: Option<&Arc<Mutex<CheckpointStore>>>,
) -> Result<RefactorPlanResult, String> {
    let mut lsp_paths: Vec<String> = Vec::new();
    let mut used_lsp = false;

    if let (Some(lsp), Some(fp), Some(line_1)) = (lsp_manager, file_path, line) {
        let rel = normalize_rel_path(workspace_root, fp);
        let abs = workspace_root.join(&rel);
        let col = if let Ok(text) = fs::read_to_string(&abs) {
            text.lines()
                .nth(line_1.saturating_sub(1) as usize)
                .and_then(|ln| ln.find(old_name))
                .unwrap_or(0) as u32
        } else {
            0
        };
        let lsp_fut = lsp.references(&rel, line_1.saturating_sub(1), col);
        if let Ok(Ok(val)) = tokio::time::timeout(std::time::Duration::from_millis(1800), lsp_fut).await {
            if let Some(arr) = val.as_array() {
                let mut seen: HashSet<String> = HashSet::new();
                for item in arr {
                    if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                        let norm = normalize_rel_path(workspace_root, p);
                        if !norm.is_empty() && seen.insert(norm.clone()) {
                            lsp_paths.push(norm);
                        }
                    }
                }
                if !lsp_paths.is_empty() {
                    used_lsp = true;
                }
            }
        }
    }

    let mut plan = plan_symbol_rename(
        workspace_root,
        file_path,
        old_name,
        new_name,
        &lsp_paths,
        used_lsp,
    )?;
    plan.dry_run = dry_run;

    if dry_run || plan.files.is_empty() {
        return Ok(plan);
    }

    let vfs = vfs_engine.ok_or_else(|| {
        "[ENGINE:REFACTOR] VfsEngine is required when dry_run is false.".to_string()
    })?;

    if let Some(store_arc) = checkpoint_store {
        if let Ok(mut store) = store_arc.lock() {
            for fc in &plan.files {
                store.record_pre_edit_baseline(workspace_root, &fc.file_path);
            }
        }
    }

    let ckpt = vfs
        .create_checkpoint(&format!("Pre-rename {} -> {}", old_name, new_name))
        .await;

    for fc in &plan.files {
        vfs.write_file(Path::new(&fc.file_path), &fc.new_content).await?;
    }

    plan.staged_in_vfs = true;
    plan.checkpoint_id = Some(ckpt.id);
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempWs {
        dir: PathBuf,
    }

    impl TempWs {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "orbital_refactor_test_{}_{}",
                tag,
                uuid::Uuid::new_v4().simple()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self { dir }
        }
    }

    impl Drop for TempWs {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn test_word_boundary_and_gitignore_exclusion() {
        let ws = TempWs::new("boundary");
        fs::write(ws.dir.join(".gitignore"), "ignored_dir/\n*.gen.js\n").unwrap();
        fs::create_dir_all(ws.dir.join("src")).unwrap();
        fs::create_dir_all(ws.dir.join("ignored_dir")).unwrap();
        fs::create_dir_all(ws.dir.join("node_modules/pkg")).unwrap();

        fs::write(
            ws.dir.join("src/patientService.js"),
            "export function getPatient(id) {\n  const getPatientCached = null;\n  return id;\n}\n",
        )
        .unwrap();
        fs::write(
            ws.dir.join("src/controller.js"),
            "import { getPatient } from './patientService.js';\n// getPatient comment ignored\nexport async function load(req) {\n  const msg = \"getPatient in string\";\n  return getPatient(req.id);\n}\n",
        )
        .unwrap();
        fs::write(
            ws.dir.join("ignored_dir/skip.js"),
            "import { getPatient } from '../src/patientService.js';\ngetPatient(1);\n",
        )
        .unwrap();
        fs::write(
            ws.dir.join("src/sample.gen.js"),
            "getPatient(2);\n",
        )
        .unwrap();
        fs::write(
            ws.dir.join("node_modules/pkg/index.js"),
            "getPatient(3);\n",
        )
        .unwrap();

        let plan = plan_symbol_rename(
            &ws.dir,
            Some("src/patientService.js"),
            "getPatient",
            "fetchPatientById",
            &[],
            false,
        )
        .unwrap();

        assert_eq!(plan.files_affected, 2);
        assert_eq!(plan.total_occurrences, 3);

        let ctrl = plan
            .files
            .iter()
            .find(|f| f.file_path == "src/controller.js")
            .unwrap();
        assert!(ctrl.import_updated);
        assert!(ctrl.new_content.contains("import { fetchPatientById }"));
        assert!(ctrl.new_content.contains("return fetchPatientById(req.id);"));
        assert!(ctrl.new_content.contains("// getPatient comment ignored"));
        assert!(ctrl.new_content.contains("\"getPatient in string\""));

        let svc = plan
            .files
            .iter()
            .find(|f| f.file_path == "src/patientService.js")
            .unwrap();
        assert!(svc.new_content.contains("export function fetchPatientById(id)"));
        assert!(svc.new_content.contains("const getPatientCached = null;"));
    }

    #[test]
    fn test_collision_rejection_blocks_rename() {
        let ws = TempWs::new("collision");
        fs::create_dir_all(ws.dir.join("src")).unwrap();
        fs::write(
            ws.dir.join("src/api.ts"),
            "export function getPatient(id: string) { return id; }\nexport function fetchPatientById(id: string) { return id; }\n",
        )
        .unwrap();

        let err = plan_symbol_rename(
            &ws.dir,
            Some("src/api.ts"),
            "getPatient",
            "fetchPatientById",
            &[],
            false,
        )
        .unwrap_err();
        assert!(err.contains("Collision detected"));
    }

    #[tokio::test]
    async fn test_apply_rename_vfs_staging_and_rollback() {
        let ws = TempWs::new("vfs_apply");
        fs::create_dir_all(ws.dir.join("src")).unwrap();
        let f1 = ws.dir.join("src/service.js");
        let f2 = ws.dir.join("src/routes.js");
        let orig1 = "export function oldHandler() { return 1; }\n";
        let orig2 = "import { oldHandler } from './service.js';\noldHandler();\n";
        fs::write(&f1, orig1).unwrap();
        fs::write(&f2, orig2).unwrap();

        let vfs = VfsEngine::new(ws.dir.clone());
        let ckpts = Arc::new(Mutex::new(CheckpointStore::default()));

        let res = preview_or_apply_symbol_rename(
            &ws.dir,
            Some("src/service.js"),
            Some(1),
            "oldHandler",
            "newHandler",
            false,
            None,
            Some(&vfs),
            Some(&ckpts),
        )
        .await
        .unwrap();

        assert!(res.staged_in_vfs);
        assert!(res.checkpoint_id.is_some());
        assert_eq!(res.files_affected, 2);

        // VFS shadow contains renamed files while physical disk remains intact until Accept All
        assert!(vfs
            .read_file(Path::new("src/routes.js"))
            .await
            .unwrap()
            .contains("newHandler();"));
        assert_eq!(fs::read_to_string(&f2).unwrap(), orig2);

        // Pre-edit baselines were recorded in CheckpointStore
        let baselines = ckpts.lock().unwrap().take_all_unreviewed_baselines();
        assert_eq!(baselines.len(), 2);

        // Simulate Reject All: rollback VFS shadow + restore baselines cleanly
        vfs.rollback_all().await;
        assert_eq!(vfs.dirty_count().await, 0);
        for snap in baselines {
            crate::vfs::checkpoints::safe_restore_file_on_disk(&ws.dir, &snap).unwrap();
        }
        assert_eq!(fs::read_to_string(&f1).unwrap(), orig1);
        assert_eq!(fs::read_to_string(&f2).unwrap(), orig2);
    }
}
