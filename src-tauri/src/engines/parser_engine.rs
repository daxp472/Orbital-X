use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedFileBlock {
    pub path: String,
    pub content: String,
    pub source: String, // "xml" | "fenced"
}

const CONTROL_TOKENS: &[&str] = &[
    "<|endoftext|>",
    "<|im_end|>",
    "<|im_start|>assistant",
    "<|im_start|>user",
    "<|im_start|>system",
    "<|eot_id|>",
    "<|end_of_text|>",
    "\nHuman:",
    "\nUser:",
    "\nAssistant:",
];

pub fn strip_control_tokens(text: &str) -> String {
    let mut out = text.to_string();
    for tok in CONTROL_TOKENS {
        if out.contains(tok) {
            out = out.replace(tok, "");
        }
    }
    out
}

/// Repairs common JSON formatting defects from local LLMs:
/// trailing commas, unescaped newlines inside string literals, and missing closing braces/brackets.
pub fn repair_malformed_json(raw: &str) -> String {
    let cleaned = strip_control_tokens(raw).trim().to_string();
    if cleaned.is_empty() {
        return "{}".to_string();
    }
    if serde_json::from_str::<serde_json::Value>(&cleaned).is_ok() {
        return cleaned;
    }

    // 1. Escape raw newlines/tabs inside JSON strings
    let mut escaped = String::with_capacity(cleaned.len() + 32);
    let mut in_string = false;
    let mut prev_escape = false;
    for ch in cleaned.chars() {
        if in_string {
            if prev_escape {
                escaped.push(ch);
                prev_escape = false;
                continue;
            }
            if ch == '\\' {
                escaped.push(ch);
                prev_escape = true;
                continue;
            }
            if ch == '"' {
                in_string = false;
                escaped.push(ch);
                continue;
            }
            match ch {
                '\n' => escaped.push_str("\\n"),
                '\r' => escaped.push_str("\\r"),
                '\t' => escaped.push_str("\\t"),
                _ => escaped.push(ch),
            }
        } else {
            if ch == '"' {
                in_string = true;
            }
            escaped.push(ch);
        }
    }

    // 2. Remove trailing commas before `}` or `]`
    let mut no_trailing = String::with_capacity(escaped.len());
    let chars: Vec<char> = escaped.chars().collect();
    let mut i = 0;
    in_string = false;
    prev_escape = false;
    while i < chars.len() {
        let ch = chars[i];
        if in_string {
            no_trailing.push(ch);
            if prev_escape {
                prev_escape = false;
            } else if ch == '\\' {
                prev_escape = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            no_trailing.push(ch);
            i += 1;
            continue;
        }
        if ch == ',' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && (chars[j] == '}' || chars[j] == ']') {
                i += 1;
                continue;
            }
        }
        no_trailing.push(ch);
        i += 1;
    }

    // 3. Close open string and balance `{` / `[`
    if in_string {
        no_trailing.push('"');
    }
    let mut stack: Vec<char> = Vec::new();
    in_string = false;
    prev_escape = false;
    for ch in no_trailing.chars() {
        if in_string {
            if prev_escape {
                prev_escape = false;
            } else if ch == '\\' {
                prev_escape = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' => stack.push('}'),
            '[' => stack.push(']'),
            '}' | ']' => {
                if stack.last() == Some(&ch) {
                    stack.pop();
                }
            }
            _ => {}
        }
    }
    while let Some(closer) = stack.pop() {
        no_trailing.push(closer);
    }

    no_trailing
}

fn looks_like_file_path(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    if trimmed.is_empty() || trimmed.len() > 200 {
        return false;
    }
    if trimmed.contains("://") || trimmed.starts_with("http") {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let has_ext = [
        ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".py", ".rs", ".css", ".scss", ".html",
        ".json", ".toml", ".yaml", ".yml", ".sql", ".md", ".sh", ".env.example",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext));
    has_ext
}

fn parse_path_from_comment_line(line: &str) -> Option<String> {
    let trimmed = line.trim();
    let raw = if let Some(rest) = trimmed.strip_prefix("//") {
        rest.trim()
    } else if let Some(rest) = trimmed.strip_prefix("###") {
        rest.trim()
    } else if let Some(rest) = trimmed.strip_prefix('#') {
        rest.trim()
    } else if let Some(rest) = trimmed.strip_prefix("<!--") {
        rest.trim_end_matches("-->").trim()
    } else if let Some(rest) = trimmed.strip_prefix("/*") {
        rest.trim_end_matches("*/").trim()
    } else {
        return None;
    };

    let candidate = raw
        .strip_prefix("file:")
        .or_else(|| raw.strip_prefix("File:"))
        .or_else(|| raw.strip_prefix("path:"))
        .or_else(|| raw.strip_prefix("Path:"))
        .unwrap_or(raw)
        .trim()
        .trim_matches(|c| c == '`' || c == '"' || c == '\'');

    if looks_like_file_path(candidate) {
        Some(candidate.replace('\\', "/"))
    } else {
        None
    }
}

pub fn extract_file_blocks(text: &str, finish_reason: Option<&str>) -> Vec<ExtractedFileBlock> {
    let cleaned = strip_control_tokens(text);
    let mut blocks = Vec::new();
    let allow_truncated = matches!(finish_reason, Some("length") | Some("max_tokens"));

    // 1. Extract `<file path="...">...</file>` XML tags
    let mut cursor = 0;
    while let Some(rel_start) = cleaned[cursor..].find("<file") {
        let tag_start = cursor + rel_start;
        let Some(rel_gt) = cleaned[tag_start..].find('>') else {
            break;
        };
        let gt_idx = tag_start + rel_gt;
        let open_tag = &cleaned[tag_start..=gt_idx];

        let path_val = extract_attr_value(open_tag, "path");
        let content_start = gt_idx + 1;
        if let Some(rel_close) = cleaned[content_start..].find("</file>") {
            let content_end = content_start + rel_close;
            if let Some(path) = path_val {
                let body = cleaned[content_start..content_end].trim_matches('\n');
                if !body.trim().is_empty() {
                    blocks.push(ExtractedFileBlock {
                        path,
                        content: body.to_string(),
                        source: "xml".to_string(),
                    });
                }
            }
            cursor = content_end + "</file>".len();
        } else if allow_truncated {
            if let Some(path) = path_val {
                let body = cleaned[content_start..].trim_matches('\n');
                if !body.trim().is_empty() {
                    blocks.push(ExtractedFileBlock {
                        path,
                        content: body.to_string(),
                        source: "xml".to_string(),
                    });
                }
            }
            break;
        } else {
            cursor = content_start;
        }
    }

    // 2. Extract fenced markdown code blocks with path comments on the first line
    let lines: Vec<&str> = cleaned.lines().collect();
    let mut idx = 0;
    while idx < lines.len() {
        let line = lines[idx].trim_start();
        if line.starts_with("```") {
            let mut end_idx = idx + 1;
            let mut closed = false;
            while end_idx < lines.len() {
                if lines[end_idx].trim_start().starts_with("```") {
                    closed = true;
                    break;
                }
                end_idx += 1;
            }
            if (closed || allow_truncated) && end_idx > idx + 1 {
                let first_inner = lines[idx + 1];
                if let Some(path) = parse_path_from_comment_line(first_inner) {
                    let body_lines = &lines[idx + 2..end_idx];
                    let content = body_lines.join("\n").trim().to_string();
                    if !content.is_empty()
                        && !blocks
                            .iter()
                            .any(|b| b.path.eq_ignore_ascii_case(&path))
                    {
                        blocks.push(ExtractedFileBlock {
                            path,
                            content,
                            source: "fenced".to_string(),
                        });
                    }
                }
            }
            idx = if closed { end_idx + 1 } else { lines.len() };
            continue;
        }
        idx += 1;
    }

    blocks
}

fn extract_attr_value(tag: &str, attr: &str) -> Option<String> {
    let needle_dq = format!("{}=\"", attr);
    if let Some(pos) = tag.find(&needle_dq) {
        let rest = &tag[pos + needle_dq.len()..];
        if let Some(end) = rest.find('"') {
            return Some(rest[..end].trim().replace('\\', "/"));
        }
    }
    let needle_sq = format!("{}='", attr);
    if let Some(pos) = tag.find(&needle_sq) {
        let rest = &tag[pos + needle_sq.len()..];
        if let Some(end) = rest.find('\'') {
            return Some(rest[..end].trim().replace('\\', "/"));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repairs_malformed_json_with_trailing_comma_and_newline() {
        let raw = "{\"path\":\"src/a.js\",\"content\":\"line1\nline2\",}";
        let fixed = repair_malformed_json(raw);
        let parsed: serde_json::Value = serde_json::from_str(&fixed).unwrap();
        assert_eq!(parsed["path"], "src/a.js");
        assert_eq!(parsed["content"], "line1\nline2");
    }

    #[test]
    fn extracts_fenced_blocks_with_spaces_in_path_and_strips_tokens() {
        let text = "<|endoftext|>\n```js\n// test 1/backend/server.js\nconst express = require('express');\n```";
        let blocks = extract_file_blocks(text, Some("stop"));
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].path, "test 1/backend/server.js");
        assert_eq!(blocks[0].source, "fenced");
    }
}
