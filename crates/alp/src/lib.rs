//! ALP v1 — shared protocol helpers. Contract lives in docs/protocol.md.
use serde_json::Value;

pub const ALP_VERSION: u32 = 1;

pub const EVENT_TYPES: &[&str] = &[
    "session.started",
    "session.ended",
    "agent.status",
    "tool.call.started",
    "tool.call.finished",
    "approval.requested",
    "approval.resolved",
    "delegation.spawned",
    "delegation.returned",
    "message.emitted",
    "log.note",
];

pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed: String = out.trim_matches('-').chars().take(40).collect();
    if trimmed.is_empty() { "agent".to_string() } else { trimmed }
}

pub fn agent_id_for(name: &str) -> String {
    format!("agt_{}", slug(name))
}

/// Light validation: returns a list of problems (empty = acceptable).
/// Unknown types and extra fields pass through by design — emitters may run
/// ahead of renderers (docs/protocol.md §2).
pub fn validate_event(e: &Value) -> Vec<String> {
    let Some(obj) = e.as_object() else {
        return vec!["event is not an object".to_string()];
    };
    let mut problems = Vec::new();
    if !matches!(obj.get("type"), Some(Value::String(_))) {
        problems.push("missing type".to_string());
    }
    if !matches!(obj.get("agent_id"), Some(Value::String(_))) {
        problems.push("missing agent_id".to_string());
    }
    match obj.get("payload") {
        None | Some(Value::Null) | Some(Value::Object(_)) | Some(Value::Array(_)) => {}
        Some(_) => problems.push("payload must be an object".to_string()),
    }
    problems
}

/// Split "mcp__slack__send_message" → ("slack", "send_message").
/// Non-greedy on the server segment, like the JS `/^mcp__(.+?)__(.+)$/`.
pub fn parse_mcp_tool_name(name: &str) -> Option<(String, String)> {
    let rest = name.strip_prefix("mcp__")?;
    // First "__" that leaves a non-empty server before it and tool after it.
    let mut from = 0;
    loop {
        let i = rest[from..].find("__")? + from;
        if i >= 1 {
            let (server, tool) = (&rest[..i], &rest[i + 2..]);
            if tool.is_empty() {
                return None;
            }
            return Some((server.to_string(), tool.to_string()));
        }
        from = i + 1; // "__" at position 0 would make an empty server; scan on
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn slug_matches_js_behavior() {
        assert_eq!(slug("Release Bot!"), "release-bot");
        assert_eq!(slug("  --- "), "agent");
        assert_eq!(slug("A_b.c"), "a-b-c");
        assert_eq!(agent_id_for("forge-runner"), "agt_forge-runner");
    }

    #[test]
    fn validate_flags_missing_fields() {
        assert_eq!(validate_event(&json!("nope")), vec!["event is not an object"]);
        let problems = validate_event(&json!({ "payload": 42 }));
        assert_eq!(problems, vec!["missing type", "missing agent_id", "payload must be an object"]);
        assert!(validate_event(&json!({ "type": "tool.call.started", "agent_id": "agt_x" })).is_empty());
        assert!(validate_event(&json!({ "type": "x.y", "agent_id": "a", "payload": null })).is_empty());
    }

    #[test]
    fn parses_mcp_tool_names() {
        assert_eq!(
            parse_mcp_tool_name("mcp__slack__send_message"),
            Some(("slack".into(), "send_message".into()))
        );
        // non-greedy: first __ after the prefix splits server from tool
        assert_eq!(
            parse_mcp_tool_name("mcp__a__b__c"),
            Some(("a".into(), "b__c".into()))
        );
        assert_eq!(parse_mcp_tool_name("Bash"), None);
        assert_eq!(parse_mcp_tool_name("mcp____x"), None); // empty server segment
        // underscore-leading server, same answer as the JS non-greedy regex
        assert_eq!(
            parse_mcp_tool_name("mcp____x__y"),
            Some(("__x".into(), "y".into()))
        );
    }
}
