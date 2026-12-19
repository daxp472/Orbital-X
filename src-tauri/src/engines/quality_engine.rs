use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualityCheckResult {
    pub passed: bool,
    pub issues: Vec<String>,
    pub directive: Option<String>,
}

const STUB_MARKERS: &[&str] = &[
    "go here",
    "goes here",
    "handle request",
    "implement here",
    "add logic here",
    "placeholder",
    "... existing code ...",
    "todo:",
    "// todo",
    "# todo",
    "fixme",
];

const HARDCODED_SECRETS: &[&str] = &[
    "your_jwt_secret",
    "your-secret-key",
    "changeme",
    "supersecret123",
];

fn is_source_code_file(file_path: &str) -> bool {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "py" | "rs" | "css" | "html"
    )
}

fn check_brace_balance(file_path: &str, content: &str) -> Option<String> {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(
        ext.as_str(),
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "rs" | "css"
    ) {
        return None;
    }

    let mut brace_depth: i32 = 0;
    let mut paren_depth: i32 = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_template = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut prev_escape = false;

    let chars: Vec<char> = content.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if ch == '*' && next == Some('/') {
                in_block_comment = false;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        if in_single || in_double || in_template {
            if prev_escape {
                prev_escape = false;
                i += 1;
                continue;
            }
            if ch == '\\' {
                prev_escape = true;
                i += 1;
                continue;
            }
            if in_single && ch == '\'' {
                in_single = false;
            } else if in_double && ch == '"' {
                in_double = false;
            } else if in_template && ch == '`' {
                in_template = false;
            }
            i += 1;
            continue;
        }

        if ch == '/' && next == Some('/') {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if ch == '/' && next == Some('*') {
            in_block_comment = true;
            i += 2;
            continue;
        }
        match ch {
            '\'' => in_single = true,
            '"' => in_double = true,
            '`' => in_template = true,
            '{' => brace_depth += 1,
            '}' => brace_depth -= 1,
            '(' => paren_depth += 1,
            ')' => paren_depth -= 1,
            _ => {}
        }
        if brace_depth < 0 {
            return Some("Unmatched closing `}` detected.".to_string());
        }
        if paren_depth < 0 {
            return Some("Unmatched closing `)` detected.".to_string());
        }
        i += 1;
    }

    if brace_depth != 0 {
        return Some(format!(
            "Unbalanced curly braces (remaining open: {}).",
            brace_depth
        ));
    }
    if paren_depth != 0 {
        return Some(format!(
            "Unbalanced parentheses (remaining open: {}).",
            paren_depth
        ));
    }
    None
}

pub fn validate_code_before_write(file_path: &str, content: &str) -> QualityCheckResult {
    if !is_source_code_file(file_path) {
        return QualityCheckResult {
            passed: true,
            issues: Vec::new(),
            directive: None,
        };
    }

    let mut issues = Vec::new();
    let lower = content.to_ascii_lowercase();

    for marker in STUB_MARKERS {
        if lower.contains(marker) {
            issues.push(format!(
                "Placeholder or stub marker '{}' found. Implement real, complete logic.",
                marker
            ));
            break;
        }
    }

    for secret in HARDCODED_SECRETS {
        if lower.contains(secret) {
            issues.push(format!(
                "Hardcoded secret literal '{}' found. Read secrets from `process.env` / environment config.",
                secret
            ));
            break;
        }
    }

    if let Some(balance_err) = check_brace_balance(file_path, content) {
        issues.push(balance_err);
    }

    if issues.is_empty() {
        QualityCheckResult {
            passed: true,
            issues,
            directive: None,
        }
    } else {
        let directive = format!(
            "[QUALITY ENGINE]: Rejected write to '{}' due to {} code quality issue(s):\n- {}\nFix these issues and rewrite the complete file cleanly.",
            file_path,
            issues.len(),
            issues.join("\n- ")
        );
        QualityCheckResult {
            passed: false,
            issues,
            directive: Some(directive),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_stub_placeholders_and_unbalanced_braces() {
        let bad = "function save() {\n  // TODO: implement here\n";
        let res = validate_code_before_write("controllers/patient.js", bad);
        assert!(!res.passed);
        assert!(res.issues.len() >= 2);
        assert!(res.directive.unwrap().contains("[QUALITY ENGINE]"));
    }

    #[test]
    fn accepts_clean_implementation() {
        let good = "export function add(a, b) {\n  return a + b;\n}\n";
        let res = validate_code_before_write("utils/math.js", good);
        assert!(res.passed);
    }
}
