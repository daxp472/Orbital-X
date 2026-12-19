use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnGoalAnchor {
    pub turn_id: String,
    pub original_prompt: String,
    pub deliverables: Vec<String>,
    pub interaction_type: String,
    pub execution_mode: String,
    pub locked_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InitTurnGoalOutput {
    pub anchor: TurnGoalAnchor,
    pub mission_anchor_block: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_interaction_type(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("ask") {
        "Ask".to_string()
    } else {
        "Chat".to_string()
    }
}

fn normalize_execution_mode(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower == "agentpro" || lower == "agent_pro" || lower == "pro" {
        "AgentPro".to_string()
    } else if lower == "user" {
        "User".to_string()
    } else {
        "Developer".to_string()
    }
}

/// Extract explicit file paths, API endpoints, or component identifiers from the user's prompt
/// so the immutable mission anchor keeps multi-step runs focused on requested deliverables.
pub fn extract_deliverables(prompt: &str) -> Vec<String> {
    let mut found = BTreeSet::new();
    for token in prompt.split_whitespace() {
        let cleaned = token.trim_matches(|c: char| {
            matches!(
                c,
                '"' | '\'' | '`' | ',' | ';' | '(' | ')' | '[' | ']' | '{' | '}' | ':' | '.'
            )
        });
        if cleaned.len() < 3 || cleaned.len() > 120 {
            continue;
        }
        let has_ext = [
            ".js", ".jsx", ".ts", ".tsx", ".rs", ".py", ".css", ".html", ".json", ".toml", ".md",
            ".sql",
        ]
        .iter()
        .any(|ext| cleaned.to_ascii_lowercase().ends_with(ext));
        let is_route = cleaned.starts_with("/api/") || cleaned.starts_with("/v1/");
        let is_rel_path = (cleaned.contains('/') || cleaned.contains('\\'))
            && !cleaned.starts_with("http://")
            && !cleaned.starts_with("https://");

        if has_ext || is_route || is_rel_path {
            found.insert(cleaned.replace('\\', "/"));
            if found.len() >= 12 {
                break;
            }
        }
    }
    found.into_iter().collect()
}

pub fn init_turn_goal(
    turn_id: &str,
    prompt: &str,
    interaction_type: &str,
    execution_mode: &str,
) -> InitTurnGoalOutput {
    let trimmed_prompt = prompt.trim();
    let compact_prompt: String = if trimmed_prompt.chars().count() > 360 {
        let mut s: String = trimmed_prompt.chars().take(360).collect();
        s.push_str("...");
        s
    } else {
        trimmed_prompt.to_string()
    };

    let anchor = TurnGoalAnchor {
        turn_id: turn_id.trim().to_string(),
        original_prompt: compact_prompt,
        deliverables: extract_deliverables(trimmed_prompt),
        interaction_type: normalize_interaction_type(interaction_type),
        execution_mode: normalize_execution_mode(execution_mode),
        locked_at_ms: now_ms(),
    };

    let mission_anchor_block = build_mission_anchor(&anchor);
    InitTurnGoalOutput {
        anchor,
        mission_anchor_block,
    }
}

pub fn build_mission_anchor(anchor: &TurnGoalAnchor) -> String {
    let deliverables_line = if anchor.deliverables.is_empty() {
        "Deliverables: Complete the user's exact request without unrelated edits.".to_string()
    } else {
        format!("Target Deliverables: {}", anchor.deliverables.join(", "))
    };
    format!(
        "[ACTIVE MISSION ANCHOR]\nTurn: {} | Type: {} | Mode: {}\nPrimary Objective: {}\n{}\nAnti-Drift Rule: Stay strictly scoped to this mission. Do not invent duplicate files or wander into unrelated modules.",
        anchor.turn_id,
        anchor.interaction_type,
        anchor.execution_mode,
        anchor.original_prompt,
        deliverables_line
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_mode_and_extracts_deliverables() {
        let out = init_turn_goal(
            "turn-1",
            "Update controllers/patient.js and /api/patients in server.js",
            "chat",
            "agentpro",
        );
        assert_eq!(out.anchor.interaction_type, "Chat");
        assert_eq!(out.anchor.execution_mode, "AgentPro");
        assert!(out
            .anchor
            .deliverables
            .contains(&"controllers/patient.js".to_string()));
        assert!(out.anchor.deliverables.contains(&"server.js".to_string()));
        assert!(out.mission_anchor_block.contains("[ACTIVE MISSION ANCHOR]"));
    }
}
