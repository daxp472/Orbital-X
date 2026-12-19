use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskItemInput {
    pub id: String,
    pub label: String,
    pub status: String,
    #[serde(default)]
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskReconcileOutput {
    pub updated_ids: Vec<String>,
    pub recommend_build_check: bool,
    pub summary: String,
}

fn norm_path(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_ascii_lowercase()
}

/// Reconciles pending/in_progress plan items against VFS/disk modified files
/// so completed deliverables do not trigger false "Execution Blocked" banners.
pub fn reconcile_tasks_with_files(
    modified_files: &[String],
    tasks: &[TaskItemInput],
) -> TaskReconcileOutput {
    if modified_files.is_empty() || tasks.is_empty() {
        return TaskReconcileOutput {
            updated_ids: Vec::new(),
            recommend_build_check: modified_files.len() >= 2,
            summary: "No pending task reconciliation needed.".to_string(),
        };
    }

    let written_norms: Vec<String> = modified_files.iter().map(|f| norm_path(f)).collect();
    let mut updated_ids = Vec::new();

    for task in tasks {
        if task.status != "pending" && task.status != "in_progress" {
            continue;
        }
        let matches = if task.files.is_empty() {
            true
        } else {
            task.files.iter().any(|tf| {
                let n = norm_path(tf);
                written_norms
                    .iter()
                    .any(|wf| wf == &n || wf.ends_with(&format!("/{}", n)) || n.ends_with(&format!("/{}", wf)))
            })
        };
        if matches {
            updated_ids.push(task.id.clone());
        }
    }

    let recommend_build_check = modified_files.len() >= 2;
    let summary = format!(
        "Reconciled {} task(s) across {} modified file(s).",
        updated_ids.len(),
        modified_files.len()
    );

    TaskReconcileOutput {
        updated_ids,
        recommend_build_check,
        summary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconciles_matching_and_unscoped_tasks() {
        let out = reconcile_tasks_with_files(
            &["backend/server.js".to_string(), "backend/routes.js".to_string()],
            &[TaskItemInput {
                id: "t1".to_string(),
                label: "Update server".to_string(),
                status: "in_progress".to_string(),
                files: vec!["server.js".to_string()],
            }],
        );
        assert_eq!(out.updated_ids, vec!["t1"]);
        assert!(out.recommend_build_check);
    }
}
