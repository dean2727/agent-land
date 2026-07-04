//! Agent Land world model — registry, embodiments, and the event → choreography
//! fold. Pure state machine over JSON events so it is unit-testable without HTTP;
//! `main.rs` wires it to axum + SSE.
//!
//! Identity model: an AGENT is a registered identity (manifest, passport, one
//! house). An EXECUTION of that agent (one session_id) is an EMBODIMENT — its
//! own sprite in the world. Concurrent executions of the same agent are
//! concurrent embodiments; apprentices belong to an embodiment, never to the
//! agent, so parallel sessions can't cross-wire attribution.
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Instant;

use cartographer::{district_for_tool, Taxonomy};
use chrono::{SecondsFormat, Utc};
use indexmap::IndexMap;
use serde_json::{json, Value};
use tokio::sync::broadcast;

pub struct AgentReg {
    pub manifest: Value,
    pub passport: Value,
    pub idx: usize,
}

#[derive(Clone)]
pub struct Embodiment {
    pub agent_id: String,
    pub session_id: String,
    pub ordinal: u32,
    pub at: String,
    pub thinking: bool,
    pub last_ts: Instant,
}

pub struct Apprentice {
    pub parent: String, // sprite id, never an agent id
    pub name: Value,
    pub open: bool,
}

pub struct OpenCall {
    pub agent_id: String,
    pub session_id: String,
    pub sprite: String, // embodiment or apprentice doing the work
    pub tool: Value,
    pub district: String,
    pub gesture: String,
    pub label: Value,
    pub event_id: Value,
}

pub struct World {
    pub id: String,
    pub agents: IndexMap<String, AgentReg>,
    pub embodiments: IndexMap<String, Embodiment>, // sprite_id → embodiment
    pub session_index: HashMap<String, String>,    // "agent|session" → sprite_id
    pub apprentices: IndexMap<String, Apprentice>,
    pub open_calls: IndexMap<String, OpenCall>,
    pub events: Vec<Value>,
    pub next_event_num: u64,
    pub tx: broadcast::Sender<String>,
}

impl World {
    pub fn new(id: &str) -> Self {
        World {
            id: id.to_string(),
            agents: IndexMap::new(),
            embodiments: IndexMap::new(),
            session_index: HashMap::new(),
            apprentices: IndexMap::new(),
            open_calls: IndexMap::new(),
            events: Vec::new(),
            next_event_num: 1,
            tx: broadcast::channel(512).0,
        }
    }

    pub fn broadcast(&self, msg: &Value) {
        // No subscribers is fine — the world runs whether or not anyone watches.
        let _ = self.tx.send(msg.to_string());
    }
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// JS truthiness for the few payload fields the Node server coerced with `!!`.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `payload.x ?? fallback` — JS nullish coalescing over JSON values.
fn coalesce(payload: &serde_json::Map<String, Value>, key: &str, fallback: Value) -> Value {
    match payload.get(key) {
        Some(v) if !v.is_null() => v.clone(),
        _ => fallback,
    }
}

/// Store an event: assign `evt_N` id, stamp `received`, keep a bounded in-memory
/// window, and append to the world's JSONL log when a data dir is given.
pub fn record(world: &mut World, data_dir: Option<&Path>, evt: &Value) -> Value {
    let id = format!("evt_{}", world.next_event_num);
    world.next_event_num += 1;
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), json!(id));
    obj.insert("received".into(), json!(now_iso()));
    if let Some(e) = evt.as_object() {
        for (k, v) in e {
            obj.insert(k.clone(), v.clone());
        }
    }
    let stored = Value::Object(obj);
    world.events.push(stored.clone());
    if world.events.len() > 2000 {
        world.events.drain(0..500);
    }
    if let Some(dir) = data_dir {
        let path = dir.join(format!("events-{}.jsonl", world.id));
        let line = format!("{stored}\n");
        if let Err(e) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, line.as_bytes()))
        {
            eprintln!("event log write failed ({}): {e}", path.display());
        }
    }
    stored
}

/// Find-or-create the embodiment for (agent, session). If created, appends a
/// spawn instruction to `out` so ordering stays inside the same batch.
pub fn ensure_embodiment(
    world: &mut World,
    agent_id: &str,
    session_id: Option<&str>,
    out: &mut Vec<Value>,
) -> String {
    let sid = session_id.unwrap_or("main").to_string();
    let key = format!("{agent_id}|{sid}");
    if let Some(sprite) = world.session_index.get(&key).cloned() {
        if let Some(e) = world.embodiments.get_mut(&sprite) {
            e.last_ts = Instant::now();
        }
        return sprite;
    }
    let used: HashSet<u32> = world
        .embodiments
        .values()
        .filter(|e| e.agent_id == agent_id)
        .map(|e| e.ordinal)
        .collect();
    let mut ordinal = 1u32;
    while used.contains(&ordinal) {
        ordinal += 1;
    }
    let sprite = format!("{agent_id}~{ordinal}");
    world.embodiments.insert(
        sprite.clone(),
        Embodiment {
            agent_id: agent_id.to_string(),
            session_id: sid.clone(),
            ordinal,
            at: "home".to_string(),
            thinking: false,
            last_ts: Instant::now(),
        },
    );
    world.session_index.insert(key, sprite.clone());
    let name = world
        .agents
        .get(agent_id)
        .and_then(|a| a.manifest.get("name").cloned())
        .unwrap_or_else(|| json!(agent_id));
    out.push(json!({
        "action": "spawn_embodiment", "id": sprite, "agent": agent_id,
        "name": name, "ordinal": ordinal, "session_id": sid,
    }));
    sprite
}

pub fn close_embodiment(world: &mut World, sprite: &str, out: &mut Vec<Value>) {
    let Some(emb) = world.embodiments.get(sprite).cloned() else {
        return;
    };
    for (app_id, a) in world.apprentices.iter_mut() {
        if a.parent == sprite && a.open {
            a.open = false;
            out.push(json!({ "action": "despawn_apprentice", "id": app_id, "status": "aborted" }));
        }
    }
    world.open_calls.retain(|_, o| o.sprite != sprite);
    world.embodiments.shift_remove(sprite);
    world.session_index.remove(&format!("{}|{}", emb.agent_id, emb.session_id));
    out.push(json!({ "citizen": sprite, "action": "walk_to", "target": "home", "duration_ms": 1400 }));
    out.push(json!({ "action": "despawn_embodiment", "id": sprite }));
}

/// While a delegation (Task) is open, that embodiment is blocked — new tool
/// calls belong to its newest open apprentice (see adapter README).
fn active_sprite(world: &World, embodiment: &str) -> String {
    let mut newest = None;
    for (id, a) in &world.apprentices {
        if a.parent == embodiment && a.open {
            newest = Some(id.clone());
        }
    }
    newest.unwrap_or_else(|| embodiment.to_string())
}

fn set_at(world: &mut World, sprite: &str, district: &str) {
    if let Some(e) = world.embodiments.get_mut(sprite) {
        e.at = district.to_string();
    }
}

/// The event → choreography fold (docs/architecture.md §3). Broadcasts the
/// instruction batch (with provenance) and returns it for tests.
pub fn choreograph(world: &mut World, tax: &Taxonomy, evt: &Value) -> Vec<Value> {
    let typ = evt.get("type").and_then(Value::as_str).unwrap_or("").to_string();
    let agent_id = evt.get("agent_id").and_then(Value::as_str).unwrap_or("").to_string();
    if !world.agents.contains_key(&agent_id) {
        return vec![];
    }
    // Gazette-only types never materialize an embodiment.
    if typ == "message.emitted" || typ == "log.note" {
        return vec![];
    }
    const PREFIXES: [&str; 5] = ["session.", "agent.", "tool.", "approval.", "delegation."];
    if !PREFIXES.iter().any(|p| typ.starts_with(p)) {
        return vec![];
    }
    let payload = evt
        .get("payload")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let mut out: Vec<Value> = Vec::new();
    let session_id = evt.get("session_id").and_then(Value::as_str);
    let sprite = ensure_embodiment(world, &agent_id, session_id, &mut out);

    match typ.as_str() {
        "session.started" => {
            out.push(json!({ "citizen": sprite, "action": "state", "state": "awake" }));
            out.push(json!({ "citizen": sprite, "action": "walk_to", "target": "town_square", "duration_ms": 1200 }));
            set_at(world, &sprite, "town_square");
        }
        "session.ended" => {
            close_embodiment(world, &sprite, &mut out);
        }
        "agent.status" => {
            let thinking = payload.get("state").and_then(Value::as_str) == Some("thinking");
            if let Some(e) = world.embodiments.get_mut(&sprite) {
                e.thinking = thinking;
            }
            let mut m = serde_json::Map::new();
            m.insert("citizen".into(), json!(sprite));
            m.insert("action".into(), json!("state"));
            if let Some(s) = payload.get("state") {
                m.insert("state".into(), s.clone());
            }
            if let Some(cf) = payload.get("context_fill") {
                m.insert("context_fill".into(), cf.clone());
            }
            out.push(Value::Object(m));
        }
        "tool.call.started" => {
            let worker = active_sprite(world, &sprite);
            let tool_v = payload.get("tool").cloned().unwrap_or(Value::Null);
            let tool_name = tool_v.as_str().unwrap_or("").to_string();
            let mcp = payload.get("mcp_server").and_then(Value::as_str);
            let d = district_for_tool(tax, &tool_name, mcp);
            let (district, gesture) = (d.district.to_string(), d.gesture.to_string());
            let key = match payload.get("call_id").and_then(Value::as_str) {
                Some(c) => c.to_string(),
                None => format!("{sprite}:{tool_name}:open"),
            };
            let label = coalesce(&payload, "summary", tool_v.clone());
            let emb_session = world.embodiments[&sprite].session_id.clone();
            world.open_calls.insert(
                key.clone(),
                OpenCall {
                    agent_id: agent_id.clone(),
                    session_id: emb_session,
                    sprite: worker.clone(),
                    tool: tool_v,
                    district: district.clone(),
                    gesture: gesture.clone(),
                    label: label.clone(),
                    event_id: evt.get("id").cloned().unwrap_or(Value::Null),
                },
            );
            if worker == sprite {
                set_at(world, &sprite, &district); // keep snapshots honest for late joiners
            }
            out.push(json!({ "citizen": worker, "action": "walk_to", "target": district, "duration_ms": 900 }));
            out.push(json!({
                "citizen": worker, "action": "gesture", "name": gesture, "call": key,
                "label": label, "mcp_server": payload.get("mcp_server").cloned().unwrap_or(Value::Null),
            }));
        }
        "tool.call.finished" => {
            let emb_session = world.embodiments[&sprite].session_id.clone();
            let call_id = payload.get("call_id").and_then(Value::as_str);
            let key: Option<String> = match call_id {
                Some(c) if world.open_calls.contains_key(c) => Some(c.to_string()),
                _ => {
                    let tool_v = payload.get("tool").cloned().unwrap_or(Value::Null);
                    world
                        .open_calls
                        .iter()
                        .rev()
                        .find(|(_, o)| {
                            o.agent_id == agent_id && o.session_id == emb_session && o.tool == tool_v
                        })
                        .map(|(k, _)| k.clone())
                }
            };
            let open = key.as_ref().and_then(|k| world.open_calls.shift_remove(k));
            out.push(json!({
                "citizen": open.as_ref().map(|o| o.sprite.clone()).unwrap_or_else(|| sprite.clone()),
                "action": "gesture_end", "call": key,
                "status": coalesce(&payload, "status", json!("ok")),
            }));
        }
        "delegation.spawned" => {
            let app_id = match payload.get("child_agent_id").and_then(Value::as_str) {
                Some(c) => c.to_string(),
                None => format!("app_{}", world.next_event_num),
            };
            let name = coalesce(&payload, "child_name", json!("apprentice"));
            world.apprentices.insert(
                app_id.clone(),
                Apprentice { parent: sprite.clone(), name: name.clone(), open: true },
            );
            out.push(json!({ "citizen": sprite, "action": "walk_to", "target": "guildhall", "duration_ms": 900 }));
            out.push(json!({ "citizen": sprite, "action": "effect", "name": "bell", "at": "guildhall" }));
            out.push(json!({
                "action": "spawn_apprentice", "id": app_id, "parent": sprite, "name": name,
                "inherits": payload.get("inherits_context").map(truthy).unwrap_or(false),
            }));
            set_at(world, &sprite, "guildhall");
        }
        "delegation.returned" => {
            let named = payload.get("child_agent_id").and_then(Value::as_str).map(str::to_string);
            let app_id = match named {
                Some(id) if world.apprentices.get(&id).map(|a| a.open).unwrap_or(false) => Some(id),
                _ => world
                    .apprentices
                    .iter()
                    .rev()
                    .find(|(_, a)| a.parent == sprite && a.open)
                    .map(|(id, _)| id.clone()),
            };
            if let Some(id) = app_id {
                world.apprentices.get_mut(&id).unwrap().open = false;
                out.push(json!({
                    "action": "despawn_apprentice", "id": id,
                    "status": coalesce(&payload, "status", json!("ok")),
                }));
                out.push(json!({ "citizen": sprite, "action": "effect", "name": "scroll", "at": "guildhall" }));
            }
        }
        "approval.requested" => {
            out.push(json!({ "citizen": sprite, "action": "walk_to", "target": "town_square", "duration_ms": 900 }));
            out.push(json!({
                "citizen": sprite, "action": "gesture", "name": "wait",
                "call": coalesce(&payload, "request_id", json!("approval")),
                "label": coalesce(&payload, "summary", json!("awaiting approval")),
            }));
            set_at(world, &sprite, "town_square");
        }
        "approval.resolved" => {
            let denied = payload.get("decision").and_then(Value::as_str) == Some("denied");
            out.push(json!({
                "citizen": sprite, "action": "gesture_end",
                "call": coalesce(&payload, "request_id", json!("approval")),
                "status": if denied { "denied" } else { "ok" },
            }));
        }
        _ => {}
    }

    if out.is_empty() {
        return out;
    }
    let evt_id = evt.get("id").cloned().unwrap_or(Value::Null);
    let instructions: Vec<Value> = out
        .into_iter()
        .map(|mut i| {
            i["provenance"] = json!([evt_id]);
            i
        })
        .collect();
    world.broadcast(&json!({ "instructions": instructions }));
    instructions
}

pub fn snapshot(world: &World) -> Value {
    json!({
        "snapshot": {
            "world": world.id,
            "agents": world.agents.iter().map(|(id, a)| json!({
                "id": id,
                "name": a.manifest.get("name"),
                "role": a.manifest.get("role"),
                "model": a.manifest.get("model").cloned().unwrap_or(Value::Null),
                "idx": a.idx,
                "passport": a.passport,
                "active": world.embodiments.values().filter(|e| &e.agent_id == id).count(),
            })).collect::<Vec<_>>(),
            "embodiments": world.embodiments.iter().map(|(sprite, e)| json!({
                "id": sprite, "agent": e.agent_id, "ordinal": e.ordinal, "at": e.at,
                "thinking": e.thinking, "session_id": e.session_id,
            })).collect::<Vec<_>>(),
            "apprentices": world.apprentices.iter()
                .filter(|(_, a)| a.open)
                .map(|(id, a)| json!({ "id": id, "parent": a.parent, "name": a.name }))
                .collect::<Vec<_>>(),
            "open_calls": world.open_calls.iter().map(|(key, o)| json!({
                "key": key, "sprite": o.sprite, "district": o.district,
                "gesture": o.gesture, "label": o.label,
            })).collect::<Vec<_>>(),
            "recent_events": world.events.iter().rev().take(150).rev().collect::<Vec<_>>(),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cartographer::load_taxonomy;

    fn world_with_agent() -> (World, Taxonomy) {
        let tax = load_taxonomy();
        let mut w = World::new("test");
        let manifest = json!({ "name": "forge-runner", "role": "Codes and ships" });
        let passport = cartographer::build_passport(&tax, &manifest);
        w.agents.insert("agt_forge-runner".into(), AgentReg { manifest, passport, idx: 0 });
        (w, tax)
    }

    fn ev(typ: &str, session: &str, payload: Value) -> Value {
        json!({ "id": "evt_x", "type": typ, "agent_id": "agt_forge-runner",
                "session_id": session, "payload": payload })
    }

    #[test]
    fn concurrent_sessions_get_distinct_embodiments() {
        let (mut w, tax) = world_with_agent();
        choreograph(&mut w, &tax, &ev("session.started", "ses_a", json!({})));
        choreograph(&mut w, &tax, &ev("session.started", "ses_b", json!({})));
        assert_eq!(w.embodiments.len(), 2);
        let ordinals: Vec<u32> = w.embodiments.values().map(|e| e.ordinal).collect();
        assert_eq!(ordinals, vec![1, 2]);

        // ending B leaves A untouched
        choreograph(&mut w, &tax, &ev("session.ended", "ses_b", json!({ "outcome": "ok" })));
        assert_eq!(w.embodiments.len(), 1);
        assert_eq!(w.embodiments.values().next().unwrap().session_id, "ses_a");

        // a third session reuses the freed ordinal 2
        choreograph(&mut w, &tax, &ev("session.started", "ses_c", json!({})));
        assert_eq!(w.embodiments["agt_forge-runner~2"].session_id, "ses_c");
    }

    #[test]
    fn apprentices_belong_to_their_embodiment() {
        let (mut w, tax) = world_with_agent();
        choreograph(&mut w, &tax, &ev("session.started", "ses_a", json!({})));
        choreograph(&mut w, &tax, &ev("session.started", "ses_b", json!({})));
        // session A delegates; session B keeps hammering
        choreograph(&mut w, &tax, &ev("delegation.spawned", "ses_a", json!({ "child_name": "helper" })));
        let b_instr = choreograph(
            &mut w,
            &tax,
            &ev("tool.call.started", "ses_b", json!({ "call_id": "c1", "tool": "Bash" })),
        );
        // B's call is attributed to B's own sprite, not A's apprentice
        assert_eq!(b_instr[0]["citizen"], "agt_forge-runner~2");

        // A's next call goes to A's apprentice
        let a_instr = choreograph(
            &mut w,
            &tax,
            &ev("tool.call.started", "ses_a", json!({ "call_id": "c2", "tool": "Bash" })),
        );
        let app_id = w.apprentices.keys().next().unwrap().clone();
        assert_eq!(a_instr[0]["citizen"], json!(app_id));

        // closing A aborts its apprentice; B's open call survives
        let closed = choreograph(&mut w, &tax, &ev("session.ended", "ses_a", json!({})));
        assert!(closed.iter().any(|i| i["action"] == "despawn_apprentice" && i["status"] == "aborted"));
        assert!(w.open_calls.contains_key("c1"));
    }

    #[test]
    fn finished_without_call_id_matches_within_session_only() {
        let (mut w, tax) = world_with_agent();
        choreograph(&mut w, &tax, &ev("tool.call.started", "ses_a", json!({ "call_id": "a1", "tool": "Bash" })));
        choreograph(&mut w, &tax, &ev("tool.call.started", "ses_b", json!({ "call_id": "b1", "tool": "Bash" })));
        // finish in A without call_id: must close a1, not b1
        choreograph(&mut w, &tax, &ev("tool.call.finished", "ses_a", json!({ "tool": "Bash", "status": "ok" })));
        assert!(!w.open_calls.contains_key("a1"));
        assert!(w.open_calls.contains_key("b1"));
    }

    #[test]
    fn snapshot_restores_in_flight_work_for_late_joiners() {
        let (mut w, tax) = world_with_agent();
        choreograph(&mut w, &tax, &ev("session.started", "ses_a", json!({})));
        choreograph(
            &mut w,
            &tax,
            &ev("tool.call.started", "ses_a", json!({ "call_id": "c9", "tool": "Bash", "summary": "npm test" })),
        );
        let snap = snapshot(&w);
        let calls = snap["snapshot"]["open_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["district"], "forge");
        assert_eq!(calls[0]["gesture"], "hammer");
        assert_eq!(calls[0]["label"], "npm test");
        assert_eq!(snap["snapshot"]["agents"][0]["active"], 1);
        assert_eq!(snap["snapshot"]["embodiments"][0]["at"], "forge");
    }

    #[test]
    fn provenance_rides_every_instruction() {
        let (mut w, tax) = world_with_agent();
        let evt = json!({ "id": "evt_42", "type": "session.started",
                          "agent_id": "agt_forge-runner", "session_id": "s", "payload": {} });
        let instrs = choreograph(&mut w, &tax, &evt);
        assert!(!instrs.is_empty());
        for i in &instrs {
            assert_eq!(i["provenance"], json!(["evt_42"]));
        }
    }

    #[test]
    fn unknown_and_gazette_types_have_no_world_effect() {
        let (mut w, tax) = world_with_agent();
        assert!(choreograph(&mut w, &tax, &ev("log.note", "s", json!({ "summary": "hi" }))).is_empty());
        assert!(choreograph(&mut w, &tax, &ev("future.thing", "s", json!({}))).is_empty());
        assert!(w.embodiments.is_empty()); // gazette-only types never spawn embodiments
    }
}
