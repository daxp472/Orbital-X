//! Orbital X — Deterministic Plan-Execute-Verify-Heal State Machine
//!
//! Coordinates execution phases atop `SpecTreeEngine`'s dependency-ordered Task DAG:
//!   `Idle` -> `Planning` -> `ExecutingReadyNodes` -> `VerifyingLspAndTests` -> (`HealingFailures` | `Completed` | `Halted`)
//!
//! Guarantees dependency order, verification proofs before node completion, and bounded
//! retry budgets for local-model self-healing.

use crate::engines::spec_tree_engine::{
    SpecTreeEngine, TaskDag, TaskDagNode, TaskNodeStatus, TaskVerificationProof,
};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_HEAL_RETRIES_PER_NODE: u32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestratorPhase {
    Idle,
    Planning,
    ExecutingReadyNodes,
    VerifyingLspAndTests,
    HealingFailures,
    Completed,
    Halted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorTransition {
    pub from: OrchestratorPhase,
    pub to: OrchestratorPhase,
    pub reason: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorStateSnapshot {
    pub phase: OrchestratorPhase,
    pub active_node_id: Option<String>,
    pub ready_node_ids: Vec<String>,
    pub completed_count: usize,
    pub total_count: usize,
    pub heal_attempts: u32,
    pub last_transition_reason: String,
    pub transitions: Vec<OrchestratorTransition>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Default)]
pub struct OrchestratorEngine {
    phase: OrchestratorPhase,
    active_node_id: Option<String>,
    heal_attempts: u32,
    last_transition_reason: String,
    transitions: Vec<OrchestratorTransition>,
}

impl Default for OrchestratorPhase {
    fn default() -> Self {
        OrchestratorPhase::Idle
    }
}

impl OrchestratorEngine {
    pub fn new() -> Self {
        Self::default()
    }

    fn transition_to(&mut self, next: OrchestratorPhase, reason: impl Into<String>) {
        let r = reason.into();
        let entry = OrchestratorTransition {
            from: self.phase,
            to: next,
            reason: r.clone(),
            timestamp_ms: now_ms(),
        };
        if self.transitions.len() >= 128 {
            self.transitions.remove(0);
        }
        self.transitions.push(entry);
        self.phase = next;
        self.last_transition_reason = r;
    }

    pub fn begin_planning(&mut self, goal: &str) {
        self.heal_attempts = 0;
        self.active_node_id = None;
        self.transition_to(
            OrchestratorPhase::Planning,
            format!("Decomposing goal into DAG: {}", goal.chars().take(80).collect::<String>()),
        );
    }

    /// Selects the next ready DAG node whose dependencies are 100% completed and
    /// moves it into `InProgress`, advancing the state machine cleanly.
    pub fn start_next_ready_node(&mut self, spec_tree: &mut SpecTreeEngine) -> Result<Option<TaskDagNode>, String> {
        let ready = spec_tree.ready_nodes();
        let Some(next_node) = ready.first().cloned() else {
            let dag_opt = spec_tree.snapshot().active_dag;
            if let Some(dag) = dag_opt {
                let all_done = !dag.nodes.is_empty()
                    && dag.nodes.iter().all(|n| n.status == TaskNodeStatus::Completed);
                if all_done {
                    self.active_node_id = None;
                    self.transition_to(OrchestratorPhase::Completed, "All DAG nodes verified complete");
                } else if dag.nodes.iter().any(|n| n.status == TaskNodeStatus::Failed) {
                    self.transition_to(OrchestratorPhase::Halted, "Remaining DAG nodes blocked by failed dependency");
                }
            }
            return Ok(None);
        };

        spec_tree.update_task_status(&next_node.id, TaskNodeStatus::InProgress, None, None)?;
        self.active_node_id = Some(next_node.id.clone());
        self.transition_to(
            OrchestratorPhase::ExecutingReadyNodes,
            format!("Executing ready node '{}' ({:?})", next_node.title, next_node.layer),
        );
        Ok(Some(next_node))
    }

    pub fn enter_verification(&mut self, spec_tree: &mut SpecTreeEngine, node_id: &str) -> Result<Option<TaskDag>, String> {
        self.transition_to(
            OrchestratorPhase::VerifyingLspAndTests,
            format!("Verifying LSP & test suite for '{}'", node_id),
        );
        spec_tree.update_task_status(node_id, TaskNodeStatus::Verifying, None, None)
    }

    /// Completes a DAG node only when verification proof passes (`lsp_errors == 0` unless explicitly waived),
    /// or enters `HealingFailures` with bounded retry budget.
    pub fn record_verification_outcome(
        &mut self,
        spec_tree: &mut SpecTreeEngine,
        node_id: &str,
        lsp_errors: usize,
        test_summary: Option<String>,
        tests_passed: bool,
        diff_hash: Option<String>,
    ) -> Result<OrchestratorStateSnapshot, String> {
        if lsp_errors == 0 && tests_passed {
            let proof = TaskVerificationProof {
                lsp_errors,
                test_pass_summary: test_summary,
                diff_hash,
                verified_at_ms: now_ms(),
            };
            spec_tree.update_task_status(node_id, TaskNodeStatus::Completed, Some(proof), None)?;
            self.active_node_id = None;

            let snap = spec_tree.snapshot();
            let all_done = snap
                .active_dag
                .as_ref()
                .map(|d| !d.nodes.is_empty() && d.nodes.iter().all(|n| n.status == TaskNodeStatus::Completed))
                .unwrap_or(false);
            if all_done {
                self.transition_to(OrchestratorPhase::Completed, format!("Verified '{}' — DAG 100% complete", node_id));
            } else {
                self.transition_to(OrchestratorPhase::ExecutingReadyNodes, format!("Verified '{}' — ready for next DAG node", node_id));
            }
        } else {
            let reason = format!(
                "Verification failed on '{}': lsp_errors={}, tests_passed={} ({})",
                node_id,
                lsp_errors,
                tests_passed,
                test_summary.as_deref().unwrap_or("no test summary")
            );
            let proof = TaskVerificationProof {
                lsp_errors,
                test_pass_summary: test_summary,
                diff_hash,
                verified_at_ms: now_ms(),
            };
            spec_tree.update_task_status(node_id, TaskNodeStatus::Failed, Some(proof), Some(reason.clone()))?;

            let retries = spec_tree
                .snapshot()
                .active_dag
                .and_then(|d| d.nodes.into_iter().find(|n| n.id == node_id))
                .map(|n| n.retries)
                .unwrap_or(MAX_HEAL_RETRIES_PER_NODE);

            if retries <= MAX_HEAL_RETRIES_PER_NODE {
                self.heal_attempts += 1;
                self.transition_to(OrchestratorPhase::HealingFailures, reason);
            } else {
                self.transition_to(
                    OrchestratorPhase::Halted,
                    format!("Retry budget ({}) exhausted on '{}'", MAX_HEAL_RETRIES_PER_NODE, node_id),
                );
            }
        }
        Ok(self.snapshot(spec_tree))
    }

    pub fn snapshot(&self, spec_tree: &SpecTreeEngine) -> OrchestratorStateSnapshot {
        let ready = spec_tree.ready_nodes();
        let dag_opt = spec_tree.snapshot().active_dag;
        let (completed_count, total_count) = dag_opt
            .as_ref()
            .map(|d| {
                let done = d.nodes.iter().filter(|n| n.status == TaskNodeStatus::Completed).count();
                (done, d.nodes.len())
            })
            .unwrap_or((0, 0));

        OrchestratorStateSnapshot {
            phase: self.phase,
            active_node_id: self.active_node_id.clone(),
            ready_node_ids: ready.into_iter().map(|n| n.id).collect(),
            completed_count,
            total_count,
            heal_attempts: self.heal_attempts,
            last_transition_reason: self.last_transition_reason.clone(),
            transitions: self.transitions.clone(),
        }
    }
}
