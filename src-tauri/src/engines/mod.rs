pub mod convention_engine;
pub mod git_engine;
pub mod goal_engine;
pub mod index_engine;
pub mod loop_guard_engine;
pub mod memory_graph_engine;
pub mod orchestrator_engine;
pub mod parser_engine;
pub mod quality_engine;
pub mod recovery_engine;
pub mod refactor_engine;
pub mod spec_tree_engine;
pub mod speculative_engine;
pub mod sync_bus;
pub mod test_engine;
pub mod verification_engine;

use serde::{Deserialize, Serialize};
use std::fmt;

use goal_engine::TurnGoalAnchor;
use loop_guard_engine::LoopGuardState;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum EngineError {
    InvalidInput(String),
    IoFailure(String),
    ConventionCollision {
        requested_path: String,
        existing_sibling: String,
        directive: String,
    },
    LoopHalted {
        reason: String,
        similarity: Option<f64>,
    },
    QualityRejected {
        file_path: String,
        directive: String,
    },
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EngineError::InvalidInput(msg) => write!(f, "[ENGINE:INPUT] {}", msg),
            EngineError::IoFailure(msg) => write!(f, "[ENGINE:IO] {}", msg),
            EngineError::ConventionCollision { directive, .. } => write!(f, "{}", directive),
            EngineError::LoopHalted { reason, .. } => write!(f, "[ENGINE:LOOP_GUARD] {}", reason),
            EngineError::QualityRejected { directive, .. } => write!(f, "{}", directive),
        }
    }
}

impl std::error::Error for EngineError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineTrace {
    pub engine_name: String,
    pub stage: String,
    pub decision: String,
    pub reason: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Default)]
pub struct EnginePipelineState {
    pub active_goal: Option<TurnGoalAnchor>,
    pub loop_guard: LoopGuardState,
    pub traces: Vec<EngineTrace>,
}

impl EnginePipelineState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset_for_turn(&mut self, goal: TurnGoalAnchor) {
        self.active_goal = Some(goal);
        self.loop_guard.reset();
        self.traces.clear();
    }

    pub fn push_trace(&mut self, trace: EngineTrace) {
        if self.traces.len() >= 256 {
            self.traces.remove(0);
        }
        self.traces.push(trace);
    }
}
