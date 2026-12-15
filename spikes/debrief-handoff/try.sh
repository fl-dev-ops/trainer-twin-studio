#!/usr/bin/env bash
# SPIKE: starts everything the try-it page needs (chat on :2390, the voice worker, the page on :3390). Ctrl-C stops all.
set -euo pipefail
cd "$(dirname "$0")/../.."
py=agent/.venv/bin/python
out=spikes/debrief-handoff/out; mkdir -p "$out"
trap 'kill 0' EXIT
"$py" spikes/debrief-handoff/services.py chat  > "$out/chat.log"  2>&1 &
"$py" spikes/debrief-handoff/services.py agent > "$out/agent.log" 2>&1 &
for _ in $(seq 60); do grep -q "registered worker" "$out/agent.log" 2>/dev/null && break; sleep 1; done
grep -q "registered worker" "$out/agent.log" || { echo "The voice worker didn't start: see $out/agent.log"; exit 1; }
echo "Open http://localhost:3390  (logs: $out/)"
"$py" spikes/debrief-handoff/services.py try
