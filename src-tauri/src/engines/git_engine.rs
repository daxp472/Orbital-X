use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitChangedFileStats {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub insertions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitChangeAnalysis {
    pub branch: String,
    pub files: Vec<GitChangedFileStats>,
    pub total_insertions: usize,
    pub total_deletions: usize,
    pub suggested_type: String,
    pub suggested_scope: Option<String>,
    pub suggested_message: String,
    pub secret_warnings: Vec<String>,
    pub oversized_warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitCommitResult {
    pub commit_hash: String,
    pub branch: String,
    pub summary: String,
    pub files_committed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitWorktreeInfo {
    pub path: String,
    pub branch: String,
    pub head: String,
    pub is_main: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrBriefOutput {
    pub branch: String,
    pub base_branch: String,
    pub title: String,
    pub markdown_body: String,
    pub commit_count: usize,
    pub files_changed: usize,
}

fn run_git(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(root);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let out = cmd
        .output()
        .map_err(|e| format!("Failed to spawn git: {}", e))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if out.status.success() {
        Ok(stdout)
    } else {
        Err(if stderr.trim().is_empty() {
            stdout
        } else {
            stderr.trim().to_string()
        })
    }
}

pub fn scan_diff_for_secrets(diff_text: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    let patterns: &[(&str, &str)] = &[
        ("sk-", "Potential OpenAI/Anthropic API key (`sk-...`)"),
        ("AIza", "Potential Google API key (`AIza...`)"),
        ("ghp_", "Potential GitHub Personal Access Token (`ghp_...`)"),
        ("AKIA", "Potential AWS Access Key (`AKIA...`)"),
    ];
    for line in diff_text.lines() {
        if !line.starts_with('+') || line.starts_with("+++") {
            continue;
        }
        for (prefix, desc) in patterns {
            if let Some(pos) = line.find(prefix) {
                let rest = &line[pos + prefix.len()..];
                let token_len = rest
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                    .count();
                if token_len >= 16 && !warnings.iter().any(|w: &String| w == desc) {
                    warnings.push((*desc).to_string());
                }
            }
        }
    }
    warnings
}

fn infer_commit_type_and_scope(files: &[GitChangedFileStats]) -> (String, Option<String>) {
    if files.is_empty() {
        return ("chore".to_string(), None);
    }
    let all_tests = files
        .iter()
        .all(|f| f.path.contains("test") || f.path.contains("spec"));
    let all_docs = files
        .iter()
        .all(|f| f.path.ends_with(".md") || f.path.starts_with("docs/"));
    let has_added = files.iter().any(|f| f.status == "A" || f.status == "??");

    let ctype = if all_tests {
        "test"
    } else if all_docs {
        "docs"
    } else if has_added {
        "feat"
    } else {
        "fix"
    };

    let scope = files.first().and_then(|f| {
        let p = f.path.replace('\\', "/");
        if p.contains("src-tauri/src/engines") {
            Some("engines".to_string())
        } else if p.contains("src-tauri/src/vfs") {
            Some("vfs".to_string())
        } else if p.contains("src/js/editor") {
            Some("editor".to_string())
        } else if p.contains("src/js/agent") {
            Some("agent".to_string())
        } else if p.starts_with("docs/") {
            Some("docs".to_string())
        } else {
            p.split('/').next().map(|s| s.to_string())
        }
    });

    (ctype.to_string(), scope)
}

pub fn format_conventional_commit(
    ctype: &str,
    scope: Option<&str>,
    files: &[GitChangedFileStats],
) -> String {
    let header_scope = scope
        .filter(|s| !s.is_empty())
        .map(|s| format!("({})", s))
        .unwrap_or_default();
    let count = files.len();
    let primary = files
        .first()
        .map(|f| f.path.split('/').last().unwrap_or(&f.path))
        .unwrap_or("workspace");
    let summary = if count <= 1 {
        format!("update {}", primary)
    } else {
        format!("update {} and {} other file(s)", primary, count - 1)
    };
    format!("{}{}: {}", ctype, header_scope, summary)
}

pub fn analyze_git_changes(root: &Path) -> Result<GitChangeAnalysis, String> {
    let branch = run_git(root, &["branch", "--show-current"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "HEAD".to_string());

    let porcelain = run_git(root, &["status", "--porcelain"])?;
    let mut numstat_map: HashMap<String, (usize, usize)> = HashMap::new();

    for diff_args in [&["diff", "--numstat"][..], &["diff", "--cached", "--numstat"][..]] {
        if let Ok(ns) = run_git(root, diff_args) {
            for line in ns.lines() {
                let parts: Vec<&str> = line.split('\t').collect();
                if parts.len() >= 3 {
                    let ins = parts[0].parse::<usize>().unwrap_or(0);
                    let del = parts[1].parse::<usize>().unwrap_or(0);
                    let path = parts[2].replace('\\', "/");
                    let entry = numstat_map.entry(path).or_insert((0, 0));
                    entry.0 += ins;
                    entry.1 += del;
                }
            }
        }
    }

    let mut files = Vec::new();
    let mut total_insertions = 0;
    let mut total_deletions = 0;
    let mut oversized_warnings = Vec::new();

    for line in porcelain.lines() {
        if line.len() < 4 {
            continue;
        }
        let xy = &line[..2];
        let raw_path = line[3..].trim().trim_matches('"').replace('\\', "/");
        let staged = !xy.starts_with(' ') && !xy.starts_with('?');
        let status = if xy == "??" {
            "??".to_string()
        } else {
            xy.trim().to_string()
        };
        let (ins, del) = numstat_map.get(&raw_path).copied().unwrap_or((0, 0));
        total_insertions += ins;
        total_deletions += del;

        let full_p = root.join(&raw_path);
        if let Ok(meta) = std::fs::metadata(&full_p) {
            if meta.len() > 5 * 1024 * 1024 {
                oversized_warnings.push(format!(
                    "{} ({:.1} MB > 5 MB)",
                    raw_path,
                    meta.len() as f64 / (1024.0 * 1024.0)
                ));
            }
        }

        files.push(GitChangedFileStats {
            path: raw_path,
            status,
            staged,
            insertions: ins,
            deletions: del,
        });
    }

    let unstaged_diff = run_git(root, &["diff"]).unwrap_or_default();
    let cached_diff = run_git(root, &["diff", "--cached"]).unwrap_or_default();
    let mut secret_warnings = scan_diff_for_secrets(&unstaged_diff);
    for w in scan_diff_for_secrets(&cached_diff) {
        if !secret_warnings.contains(&w) {
            secret_warnings.push(w);
        }
    }

    let (suggested_type, suggested_scope) = infer_commit_type_and_scope(&files);
    let suggested_message =
        format_conventional_commit(&suggested_type, suggested_scope.as_deref(), &files);

    Ok(GitChangeAnalysis {
        branch,
        files,
        total_insertions,
        total_deletions,
        suggested_type,
        suggested_scope,
        suggested_message,
        secret_warnings,
        oversized_warnings,
    })
}

pub fn smart_git_commit(
    root: &Path,
    message: &str,
    paths: Option<Vec<String>>,
    allow_secrets: bool,
) -> Result<GitCommitResult, String> {
    let trimmed_msg = message.trim();
    if trimmed_msg.is_empty() {
        return Err("Commit message cannot be empty.".to_string());
    }

    let analysis = analyze_git_changes(root)?;
    if analysis.files.is_empty() {
        return Err("No modified or untracked files to commit.".to_string());
    }
    if !allow_secrets && !analysis.secret_warnings.is_empty() {
        return Err(format!(
            "Commit blocked by Secret Guard: {}",
            analysis.secret_warnings.join("; ")
        ));
    }

    if let Some(ref specific) = paths {
        if !specific.is_empty() {
            let mut args = vec!["add", "--"];
            let refs: Vec<&str> = specific.iter().map(|s| s.as_str()).collect();
            args.extend(refs);
            run_git(root, &args)?;
        } else {
            run_git(root, &["add", "-A"])?;
        }
    } else {
        run_git(root, &["add", "-A"])?;
    }

    run_git(root, &["commit", "-m", trimmed_msg])?;
    let commit_hash = run_git(root, &["rev-parse", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    Ok(GitCommitResult {
        commit_hash,
        branch: analysis.branch,
        summary: trimmed_msg.lines().next().unwrap_or(trimmed_msg).to_string(),
        files_committed: paths.map(|p| p.len()).unwrap_or(analysis.files.len()),
    })
}

pub fn sanitize_worktree_slug(raw: &str) -> String {
    let s: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = s.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "agent-task".to_string()
    } else {
        trimmed
    }
}

pub fn create_agent_worktree(root: &Path, slug: &str) -> Result<GitWorktreeInfo, String> {
    let clean_slug = sanitize_worktree_slug(slug);
    let wt_dir_name = format!("orbital-wt-{}", clean_slug);
    let wt_path: PathBuf = root
        .parent()
        .unwrap_or(root)
        .join(&wt_dir_name);
    let wt_path_str = wt_path.to_string_lossy().to_string();
    let branch = format!("orbital/{}", clean_slug);

    run_git(root, &["worktree", "add", &wt_path_str, "-b", &branch])?;
    let head = run_git(&wt_path, &["rev-parse", "--short", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();

    Ok(GitWorktreeInfo {
        path: wt_path_str,
        branch,
        head,
        is_main: false,
    })
}

pub fn list_git_worktrees(root: &Path) -> Result<Vec<GitWorktreeInfo>, String> {
    let raw = run_git(root, &["worktree", "list", "--porcelain"])?;
    let mut list = Vec::new();
    let mut cur_path = String::new();
    let mut cur_head = String::new();
    let mut cur_branch = String::new();

    let flush = |list: &mut Vec<GitWorktreeInfo>, p: &mut String, h: &mut String, b: &mut String, idx: usize| {
        if !p.is_empty() {
            list.push(GitWorktreeInfo {
                path: p.clone(),
                head: h.chars().take(7).collect(),
                branch: b.strip_prefix("refs/heads/").unwrap_or(b).to_string(),
                is_main: idx == 0,
            });
            p.clear();
            h.clear();
            b.clear();
        }
    };

    for line in raw.lines() {
        if line.trim().is_empty() {
            let idx = list.len();
            flush(&mut list, &mut cur_path, &mut cur_head, &mut cur_branch, idx);
        } else if let Some(rest) = line.strip_prefix("worktree ") {
            cur_path = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            cur_head = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("branch ") {
            cur_branch = rest.trim().to_string();
        }
    }
    let idx = list.len();
    flush(&mut list, &mut cur_path, &mut cur_head, &mut cur_branch, idx);
    Ok(list)
}

pub fn merge_or_cleanup_worktree(
    root: &Path,
    slug_or_path: &str,
    action: &str,
) -> Result<String, String> {
    let worktrees = list_git_worktrees(root)?;
    let target = worktrees.into_iter().find(|w| {
        !w.is_main
            && (w.path.eq_ignore_ascii_case(slug_or_path)
                || w.branch.ends_with(slug_or_path)
                || w.path.ends_with(&format!("orbital-wt-{}", sanitize_worktree_slug(slug_or_path))))
    });
    let Some(wt) = target else {
        return Err(format!("Worktree '{}' not found.", slug_or_path));
    };

    if action == "merge" {
        run_git(root, &["merge", "--no-ff", &wt.branch, "-m", &format!("chore(worktree): merge {}", wt.branch)])?;
    }
    run_git(root, &["worktree", "remove", "--force", &wt.path])?;
    let _ = run_git(root, &["worktree", "prune"]);
    if !wt.branch.is_empty() {
        let _ = run_git(root, &["branch", "-D", &wt.branch]);
    }

    Ok(format!(
        "{} worktree '{}' ({})",
        if action == "merge" { "Merged & removed" } else { "Cleaned up" },
        wt.path,
        wt.branch
    ))
}

pub fn generate_pr_brief(root: &Path, base_branch: Option<&str>) -> Result<PrBriefOutput, String> {
    let branch = run_git(root, &["branch", "--show-current"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "HEAD".to_string());
    let base = base_branch.unwrap_or("main").trim();
    let range = format!("{}..HEAD", base);

    let log_oneline = run_git(root, &["log", &range, "--oneline"]).unwrap_or_default();
    let commits: Vec<&str> = log_oneline.lines().filter(|l| !l.trim().is_empty()).collect();
    let stat = run_git(root, &["diff", "--stat", &range]).unwrap_or_default();

    let title = if let Some(first) = commits.first() {
        first.split_once(' ').map(|(_, msg)| msg.to_string()).unwrap_or_else(|| format!("feat: {}", branch))
    } else {
        format!("feat: {}", branch)
    };

    let commit_bullets = if commits.is_empty() {
        "- Working tree changes ready for review".to_string()
    } else {
        commits.iter().map(|c| format!("- {}", c)).collect::<Vec<_>>().join("\n")
    };

    let files_changed = stat.lines().filter(|l| l.contains('|')).count();
    let markdown_body = format!(
        "## Summary\nBranch `{}` → `{}` ({} commit(s), {} file(s) touched).\n\n## Commits\n{}\n\n## Diff Summary\n```text\n{}\n```\n\n## Verification Checklist\n- [ ] `cargo check --manifest-path src-tauri/Cargo.toml` passes\n- [ ] `npm run build` passes\n- [ ] Project tests pass via `run_project_tests`\n",
        branch,
        base,
        commits.len(),
        files_changed,
        commit_bullets,
        stat.trim()
    );

    Ok(PrBriefOutput {
        branch,
        base_branch: base.to_string(),
        title,
        markdown_body,
        commit_count: commits.len(),
        files_changed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_secrets_in_added_diff_lines_only() {
        let diff = "\
-const old = 'sk-1234567890abcdef123456';
+const liveKey = 'sk-abcdef1234567890abcdef';
";
        let warnings = scan_diff_for_secrets(diff);
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("sk-..."));
    }

    #[test]
    fn formats_conventional_commit_with_scope() {
        let files = vec![GitChangedFileStats {
            path: "src-tauri/src/engines/git_engine.rs".into(),
            status: "A".into(),
            staged: false,
            insertions: 120,
            deletions: 0,
        }];
        let (ctype, scope) = infer_commit_type_and_scope(&files);
        assert_eq!(ctype, "feat");
        assert_eq!(scope.as_deref(), Some("engines"));
        let msg = format_conventional_commit(&ctype, scope.as_deref(), &files);
        assert_eq!(msg, "feat(engines): update git_engine.rs");
    }

    #[test]
    fn sanitizes_worktree_slugs_safely() {
        assert_eq!(sanitize_worktree_slug("Feat/Refactor Auth!"), "feat-refactor-auth");
    }
}
