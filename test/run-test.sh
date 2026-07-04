#!/usr/bin/env bash
# End-to-end test: server + registered agent + real `claude -p` run whose hooks
# stream events into Agent Land. Leaves the server running so the world stays
# viewable at http://127.0.0.1:4123 afterwards.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT=4123
export AGENT_LAND_URL="http://127.0.0.1:$PORT"
export AGENT_LAND_WORLD="dev"

mkdir -p "$ROOT/test/workdir"

# 1. server (reuse if already up)
if ! curl -sf "$AGENT_LAND_URL/health" >/dev/null 2>&1; then
  echo "── building server"
  (cd "$ROOT" && cargo build -q -p agent-land-server)
  echo "── starting server on :$PORT"
  "$ROOT/target/debug/agent-land-server" >"$ROOT/test/server.log" 2>&1 &
  echo $! > "$ROOT/test/server.pid"
  for _ in $(seq 1 30); do
    curl -sf "$AGENT_LAND_URL/health" >/dev/null 2>&1 && break
    sleep 0.2
  done
  curl -sf "$AGENT_LAND_URL/health" >/dev/null || { echo "server failed to start"; cat "$ROOT/test/server.log"; exit 1; }
else
  echo "── server already running on :$PORT"
fi

# 2. register the citizen
echo "── registering agent"
node "$ROOT/packages/adapters/claude-code/register.js" forge-runner \
  "Codes, builds and ships demo software for Agent Land"

echo "── world view: $AGENT_LAND_URL  (open it now to watch live)"

# 3. the real claude code run, hooks streaming into the world
echo "── running claude (this takes a minute)…"
cd "$ROOT"
claude -p "$(cat "$ROOT/test/prompt.md")" \
  --settings "$ROOT/test/settings.json" \
  --mcp-config "$ROOT/test/mcp-config.json" \
  --strict-mcp-config \
  --model claude-sonnet-5 \
  --allowedTools "Bash,Read,Write,Edit,Glob,Grep,Task,mcp__slack__send_message" \
  2>&1 | tail -5

echo "── claude run finished. Event log:"
tail -3 "$ROOT/data/events-dev.jsonl" | head -3
echo "── world still live at $AGENT_LAND_URL (stop server: kill \$(cat test/server.pid))"
