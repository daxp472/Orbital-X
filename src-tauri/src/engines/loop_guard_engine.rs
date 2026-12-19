use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoopCheckVerdict {
    pub action: String, // "allow" | "pivot" | "halt"
    pub engine_reason: Option<String>,
    pub similarity: Option<f64>,
    pub recovery_prompt: Option<String>,
}

#[derive(Debug, Default)]
pub struct LoopGuardState {
    pub recent_responses: Vec<String>,
    pub tool_call_history: Vec<(String, u64)>,
    pub consecutive_same_tool: usize,
    pub error_counts: HashMap<String, usize>,
}

impl LoopGuardState {
    pub fn reset(&mut self) {
        self.recent_responses.clear();
        self.tool_call_history.clear();
        self.consecutive_same_tool = 0;
        self.error_counts.clear();
    }

    pub fn check_assistant_response(&mut self, text: &str) -> LoopCheckVerdict {
        let normalized = normalize_text(text);
        if normalized.len() < 40 {
            if !normalized.is_empty() {
                self.recent_responses.push(normalized);
            }
            return LoopCheckVerdict {
                action: "allow".to_string(),
                engine_reason: None,
                similarity: None,
                recovery_prompt: None,
            };
        }

        let mut max_sim = 0.0_f64;
        for prev in &self.recent_responses {
            let sim = jaccard_trigram_similarity(prev, &normalized);
            if sim > max_sim {
                max_sim = sim;
            }
        }

        self.recent_responses.push(normalized);
        if self.recent_responses.len() > 8 {
            self.recent_responses.remove(0);
        }

        if max_sim >= 0.80 {
            return LoopCheckVerdict {
                action: "halt".to_string(),
                engine_reason: Some(format!(
                    "[LOOP GUARD ENGINE]: Assistant response similarity {:.0}% >= 80% threshold. Halting duplicate output loop.",
                    max_sim * 100.0
                )),
                similarity: Some(max_sim),
                recovery_prompt: Some(
                    "Your response repeated a previous turn. Stop repeating and either call a new tool or conclude cleanly.".to_string(),
                ),
            };
        }

        LoopCheckVerdict {
            action: "allow".to_string(),
            engine_reason: None,
            similarity: Some(max_sim),
            recovery_prompt: None,
        }
    }

    pub fn check_tool_call(&mut self, tool_name: &str, args_json: &str) -> LoopCheckVerdict {
        let hash = fnv1a_64(&format!("{}::{}", tool_name.trim(), args_json.trim()));
        let key = (tool_name.trim().to_string(), hash);

        if let Some(last) = self.tool_call_history.last() {
            if *last == key {
                self.consecutive_same_tool += 1;
            } else {
                self.consecutive_same_tool = 1;
            }
        } else {
            self.consecutive_same_tool = 1;
        }

        self.tool_call_history.push(key);
        if self.tool_call_history.len() > 32 {
            self.tool_call_history.remove(0);
        }

        if self.consecutive_same_tool >= 2 {
            return LoopCheckVerdict {
                action: "pivot".to_string(),
                engine_reason: Some(format!(
                    "[LOOP GUARD ENGINE]: Duplicate consecutive tool call '{}' detected.",
                    tool_name
                )),
                similarity: None,
                recovery_prompt: Some(format!(
                    "[LOOP GUARD ENGINE]: You already executed '{}' with identical arguments. Proceed to the next step or conclude.",
                    tool_name
                )),
            };
        }

        LoopCheckVerdict {
            action: "allow".to_string(),
            engine_reason: None,
            similarity: None,
            recovery_prompt: None,
        }
    }

    pub fn record_tool_error(
        &mut self,
        tool_name: &str,
        target_path: &str,
        raw_error: &str,
    ) -> LoopCheckVerdict {
        let norm_err = normalize_text(raw_error);
        let err_short: String = norm_err.chars().take(120).collect();
        let scoped_key = format!(
            "{}::{}::{}",
            tool_name.trim(),
            target_path.trim().to_ascii_lowercase(),
            err_short
        );
        let count = self.error_counts.entry(scoped_key).or_insert(0);
        *count += 1;

        if *count >= 2 {
            return LoopCheckVerdict {
                action: "halt".to_string(),
                engine_reason: Some(format!(
                    "[LOOP GUARD ENGINE]: Scoped error breaker tripped after {} identical failures on '{}' ({}).",
                    *count, target_path, tool_name
                )),
                similarity: None,
                recovery_prompt: Some(format!(
                    "Tool '{}' failed {} times on '{}' with the same error. Halting retries to prevent thrashing.",
                    tool_name, *count, target_path
                )),
            };
        }

        LoopCheckVerdict {
            action: "allow".to_string(),
            engine_reason: None,
            similarity: None,
            recovery_prompt: None,
        }
    }
}

fn normalize_text(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

fn jaccard_trigram_similarity(a: &str, b: &str) -> f64 {
    let words_a: Vec<&str> = a.split_whitespace().collect();
    let words_b: Vec<&str> = b.split_whitespace().collect();
    if words_a.is_empty() || words_b.is_empty() {
        return 0.0;
    }

    let make_ngrams = |words: &[&str]| -> HashSet<String> {
        if words.len() < 3 {
            return words.iter().map(|w| (*w).to_string()).collect();
        }
        words
            .windows(3)
            .map(|w| format!("{} {} {}", w[0], w[1], w[2]))
            .collect()
    };

    let set_a = make_ngrams(&words_a);
    let set_b = make_ngrams(&words_b);
    let intersection = set_a.intersection(&set_b).count();
    let union = set_a.union(&set_b).count();
    if union == 0 {
        0.0
    } else {
        intersection as f64 / union as f64
    }
}

fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn halts_on_high_similarity_response() {
        let mut guard = LoopGuardState::default();
        let text = "I have reviewed the patient controller and updated the route handler for creating records cleanly.";
        let v1 = guard.check_assistant_response(text);
        assert_eq!(v1.action, "allow");

        let v2 = guard.check_assistant_response(text);
        assert_eq!(v2.action, "halt");
        assert!(v2.similarity.unwrap_or(0.0) >= 0.80);
    }

    #[test]
    fn pivots_on_duplicate_tool_call() {
        let mut guard = LoopGuardState::default();
        assert_eq!(
            guard.check_tool_call("read_file", r#"{"path":"server.js"}"#).action,
            "allow"
        );
        assert_eq!(
            guard.check_tool_call("read_file", r#"{"path":"server.js"}"#).action,
            "pivot"
        );
    }

    #[test]
    fn halts_on_two_identical_scoped_errors() {
        let mut guard = LoopGuardState::default();
        assert_eq!(
            guard
                .record_tool_error("patch_file", "server.js", "Target snippet not found")
                .action,
            "allow"
        );
        assert_eq!(
            guard
                .record_tool_error("patch_file", "server.js", "Target snippet not found")
                .action,
            "halt"
        );
    }
}
