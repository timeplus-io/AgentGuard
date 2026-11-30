"""Read what the model answered from a Codex rollout file.

The ``PostModelRequest`` hook payload has the token usage of a model request
and none of its content. The rollout file (``transcript_path``) has both: the
``response_item`` lines of a response, followed by one ``token_usage_record``
line that closes the request::

    response_item  message (assistant, phase=commentary)
    response_item  custom_tool_call (call_id, name)
    token_usage_record (turn_id, usage)

Codex writes the ``token_usage_record`` line after the hook has returned
(seen with Codex 0.172.0, issue #335). So when the hook runs, the file holds
the items of the response and not the line that closes them: the response is
then the items after the last ``token_usage_record`` (or the start of the
turn). A file that already has the closing line (a finished session, or a
Codex that writes it earlier) is matched on that line: by ``response_id`` when
both sides have one, by turn and token counts otherwise.

The rollout format is not a stable interface: anything unexpected yields
``None`` and the event is exported without the response.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

#: Token counts compared between the hook payload and a ``token_usage_record``.
USAGE_FIELDS = (
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "reasoning_output_tokens",
)

#: Only the end of the file is read: the lines of the request that just
#: returned are the last ones written. In a turn longer than this the
#: ``turn_context`` line is out of reach and the request settings are left out.
TAIL_BYTES = 8 * 1024 * 1024

#: How long to wait when the file has nothing of the request yet. Codex waits
#: for the hook, so this is also the most the plugin can delay a model request.
#: In the usual case the items are there and the plugin does not wait at all.
WAIT_SECONDS = 0.25
POLL_SECONDS = 0.05

DEFAULT_CONTENT_CHARS = 4000


@dataclass(frozen=True)
class ContentConfig:
    """Whether the response text is sent, and how much of it."""

    content: bool = True
    content_chars: int = DEFAULT_CONTENT_CHARS

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> ContentConfig:
        """Read the settings the Claude Code plugin uses for the same thing."""
        env = os.environ if env is None else env
        switch = env.get("AGENTGUARD_LLM_CONTENT", "").strip().lower()
        chars = env.get("AGENTGUARD_LLM_CONTENT_CHARS", "").strip()
        return cls(
            content=switch not in ("false", "0", "off", "no"),
            # Digits only; anything else keeps the default.
            content_chars=int(chars) if chars.isdigit() else DEFAULT_CONTENT_CHARS,
        )


@dataclass
class ModelResponse:
    """The response of one model request, and the settings it was sent with."""

    text: str = ""
    tool_calls: list[dict[str, str]] = field(default_factory=list)
    phase: str | None = None
    effort: str | None = None
    summary: str | None = None
    #: Output items seen, with the ones that add no text or tool call
    #: (reasoning, a call without a call id). Not exported.
    items: int = 0

    def response_data(self, config: ContentConfig) -> dict[str, Any]:
        """The ``response`` object of a hook-event row."""
        data: dict[str, Any] = {}
        if config.content:
            data["text"] = self.text[: config.content_chars]
        data["text_chars"] = len(self.text)
        data["tool_calls"] = self.tool_calls
        if self.phase:
            data["phase"] = self.phase
        return data

    def request_data(self) -> dict[str, Any]:
        """The ``request`` object of a hook-event row; empty when nothing is known."""
        data = {"effort": self.effort, "summary": self.summary}
        return {k: v for k, v in data.items() if v}


def _count(value: Any) -> int | None:
    # bool is an int subclass; a stray true/false is not a token count.
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _same_usage(hook_usage: dict[str, Any], record_usage: Any) -> bool:
    """True when every count both sides have is equal, and they share at least one."""
    if not isinstance(record_usage, dict):
        return False
    compared = 0
    for name in USAGE_FIELDS:
        a, b = _count(hook_usage.get(name)), _count(record_usage.get(name))
        if a is None or b is None:
            continue
        if a != b:
            return False
        compared += 1
    return compared > 0


def _read_tail(path: str) -> list[dict[str, Any]]:
    """The records at the end of the file; lines that are not JSON objects are skipped."""
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        start = max(0, size - TAIL_BYTES)
        f.seek(start)
        data = f.read()
    lines = data.split(b"\n")
    if start > 0:
        lines = lines[1:]  # the first line is cut somewhere in the middle
    records = []
    for line in lines:
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            continue  # includes a last line that is still being written
        if isinstance(record, dict):
            records.append(record)
    return records


def _add_item(response: ModelResponse, item: dict[str, Any]) -> None:
    """Add one ``response_item`` to *response* when the model produced it.

    The file has other response items too: the prompt, and the output of a
    tool call (``*_call_output``), which is input to the next request.
    """
    kind = item.get("type")
    if kind == "message":
        if item.get("role") != "assistant":
            return
        response.items += 1
        content = item.get("content")
        parts = [
            block["text"]
            for block in (content if isinstance(content, list) else [])
            if isinstance(block, dict)
            and block.get("type") == "output_text"
            and isinstance(block.get("text"), str)
        ]
        if parts:
            text = "\n".join(parts)
            response.text = f"{response.text}\n{text}" if response.text else text
        if isinstance(item.get("phase"), str):
            response.phase = item["phase"]
        return
    if kind == "reasoning":
        response.items += 1
        return
    # function_call, custom_tool_call, local_shell_call, ...: the id is the
    # model's call id. It is not the tool_use_id of the tool hooks: Codex's
    # `exec` call runs a script, and each command the script runs has an id of
    # its own. Inputs are in the tool events.
    if isinstance(kind, str) and kind.endswith("_call"):
        response.items += 1
        call_id = item.get("call_id")
        if isinstance(call_id, str) and call_id:
            name = item.get("name")
            response.tool_calls.append(
                {"id": call_id, "name": name if isinstance(name, str) else kind}
            )


def _is_request(
    payload: dict[str, Any], turn_id: Any, token_usage: dict[str, Any], response_id: Any
) -> bool:
    """True when this ``token_usage_record`` closes the request of the hook."""
    record_response = payload.get("response_id")
    if (
        isinstance(response_id, str)
        and response_id
        and isinstance(record_response, str)
        and record_response
    ):
        return record_response == response_id
    record_turn = payload.get("turn_id")
    same_turn = turn_id is None or record_turn is None or record_turn == turn_id
    return same_turn and _same_usage(token_usage, payload.get("usage"))


def find_response(
    records: list[dict[str, Any]],
    turn_id: Any,
    token_usage: dict[str, Any],
    response_id: Any = None,
) -> ModelResponse | None:
    """Find the response of one model request in *records*.

    A request closed by its ``token_usage_record`` wins; the last one when
    several match. Without one, the response is the output items after the last
    ``token_usage_record``, when they belong to the turn of the hook.
    """
    found: ModelResponse | None = None
    settings: dict[Any, tuple[Any, Any]] = {}
    current = ModelResponse()
    current_turn: Any = None

    def with_settings(response: ModelResponse, turn: Any) -> ModelResponse:
        effort, summary = settings.get(turn, (None, None))
        response.effort = effort if isinstance(effort, str) else None
        response.summary = summary if isinstance(summary, str) else None
        return response

    for record in records:
        payload = record.get("payload")
        if not isinstance(payload, dict):
            continue
        kind = record.get("type")
        if kind == "turn_context":
            current_turn = payload.get("turn_id")
            settings[current_turn] = (payload.get("effort"), payload.get("summary"))
        elif kind == "event_msg" and payload.get("type") == "task_started":
            current = ModelResponse()  # nothing before a turn belongs to its first request
            current_turn = payload.get("turn_id")
        elif kind == "response_item":
            _add_item(current, payload)
        elif kind == "token_usage_record":
            if _is_request(payload, turn_id, token_usage, response_id):
                found = with_settings(current, payload.get("turn_id"))
            current = ModelResponse()
    if found is not None:
        # A request that wrote no output item (a compaction) has no response.
        return found if found.items else None
    same_turn = turn_id is None or current_turn is None or current_turn == turn_id
    if current.items and same_turn:
        return with_settings(current, current_turn if turn_id is None else turn_id)
    return None


def read_response(
    transcript_path: Any,
    turn_id: Any,
    token_usage: Any,
    response_id: Any = None,
    *,
    wait_seconds: float | None = None,
    sleep: Callable[[float], None] | None = None,
) -> ModelResponse | None:
    """The response of the model request that reported *token_usage*, or ``None``.

    Without token counts (a failed or cancelled attempt) nothing says which
    response the hook is about, and the file is not read.
    """
    if not isinstance(transcript_path, str) or not transcript_path:
        return None
    if not isinstance(token_usage, dict) or not any(
        _count(token_usage.get(name)) is not None for name in USAGE_FIELDS
    ):
        return None
    deadline = time.monotonic() + (WAIT_SECONDS if wait_seconds is None else wait_seconds)
    while True:
        try:
            found = find_response(_read_tail(transcript_path), turn_id, token_usage, response_id)
        except OSError:
            return None  # no file: waiting will not help
        if found is not None or time.monotonic() >= deadline:
            return found
        (sleep or time.sleep)(POLL_SECONDS)
