use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LspLanguage {
    Rust,
    TypeScript,
    JavaScript,
    Python,
    Go,
}

impl LspLanguage {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "rs" => Some(Self::Rust),
            "ts" | "tsx" | "mts" | "cts" => Some(Self::TypeScript),
            "js" | "jsx" | "mjs" | "cjs" => Some(Self::JavaScript),
            "py" | "pyi" => Some(Self::Python),
            "go" => Some(Self::Go),
            _ => None,
        }
    }

    /// Groups TypeScript & JavaScript onto `typescript-language-server`.
    pub fn server_family(self) -> Self {
        match self {
            Self::JavaScript => Self::TypeScript,
            other => other,
        }
    }

    pub fn language_id(self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
            Self::JavaScript => "javascript",
            Self::Python => "python",
            Self::Go => "go",
        }
    }

    pub fn language_id_for_path(path: &Path) -> &'static str {
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        match ext.as_str() {
            "rs" => "rust",
            "tsx" => "typescriptreact",
            "ts" | "mts" | "cts" => "typescript",
            "jsx" => "javascriptreact",
            "js" | "mjs" | "cjs" => "javascript",
            "py" | "pyi" => "python",
            "go" => "go",
            _ => "plaintext",
        }
    }

    pub fn server_name(self) -> &'static str {
        match self.server_family() {
            Self::Rust => "rust-analyzer",
            Self::TypeScript | Self::JavaScript => "typescript-language-server",
            Self::Python => "pyright-langserver",
            Self::Go => "gopls",
        }
    }

    /// (display name, command line) actually used right now, honoring the
    /// opt-in Rust Intelligence preference when `ridx` resolves.
    pub fn active_server_identity(self) -> (String, String) {
        if self.server_family() == Self::Rust {
            if let Some(exe) = super::ridx::active_executable() {
                return (
                    super::ridx::RIDX_SERVER_NAME.to_string(),
                    format!("{} lsp", exe.display()),
                );
            }
        }
        let (cmd, args) = self.server_command();
        (
            self.server_name().to_string(),
            format!("{} {}", cmd, args.join(" ")).trim().to_string(),
        )
    }

    pub fn server_command(self) -> (&'static str, &'static [&'static str]) {
        match self.server_family() {
            Self::Rust => ("rust-analyzer", &[]),
            Self::TypeScript | Self::JavaScript => ("typescript-language-server", &["--stdio"]),
            Self::Python => ("pyright-langserver", &["--stdio"]),
            Self::Go => ("gopls", &[]),
        }
    }
}

pub fn detect_workspace_markers(root: &Path) -> HashSet<LspLanguage> {
    let mut detected = HashSet::new();
    if root.join("Cargo.toml").exists() {
        detected.insert(LspLanguage::Rust);
    }
    if root.join("package.json").exists() || root.join("tsconfig.json").exists() || root.join("jsconfig.json").exists() {
        detected.insert(LspLanguage::TypeScript);
    }
    if root.join("pyproject.toml").exists() || root.join("requirements.txt").exists() {
        detected.insert(LspLanguage::Python);
    }
    if root.join("go.mod").exists() {
        detected.insert(LspLanguage::Go);
    }
    detected
}

pub fn path_to_file_uri(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map(|d| d.join(path)).unwrap_or_else(|_| path.to_path_buf())
    };
    let s = abs.to_string_lossy().replace('\\', "/");
    if s.starts_with('/') {
        format!("file://{}", s)
    } else {
        format!("file:///{}", s)
    }
}

pub fn file_uri_to_path(uri: &str) -> String {
    let stripped = uri.strip_prefix("file:///").or_else(|| uri.strip_prefix("file://"));
    match stripped {
        Some(rest) => {
            let decoded = rest.replace("%3A", ":").replace("%3a", ":").replace("%20", " ");
            #[cfg(windows)]
            {
                decoded.replace('/', "\\")
            }
            #[cfg(not(windows))]
            {
                if decoded.starts_with('/') {
                    decoded
                } else {
                    format!("/{}", decoded)
                }
            }
        }
        None => uri.to_string(),
    }
}

pub fn normalize_rel_path(workspace_root: Option<&Path>, raw_path: &str) -> String {
    let p = PathBuf::from(raw_path);
    if let Some(root) = workspace_root {
        if let Ok(rel) = p.strip_prefix(root) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    raw_path.replace('\\', "/")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspRange {
    pub start_line: u32,
    pub start_char: u32,
    pub end_line: u32,
    pub end_char: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticItem {
    pub uri: String,
    pub path: String,
    pub range: LspRange,
    pub severity: String,
    pub code: Option<String>,
    pub source: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsEvent {
    pub path: String,
    pub uri: String,
    pub diagnostics: Vec<LspDiagnosticItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspServerStatusDto {
    pub language: LspLanguage,
    pub server_name: String,
    pub command: String,
    pub status: String, // "idle" | "starting" | "ready" | "unavailable" | "error"
    pub error: Option<String>,
    pub open_documents: usize,
    pub diagnostic_count: usize,
}
