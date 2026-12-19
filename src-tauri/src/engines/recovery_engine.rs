use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryPrescription {
    pub engine: String,
    pub error_cause: String,
    pub fix_blocks: Vec<String>,
    pub suggest_web_search: bool,
    pub formatted: String,
}

pub fn format_recovery(
    tool_name: &str,
    target_path: Option<&str>,
    raw_error: &str,
) -> RecoveryPrescription {
    let lower = raw_error.to_ascii_lowercase();
    let target = target_path.unwrap_or("<target>");

    let (engine, error_cause, fix_blocks, suggest_web_search) =
        if lower.contains("convention engine block") || lower.contains("sibling file") {
            (
                "CONVENTION_ENGINE".to_string(),
                format!(
                    "Attempted to create a duplicate file '{}' when a sibling file already owns that entity.",
                    target
                ),
                vec![
                    "Call `read_file` on the existing sibling file named in the block message."
                        .to_string(),
                    "Use `patch_file` or `write_file` on that existing file instead of creating a new one."
                        .to_string(),
                ],
                false,
            )
        } else if lower.contains("read-before-write") || lower.contains("not been read") {
            (
                "VFS_POLICY_ENGINE".to_string(),
                format!(
                    "Modifying '{}' requires reading its current contents first.",
                    target
                ),
                vec![
                    format!("Call `read_file` on `{}`.", target),
                    format!(
                        "Re-apply your edit to `{}` preserving existing imports and exports.",
                        target
                    ),
                ],
                false,
            )
        } else if lower.contains("quality engine") || lower.contains("placeholder") || lower.contains("unbalanced") {
            (
                "QUALITY_ENGINE".to_string(),
                format!(
                    "Generated code for '{}' contained stub placeholders, secrets, or syntax imbalance.",
                    target
                ),
                vec![
                    "Remove all TODO/placeholder comments and implement full logic.".to_string(),
                    format!("Verify balanced braces/parentheses and call `write_file` on `{}`.", target),
                ],
                false,
            )
        } else if lower.contains("cannot find module")
            || lower.contains("module not found")
            || lower.contains("err_module_not_found")
            || lower.contains("unresolved import")
            || lower.contains("enoent")
        {
            (
                "WORKSPACE_IO_ENGINE".to_string(),
                format!(
                    "Missing file or unresolved module/dependency while running '{}' on '{}'.",
                    tool_name, target
                ),
                vec![
                    "Call `list_files` to verify the exact relative path in the workspace."
                        .to_string(),
                    "Check `package.json` / `Cargo.toml` or install the missing dependency."
                        .to_string(),
                    "If the library API or error is unfamiliar, call `web_search` to verify usage."
                        .to_string(),
                ],
                true,
            )
        } else {
            let needs_web = lower.contains("deprecated")
                || lower.contains("syntaxerror")
                || lower.contains("typeerror")
                || lower.contains("failed to compile");
            (
                "RECOVERY_ENGINE".to_string(),
                format!("Tool '{}' failed on '{}': {}", tool_name, target, raw_error.trim()),
                vec![
                    format!("Inspect `{}` with `read_file` before retrying.", target),
                    if needs_web {
                        "Call `web_search` with the exact error message if you need library documentation."
                            .to_string()
                    } else {
                        "Adjust tool arguments and retry with a minimal, verified change."
                            .to_string()
                    },
                ],
                needs_web,
            )
        };

    let fix_list = fix_blocks
        .iter()
        .enumerate()
        .map(|(idx, step)| format!("{}. {}", idx + 1, step))
        .collect::<Vec<_>>()
        .join("\n");

    let formatted = format!(
        "[ENGINE: {}]\n[ERROR CAUSE]\n{}\n\n[FIX BLOCKS]\n{}",
        engine, error_cause, fix_list
    );

    RecoveryPrescription {
        engine,
        error_cause,
        fix_blocks,
        suggest_web_search,
        formatted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_structured_error_cause_and_fix_blocks() {
        let rx = format_recovery(
            "run_command",
            Some("server.js"),
            "Error: Cannot find module 'express-validator'",
        );
        assert_eq!(rx.engine, "WORKSPACE_IO_ENGINE");
        assert!(rx.suggest_web_search);
        assert!(rx.formatted.contains("[ERROR CAUSE]"));
        assert!(rx.formatted.contains("[FIX BLOCKS]"));
    }
}
