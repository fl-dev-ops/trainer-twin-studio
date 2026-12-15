"""SPIKE: run one of ours (chat | agent | run ...) with the dev keys from the main checkout, pointed at the stub studio.
Nothing is copied: the env files are read at start. Langfuse is off, so test calls leave no traces there."""
import getpass, os, sys
from pathlib import Path
root = Path(__file__).resolve().parents[2]
env = dict(os.environ)
# The agent's keys: agent/.env of this checkout, or of the main checkout when this is a worktree without one.
agent_env = next((f for f in (root / "agent/.env", root.parent / "application/agent/.env") if f.exists()), None)
if agent_env is None: sys.exit("No agent/.env: copy the voice agent's .env into agent/ (see README.md)")
for f in (root / "web/.env", root / "copilot/.env", agent_env):
    if not f.exists(): sys.exit(f"Missing {f}: see README.md")
    for l in f.read_text().splitlines():
        if "=" in l and not l.lstrip().startswith("#"):
            k, v = l.split("=", 1); env[k.strip()] = v.strip().strip("\"'")
for k in [k for k in env if k.startswith("LANGFUSE") or k == "AGENT_VOICE_ID_OVERRIDE"]: del env[k]
env.update(STUDIO_URL="http://localhost:3390", WEB_URL="http://localhost:3390", LLM_BASE_URL="http://localhost:2390/v1", AGENT_NAME="spike-debrief-handoff-" + getpass.getuser())
# Each person gets their own agent name, so two people testing on the same LiveKit project never get each other's calls.
env.setdefault("SPIKE_OUT", str(Path(__file__).with_name("out")))
# Test only: everything shares one laptop, whose CPU passes LiveKit's 70% limit, and the worker then refuses calls.
UNLIMITED = """
import sys, runpy, livekit.agents.worker as w
object.__setattr__(w._default_load_threshold, 'prod_default', 0.999)
w._DefaultLoadCalc.get_load = classmethod(lambda cls, worker: 0.1)
import inspect
f = w.AgentServer.__init__
f.__kwdefaults__['load_fnc'] = lambda *_: 0.1
sys.path.insert(0, 'src'); sys.argv = ['src/agent.py', 'start']
runpy.run_path('src/agent.py', run_name='__main__')
"""
what, rest = sys.argv[1], sys.argv[2:]
py = str(root / "agent/.venv/bin/python")
# Without ~/.portless/ca-bundle.pem (setup.sh builds it), agent.py trusts only the local CA and cannot reach LiveKit.
env["SSL_CERT_FILE"] = str(next((root / "agent/.venv/lib").glob("python*/site-packages/certifi/cacert.pem")))
cwd, cmd = {"chat": (root / "chat", ["node_modules/.bin/eve", "dev", "--port", "2390", "--no-ui"]), "agent": (root / "agent", [py, "-c", UNLIMITED, "start"]), "run": (root, [py, "spikes/debrief-handoff/run.py"]), "try": (root, [py, "spikes/debrief-handoff/try_b.py"])}[what]
os.chdir(cwd); os.execvpe(cmd[0], cmd + rest, env)
