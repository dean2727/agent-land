// Agent Land server — HTTP + SSE wiring around the world model in lib.rs.
// Same wire contract as the original Node server:
//   POST /v1/worlds/:w/agents      register manifest → { agent_id, passport }
//   POST /v1/worlds/:w/events      batch ALP events
//   GET  /v1/worlds/:w/choreo      SSE: snapshot, then choreography instructions
//   GET  /v1/worlds/:w/events      recent raw events (Gazette)
//   GET  /health
//   GET  /*                        static client (packages/client)
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_land_server::{
    choreograph, now_iso, record, snapshot, AgentReg, World,
};
use alp::{agent_id_for, validate_event};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use cartographer::{build_passport, load_taxonomy, Taxonomy};
use indexmap::IndexMap;
use serde_json::{json, Value};
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::ServeDir;

struct AppState {
    worlds: Mutex<IndexMap<String, World>>,
    taxonomy: Taxonomy,
    data_dir: PathBuf,
    idle_ms: u64,
}

fn valid_world_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

fn get_world<'a>(worlds: &'a mut IndexMap<String, World>, id: &str) -> &'a mut World {
    worlds.entry(id.to_string()).or_insert_with(|| World::new(id))
}

fn bad_world() -> (StatusCode, Json<Value>) {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "not found" })))
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

async fn register_agent(
    State(st): State<Arc<AppState>>,
    Path(w): Path<String>,
    Json(manifest): Json<Value>,
) -> impl IntoResponse {
    if !valid_world_id(&w) {
        return bad_world();
    }
    let Some(name) = manifest.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "manifest.name required" })));
    };
    let agent_id = agent_id_for(name);
    let passport = build_passport(&st.taxonomy, &manifest);
    let mut worlds = st.worlds.lock().unwrap();
    let world = get_world(&mut worlds, &w);
    let idx = world.agents.get(&agent_id).map(|a| a.idx).unwrap_or(world.agents.len());
    world.agents.insert(
        agent_id.clone(),
        AgentReg { manifest: manifest.clone(), passport: passport.clone(), idx },
    );
    world.broadcast(&json!({
        "registered": { "id": agent_id, "name": name, "idx": idx, "passport": passport }
    }));
    (StatusCode::CREATED, Json(json!({ "agent_id": agent_id, "agent_key": "dev", "passport": passport })))
}

async fn post_events(
    State(st): State<Arc<AppState>>,
    Path(w): Path<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if !valid_world_id(&w) {
        return bad_world();
    }
    let batch: Vec<Value> = match body {
        Value::Array(a) => a,
        other => vec![other],
    };
    let mut worlds = st.worlds.lock().unwrap();
    let world = get_world(&mut worlds, &w);
    let mut accepted = Vec::with_capacity(batch.len());
    for raw in &batch {
        let problems = validate_event(raw);
        if !problems.is_empty() {
            accepted.push(json!({ "ok": false, "problems": problems }));
            continue;
        }
        let evt = record(world, Some(&st.data_dir), raw);
        world.broadcast(&json!({ "event": evt })); // Gazette feed
        choreograph(world, &st.taxonomy, &evt);
        accepted.push(json!({ "ok": true, "id": evt["id"] }));
    }
    (StatusCode::OK, Json(json!({ "accepted": accepted })))
}

async fn get_events(
    State(st): State<Arc<AppState>>,
    Path(w): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    if !valid_world_id(&w) {
        return bad_world();
    }
    let mut worlds = st.worlds.lock().unwrap();
    let world = get_world(&mut worlds, &w);
    let out: Vec<Value> = match q.get("ids") {
        Some(ids) => {
            let wanted: Vec<&str> = ids.split(',').collect();
            world
                .events
                .iter()
                .filter(|e| e.get("id").and_then(Value::as_str).is_some_and(|id| wanted.contains(&id)))
                .cloned()
                .collect()
        }
        None => world.events.iter().rev().take(200).rev().cloned().collect(),
    };
    (StatusCode::OK, Json(json!({ "events": out })))
}

async fn choreo_stream(
    State(st): State<Arc<AppState>>,
    Path(w): Path<String>,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    if !valid_world_id(&w) {
        return Err(bad_world());
    }
    // Subscribe before snapshotting (both under the lock) so no instruction can
    // fall between the snapshot and the live stream.
    let (snap, rx) = {
        let mut worlds = st.worlds.lock().unwrap();
        let world = get_world(&mut worlds, &w);
        (snapshot(world).to_string(), world.tx.subscribe())
    };
    let stream = tokio_stream::once(Ok(Event::default().data(snap))).chain(
        BroadcastStream::new(rx).filter_map(|msg| msg.ok().map(|m| Ok(Event::default().data(m)))),
    );
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15))))
}

/// Embodiments whose emitter died without session.ended would haunt the world
/// forever; close them honestly (synthesized event, marked as such) after idle.
fn spawn_idle_reaper(st: Arc<AppState>) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let mut worlds = st.worlds.lock().unwrap();
            for world in worlds.values_mut() {
                let stale: Vec<(String, String)> = world
                    .embodiments
                    .values()
                    .filter(|e| e.last_ts.elapsed().as_millis() as u64 > st.idle_ms)
                    .map(|e| (e.agent_id.clone(), e.session_id.clone()))
                    .collect();
                for (agent_id, session_id) in stale {
                    let evt = record(world, Some(&st.data_dir), &json!({
                        "alp": 1, "type": "session.ended", "agent_id": agent_id,
                        "session_id": session_id, "ts": now_iso(),
                        "payload": { "outcome": "timeout", "synthesized": "server-idle-timeout" },
                    }));
                    world.broadcast(&json!({ "event": evt }));
                    choreograph(world, &st.taxonomy, &evt);
                }
            }
        }
    });
}

fn env_path(var: &str, default_from_repo: &str) -> PathBuf {
    match std::env::var(var) {
        Ok(p) => PathBuf::from(p),
        // CARGO_MANIFEST_DIR is crates/server at compile time → ../.. is the repo root.
        Err(_) => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..").join(default_from_repo),
    }
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("AGENT_LAND_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4123);
    let host = std::env::var("AGENT_LAND_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let idle_ms: u64 = std::env::var("AGENT_LAND_IDLE_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(10 * 60 * 1000);
    let data_dir = env_path("AGENT_LAND_DATA_DIR", "data");
    let client_dir = env_path("AGENT_LAND_CLIENT_DIR", "packages/client");
    std::fs::create_dir_all(&data_dir).expect("cannot create data dir");

    let state = Arc::new(AppState {
        worlds: Mutex::new(IndexMap::new()),
        taxonomy: load_taxonomy(),
        data_dir,
        idle_ms,
    });
    spawn_idle_reaper(state.clone());

    let cors = CorsLayer::new().allow_origin(Any).allow_methods(Any).allow_headers(Any);
    let app = Router::new()
        .route("/health", get(health))
        .route("/v1/worlds/{w}/agents", axum::routing::post(register_agent))
        .route("/v1/worlds/{w}/events", axum::routing::post(post_events).get(get_events))
        .route("/v1/worlds/{w}/choreo", get(choreo_stream))
        .fallback_service(ServeDir::new(&client_dir).append_index_html_on_directories(true))
        .layer(cors)
        .with_state(state);

    let addr = format!("{host}:{port}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .unwrap_or_else(|e| panic!("cannot bind {addr}: {e}"));
    println!("agent-land server → http://127.0.0.1:{port}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .unwrap();
}
