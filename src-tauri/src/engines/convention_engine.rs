use crate::engines::EngineError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConventionCheckResult {
    pub allowed: bool,
    pub stack_summary: String,
    pub naming_style: String,
    pub import_style: String,
    pub collision_target: Option<String>,
    pub directive: Option<String>,
}

fn normalize_rel(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

/// Extract a canonical entity stem from filenames like:
/// `patient.js`, `patient.controller.js`, `patients.controller.js`, `patientController.js` -> `patient`.
pub fn extract_entity_stem(file_name: &str) -> String {
    let base = file_name
        .split('.')
        .next()
        .unwrap_or(file_name)
        .to_ascii_lowercase();

    let mut stem = base.as_str();
    for suffix in [
        "controller",
        "service",
        "model",
        "schema",
        "router",
        "routes",
        "route",
        "handler",
        "middleware",
        "helper",
        "utils",
        "util",
        "repository",
        "repo",
        "types",
        "type",
    ] {
        if let Some(stripped) = stem.strip_suffix(suffix) {
            if stripped.len() >= 3 {
                stem = stripped;
                break;
            }
        }
    }

    let cleaned = stem.trim_end_matches(|c: char| c == '_' || c == '-');
    // Light singularization for common English plural entity names (patients -> patient)
    if cleaned.len() > 4 && cleaned.ends_with('s') && !cleaned.ends_with("ss") {
        cleaned[..cleaned.len() - 1].to_string()
    } else {
        cleaned.to_string()
    }
}

fn detect_naming_pattern(file_name: &str) -> String {
    let parts: Vec<&str> = file_name.split('.').collect();
    if parts.len() >= 3 {
        format!("<name>.{}.{}", parts[1], parts.last().unwrap_or(&"js"))
    } else if let Some(ext) = parts.last() {
        format!("<name>.{}", ext)
    } else {
        "<name>".to_string()
    }
}

fn detect_stack_and_imports(workspace_root: &Path) -> (String, String) {
    let mut stack_parts = Vec::new();
    let mut import_style = "unknown".to_string();

    let pkg_path = workspace_root.join("package.json");
    if let Ok(pkg_raw) = fs::read_to_string(&pkg_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&pkg_raw) {
            let mut deps = Vec::new();
            for key in ["express", "react", "next", "vite", "mongoose", "prisma", "typescript"] {
                if val.get("dependencies").and_then(|d| d.get(key)).is_some()
                    || val.get("devDependencies").and_then(|d| d.get(key)).is_some()
                {
                    deps.push(key);
                }
            }
            if val.get("type").and_then(|t| t.as_str()) == Some("module") {
                import_style = "ESM (import/export)".to_string();
            } else {
                import_style = "CommonJS (require/module.exports)".to_string();
            }
            if deps.is_empty() {
                stack_parts.push("Node.js".to_string());
            } else {
                stack_parts.push(format!("Node.js ({})", deps.join(", ")));
            }
        }
    }

    if workspace_root.join("Cargo.toml").exists() || workspace_root.join("src-tauri/Cargo.toml").exists() {
        stack_parts.push("Rust/Cargo".to_string());
    }
    if workspace_root.join("pyproject.toml").exists() || workspace_root.join("requirements.txt").exists() {
        stack_parts.push("Python".to_string());
    }

    if import_style == "unknown" {
        for candidate in ["server.js", "index.js", "src/App.jsx", "src/main.js"] {
            let p = workspace_root.join(candidate);
            if let Ok(content) = fs::read_to_string(&p) {
                if content.contains("import ") && content.contains(" from ") {
                    import_style = "ESM (import/export)".to_string();
                    break;
                } else if content.contains("require(") {
                    import_style = "CommonJS (require/module.exports)".to_string();
                    break;
                }
            }
        }
    }

    let stack_summary = if stack_parts.is_empty() {
        "Workspace".to_string()
    } else {
        stack_parts.join(" + ")
    };

    (stack_summary, import_style)
}

pub fn check_convention_and_collision(
    workspace_root: Option<&Path>,
    target_path: &str,
    tool_name: &str,
) -> Result<ConventionCheckResult, EngineError> {
    let rel_target = normalize_rel(target_path);
    if rel_target.is_empty() {
        return Err(EngineError::InvalidInput("target_path is empty".to_string()));
    }

    let Some(root) = workspace_root else {
        return Ok(ConventionCheckResult {
            allowed: true,
            stack_summary: "Workspace".to_string(),
            naming_style: "<name>".to_string(),
            import_style: "unknown".to_string(),
            collision_target: None,
            directive: None,
        });
    };

    let (stack_summary, import_style) = detect_stack_and_imports(root);
    let target_buf = PathBuf::from(&rel_target);
    let full_target = root.join(&target_buf);
    let target_file_name = target_buf
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&rel_target);
    let target_ext = target_buf
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut naming_style = detect_naming_pattern(target_file_name);

    // Only guard against creating duplicate sibling files when write_file targets a non-existent file
    let is_new_write = tool_name == "write_file" && !full_target.exists();
    if let Some(parent_rel) = target_buf.parent() {
        let parent_abs = root.join(parent_rel);
        if parent_abs.is_dir() {
            let mut siblings: Vec<String> = Vec::new();
            if let Ok(entries) = fs::read_dir(&parent_abs) {
                for entry in entries.flatten() {
                    if let Ok(ft) = entry.file_type() {
                        if ft.is_file() {
                            if let Some(name) = entry.file_name().to_str() {
                                siblings.push(name.to_string());
                            }
                        }
                    }
                }
            }

            if let Some(first_sibling) = siblings.first() {
                naming_style = detect_naming_pattern(first_sibling);
            }

            if is_new_write {
                let target_stem = extract_entity_stem(target_file_name);
                if target_stem.len() >= 3 {
                    for sibling in &siblings {
                        let sib_ext = Path::new(sibling)
                            .extension()
                            .and_then(|s| s.to_str())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        // Same extension family (e.g. .js/.jsx or .ts/.tsx)
                        let same_family = sib_ext == target_ext
                            || (matches!(sib_ext.as_str(), "js" | "jsx")
                                && matches!(target_ext.as_str(), "js" | "jsx"))
                            || (matches!(sib_ext.as_str(), "ts" | "tsx")
                                && matches!(target_ext.as_str(), "ts" | "tsx"));
                        if !same_family {
                            continue;
                        }
                        if sibling.eq_ignore_ascii_case(target_file_name) {
                            continue;
                        }
                        let sib_stem = extract_entity_stem(sibling);
                        if sib_stem == target_stem {
                            let sibling_rel = if parent_rel.as_os_str().is_empty() {
                                sibling.clone()
                            } else {
                                format!(
                                    "{}/{}",
                                    parent_rel.to_string_lossy().replace('\\', "/"),
                                    sibling
                                )
                            };
                            let sib_pattern = detect_naming_pattern(sibling);
                            let directive = format!(
                                "[CONVENTION ENGINE BLOCK]: Sibling file '{}' already exists and defines the folder convention ({}). Do NOT create a duplicate '{}'. Read and patch '{}' instead.",
                                sibling_rel, sib_pattern, target_file_name, sibling_rel
                            );
                            return Ok(ConventionCheckResult {
                                allowed: false,
                                stack_summary,
                                naming_style: sib_pattern,
                                import_style,
                                collision_target: Some(sibling_rel),
                                directive: Some(directive),
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(ConventionCheckResult {
        allowed: true,
        stack_summary,
        naming_style,
        import_style,
        collision_target: None,
        directive: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn blocks_duplicate_controller_sibling_collision() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_root = std::env::temp_dir().join(format!("ox_conv_test_{}", nanos));
        let ctrl_dir = temp_root.join("controllers");
        fs::create_dir_all(&ctrl_dir).unwrap();
        fs::write(ctrl_dir.join("patient.js"), "module.exports = {};").unwrap();

        let res = check_convention_and_collision(
            Some(&temp_root),
            "controllers/patient.controller.js",
            "write_file",
        )
        .unwrap();

        assert!(!res.allowed);
        assert_eq!(res.collision_target.as_deref(), Some("controllers/patient.js"));
        assert!(res
            .directive
            .as_deref()
            .unwrap_or("")
            .contains("[CONVENTION ENGINE BLOCK]"));

        let _ = fs::remove_dir_all(&temp_root);
    }
}
