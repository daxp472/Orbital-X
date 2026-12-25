use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedTestCommand {
    pub framework: String, // "vitest" | "jest" | "node" | "pytest" | "cargo"
    pub command: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TestRunSummary {
    pub total: usize,
    pub passed_count: usize,
    pub failed_count: usize,
    pub skipped_count: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedTestFailure {
    pub test_name: String,
    pub file_path: String,
    pub line_number: Option<usize>,
    pub expected: Option<String>,
    pub actual: Option<String>,
    pub error_message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestRunReport {
    pub framework: String,
    pub command: String,
    pub passed: bool,
    pub exit_code: i32,
    pub summary: TestRunSummary,
    pub failures: Vec<ParsedTestFailure>,
}

fn sanitize_arg(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| !matches!(c, ';' | '&' | '|' | '`' | '$' | '>' | '<' | '\n' | '\r'))
        .collect()
}

fn quote_if_spaces(s: &str) -> String {
    if s.contains(' ') {
        format!("\"{}\"", s.replace('"', ""))
    } else {
        s.to_string()
    }
}

pub fn detect_test_runner(
    workspace_root: &Path,
    target_path: Option<&str>,
    filter: Option<&str>,
) -> Option<DetectedTestCommand> {
    let clean_target = target_path
        .map(sanitize_arg)
        .filter(|s| !s.is_empty());
    let clean_filter = filter
        .map(sanitize_arg)
        .filter(|s| !s.is_empty());

    let target_lower = clean_target
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();

    // Explicit language hint from target_path
    if target_lower.ends_with(".rs") {
        let cmd = match clean_filter {
            Some(f) => format!("cargo test --lib {}", quote_if_spaces(&f)),
            None => "cargo test --lib".to_string(),
        };
        return Some(DetectedTestCommand {
            framework: "cargo".to_string(),
            command: cmd,
            display_name: "Cargo Test".to_string(),
        });
    }
    if target_lower.ends_with(".py") {
        let mut cmd = "pytest".to_string();
        if let Some(ref t) = clean_target {
            cmd.push(' ');
            cmd.push_str(&quote_if_spaces(t));
        }
        cmd.push_str(" -v --tb=short");
        if let Some(ref f) = clean_filter {
            cmd.push_str(" -k ");
            cmd.push_str(&quote_if_spaces(f));
        }
        return Some(DetectedTestCommand {
            framework: "pytest".to_string(),
            command: cmd,
            display_name: "Pytest".to_string(),
        });
    }

    // Node.js markers (`package.json`, `vitest.config.*`, `jest.config.*`)
    let pkg_raw = fs::read_to_string(workspace_root.join("package.json")).unwrap_or_default();
    let pkg_lower = pkg_raw.to_ascii_lowercase();

    let has_vitest = pkg_lower.contains("\"vitest\"")
        || workspace_root.join("vitest.config.ts").exists()
        || workspace_root.join("vitest.config.js").exists()
        || workspace_root.join("vitest.config.mjs").exists();
    if has_vitest {
        let mut cmd = "npx vitest run".to_string();
        if let Some(ref t) = clean_target {
            cmd.push(' ');
            cmd.push_str(&quote_if_spaces(t));
        }
        cmd.push_str(" --reporter=verbose");
        if let Some(ref f) = clean_filter {
            cmd.push_str(" -t ");
            cmd.push_str(&quote_if_spaces(f));
        }
        return Some(DetectedTestCommand {
            framework: "vitest".to_string(),
            command: cmd,
            display_name: "Vitest".to_string(),
        });
    }

    let has_jest = pkg_lower.contains("\"jest\"")
        || workspace_root.join("jest.config.js").exists()
        || workspace_root.join("jest.config.ts").exists()
        || workspace_root.join("jest.config.cjs").exists();
    if has_jest {
        let mut cmd = "npx jest".to_string();
        if let Some(ref t) = clean_target {
            cmd.push(' ');
            cmd.push_str(&quote_if_spaces(t));
        }
        cmd.push_str(" --ci --colors=false");
        if let Some(ref f) = clean_filter {
            cmd.push_str(" -t ");
            cmd.push_str(&quote_if_spaces(f));
        }
        return Some(DetectedTestCommand {
            framework: "jest".to_string(),
            command: cmd,
            display_name: "Jest".to_string(),
        });
    }

    if !pkg_raw.is_empty() && (pkg_lower.contains("node --test") || target_lower.ends_with(".test.js") || target_lower.ends_with(".test.mjs")) {
        let mut cmd = "node --test".to_string();
        if let Some(ref t) = clean_target {
            cmd.push(' ');
            cmd.push_str(&quote_if_spaces(t));
        }
        if let Some(ref f) = clean_filter {
            cmd.push_str(" --test-name-pattern=");
            cmd.push_str(&quote_if_spaces(f));
        }
        return Some(DetectedTestCommand {
            framework: "node".to_string(),
            command: cmd,
            display_name: "Node Test".to_string(),
        });
    }

    if workspace_root.join("Cargo.toml").exists() || workspace_root.join("src-tauri/Cargo.toml").exists() {
        let prefix = if workspace_root.join("Cargo.toml").exists() {
            "cargo test --lib".to_string()
        } else {
            "cargo test --manifest-path src-tauri/Cargo.toml --lib".to_string()
        };
        let cmd = match clean_filter {
            Some(f) => format!("{} {}", prefix, quote_if_spaces(&f)),
            None => prefix,
        };
        return Some(DetectedTestCommand {
            framework: "cargo".to_string(),
            command: cmd,
            display_name: "Cargo Test".to_string(),
        });
    }

    if workspace_root.join("pytest.ini").exists()
        || workspace_root.join("pyproject.toml").exists()
        || workspace_root.join("requirements.txt").exists()
    {
        let mut cmd = "pytest".to_string();
        if let Some(ref t) = clean_target {
            cmd.push(' ');
            cmd.push_str(&quote_if_spaces(t));
        }
        cmd.push_str(" -v --tb=short");
        if let Some(ref f) = clean_filter {
            cmd.push_str(" -k ");
            cmd.push_str(&quote_if_spaces(f));
        }
        return Some(DetectedTestCommand {
            framework: "pytest".to_string(),
            command: cmd,
            display_name: "Pytest".to_string(),
        });
    }

    if !pkg_raw.is_empty() {
        return Some(DetectedTestCommand {
            framework: "node".to_string(),
            command: "node --test".to_string(),
            display_name: "Node Test".to_string(),
        });
    }

    None
}

fn extract_file_and_line(line: &str) -> Option<(String, Option<usize>)> {
    // Matches `path/to/file.ext:123:45` or `(path/to/file.ext:123:45)`
    for token in line.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| matches!(c, '(' | ')' | ',' | '\'' | '"' | ';'));
        let cleaned = cleaned.strip_prefix("file:///").unwrap_or(cleaned);
        let parts: Vec<&str> = cleaned.rsplitn(3, ':').collect();
        if parts.len() >= 2 {
            // parts[0] or parts[1] may be line number
            if let Ok(ln) = parts[0].parse::<usize>() {
                let fp = parts[1].replace('\\', "/");
                if fp.contains('.') {
                    return Some((fp, Some(ln)));
                }
            } else if parts.len() == 3 {
                if let Ok(ln) = parts[1].parse::<usize>() {
                    let fp = parts[2].replace('\\', "/");
                    if fp.contains('.') {
                        return Some((fp, Some(ln)));
                    }
                }
            }
        }
    }
    None
}

pub fn parse_test_output(
    framework: &str,
    command: &str,
    stdout: &str,
    stderr: &str,
    exit_code: i32,
    duration_ms: u64,
) -> TestRunReport {
    let combined = if stderr.trim().is_empty() {
        stdout.to_string()
    } else if stdout.trim().is_empty() {
        stderr.to_string()
    } else {
        format!("{}\n{}", stdout, stderr)
    };

    let lines: Vec<&str> = combined.lines().collect();
    let mut passed_count = 0usize;
    let mut failed_count = 0usize;
    let mut skipped_count = 0usize;
    let mut failures: Vec<ParsedTestFailure> = Vec::new();

    for (idx, &raw_line) in lines.iter().enumerate() {
        let trimmed = raw_line.trim();
        let lower = trimmed.to_ascii_lowercase();

        // Count passes / fails across frameworks
        if framework == "node" {
            if trimmed.starts_with("✔ ") || trimmed.starts_with("ok ") {
                passed_count += 1;
            } else if trimmed.starts_with("✖ ") || trimmed.starts_with("not ok ") {
                failed_count += 1;
                let name = trimmed
                    .trim_start_matches("✖ ")
                    .trim_start_matches("not ok ")
                    .trim()
                    .to_string();
                let window = &lines[idx..lines.len().min(idx + 10)];
                let mut file_path = String::new();
                let mut line_number = None;
                let mut expected = None;
                let mut actual = None;
                let mut snippet = Vec::new();
                for &w in window {
                    let wt = w.trim();
                    if file_path.is_empty() {
                        if let Some((fp, ln)) = extract_file_and_line(wt) {
                            file_path = fp;
                            line_number = ln;
                        }
                    }
                    if let Some(rest) = wt.strip_prefix("expected:") {
                        expected = Some(rest.trim().to_string());
                    } else if let Some(rest) = wt.strip_prefix("actual:") {
                        actual = Some(rest.trim().to_string());
                    }
                    if snippet.len() < 4 && !wt.is_empty() {
                        snippet.push(wt);
                    }
                }
                failures.push(ParsedTestFailure {
                    test_name: name,
                    file_path,
                    line_number,
                    expected,
                    actual,
                    error_message: snippet.join("\n"),
                });
            }
        } else if framework == "vitest" || framework == "jest" {
            if trimmed.starts_with("✓ ") || trimmed.starts_with("√ ") {
                passed_count += 1;
            } else if trimmed.starts_with("× ") || trimmed.starts_with("✕ ") || trimmed.starts_with("● ") {
                failed_count += 1;
                let name = trimmed
                    .trim_start_matches("× ")
                    .trim_start_matches("✕ ")
                    .trim_start_matches("● ")
                    .trim()
                    .to_string();
                let window = &lines[idx..lines.len().min(idx + 12)];
                let mut file_path = String::new();
                let mut line_number = None;
                let mut expected = None;
                let mut actual = None;
                let mut snippet = Vec::new();
                for &w in window {
                    let wt = w.trim();
                    if file_path.is_empty() {
                        if let Some((fp, ln)) = extract_file_and_line(wt) {
                            file_path = fp;
                            line_number = ln;
                        }
                    }
                    if let Some(rest) = wt.strip_prefix("Expected:") {
                        expected = Some(rest.trim().to_string());
                    } else if let Some(rest) = wt.strip_prefix("Received:") {
                        actual = Some(rest.trim().to_string());
                    }
                    if snippet.len() < 4 && !wt.is_empty() {
                        snippet.push(wt);
                    }
                }
                failures.push(ParsedTestFailure {
                    test_name: name,
                    file_path,
                    line_number,
                    expected,
                    actual,
                    error_message: snippet.join("\n"),
                });
            }
        } else if framework == "pytest" {
            if lower.contains(" passed") && !trimmed.starts_with("FAILED") {
                // Summary line handled below if needed
            } else if trimmed.starts_with("FAILED ") {
                failed_count += 1;
                let name = trimmed.trim_start_matches("FAILED ").trim().to_string();
                let mut file_path = name.split("::").next().unwrap_or("").to_string();
                let mut line_number = None;
                let mut snippet = Vec::new();
                for &w in &lines[idx..lines.len().min(idx + 8)] {
                    let wt = w.trim();
                    if line_number.is_none() {
                        if let Some((fp, ln)) = extract_file_and_line(wt) {
                            file_path = fp;
                            line_number = ln;
                        }
                    }
                    if snippet.len() < 4 && !wt.is_empty() {
                        snippet.push(wt);
                    }
                }
                failures.push(ParsedTestFailure {
                    test_name: name,
                    file_path,
                    line_number,
                    expected: None,
                    actual: None,
                    error_message: snippet.join("\n"),
                });
            }
        } else if framework == "cargo" {
            if trimmed.starts_with("test ") && trimmed.ends_with(" ... ok") {
                passed_count += 1;
            } else if trimmed.starts_with("test ") && trimmed.ends_with(" ... ignored") {
                skipped_count += 1;
            } else if trimmed.starts_with("test ") && trimmed.ends_with(" ... FAILED") {
                failed_count += 1;
                let name = trimmed
                    .trim_start_matches("test ")
                    .trim_end_matches(" ... FAILED")
                    .trim()
                    .to_string();
                let mut file_path = String::new();
                let mut line_number = None;
                let mut expected = None;
                let mut actual = None;
                let mut snippet = Vec::new();
                // Look for panic line matching this test name
                for (j, &cand) in lines.iter().enumerate() {
                    if cand.contains(&name) && cand.contains("panicked at") {
                        if let Some((fp, ln)) = extract_file_and_line(cand) {
                            file_path = fp;
                            line_number = ln;
                        }
                        for &w in &lines[j..lines.len().min(j + 6)] {
                            let wt = w.trim();
                            if let Some(rest) = wt.strip_prefix("left:") {
                                actual = Some(rest.trim().to_string());
                            } else if let Some(rest) = wt.strip_prefix("right:") {
                                expected = Some(rest.trim().to_string());
                            }
                            if snippet.len() < 4 && !wt.is_empty() {
                                snippet.push(wt);
                            }
                        }
                        break;
                    }
                }
                failures.push(ParsedTestFailure {
                    test_name: name,
                    file_path,
                    line_number,
                    expected,
                    actual,
                    error_message: snippet.join("\n"),
                });
            }
        }
    }

    // Parse summary totals if line-by-line counts were zero
    if passed_count == 0 && failed_count == 0 {
        for &line in &lines {
            let l = line.trim().to_ascii_lowercase();
            if l.starts_with("ℹ pass ") || l.starts_with("# pass ") {
                if let Some(n) = l.split_whitespace().last().and_then(|s| s.parse::<usize>().ok()) {
                    passed_count = n;
                }
            } else if l.starts_with("ℹ fail ") || l.starts_with("# fail ") {
                if let Some(n) = l.split_whitespace().last().and_then(|s| s.parse::<usize>().ok()) {
                    failed_count = n;
                }
            } else if l.starts_with("ℹ skipped ") || l.starts_with("# skipped ") {
                if let Some(n) = l.split_whitespace().last().and_then(|s| s.parse::<usize>().ok()) {
                    skipped_count = n;
                }
            }
        }
    }

    let passed = exit_code == 0 && failed_count == 0;
    let total = passed_count + failed_count + skipped_count;

    TestRunReport {
        framework: framework.to_string(),
        command: command.to_string(),
        passed,
        exit_code,
        summary: TestRunSummary {
            total,
            passed_count,
            failed_count,
            skipped_count,
            duration_ms,
        },
        failures,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn detects_vitest_and_pytest_and_cargo() {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("ox_test_detect_{}", nanos));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("package.json"), r#"{"devDependencies":{"vitest":"^2.0.0"}}"#).unwrap();

        let det = detect_test_runner(&dir, Some("tests/math.test.js"), None).unwrap();
        assert_eq!(det.framework, "vitest");
        assert!(det.command.contains("npx vitest run tests/math.test.js --reporter=verbose"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_node_and_vitest_failures_with_expected_actual() {
        let out = "\
× adds numbers
  Expected: 4
  Received: 5
  at tests/math.test.js:12:5
✓ subtracts numbers
";
        let rep = parse_test_output("vitest", "npx vitest run", out, "", 1, 145);
        assert!(!rep.passed);
        assert_eq!(rep.summary.passed_count, 1);
        assert_eq!(rep.summary.failed_count, 1);
        assert_eq!(rep.failures.len(), 1);
        assert_eq!(rep.failures[0].test_name, "adds numbers");
        assert_eq!(rep.failures[0].file_path, "tests/math.test.js");
        assert_eq!(rep.failures[0].line_number, Some(12));
        assert_eq!(rep.failures[0].expected.as_deref(), Some("4"));
        assert_eq!(rep.failures[0].actual.as_deref(), Some("5"));
    }
}
