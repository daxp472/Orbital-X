use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Instant;
use walkdir::WalkDir;

pub const MAX_INDEX_FILE_BYTES: usize = 512 * 1024; // 512 KB cap per file
pub const MAX_INDEX_RAM_BYTES: usize = 45 * 1024 * 1024; // 45 MB cap on 8-16GB laptops
pub const MAX_INDEXED_FILES: usize = 5000;
const MAX_SLICE_LINES: usize = 120;
const CONTEXT_PADDING_LINES: usize = 3;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".orbital",
    "__pycache__",
    ".venv",
    "venv",
    "env",
    "vendor",
    "coverage",
    ".cache",
    "bin",
    "obj",
    "release",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IndexedSymbol {
    pub name: String,
    pub kind: String,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
    pub doc_comment: Option<String>,
    pub imports: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastContextHit {
    pub symbol: IndexedSymbol,
    pub score: f64,
    pub matched_by: String,
    pub slice_start_line: usize,
    pub slice_end_line: usize,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastIndexQueryResult {
    pub query: String,
    pub elapsed_ms: f64,
    pub elapsed_us: u128,
    pub total_files_indexed: usize,
    pub total_symbols_indexed: usize,
    pub estimated_ram_bytes: usize,
    pub hits: Vec<FastContextHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIndexStats {
    pub workspace_root: String,
    pub total_files: usize,
    pub total_symbols: usize,
    pub unique_tokens: usize,
    pub estimated_ram_bytes: usize,
    pub max_ram_budget_bytes: usize,
    pub is_indexing: bool,
    pub last_index_ms: u64,
}

struct IndexedFileEntry {
    content_hash: u64,
    content: Arc<str>,
    line_starts: Vec<usize>,
    import_stems: Vec<String>,
    symbol_slots: Vec<usize>,
    tokens_by_symbol: Vec<Vec<(String, u16)>>,
    ram_bytes: usize,
}

#[derive(Default)]
struct WorkspaceIndexInner {
    workspace_root: PathBuf,
    gitignore_patterns: Vec<String>,
    files: HashMap<String, IndexedFileEntry>,
    symbols: Vec<Option<IndexedSymbol>>,
    free_slots: Vec<usize>,
    active_symbol_count: usize,
    exact_name_index: HashMap<String, Vec<usize>>,
    postings: HashMap<String, Vec<(usize, u16)>>,
    symbol_token_lens: Vec<usize>,
    total_symbol_token_len: usize,
    importers_by_stem: HashMap<String, Vec<String>>,
    estimated_ram_bytes: usize,
    last_index_ms: u64,
}

#[derive(Clone)]
pub struct WorkspaceIndexEngine {
    inner: Arc<RwLock<WorkspaceIndexInner>>,
    is_indexing: Arc<AtomicBool>,
}

struct ParsedFileBundle {
    rel_path: String,
    content_hash: u64,
    content: Arc<str>,
    line_starts: Vec<usize>,
    import_stems: Vec<String>,
    symbols: Vec<IndexedSymbol>,
    tokens_by_symbol: Vec<Vec<(String, u16)>>,
    ram_bytes: usize,
}

/// Fast 64-bit FNV-1a content hash for incremental change skipping.
#[inline]
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

pub fn normalize_rel_path(workspace_root: &Path, raw_path: &str) -> String {
    let norm_root = workspace_root.to_string_lossy().replace('\\', "/");
    let norm_raw = raw_path.trim().replace('\\', "/");
    let stripped = if norm_raw.len() > norm_root.len()
        && norm_raw[..norm_root.len()].eq_ignore_ascii_case(&norm_root)
    {
        norm_raw[norm_root.len()..].trim_start_matches('/')
    } else {
        norm_raw.trim_start_matches("./")
    };
    stripped.trim_start_matches('/').to_string()
}

pub fn is_supported_code_ext(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "rs" | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "ts"
            | "tsx"
            | "mts"
            | "cts"
            | "py"
            | "pyi"
            | "go"
            | "c"
            | "h"
            | "cpp"
            | "cc"
            | "cxx"
            | "hpp"
            | "hh"
    )
}

fn load_gitignore_patterns(root: &Path) -> Vec<String> {
    let mut patterns = Vec::new();
    let path = root.join(".gitignore");
    if let Ok(text) = fs::read_to_string(path) {
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
                continue;
            }
            let cleaned = trimmed.trim_start_matches('/').trim_end_matches('/').to_string();
            if !cleaned.is_empty() {
                patterns.push(cleaned);
            }
        }
    }
    patterns
}

fn matches_gitignore(rel_path: &str, patterns: &[String]) -> bool {
    if patterns.is_empty() {
        return false;
    }
    let file_name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    for pat in patterns {
        if let Some(ext_pat) = pat.strip_prefix("*.") {
            if file_name.ends_with(&format!(".{}", ext_pat)) {
                return true;
            }
            continue;
        }
        if rel_path == pat
            || rel_path.starts_with(&format!("{}/", pat))
            || rel_path.contains(&format!("/{}/", pat))
            || rel_path.ends_with(&format!("/{}", pat))
        {
            return true;
        }
    }
    false
}

/// Splits camelCase, PascalCase, snake_case, and path delimiters into lowercase tokens.
pub fn split_code_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::with_capacity(24);
    let chars: Vec<char> = input.chars().collect();

    for i in 0..chars.len() {
        let ch = chars[i];
        if !ch.is_ascii_alphanumeric() {
            if current.len() >= 2 {
                tokens.push(current.to_ascii_lowercase());
            }
            current.clear();
            continue;
        }
        if ch.is_ascii_uppercase() && !current.is_empty() {
            let prev = chars[i - 1];
            let next_lower = chars.get(i + 1).map(|c| c.is_ascii_lowercase()).unwrap_or(false);
            if prev.is_ascii_lowercase() || (prev.is_ascii_uppercase() && next_lower) {
                if current.len() >= 2 {
                    tokens.push(current.to_ascii_lowercase());
                }
                current.clear();
            }
        }
        current.push(ch);
    }
    if current.len() >= 2 {
        tokens.push(current.to_ascii_lowercase());
    }
    tokens
}

fn is_query_stop_word(tok: &str) -> bool {
    matches!(
        tok,
        "the"
            | "and"
            | "for"
            | "with"
            | "from"
            | "that"
            | "this"
            | "into"
            | "where"
            | "what"
            | "when"
            | "how"
            | "why"
            | "fix"
            | "bug"
            | "add"
            | "update"
            | "create"
            | "file"
            | "code"
            | "in"
            | "on"
            | "to"
            | "of"
            | "is"
            | "are"
    )
}

#[inline]
fn file_stem_lower(path: &str) -> String {
    let base = path.rsplit('/').next().unwrap_or(path);
    match base.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem.to_ascii_lowercase(),
        _ => base.to_ascii_lowercase(),
    }
}

fn compute_line_starts(content: &str) -> Vec<usize> {
    let mut starts = Vec::with_capacity((content.len() / 32).max(16));
    starts.push(0);
    for (idx, b) in content.bytes().enumerate() {
        if b == b'\n' {
            starts.push(idx + 1);
        }
    }
    starts
}

fn extract_numbered_slice(
    content: &str,
    line_starts: &[usize],
    start_line_1: usize,
    end_line_1: usize,
) -> (usize, usize, String) {
    let total_lines = line_starts.len().max(1);
    let clamped_start = start_line_1.max(1).min(total_lines);
    let mut clamped_end = end_line_1.max(clamped_start).min(total_lines);
    if clamped_end - clamped_start + 1 > MAX_SLICE_LINES {
        clamped_end = clamped_start + MAX_SLICE_LINES - 1;
    }

    let ctx_start = clamped_start.saturating_sub(CONTEXT_PADDING_LINES).max(1);
    let ctx_end = (clamped_end + CONTEXT_PADDING_LINES).min(total_lines);

    let start_byte = line_starts.get(ctx_start - 1).copied().unwrap_or(0);
    let end_byte = line_starts
        .get(ctx_end)
        .copied()
        .unwrap_or(content.len())
        .min(content.len());

    let slice = &content[start_byte..end_byte];
    let mut out = String::with_capacity(slice.len() + 256);
    for (offset, line) in slice.lines().enumerate() {
        let ln = ctx_start + offset;
        out.push_str(&format!("L{}: {}\n", ln, line));
    }
    (ctx_start, ctx_end, out)
}

/// Scans closing brace balance from `start_idx` across brace-delimited languages.
fn find_brace_block_end(lines: &[&str], start_idx: usize) -> usize {
    let max_idx = (start_idx + MAX_SLICE_LINES).min(lines.len().saturating_sub(1));
    let mut depth: i32 = 0;
    let mut saw_open = false;

    for idx in start_idx..=max_idx {
        let bytes = lines[idx].as_bytes();
        let mut i = 0;
        let mut in_sq = false;
        let mut in_dq = false;
        while i < bytes.len() {
            let b = bytes[i];
            if !in_sq && !in_dq && b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                break;
            }
            if b == b'\\' && (in_sq || in_dq) {
                i += 2;
                continue;
            }
            if b == b'\'' && !in_dq {
                in_sq = !in_sq;
            } else if b == b'"' && !in_sq {
                in_dq = !in_dq;
            } else if !in_sq && !in_dq {
                if b == b'{' {
                    depth += 1;
                    saw_open = true;
                } else if b == b'}' && saw_open {
                    depth -= 1;
                    if depth <= 0 {
                        return idx + 1;
                    }
                }
            }
            i += 1;
        }
        if !saw_open && idx > start_idx + 2 {
            return start_idx + 1;
        }
    }
    if saw_open {
        max_idx + 1
    } else {
        start_idx + 1
    }
}

/// Scans indentation block extent for Python functions and classes.
fn find_python_block_end(lines: &[&str], start_idx: usize) -> usize {
    let base_indent = lines[start_idx].chars().take_while(|c| *c == ' ' || *c == '\t').count();
    let max_idx = (start_idx + MAX_SLICE_LINES).min(lines.len().saturating_sub(1));
    let mut last_non_empty = start_idx + 1;

    for idx in (start_idx + 1)..=max_idx {
        let line = lines[idx];
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
        if indent <= base_indent {
            break;
        }
        last_non_empty = idx + 1;
    }
    last_non_empty
}

struct ScannerRegexes {
    // Rust
    rs_use: Regex,
    rs_fn: Regex,
    rs_struct: Regex,
    rs_enum: Regex,
    rs_trait: Regex,
    rs_impl: Regex,
    rs_const: Regex,
    // JS/TS/React
    js_import: Regex,
    js_require: Regex,
    js_fn: Regex,
    js_arrow: Regex,
    js_class: Regex,
    js_iface: Regex,
    js_type: Regex,
    js_const: Regex,
    js_route: Regex,
    // Python
    py_import: Regex,
    py_def: Regex,
    py_class: Regex,
    py_route: Regex,
    py_const: Regex,
    // Go / C / C++
    go_import: Regex,
    go_func: Regex,
    go_type_struct: Regex,
    go_type_iface: Regex,
    go_const: Regex,
    c_include: Regex,
    c_class_struct: Regex,
    c_fn: Regex,
}

fn regexes() -> &'static ScannerRegexes {
    static RE: OnceLock<ScannerRegexes> = OnceLock::new();
    RE.get_or_init(|| ScannerRegexes {
        rs_use: Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);").unwrap(),
        rs_fn: Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        rs_struct: Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        rs_enum: Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        rs_trait: Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        rs_impl: Regex::new(r"^\s*impl(?:<[^>]+>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        rs_const: Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z_][A-Z0-9_]{1,})").unwrap(),

        js_import: Regex::new(r#"^\s*import\s+.*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]"#).unwrap(),
        js_require: Regex::new(r#"require\(\s*['"]([^'"]+)['"]\s*\)"#).unwrap(),
        js_fn: Regex::new(r"^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)").unwrap(),
        js_arrow: Regex::new(r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>").unwrap(),
        js_class: Regex::new(r"^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap(),
        js_iface: Regex::new(r"^\s*(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap(),
        js_type: Regex::new(r"^\s*(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=").unwrap(),
        js_const: Regex::new(r"^\s*export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap(),
        js_route: Regex::new(r#"^\s*(?:app|router|fastify|server)\.(get|post|put|patch|delete|use)\(\s*['"`]([^'"`]+)['"`]"#).unwrap(),

        py_import: Regex::new(r"^\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.,\s]+))").unwrap(),
        py_def: Regex::new(r"^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(").unwrap(),
        py_class: Regex::new(r"^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        py_route: Regex::new(r#"^\s*@(?:app|router|bp|blueprint)\.(get|post|put|patch|delete|route)\(\s*['"]([^'"]+)['"]"#).unwrap(),
        py_const: Regex::new(r"^([A-Z][A-Z0-9_]{2,})\s*=").unwrap(),

        go_import: Regex::new(r#"^\s*(?:import\s+)?['"]([^'"]+)['"]"#).unwrap(),
        go_func: Regex::new(r"^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(").unwrap(),
        go_type_struct: Regex::new(r"^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct\b").unwrap(),
        go_type_iface: Regex::new(r"^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+interface\b").unwrap(),
        go_const: Regex::new(r"^\s*const\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),

        c_include: Regex::new(r#"^\s*#include\s+[<"]([^>"]+)[>"]"#).unwrap(),
        c_class_struct: Regex::new(r"^\s*(?:typedef\s+)?(?:class|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap(),
        c_fn: Regex::new(r"^\s*(?:static\s+|inline\s+|virtual\s+|extern\s+)*(?:const\s+)?[A-Za-z_][A-Za-z0-9_:<>*&\s]+\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*\)\s*(?:const\s*)?\{").unwrap(),
    })
}

fn collect_doc_comment(lines: &[&str], idx: usize) -> Option<String> {
    let mut out = Vec::new();
    let mut cur = idx;
    while cur > 0 && out.len() < 4 {
        cur -= 1;
        let t = lines[cur].trim();
        if t.starts_with("///") || t.starts_with("//!") || t.starts_with("//") {
            let clean = t.trim_start_matches('/').trim_start_matches('!').trim();
            if !clean.is_empty() {
                out.push(clean.to_string());
            }
        } else if t.starts_with('*') || t.starts_with("/**") || t.starts_with("*/") || t.starts_with('#') {
            let clean = t
                .trim_start_matches("/**")
                .trim_end_matches("*/")
                .trim_start_matches('*')
                .trim_start_matches('#')
                .trim();
            if clean.starts_with('[') && clean.ends_with(']') {
                // Skip Rust attribute markers like #[tauri::command] when scanning doc lines, continue upward
                continue;
            }
            if !clean.is_empty() {
                out.push(clean.to_string());
            }
        } else {
            break;
        }
    }
    if out.is_empty() {
        None
    } else {
        out.reverse();
        Some(out.join(" "))
    }
}

fn build_symbol_token_freqs(sym: &IndexedSymbol) -> Vec<(String, u16)> {
    let mut counts: HashMap<String, u16> = HashMap::new();
    let mut add_tokens = |text: &str, weight: u16| {
        for t in split_code_tokens(text) {
            if t.len() >= 2 && !is_query_stop_word(&t) {
                let entry = counts.entry(t).or_insert(0);
                *entry = entry.saturating_add(weight);
            }
        }
    };

    add_tokens(&sym.name, 4);
    add_tokens(&sym.kind, 1);
    add_tokens(&sym.file_path, 2);
    add_tokens(&sym.signature, 2);
    if let Some(ref doc) = sym.doc_comment {
        add_tokens(doc, 1);
    }
    counts.into_iter().collect()
}

pub fn parse_file_symbols_and_imports(
    rel_path: &str,
    content: &str,
) -> (Vec<IndexedSymbol>, Vec<String>, Vec<String>) {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let re = regexes();
    let lines: Vec<&str> = content.lines().collect();
    let mut raw_symbols: Vec<(String, String, usize, usize, String, Option<String>)> = Vec::new();
    let mut imports: Vec<String> = Vec::new();
    let mut import_stems: HashSet<String> = HashSet::new();

    let push_import = |raw: &str, imports: &mut Vec<String>, stems: &mut HashSet<String>| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        imports.push(trimmed.to_string());
        let cleaned = trimmed
            .replace("::", "/")
            .replace('.', "/");
        if let Some(last) = cleaned.split('/').filter(|s| !s.is_empty() && *s != "*" && *s != "js" && *s != "ts" && *s != "jsx" && *s != "tsx" && *s != "rs" && *s != "py").last() {
            stems.insert(last.to_ascii_lowercase());
        }
    };

    match ext.as_str() {
        "rs" => {
            let mut has_tauri_cmd = false;
            for (idx, line) in lines.iter().enumerate() {
                let t = line.trim();
                if t.is_empty() || t.starts_with("//") {
                    continue;
                }
                if t.contains("#[tauri::command") {
                    has_tauri_cmd = true;
                    continue;
                }
                if t.contains("use ") {
                    if let Some(c) = re.rs_use.captures(t) {
                        push_import(&c[1], &mut imports, &mut import_stems);
                        has_tauri_cmd = false;
                        continue;
                    }
                }
                if t.contains("fn ") {
                    if let Some(c) = re.rs_fn.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        let sig = if has_tauri_cmd {
                            format!("#[tauri::command] {}", t)
                        } else {
                            t.to_string()
                        };
                        raw_symbols.push((c[1].to_string(), "function".into(), idx + 1, end, sig, collect_doc_comment(&lines, idx)));
                        has_tauri_cmd = false;
                        continue;
                    }
                } else if t.contains("struct ") {
                    if let Some(c) = re.rs_struct.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "struct".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        has_tauri_cmd = false;
                        continue;
                    }
                } else if t.contains("enum ") {
                    if let Some(c) = re.rs_enum.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "struct".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        has_tauri_cmd = false;
                        continue;
                    }
                } else if t.contains("trait ") {
                    if let Some(c) = re.rs_trait.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "trait".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        has_tauri_cmd = false;
                        continue;
                    }
                } else if t.starts_with("impl") {
                    if let Some(c) = re.rs_impl.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "struct".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        has_tauri_cmd = false;
                        continue;
                    }
                } else if t.contains("const ") || t.contains("static ") {
                    if let Some(c) = re.rs_const.captures(t) {
                        raw_symbols.push((c[1].to_string(), "const".into(), idx + 1, idx + 1, t.to_string(), collect_doc_comment(&lines, idx)));
                        has_tauri_cmd = false;
                        continue;
                    }
                }
                if !t.starts_with("#[") {
                    has_tauri_cmd = false;
                }
            }
        }
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" => {
            for (idx, line) in lines.iter().enumerate() {
                let t = line.trim();
                if t.is_empty() || t.starts_with("//") || t.starts_with('*') {
                    continue;
                }
                if t.starts_with("import ") {
                    if let Some(c) = re.js_import.captures(t) {
                        let target = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str()).unwrap_or("");
                        push_import(target, &mut imports, &mut import_stems);
                        continue;
                    }
                }
                if t.contains("require(") {
                    if let Some(c) = re.js_require.captures(t) {
                        push_import(&c[1], &mut imports, &mut import_stems);
                    }
                }
                let has_route_hint = t.contains("app.") || t.contains("router.") || t.contains("fastify.") || t.contains("server.");
                let has_decl_hint = t.contains("function") || t.contains("class ") || t.contains("interface ") || t.contains("type ") || t.starts_with("export ") || t.contains("=>");
                if !has_route_hint && !has_decl_hint {
                    continue;
                }
                if has_route_hint {
                    if let Some(c) = re.js_route.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        let route_name = format!("{} {}", c[1].to_ascii_uppercase(), &c[2]);
                        raw_symbols.push((route_name, "route".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        continue;
                    }
                }
                if t.contains("class ") {
                    if let Some(c) = re.js_class.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "class".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        continue;
                    }
                }
                if t.contains("interface ") {
                    if let Some(c) = re.js_iface.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "interface".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        continue;
                    }
                }
                if t.contains("type ") {
                    if let Some(c) = re.js_type.captures(t) {
                        let end = if t.contains('{') { find_brace_block_end(&lines, idx) } else { idx + 1 };
                        raw_symbols.push((c[1].to_string(), "interface".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        continue;
                    }
                }
                if t.contains("function") {
                    if let Some(c) = re.js_fn.captures(t) {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "function".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        continue;
                    }
                }
                if t.contains("=>") {
                    if let Some(c) = re.js_arrow.captures(t) {
                        let end = if t.contains('{') { find_brace_block_end(&lines, idx) } else { idx + 1 };
                        let kind = if t.starts_with("export ") { "export" } else { "function" };
                        raw_symbols.push((c[1].to_string(), kind.into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        continue;
                    }
                }
                if t.starts_with("export ") {
                    if let Some(c) = re.js_const.captures(t) {
                        let name = c[1].to_string();
                        let kind = if name.chars().all(|ch| ch.is_ascii_uppercase() || ch == '_' || ch.is_ascii_digit()) {
                            "const"
                        } else {
                            "export"
                        };
                        let end = if t.contains('{') { find_brace_block_end(&lines, idx) } else { idx + 1 };
                        raw_symbols.push((name, kind.into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                    }
                }
            }
        }
        "py" | "pyi" => {
            let mut pending_route: Option<String> = None;
            for (idx, line) in lines.iter().enumerate() {
                let t = line.trim();
                if t.is_empty() || t.starts_with('#') {
                    continue;
                }
                if t.starts_with('@') {
                    if let Some(c) = re.py_route.captures(t) {
                        pending_route = Some(format!("{} {}", c[1].to_ascii_uppercase(), &c[2]));
                    }
                    continue;
                }
                if t.starts_with("from ") || t.starts_with("import ") {
                    if let Some(c) = re.py_import.captures(t) {
                        let target = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str()).unwrap_or("");
                        push_import(target, &mut imports, &mut import_stems);
                        continue;
                    }
                }
                if t.starts_with("class ") {
                    if let Some(c) = re.py_class.captures(t) {
                        let end = find_python_block_end(&lines, idx);
                        raw_symbols.push((c[1].to_string(), "class".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        pending_route = None;
                        continue;
                    }
                } else if t.starts_with("def ") || t.starts_with("async def ") {
                    if let Some(c) = re.py_def.captures(t) {
                        let end = find_python_block_end(&lines, idx);
                        if let Some(route_label) = pending_route.take() {
                            raw_symbols.push((format!("{} -> {}", route_label, &c[1]), "route".into(), idx, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        } else {
                            raw_symbols.push((c[1].to_string(), "function".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                        }
                        continue;
                    }
                } else if t.contains('=') && t.as_bytes().first().map(|b| b.is_ascii_uppercase()).unwrap_or(false) {
                    if let Some(c) = re.py_const.captures(t) {
                        raw_symbols.push((c[1].to_string(), "const".into(), idx + 1, idx + 1, t.to_string(), collect_doc_comment(&lines, idx)));
                    }
                }
                pending_route = None;
            }
        }
        "go" => {
            for (idx, line) in lines.iter().enumerate() {
                let t = line.trim();
                if t.is_empty() || t.starts_with("//") {
                    continue;
                }
                if let Some(c) = re.go_import.captures(t) {
                    push_import(&c[1], &mut imports, &mut import_stems);
                } else if let Some(c) = re.go_func.captures(t) {
                    let end = find_brace_block_end(&lines, idx);
                    raw_symbols.push((c[1].to_string(), "function".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                } else if let Some(c) = re.go_type_struct.captures(t) {
                    let end = find_brace_block_end(&lines, idx);
                    raw_symbols.push((c[1].to_string(), "struct".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                } else if let Some(c) = re.go_type_iface.captures(t) {
                    let end = find_brace_block_end(&lines, idx);
                    raw_symbols.push((c[1].to_string(), "interface".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                } else if let Some(c) = re.go_const.captures(t) {
                    raw_symbols.push((c[1].to_string(), "const".into(), idx + 1, idx + 1, t.to_string(), collect_doc_comment(&lines, idx)));
                }
            }
        }
        _ => {
            // C / C++
            for (idx, line) in lines.iter().enumerate() {
                let t = line.trim();
                if t.is_empty() || t.starts_with("//") {
                    continue;
                }
                if let Some(c) = re.c_include.captures(t) {
                    push_import(&c[1], &mut imports, &mut import_stems);
                } else if let Some(c) = re.c_class_struct.captures(t) {
                    let end = if t.contains('{') { find_brace_block_end(&lines, idx) } else { idx + 1 };
                    let kind = if t.contains("class ") { "class" } else { "struct" };
                    raw_symbols.push((c[1].to_string(), kind.into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                } else if let Some(c) = re.c_fn.captures(t) {
                    let name = &c[1];
                    if !matches!(name, "if" | "for" | "while" | "switch" | "catch") {
                        let end = find_brace_block_end(&lines, idx);
                        raw_symbols.push((name.to_string(), "function".into(), idx + 1, end, t.to_string(), collect_doc_comment(&lines, idx)));
                    }
                }
            }
        }
    }

    let symbols: Vec<IndexedSymbol> = raw_symbols
        .into_iter()
        .map(|(name, kind, start_line, end_line, signature, doc_comment)| IndexedSymbol {
            name,
            kind,
            file_path: rel_path.to_string(),
            start_line,
            end_line: end_line.max(start_line),
            signature,
            doc_comment,
            imports: imports.clone(),
        })
        .collect();

    (symbols, imports, import_stems.into_iter().collect())
}

fn prepare_bundle(rel_path: String, content: String) -> Option<ParsedFileBundle> {
    let bytes = content.as_bytes();
    if bytes.len() > MAX_INDEX_FILE_BYTES {
        return None;
    }
    let content_hash = fnv1a64(bytes);
    let line_starts = compute_line_starts(&content);
    let (symbols, _imports, import_stems) = parse_file_symbols_and_imports(&rel_path, &content);
    let tokens_by_symbol: Vec<Vec<(String, u16)>> =
        symbols.iter().map(build_symbol_token_freqs).collect();

    let sym_bytes: usize = symbols
        .iter()
        .map(|s| {
            s.name.len()
                + s.signature.len()
                + s.file_path.len()
                + s.doc_comment.as_ref().map_or(0, |d| d.len())
                + s.imports.iter().map(|i| i.len()).sum::<usize>()
                + 64
        })
        .sum();
    let ram_bytes = bytes.len() + line_starts.len() * std::mem::size_of::<usize>() + sym_bytes;

    Some(ParsedFileBundle {
        rel_path,
        content_hash,
        content: Arc::from(content),
        line_starts,
        import_stems,
        symbols,
        tokens_by_symbol,
        ram_bytes,
    })
}

impl WorkspaceIndexInner {
    fn remove_file_locked(&mut self, rel_path: &str) {
        let Some(existing) = self.files.remove(rel_path) else {
            return;
        };
        self.estimated_ram_bytes = self.estimated_ram_bytes.saturating_sub(existing.ram_bytes);

        for stem in &existing.import_stems {
            if let Some(list) = self.importers_by_stem.get_mut(stem) {
                list.retain(|p| p != rel_path);
                if list.is_empty() {
                    self.importers_by_stem.remove(stem);
                }
            }
        }

        for (slot_idx, sym_id) in existing.symbol_slots.iter().enumerate() {
            if let Some(Some(sym)) = self.symbols.get_mut(*sym_id).map(|s| s.take()) {
                self.active_symbol_count = self.active_symbol_count.saturating_sub(1);
                let exact_key = sym.name.to_ascii_lowercase();
                if let Some(ids) = self.exact_name_index.get_mut(&exact_key) {
                    ids.retain(|id| *id != *sym_id);
                    if ids.is_empty() {
                        self.exact_name_index.remove(&exact_key);
                    }
                }
                if let Some(tok_len) = self.symbol_token_lens.get_mut(*sym_id) {
                    self.total_symbol_token_len = self.total_symbol_token_len.saturating_sub(*tok_len);
                    *tok_len = 0;
                }
                if let Some(toks) = existing.tokens_by_symbol.get(slot_idx) {
                    for (tok, _) in toks {
                        if let Some(posting_list) = self.postings.get_mut(tok) {
                            posting_list.retain(|(id, _)| *id != *sym_id);
                            if posting_list.is_empty() {
                                self.postings.remove(tok);
                            }
                        }
                    }
                }
                self.free_slots.push(*sym_id);
            }
        }
    }

    fn insert_bundle_locked(&mut self, bundle: ParsedFileBundle) -> bool {
        if self.estimated_ram_bytes + bundle.ram_bytes > MAX_INDEX_RAM_BYTES {
            return false;
        }
        self.remove_file_locked(&bundle.rel_path);

        for stem in &bundle.import_stems {
            self.importers_by_stem
                .entry(stem.clone())
                .or_default()
                .push(bundle.rel_path.clone());
        }

        let mut symbol_slots = Vec::with_capacity(bundle.symbols.len());
        for (sym, toks) in bundle.symbols.into_iter().zip(bundle.tokens_by_symbol.iter()) {
            let sym_id = if let Some(free) = self.free_slots.pop() {
                self.symbols[free] = Some(sym.clone());
                free
            } else {
                let next_id = self.symbols.len();
                self.symbols.push(Some(sym.clone()));
                self.symbol_token_lens.push(0);
                next_id
            };
            self.active_symbol_count += 1;

            let exact_key = sym.name.to_ascii_lowercase();
            self.exact_name_index.entry(exact_key).or_default().push(sym_id);

            let dl: usize = toks.iter().map(|(_, tf)| *tf as usize).sum();
            self.symbol_token_lens[sym_id] = dl.max(1);
            self.total_symbol_token_len += dl.max(1);

            for (tok, tf) in toks {
                self.postings
                    .entry(tok.clone())
                    .or_default()
                    .push((sym_id, *tf));
            }
            symbol_slots.push(sym_id);
        }

        self.estimated_ram_bytes += bundle.ram_bytes;
        self.files.insert(
            bundle.rel_path,
            IndexedFileEntry {
                content_hash: bundle.content_hash,
                content: bundle.content,
                line_starts: bundle.line_starts,
                import_stems: bundle.import_stems,
                symbol_slots,
                tokens_by_symbol: bundle.tokens_by_symbol,
                ram_bytes: bundle.ram_bytes,
            },
        );
        true
    }
}

impl WorkspaceIndexEngine {
    pub fn new(workspace_root: PathBuf) -> Self {
        let mut inner = WorkspaceIndexInner::default();
        inner.gitignore_patterns = load_gitignore_patterns(&workspace_root);
        inner.workspace_root = workspace_root;
        Self {
            inner: Arc::new(RwLock::new(inner)),
            is_indexing: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn workspace_root(&self) -> PathBuf {
        self.inner
            .read()
            .map(|g| g.workspace_root.clone())
            .unwrap_or_default()
    }

    /// Parallel multi-thread workspace indexing bounded by 512 KB/file and 45 MB total RAM.
    pub fn rebuild_index_sync(&self) -> u64 {
        let start = Instant::now();
        self.is_indexing.store(true, Ordering::SeqCst);

        let (root, gitignore_patterns) = {
            let g = match self.inner.read() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            (g.workspace_root.clone(), load_gitignore_patterns(&g.workspace_root))
        };

        let mut candidates: Vec<(String, PathBuf)> = Vec::new();
        let walker = WalkDir::new(&root)
            .follow_links(false)
            .max_depth(14)
            .into_iter()
            .filter_entry(|entry| {
                let name = entry.file_name().to_string_lossy();
                if name.starts_with('.') && name != "." && name != ".github" {
                    return false;
                }
                let lower = name.to_ascii_lowercase();
                !SKIP_DIRS.contains(&lower.as_str())
            });

        for entry in walker.filter_map(|e| e.ok()) {
            if candidates.len() >= MAX_INDEXED_FILES {
                break;
            }
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_INDEX_FILE_BYTES as u64 {
                continue;
            }
            let rel = path
                .strip_prefix(&root)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            if !is_supported_code_ext(&rel) || matches_gitignore(&rel, &gitignore_patterns) {
                continue;
            }
            candidates.push((rel, path.to_path_buf()));
        }

        let worker_count = std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 6))
            .unwrap_or(4);
        let chunk_size = (candidates.len() / worker_count).max(16);

        let bundles: Vec<ParsedFileBundle> = std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for chunk in candidates.chunks(chunk_size) {
                handles.push(scope.spawn(move || {
                    let mut out = Vec::with_capacity(chunk.len());
                    for (rel, abs) in chunk {
                        if let Ok(content) = fs::read_to_string(abs) {
                            if let Some(bundle) = prepare_bundle(rel.clone(), content) {
                                out.push(bundle);
                            }
                        }
                    }
                    out
                }));
            }
            let mut all = Vec::with_capacity(candidates.len());
            for h in handles {
                if let Ok(part) = h.join() {
                    all.extend(part);
                }
            }
            all
        });

        let elapsed_ms = start.elapsed().as_millis() as u64;
        {
            let mut g = match self.inner.write() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            *g = WorkspaceIndexInner {
                workspace_root: root,
                gitignore_patterns,
                ..Default::default()
            };
            for b in bundles {
                if !g.insert_bundle_locked(b) {
                    break;
                }
            }
            g.last_index_ms = elapsed_ms;
        }

        self.is_indexing.store(false, Ordering::SeqCst);
        elapsed_ms
    }

    pub fn start_background_indexing(&self) {
        let cloned = self.clone();
        let _ = std::thread::Builder::new()
            .name("workspace-ast-indexer".into())
            .spawn(move || {
                cloned.rebuild_index_sync();
            });
    }

    /// Incrementally updates a single file (`<5ms`, skips parsing completely if content hash matches).
    pub fn upsert_file(&self, raw_path: &str, content: &str) -> bool {
        let (root, gitignore, same_hash) = {
            let g = match self.inner.read() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let rel = normalize_rel_path(&g.workspace_root, raw_path);
            let h = fnv1a64(content.as_bytes());
            let unchanged = g
                .files
                .get(&rel)
                .map(|f| f.content_hash == h)
                .unwrap_or(false);
            (g.workspace_root.clone(), g.gitignore_patterns.clone(), (rel, unchanged))
        };

        let (rel, unchanged) = same_hash;
        if unchanged {
            return false;
        }
        if !is_supported_code_ext(&rel) || matches_gitignore(&rel, &gitignore) {
            return false;
        }
        if content.len() > MAX_INDEX_FILE_BYTES {
            self.remove_file(&rel);
            return false;
        }
        let _ = root;
        let Some(bundle) = prepare_bundle(rel, content.to_string()) else {
            return false;
        };

        let mut g = match self.inner.write() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.insert_bundle_locked(bundle)
    }

    pub fn upsert_file_from_disk(&self, raw_path: &str) -> bool {
        let abs = {
            let g = match self.inner.read() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            let rel = normalize_rel_path(&g.workspace_root, raw_path);
            if !is_supported_code_ext(&rel) || matches_gitignore(&rel, &g.gitignore_patterns) {
                return false;
            }
            g.workspace_root.join(&rel)
        };
        if let Ok(content) = fs::read_to_string(&abs) {
            self.upsert_file(raw_path, &content)
        } else {
            self.remove_file(raw_path);
            false
        }
    }

    pub fn remove_file(&self, raw_path: &str) {
        let mut g = match self.inner.write() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let rel = normalize_rel_path(&g.workspace_root, raw_path);
        g.remove_file_locked(&rel);
    }

    /// Looks up a symbol's exact line span inside a specific file (auto-upserts if needed).
    pub fn lookup_symbol_in_file(
        &self,
        raw_path: &str,
        symbol_name: &str,
    ) -> Result<IndexedSymbol, String> {
        let rel = {
            let g = match self.inner.read() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            normalize_rel_path(&g.workspace_root, raw_path)
        };

        let needs_upsert = {
            let g = match self.inner.read() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            !g.files.contains_key(&rel)
        };
        if needs_upsert {
            self.upsert_file_from_disk(&rel);
        }

        let g = match self.inner.read() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let Some(file_entry) = g.files.get(&rel) else {
            return Err(format!("File '{}' is not indexed or does not exist.", rel));
        };
        let mut exact_ci: Option<IndexedSymbol> = None;
        let mut available: Vec<String> = Vec::new();
        for &sym_id in &file_entry.symbol_slots {
            if let Some(Some(sym)) = g.symbols.get(sym_id) {
                if sym.name == symbol_name {
                    return Ok(sym.clone());
                }
                if sym.name.eq_ignore_ascii_case(symbol_name) && exact_ci.is_none() {
                    exact_ci = Some(sym.clone());
                }
                if available.len() < 12 {
                    available.push(format!("{} (L{}-L{})", sym.name, sym.start_line, sym.end_line));
                }
            }
        }
        if let Some(found) = exact_ci {
            return Ok(found);
        }
        Err(format!(
            "Symbol '{}' not found in '{}'. Indexed symbols in this file: [{}]",
            symbol_name,
            rel,
            if available.is_empty() {
                "none".to_string()
            } else {
                available.join(", ")
            }
        ))
    }

    /// Exports `(rel_path, public_exports, imports)` tuples for Spec Tree module mapping.
    pub fn export_file_summaries(&self) -> Vec<(String, Vec<String>, Vec<String>)> {
        let g = match self.inner.read() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let mut out = Vec::with_capacity(g.files.len());
        for (rel_path, entry) in &g.files {
            let mut exports = Vec::new();
            for &slot in &entry.symbol_slots {
                if let Some(Some(sym)) = g.symbols.get(slot) {
                    exports.push(sym.name.clone());
                }
            }
            out.push((rel_path.clone(), exports, entry.import_stems.clone()));
        }
        out
    }

    pub fn stats(&self) -> WorkspaceIndexStats {
        let g = match self.inner.read() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        WorkspaceIndexStats {
            workspace_root: g.workspace_root.to_string_lossy().replace('\\', "/"),
            total_files: g.files.len(),
            total_symbols: g.active_symbol_count,
            unique_tokens: g.postings.len(),
            estimated_ram_bytes: g.estimated_ram_bytes,
            max_ram_budget_bytes: MAX_INDEX_RAM_BYTES,
            is_indexing: self.is_indexing.load(Ordering::SeqCst),
            last_index_ms: g.last_index_ms,
        }
    }

    /// Sub-15ms hybrid retrieval combining Exact/Prefix Symbol Match, BM25 relevance, and Import-Proximity Boost.
    pub fn query_fast_index(
        &self,
        query: &str,
        active_file: Option<&str>,
        top_k: usize,
    ) -> FastIndexQueryResult {
        let t0 = Instant::now();
        let top_k = top_k.clamp(1, 20);

        let g = match self.inner.read() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };

        let raw_trimmed = query.trim();
        if raw_trimmed.is_empty() || g.active_symbol_count == 0 {
            let us = t0.elapsed().as_micros();
            return FastIndexQueryResult {
                query: query.to_string(),
                elapsed_ms: (us as f64) / 1000.0,
                elapsed_us: us,
                total_files_indexed: g.files.len(),
                total_symbols_indexed: g.active_symbol_count,
                estimated_ram_bytes: g.estimated_ram_bytes,
                hits: Vec::new(),
            };
        }

        let norm_active = active_file
            .map(|p| normalize_rel_path(&g.workspace_root, p))
            .filter(|s| !s.is_empty());
        let active_stems: HashSet<String> = norm_active
            .as_deref()
            .and_then(|ap| g.files.get(ap))
            .map(|f| f.import_stems.iter().cloned().collect())
            .unwrap_or_default();
        let active_stem = norm_active.as_deref().map(file_stem_lower);

        let mut query_tokens: Vec<String> = split_code_tokens(raw_trimmed)
            .into_iter()
            .filter(|t| !is_query_stop_word(t))
            .collect();
        query_tokens.sort();
        query_tokens.dedup();
        if query_tokens.is_empty() {
            query_tokens = split_code_tokens(raw_trimmed);
        }

        let raw_lower = raw_trimmed.to_ascii_lowercase();
        let mut candidate_bm25: HashMap<usize, f64> = HashMap::new();
        let mut match_reason: HashMap<usize, &'static str> = HashMap::new();

        // 1. Exact / Prefix identifier matches from O(1)/bounded name index
        if let Some(exact_ids) = g.exact_name_index.get(&raw_lower) {
            for &id in exact_ids {
                *candidate_bm25.entry(id).or_insert(0.0) += 28.0;
                match_reason.insert(id, "exact+bm25");
            }
        }
        for qtok in &query_tokens {
            if let Some(exact_ids) = g.exact_name_index.get(qtok) {
                for &id in exact_ids {
                    *candidate_bm25.entry(id).or_insert(0.0) += 20.0;
                    match_reason.entry(id).or_insert("exact+bm25");
                }
            }
        }

        if query_tokens.len() <= 3 && g.exact_name_index.len() <= 20_000 {
            for (name_key, ids) in &g.exact_name_index {
                if name_key.len() >= 3 && (name_key.starts_with(&raw_lower) || query_tokens.iter().any(|qt| qt.len() >= 3 && name_key.starts_with(qt))) {
                    for &id in ids {
                        if !match_reason.contains_key(&id) {
                            *candidate_bm25.entry(id).or_insert(0.0) += 11.0;
                            match_reason.insert(id, "prefix+bm25");
                        }
                    }
                }
            }
        }

        // 2. Inverted BM25 scoring across matching postings
        let total_docs = g.active_symbol_count as f64;
        let avgdl = (g.total_symbol_token_len as f64 / total_docs).max(1.0);
        let k1 = 1.5_f64;
        let b = 0.75_f64;

        for qtok in &query_tokens {
            if let Some(plist) = g.postings.get(qtok) {
                let df = plist.len() as f64;
                let idf = (((total_docs - df + 0.5) / (df + 0.5)) + 1.0).ln().max(0.15);
                for &(sym_id, tf) in plist {
                    let dl = g.symbol_token_lens.get(sym_id).copied().unwrap_or(1).max(1) as f64;
                    let tf_f = tf as f64;
                    let term_score = idf * ((tf_f * (k1 + 1.0)) / (tf_f + k1 * (1.0 - b + b * (dl / avgdl))));
                    *candidate_bm25.entry(sym_id).or_insert(0.0) += term_score;
                    match_reason.entry(sym_id).or_insert("bm25");
                }
            }
        }

        // 3. Apply Exact Case Bonus, Kind Prior & Import-Proximity Boost
        let mut scored: Vec<(usize, f64, String)> = Vec::with_capacity(candidate_bm25.len());
        for (sym_id, mut score) in candidate_bm25 {
            let Some(Some(sym)) = g.symbols.get(sym_id) else {
                continue;
            };
            if sym.name == raw_trimmed {
                score += 10.0;
            }
            if matches!(sym.kind.as_str(), "function" | "class" | "struct" | "trait" | "route") {
                score += 1.25;
            }

            let mut import_boosted = false;
            if let Some(ref ap) = norm_active {
                if &sym.file_path == ap {
                    score += 4.0;
                    import_boosted = true;
                } else {
                    let candidate_stem = file_stem_lower(&sym.file_path);
                    let imported_by_active = active_stems.contains(&candidate_stem);
                    let imports_active = active_stem
                        .as_deref()
                        .and_then(|as_stem| g.importers_by_stem.get(as_stem))
                        .map(|list| list.iter().any(|p| p == &sym.file_path))
                        .unwrap_or(false);
                    if imported_by_active || imports_active {
                        score += 6.5;
                        import_boosted = true;
                    }
                }
            }

            let base_reason = match_reason.get(&sym_id).copied().unwrap_or("bm25");
            let final_reason = if import_boosted && !base_reason.contains("import") {
                format!("{}+import_boost", base_reason)
            } else {
                base_reason.to_string()
            };
            scored.push((sym_id, score, final_reason));
        }

        scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

        // 4. Extract top_k slices (deduping identical file + overlapping range)
        let mut hits: Vec<FastContextHit> = Vec::with_capacity(top_k);
        let mut seen_ranges: Vec<(String, usize, usize)> = Vec::with_capacity(top_k);

        for (sym_id, score, matched_by) in scored {
            if hits.len() >= top_k {
                break;
            }
            let Some(Some(sym)) = g.symbols.get(sym_id) else {
                continue;
            };
            if seen_ranges.iter().any(|(fp, s, e)| {
                fp == &sym.file_path && sym.start_line >= *s && sym.end_line <= *e
            }) {
                continue;
            }
            let Some(file_entry) = g.files.get(&sym.file_path) else {
                continue;
            };
            let (slice_start_line, slice_end_line, snippet) = extract_numbered_slice(
                &file_entry.content,
                &file_entry.line_starts,
                sym.start_line,
                sym.end_line,
            );
            seen_ranges.push((sym.file_path.clone(), slice_start_line, slice_end_line));
            hits.push(FastContextHit {
                symbol: sym.clone(),
                score: (score * 100.0).round() / 100.0,
                matched_by,
                slice_start_line,
                slice_end_line,
                snippet,
            });
        }

        let us = t0.elapsed().as_micros();
        FastIndexQueryResult {
            query: query.to_string(),
            elapsed_ms: (us as f64) / 1000.0,
            elapsed_us: us,
            total_files_indexed: g.files.len(),
            total_symbols_indexed: g.active_symbol_count,
            estimated_ram_bytes: g.estimated_ram_bytes,
            hits,
        }
    }
}
