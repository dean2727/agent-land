//! Cartographer — the mapping engine. Two pure functions:
//!   `classify_tool(taxonomy, tool)` → domain key
//!   `build_passport(taxonomy, manifest)` → { archetype, districts, equipment, tool_domains }
//! Resolution order (docs/architecture.md §3):
//!   exact tool name > glob > mcp server identity > description keywords > default.
use indexmap::{IndexMap, IndexSet};
use serde::Deserialize;
use serde_json::{json, Value};

use alp::parse_mcp_tool_name;

#[derive(Debug, Clone, Deserialize)]
pub struct Taxonomy {
    pub version: u32,
    pub domains: IndexMap<String, Domain>,
    pub rules: Vec<Rule>,
    #[serde(rename = "default")]
    pub default_domain: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Domain {
    pub district: String,
    pub gesture: String,
    pub equipment: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Rule {
    #[serde(rename = "match")]
    pub match_on: RuleMatch,
    pub domain: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RuleMatch {
    pub tool_name: Option<Vec<String>>,
    pub tool_name_glob: Option<Vec<String>>,
    pub mcp_server: Option<Vec<String>>,
    pub description_keywords: Option<Vec<String>>,
}

/// Embedded at compile time; `AGENT_LAND_TAXONOMY=<path>` overrides at startup
/// for taxonomy experiments without a rebuild.
pub fn load_taxonomy() -> Taxonomy {
    let raw = match std::env::var("AGENT_LAND_TAXONOMY") {
        Ok(path) => std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("cannot read AGENT_LAND_TAXONOMY={path}: {e}")),
        Err(_) => include_str!("../taxonomy.json").to_string(),
    };
    serde_json::from_str(&raw).expect("taxonomy is not valid taxonomy JSON")
}

#[derive(Debug, Clone, Default)]
pub struct ToolRef<'a> {
    pub name: &'a str,
    pub mcp_server: Option<&'a str>,
    pub description: Option<&'a str>,
}

/// Case-insensitive wildcard match; `*` matches any run of characters.
fn glob_match(glob: &str, name: &str) -> bool {
    let p: Vec<char> = glob.to_lowercase().chars().collect();
    let t: Vec<char> = name.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut mark) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == t[ti]) && p[pi] != '*' {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Lowercase + collapse non-alphanumeric runs to `_` (server identity normal form).
fn norm_server(s: &str) -> String {
    let mut out = String::new();
    for c in s.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    out
}

/// A rule may name a domain the `domains` table doesn't define (taxonomy drift);
/// graceful ignorance says land in the default domain, never panic.
fn domain_entry<'t>(tax: &'t Taxonomy, domain: &str) -> &'t Domain {
    tax.domains
        .get(domain)
        .unwrap_or_else(|| &tax.domains[tax.default_domain.as_str()])
}

pub fn classify_tool<'t>(tax: &'t Taxonomy, tool: &ToolRef) -> &'t str {
    let mut name = tool.name.to_string();
    let mut server = tool.mcp_server.map(str::to_string);
    if let Some((s, t)) = parse_mcp_tool_name(&name) {
        server = server.or(Some(s));
        name = t;
    }
    let desc = tool.description.unwrap_or("").to_lowercase();
    let server_norm = server.as_deref().map(norm_server);

    let pass = |kind: &str| -> Option<&'t str> {
        for rule in &tax.rules {
            let m = &rule.match_on;
            let hit = match kind {
                "exact" => m
                    .tool_name
                    .as_ref()
                    .is_some_and(|ts| ts.iter().any(|t| t.eq_ignore_ascii_case(&name))),
                "glob" => m
                    .tool_name_glob
                    .as_ref()
                    .is_some_and(|gs| gs.iter().any(|g| glob_match(g, &name))),
                "server" => match &server_norm {
                    Some(sn) => m
                        .mcp_server
                        .as_ref()
                        .is_some_and(|ss| ss.iter().any(|s| sn.contains(&norm_server(s)))),
                    None => false,
                },
                "keywords" => {
                    !desc.is_empty()
                        && m.description_keywords
                            .as_ref()
                            .is_some_and(|ks| ks.iter().any(|k| desc.contains(k.as_str())))
                }
                _ => false,
            };
            if hit {
                return Some(&rule.domain);
            }
        }
        None
    };

    // MCP server identity outranks name globs for MCP tools: the server tells us
    // what the integration *is*; the tool name only tells us the verb.
    let order: &[&str] = if server_norm.is_some() {
        &["exact", "server", "glob", "keywords"]
    } else {
        &["exact", "glob", "keywords"]
    };
    for kind in order {
        if let Some(domain) = pass(kind) {
            return domain;
        }
    }
    &tax.default_domain
}

const ARCHETYPE_KEYWORDS: &[(&str, &[&str])] = &[
    ("smith", &["code", "coding", "build", "ship", "engineer", "develop", "release"]),
    ("scholar", &["research", "retriev", "summar", "analy", "read", "investigate"]),
    ("innkeeper", &["support", "concierge", "conversation", "assist", "help desk", "customer"]),
    ("watchkeeper", &["monitor", "on-call", "oncall", "alert", "ops", "incident", "watch"]),
    ("alchemist", &["data", "pipeline", "etl", "metric", "dashboard"]),
    ("clockwright", &["schedul", "cron", "automat", "recurring"]),
    ("foreman", &["orchestrat", "manager", "coordinat", "dispatch", "fleet"]),
];

pub fn infer_archetype(role: &str) -> &'static str {
    let r = role.to_lowercase();
    for (archetype, keywords) in ARCHETYPE_KEYWORDS {
        if keywords.iter().any(|k| r.contains(k)) {
            return archetype;
        }
    }
    "traveler" // conservative: when unsure, never wrong
}

/// Builds the Passport as a JSON value so the server can store and echo it
/// verbatim (identical wire shape to the Node implementation).
pub fn build_passport(tax: &Taxonomy, manifest: &Value) -> Value {
    let mut tool_domains: IndexMap<String, String> = IndexMap::new();
    let mut districts: IndexSet<String> = IndexSet::new();
    districts.insert("town_square".to_string()); // every citizen may stand before humans
    let mut equipment: Vec<String> = Vec::new();

    // harness.tools: entries may be "Name" or { name, description?, mcp_server? }
    let mut all_tools: Vec<(String, Option<String>, Option<String>)> = Vec::new(); // (name, mcp_server, description)
    if let Some(tools) = manifest.pointer("/harness/tools").and_then(Value::as_array) {
        for t in tools {
            match t {
                Value::String(name) => all_tools.push((name.clone(), None, None)),
                Value::Object(o) => all_tools.push((
                    o.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    o.get("mcp_server").and_then(Value::as_str).map(str::to_string),
                    o.get("description").and_then(Value::as_str).map(str::to_string),
                )),
                _ => {}
            }
        }
    }
    let mcp_servers = manifest
        .pointer("/harness/mcp_servers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for s in &mcp_servers {
        let server = s.get("name").and_then(Value::as_str).unwrap_or("").to_string();
        let tools: Vec<String> = s
            .get("tools")
            .and_then(Value::as_array)
            .map(|ts| ts.iter().filter_map(Value::as_str).map(str::to_string).collect())
            .unwrap_or_default();
        let names = if tools.is_empty() { vec![server.clone()] } else { tools };
        for name in names {
            all_tools.push((name, Some(server.clone()), None));
        }
    }

    for (name, mcp_server, description) in &all_tools {
        let domain = classify_tool(
            tax,
            &ToolRef {
                name,
                mcp_server: mcp_server.as_deref(),
                description: description.as_deref(),
            },
        );
        let key = match mcp_server {
            Some(s) => format!("{s}::{name}"),
            None => name.clone(),
        };
        tool_domains.insert(key, domain.to_string());
        let d = domain_entry(tax, domain);
        districts.insert(d.district.clone());
        if let Some(eq) = &d.equipment {
            if !equipment.contains(eq) {
                equipment.push(eq.clone());
            }
        }
    }

    let archetype = manifest
        .get("archetype_hint")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            infer_archetype(manifest.get("role").and_then(Value::as_str).unwrap_or("")).to_string()
        });
    let mcp_ships: Vec<String> = mcp_servers
        .iter()
        .filter_map(|s| s.get("name").and_then(Value::as_str))
        .map(str::to_string)
        .collect();

    equipment.truncate(4); // max 4 visible items (docs/world-design.md)
    json!({
        "taxonomy_version": tax.version,
        "archetype": archetype,
        "districts": districts.into_iter().collect::<Vec<_>>(),
        "equipment": equipment,
        "mcp_ships": mcp_ships,
        "tool_domains": tool_domains,
    })
}

pub struct DistrictInfo<'t> {
    pub domain: &'t str,
    pub district: &'t str,
    pub gesture: &'t str,
}

pub fn district_for_tool<'t>(
    tax: &'t Taxonomy,
    tool_name: &str,
    mcp_server: Option<&str>,
) -> DistrictInfo<'t> {
    let domain = classify_tool(tax, &ToolRef { name: tool_name, mcp_server, description: None });
    let d = domain_entry(tax, domain);
    DistrictInfo { domain, district: &d.district, gesture: &d.gesture }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tax() -> Taxonomy {
        load_taxonomy()
    }

    #[test]
    fn exact_name_wins() {
        let t = tax();
        assert_eq!(classify_tool(&t, &ToolRef { name: "Bash", ..Default::default() }), "exec");
        assert_eq!(classify_tool(&t, &ToolRef { name: "Read", ..Default::default() }), "files");
    }

    #[test]
    fn mcp_prefixed_names_split_and_use_server_identity() {
        let t = tax();
        // slack server → messaging (send_* glob agrees, but server is what fires first)
        assert_eq!(
            classify_tool(&t, &ToolRef { name: "mcp__slack__send_message", ..Default::default() }),
            "messaging"
        );
        // server identity outranks the glob: read_* alone would say "files",
        // but a github tool is an integration
        assert_eq!(
            classify_tool(&t, &ToolRef { name: "mcp__github__read_issue", ..Default::default() }),
            "integration"
        );
    }

    #[test]
    fn glob_then_keywords_then_default() {
        let t = tax();
        assert_eq!(
            classify_tool(&t, &ToolRef { name: "run_pipeline", ..Default::default() }),
            "exec"
        );
        assert_eq!(
            classify_tool(
                &t,
                &ToolRef {
                    name: "mystery",
                    description: Some("Queries the SQL database"),
                    ..Default::default()
                }
            ),
            "data"
        );
        assert_eq!(
            classify_tool(&t, &ToolRef { name: "totally_novel", ..Default::default() }),
            "unknown"
        );
    }

    #[test]
    fn codex_native_tools_map_to_existing_districts() {
        let t = tax();
        // The Codex adapter emits these names verbatim (packages/adapters/codex);
        // they must land in existing districts, never invent new ones.
        assert_eq!(classify_tool(&t, &ToolRef { name: "shell", ..Default::default() }), "exec");
        assert_eq!(classify_tool(&t, &ToolRef { name: "apply_patch", ..Default::default() }), "files");
        assert_eq!(classify_tool(&t, &ToolRef { name: "web_search", ..Default::default() }), "web");
        for collab in ["spawn_agent", "send_input", "wait", "close_agent"] {
            assert_eq!(
                classify_tool(&t, &ToolRef { name: collab, ..Default::default() }),
                "delegation",
                "collab tool {collab} should map to the guildhall"
            );
        }
    }

    #[test]
    fn archetypes_from_role_text() {
        assert_eq!(infer_archetype("Codes, builds and ships demo software"), "smith");
        assert_eq!(infer_archetype("Watches dashboards and pages on-call"), "watchkeeper");
        assert_eq!(infer_archetype(""), "traveler");
    }

    #[test]
    fn passport_has_town_square_and_caps_equipment() {
        let t = tax();
        let manifest = serde_json::json!({
            "name": "forge-runner",
            "role": "Codes, builds and ships demo software",
            "harness": {
                "tools": [
                    { "name": "Bash" }, { "name": "Read" }, { "name": "WebSearch" },
                    { "name": "Task" }, { "name": "CronCreate" }, "Write"
                ],
                "mcp_servers": [{ "name": "slack", "tools": ["send_message"] }]
            }
        });
        let p = build_passport(&t, &manifest);
        assert_eq!(p["archetype"], "smith");
        let districts: Vec<&str> =
            p["districts"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert!(districts.contains(&"town_square"));
        assert!(districts.contains(&"forge"));
        assert!(districts.contains(&"post_office"));
        assert!(p["equipment"].as_array().unwrap().len() <= 4);
        assert_eq!(p["tool_domains"]["slack::send_message"], "messaging");
        assert_eq!(p["tool_domains"]["Bash"], "exec");
        assert_eq!(p["mcp_ships"], serde_json::json!(["slack"]));
    }
}
