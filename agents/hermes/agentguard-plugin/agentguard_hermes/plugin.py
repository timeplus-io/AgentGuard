"""
AgentGuard plugin for Hermes Agent.

Forwards raw Hermes plugin hook events to the AgentGuard Timeplus stream.
All kwargs are stored verbatim in event_data. conversation_history is dropped
— it only contains user/assistant turns (no system prompt) and grows
unboundedly. The system prompt is not exposed by any Hermes plugin hook.

Monitoring only: no hook returns a decision, so the plugin never blocks or
delays a tool call.

Plugin hooks (CLI + gateway):
  on_session_start      session_id, model, platform
  on_session_end        session_id, completed, interrupted, model, platform
  on_session_finalize   session_id (may be None), platform
  on_session_reset      session_id, platform
  pre_llm_call          session_id, conversation_history, is_first_turn, model, platform, sender_id
  post_llm_call         session_id, conversation_history, model, platform
  pre_tool_call         tool_name, args, task_id, session_id, tool_call_id
  post_tool_call        tool_name, args, result, task_id, session_id, tool_call_id
  pre_api_request       session_id, model, provider, approx_input_tokens, message_count, ...
  post_api_request      session_id, model, provider, usage{tokens}, api_duration, ...

Hook name mapping (Hermes → AgentGuard):
  on_session_end        → "conversation_end"  (fires per chat turn, not true session end)
  on_session_finalize   → "on_session_end"    (true session teardown)
  all others            → unchanged

Run ID: session_id (all events in a session share the same run_id).

Install: drop plugin.yaml + __init__.py into ~/.hermes/plugins/agentguard/

Config via environment variables:
  AGENTGUARD_TIMEPLUS_URL       AGENTGUARD_DATABASE     AGENTGUARD_STREAM
  AGENTGUARD_USERNAME           AGENTGUARD_PASSWORD
  AGENTGUARD_INGEST_API         AGENTGUARD_WORKSPACE
  AGENTGUARD_AGENT_ID           AGENTGUARD_DEPLOYMENT_ID      AGENTGUARD_DEPLOYMENT_NAME
"""

import json
import os
import socket
import urllib.request
from base64 import b64encode
from datetime import datetime, timezone

_TIMEPLUS_URL    = os.environ.get("AGENTGUARD_TIMEPLUS_URL", "http://localhost:3218")
_STREAM          = os.environ.get("AGENTGUARD_STREAM", "agentguard_hook_events")
_DATABASE        = os.environ.get("AGENTGUARD_DATABASE", "ag")
_USERNAME        = os.environ.get("AGENTGUARD_USERNAME", "proton")
_PASSWORD        = os.environ.get("AGENTGUARD_PASSWORD", "")

# Which Timeplus HTTP surface receives hook events (#299):
#   "timeplusd" — timeplusd's own HTTP interface (port 3218), the default.
#   "rest"      — the Timeplus REST API served by the web console / API server
#                 (port 8000, or its HTTPS ingress); for deployments where timeplusd
#                 is not directly reachable. Same Basic-auth username/password.
# Unknown / unset values fall back to "timeplusd".
_WORKSPACE       = os.environ.get("AGENTGUARD_WORKSPACE", "default")
_INGEST_API      = (
    "rest" if os.environ.get("AGENTGUARD_INGEST_API", "").strip().lower() == "rest"
    else "timeplusd"
)
_AGENT_ID        = os.environ.get("AGENTGUARD_AGENT_ID") or socket.gethostname()
_DEPLOYMENT_ID   = os.environ.get("AGENTGUARD_DEPLOYMENT_ID", "local")
_DEPLOYMENT_NAME = os.environ.get("AGENTGUARD_DEPLOYMENT_NAME", "Local Dev")

_COLUMNS = [
    "hook_name",
    "event_time",
    "session_id",
    "run_id",
    "agent_id",
    "deployment_id",
    "deployment_name",
    "session_key",
    "tool_name",
    "provider",
    "model",
    "hook_decision",
    "block_reason",
    "event_data",
    "agent_type",
]

_SKIP_KEYS = {"conversation_history"}

# `_TID_TO_SID` stores <task_id, session_id> pairs to lookup session_id by task_id
_TID_TO_SID = {}


def _get_session_id(session_id: str, task_id: str) -> str:
    if session_id == "":
        session_id = _TID_TO_SID.get(task_id) or "unknown"
    else:
        if task_id != "":
            _TID_TO_SID[task_id] = session_id

    return session_id


def _clear_session_task_ids(session_id: str):
    task_ids = [k for k, v in _TID_TO_SID.items() if v == session_id ]
    for tid in task_ids:
        del _TID_TO_SID[tid]


def _ingest_url() -> str:
    """Ingest endpoint for the configured API surface.

    timeplusd: {url}/timeplusd/v2/ingest/{db}/streams/{stream}
    rest:      {url}/{workspace}/api/v1beta2/streams/{stream}/ingest?db={db}
    Both accept the same compact {"columns", "data"} body.
    """
    base = _TIMEPLUS_URL.rstrip("/")
    if _INGEST_API == "rest":
        return f"{base}/{_WORKSPACE}/api/v1beta2/streams/{_STREAM}/ingest?db={_DATABASE}"
    return f"{base}/timeplusd/v2/ingest/{_DATABASE}/streams/{_STREAM}"


def _auth_headers() -> dict:
    """Basic auth with the Timeplus username/password in both modes — the REST
    API validates the credentials against timeplusd, so no separate key is needed."""
    if _USERNAME:
        token = b64encode(f"{_USERNAME}:{_PASSWORD}".encode()).decode()
        return {"Authorization": f"Basic {token}"}
    return {}


def _ingest(rows: list) -> None:
    url = _ingest_url()
    payload = json.dumps({"columns": _COLUMNS, "data": rows}).encode()
    req = urllib.request.Request(url, data=payload, method="POST")
    req.add_header("Content-Type", "application/json")
    for k, v in _auth_headers().items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp.read()
    except Exception as e:
        print(f"[agentguard] ingest error: url={url} error={e}", flush=True)


def _make_row(hook_name: str, kwargs: dict, *, session_id: str | None = None) -> list:
    sid = _get_session_id(
        session_id if session_id is not None else (kwargs.get("session_id") or ""),
        kwargs.get("task_id") or "",
    )
    data = {k: v for k, v in kwargs.items() if k not in _SKIP_KEYS}
    return [
        hook_name,
        datetime.now(timezone.utc).isoformat(),
        sid,
        sid,          # run_id = session_id
        _AGENT_ID,
        _DEPLOYMENT_ID,
        _DEPLOYMENT_NAME,
        "",           # session_key — not available in plugin hooks
        kwargs.get("tool_name") or "",
        kwargs.get("provider") or "",
        kwargs.get("model") or "",
        "observe",
        "",
        json.dumps(data, default=str),
        "hermes",
    ]


def _hook(hook_name: str):
    def _cb(**kwargs):
        _ingest([_make_row(hook_name, kwargs)])
    _cb.__name__ = f"_{hook_name}"
    return _cb


# ---------------------------------------------------------------------------
# Lifecycle hooks with non-trivial semantics
# ---------------------------------------------------------------------------

def _on_session_end(**kwargs):
    """
    Hermes fires this after every run_conversation() call (per chat turn).
    Reported as 'conversation_end' — NOT treated as session termination by AgentGuard.
    """
    _ingest([_make_row("conversation_end", kwargs)])


def _on_session_finalize(**kwargs):
    """
    True session teardown (CLI exit, /new, /reset, gateway GC).
    Reported as 'on_session_end' so AgentGuard marks the session as closed.
    """
    sid = kwargs.get("session_id") or ""
    _ingest([_make_row("on_session_end", kwargs, session_id=sid)])
    if sid:
        _clear_session_task_ids(sid)


# ---------------------------------------------------------------------------
# Plugin registration — called by Hermes on plugin load
# ---------------------------------------------------------------------------
def register(ctx):
    ctx.register_hook("on_session_start",    _hook("on_session_start"))
    ctx.register_hook("on_session_end",      _on_session_end)       # per-turn → conversation_end
    ctx.register_hook("on_session_finalize", _on_session_finalize)  # true end → on_session_end
    ctx.register_hook("on_session_reset",    _hook("on_session_reset"))
    ctx.register_hook("pre_llm_call",        _hook("pre_llm_call"))
    ctx.register_hook("post_llm_call",       _hook("post_llm_call"))
    ctx.register_hook("pre_api_request",     _hook("pre_api_request"))
    ctx.register_hook("post_api_request",    _hook("post_api_request"))
    ctx.register_hook("pre_tool_call",       _hook("pre_tool_call"))
    ctx.register_hook("post_tool_call",      _hook("post_tool_call"))
