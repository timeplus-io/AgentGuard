# agentguard-codex

AgentGuard monitoring plugin for [OpenAI Codex](https://github.com/openai/codex).

Codex runs a command hook for each lifecycle event and writes one JSON object
to stdin. This plugin reads that event and sends it to the
[AgentGuard Timeplus app](https://github.com/timeplus-io/apps/tree/main/apps/agentguard)
on one of two export paths:

| Export | What is sent | Where | Needs |
|---|---|---|---|
| `otel` (default) | One OpenTelemetry span per hook, through the [AgentGuard Python SDK](../../../sdk/python) | The app's OTLP/HTTP input (default `http://localhost:4318`) | Port 4318 |
| `hooks` | One row per hook in the `agentguard_hook_events` stream, like the Claude Code, OpenClaw and Hermes plugins | Timeplus ingest (default `http://localhost:3218`) | Port 3218, or port 8000 with the Timeplus REST API |

Exactly one path is active. There is no setting that sends a session on both,
so the app never sees the same session twice. See
[Hook-event export](#hook-event-export) for the second path.

## Requirements

- Python 3.10+
- A Codex build with hooks enabled
- The AgentGuard Python SDK ([`timeplus-agentguard`](https://pypi.org/project/timeplus-agentguard/) on PyPI, installed automatically as a dependency). Only the `otel` export uses it; the `hooks` export uses the standard library alone.

## Installation

```bash
pip install timeplus-agentguard-codex-plugin
```

To work on the plugin itself, install it from a checkout instead:
`pip install -e agents/codex/agentguard-plugin`.

## Configure Codex hooks

Merge [`hooks.json`](hooks.json) into your Codex hook configuration —
`~/.codex/hooks.json`, or the equivalent `[hooks]` table in
`~/.codex/config.toml`:

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [ { "type": "command", "command": "agentguard-codex", "timeout": 10 } ] }
    ],
    "Stop": [
      { "hooks": [ { "type": "command", "command": "agentguard-codex", "timeout": 10 } ] }
    ]
  }
}
```

The sample registers all 14 Codex lifecycle events with the same command.
Codex limits `SessionEnd` and `Interrupt` hooks to 3 seconds, so the sample
gives those two a `timeout` of 3 and the rest 10.

Codex skips a new or changed user-level hook until you review it. Run `/hooks`
in Codex once and approve the AgentGuard entries. Managed (system/MDM) hooks are
trusted by policy and skip this step.

If the plugin is not installed as a console script, use
`python -m agentguard_codex` as the command instead.

### Upgrading from the five-hook configuration

Versions before 0.2.0 handled five events: `SessionStart`, `SessionEnd`,
`UserPromptSubmit`, `PreToolUse` and `PostToolUse`. To capture the other nine:

1. Upgrade the package: `pip install -U timeplus-agentguard-codex-plugin`
   (or `pipx upgrade timeplus-agentguard-codex-plugin`). Check with
   `pip show timeplus-agentguard-codex-plugin` that the version is 0.2.0 or later.
   Registering the new events against an older version does nothing: it
   ignores events it does not know.
2. Add the nine new events to your hook configuration — `PreModelRequest`,
   `PostModelRequest`, `Stop`, `Interrupt`, `SubagentStart`, `SubagentStop`,
   `PermissionRequest`, `PreCompact`, `PostCompact` — copying the entries from
   [`hooks.json`](hooks.json). Use the same `command` as your existing five
   entries (including any absolute path, flags or `env` prefix you added), and
   leave the existing entries in place.
3. Set `"timeout": 3` on `Interrupt`, and lower `SessionEnd` to 3 if yours
   still says 10.
4. Start Codex, run `/hooks`, and approve the new and changed entries. Codex
   skips them until you do; the five existing hooks keep running meanwhile.

The spans of the five existing events change in 0.2.0 too (see
[What gets captured](#what-gets-captured)): the agent type is now `codex`
instead of `agentguard-sdk`, the prompt is a `user_prompt_submit` span instead
of an `llm` span, and a `session_start` span is sent when the session starts.
Queries that filter on `service_name = 'agentguard-sdk'` or `span_name = 'llm'`
need updating.

## Configuration

Hooks run in a fresh process, so environment variables are the usual way to
configure the plugin.

| Flag | Environment variable | Default |
|---|---|---|
| `--agent-id` | `AGENTGUARD_AGENT_ID` | hostname |
| `--deployment-id` | `AGENTGUARD_DEPLOYMENT_ID` | `local` |
| `--deployment-name` | `AGENTGUARD_DEPLOYMENT_NAME` | `Local Dev` |
| `--export` | `AGENTGUARD_CODEX_EXPORT` | `otel` |
| `--endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` |
| | `AGENTGUARD_LLM_CONTENT` | `true` |
| | `AGENTGUARD_LLM_CONTENT_CHARS` | `4000` |

`--export` is `otel` or `hooks`. Any other value (including `both`) is
reported on stderr and treated as `otel`. `--endpoint` applies to the `otel`
export only; the `hooks` export has its own settings, listed under
[Hook-event export](#hook-event-export).

`AGENTGUARD_LLM_CONTENT` and `AGENTGUARD_LLM_CONTENT_CHARS` apply to both
exports. They control the response text of a model request: `false` (or `0`,
`off`, `no`) leaves the text out and keeps its length, the tool calls and the
phase; the second is the number of characters the text is cut to. See
[The response of a model request](#the-response-of-a-model-request).

Flags take precedence over environment variables. The plugin resolves every
setting (flag, then environment variable, then the default above) before
constructing the SDK hooks, so each short-lived hook process sees the same
values — including the agent id, which keys the on-disk Pre/Post-tool timing
store to match the spans. For example:

```bash
export AGENTGUARD_DEPLOYMENT_ID=production
export AGENTGUARD_DEPLOYMENT_NAME="Production Codex"
export OTEL_EXPORTER_OTLP_ENDPOINT=http://timeplus.example.com:4318
```

## Hook-event export

Use this path when the app's OTLP input (port 4318) is not reachable from the
agent host, or when you want Codex in the same stream as the other plugins.

```bash
export AGENTGUARD_CODEX_EXPORT=hooks
export AGENTGUARD_TIMEPLUS_URL=http://timeplus.example.com:3218
export AGENTGUARD_USERNAME=<timeplus-user>
export AGENTGUARD_PASSWORD=<timeplus-password>
```

| Environment variable | Default | Purpose |
|---|---|---|
| `AGENTGUARD_TIMEPLUS_URL` | `http://localhost:3218` | Timeplus base URL |
| `AGENTGUARD_INGEST_API` | `timeplusd` | `timeplusd` (port 3218) or `rest` (the Timeplus REST API, port 8000) |
| `AGENTGUARD_WORKSPACE` | `default` | REST API workspace id; `default` is correct for self-hosted |
| `AGENTGUARD_DATABASE` | `ag` | Database of the AgentGuard app |
| `AGENTGUARD_STREAM` | `agentguard_hook_events` | Target stream |
| `AGENTGUARD_USERNAME` | `proton` | Timeplus username (Basic auth) |
| `AGENTGUARD_PASSWORD` | _(empty)_ | Timeplus password (Basic auth) |
| `AGENTGUARD_API_KEY` | _(empty)_ | Timeplus API key (`tpk_...`), sent as `X-Api-Key` in place of the username and password. Used only with `AGENTGUARD_INGEST_API=rest` (Timeplus REST API 3.5.4 or later); ignored in `timeplusd` mode |

These are the settings the other hook-event plugins use, with the same
meaning. They have no flags.

With the Timeplus REST API (3.5.4 or later) the plugin can use an API key, so
no password is kept on the agent host:

```bash
export AGENTGUARD_CODEX_EXPORT=hooks
export AGENTGUARD_INGEST_API=rest
export AGENTGUARD_TIMEPLUS_URL=http://timeplus.example.com:8000
export AGENTGUARD_API_KEY=tpk_...
```

- Create the key as the Timeplus user the events should be written as, with
  the `ingest` scope. It can be limited to the one stream the plugin writes,
  `ag.agentguard_hook_events`.
- With a key set, `AGENTGUARD_USERNAME` and `AGENTGUARD_PASSWORD` are not sent.
- timeplusd (port 3218) does not accept a key. In `timeplusd` mode the key is
  ignored, the username and password are used, and the plugin says so on
  stderr. Setting a key does not change the ingest mode.
- A key stops working when it is revoked or expires, or when its owner changes
  their password. Ingest then fails with 401, reported on stderr, and the
  Codex turn is not affected; create a new key.
- The key is for this export only. The `otel` export sends to the OTLP input
  (port 4318), which does not take a key.

Each of the 14 hooks becomes one row:

| Column | Value |
|---|---|
| `hook_name` | The hook in snake case: `session_start`, `session_end`, `user_prompt_submit`, `pre_tool_use`, `post_tool_use`, `pre_model_request`, `post_model_request`, `stop`, `interrupt`, `subagent_start`, `permission_request`, `pre_compact`, `post_compact`. `SubagentStop` is written as `subagent_ended`, the name the stream already uses for it. |
| `agent_type` | `codex` |
| `session_id` | The Codex session id |
| `run_id` | The turn id, or the session id on hooks without a turn (`SessionStart`, `SessionEnd`) |
| `agent_id`, `deployment_id`, `deployment_name` | From the settings above |
| `tool_name` | The tool, on tool and permission hooks |
| `model`, `provider` | The model slug; the provider from the session transcript, or `openai` |
| `hook_decision` | `observe` |
| `event_data` | The Codex hook payload as received (`prompt`, `last_assistant_message`, `tool_input`, `tool_response`, `tool_use_id`, `token_usage`, `cwd`, `source`, `trigger`, and the subagent's `agent_id` and `agent_type`), plus the keys below |

These keys are added to `event_data`:

- `response` and `request` are on `post_model_request`, when the request is
  found in the session transcript. See
  [The response of a model request](#the-response-of-a-model-request).

- `agentguard.export` is always `hooks`. On the `otel` path the app copies
  some spans into `agentguard_hook_events` with the same `agent_type`; this
  key is how a view tells a row written by the plugin from a copied one.
- `agentguard.duration_ms` is on closing events that had an opening event:
  `post_tool_use`, `post_model_request`, `post_compact`, `subagent_ended` and
  `session_end`. See [Pairing and timing](#pairing-and-timing).

The rows of one hook process go out in a single request with a 2 second
timeout, so `SessionEnd` and `Interrupt` finish inside Codex's 3 second limit.

Check what arrived with:

```sql
SELECT event_time, hook_name, session_id, run_id, tool_name, model
FROM table(ag.agentguard_hook_events)
WHERE agent_type = 'codex' AND json_value(event_data, '$."agentguard.export"') = 'hooks'
ORDER BY event_time DESC
LIMIT 20;
```

The app does not turn these rows into `agentguard_cim_event` and
`agentguard_cim_metrics` rows yet. That is
[timeplus-io/apps#71](https://github.com/timeplus-io/apps/issues/71); until it
ships, the `hooks` export fills `agentguard_hook_events` only.

## What gets captured

The plugin handles all 14 events in the
[Codex hooks reference](https://developers.openai.com/codex/hooks). On the
`otel` export, described in the rest of this section, each event becomes one
span, exported with the OTel service name `codex`, which the AgentGuard app
reports as the agent type. The `hooks` export handles the same 14 events; its
row format is under [Hook-event export](#hook-event-export).

| Codex hook | Emitted span | What it carries |
|---|---|---|
| `SessionStart` | `session_start` | Start source (`startup`, `resume`, ...); sent immediately, so a running session is visible |
| `SessionEnd` | `session` | The whole session, from `SessionStart` to `SessionEnd` |
| `UserPromptSubmit` | `user_prompt_submit` | The prompt (`input.value`) |
| `PreToolUse` | none (start time recorded) | |
| `PostToolUse` | `tool` | `tool.name`, `tool.parameters`, `output.value`, tool duration |
| `PreModelRequest` | `pre_model_request` | Request id, attempt number, kind |
| `PostModelRequest` | `post_model_request` | The LLM call: status, error, token usage, attempt duration |
| `Stop` | `stop` | The final assistant message (`output.value`) |
| `Interrupt` | `interrupt` | The interrupted turn |
| `SubagentStart` | `subagent_start` | Subagent id and type |
| `SubagentStop` | `subagent_stop` | Subagent id and type, its last message, subagent duration |
| `PermissionRequest` | `permission_request` | `tool.name`, `tool.parameters`, the request description |
| `PreCompact` | `pre_compact` | Trigger (`manual` or `auto`) |
| `PostCompact` | `post_compact` | Trigger, compaction duration |

### Span attributes

On every span, when Codex sends the field:

| Attribute | Source |
|---|---|
| `session.id` | `session_id` |
| `run.id` | `turn_id` (turn-scoped hooks) |
| `agentguard.hook_name` | the hook, in snake case (`session_start`, `post_tool_use`, ...) |
| `llm.model_name` | `model` |
| `llm.provider` | `model_provider` from the first record of the session transcript; `openai` when the transcript cannot be read |
| `cwd` | `cwd`, the session's working directory |
| `codex.permission_mode` | `permission_mode` |
| `agentguard.subagent.id`, `agentguard.subagent.type` | `agent_id`, `agent_type` (subagent spans, and any other hook fired inside a subagent) |

Three spans carry the kind attribute the app's OpenInference views key on:

| Span | Kind attribute | The app derives |
|---|---|---|
| `post_model_request` | `openinference.span.kind=LLM` | `llm_request` / `llm_response` events, and the `llm.*` metrics |
| `tool` | `openinference.span.kind=TOOL` | `tool_invoke` / `tool_complete` events |
| `session` | `agentguard.span.kind=SESSION` | `session_start` / `session_end` events |

Per span:

| Attribute | Set on | Source |
|---|---|---|
| `source` | `session_start` | `source` |
| `codex.session.end_reason` | `session` | `reason` |
| `input.value` | `user_prompt_submit` | `prompt`, as JSON: `{"messages": [{"role": "user", "content": "..."}]}` |
| `tool.name`, `tool.parameters`, `output.value`, `tool_use_id` | `tool` | `tool_name`, `tool_input`, `tool_response`, `tool_use_id` |
| `task.id` | `tool`: the tool call id; model request spans: the request id; subagent spans: the subagent id | `tool_use_id`, `request_id`, `agent_id` |
| `codex.request.id`, `codex.request.attempt`, `codex.request.kind`, `codex.thread_id` | model request spans | `request_id`, `attempt_number`, `kind`, `thread_id` |
| `codex.request.status`, `codex.request.error` | `post_model_request` | `status` (`completed`, `failed`, `cancelled`), `error` |
| `llm.token_count.prompt`, `.completion`, `.total`, `.prompt_details.cache_read`, `.prompt_details.cache_write`, `.completion_details.reasoning` | `post_model_request`, when Codex reports usage | `token_usage` |
| `agentguard.response.text`, `.text_chars`, `.tool_calls`, `.phase` | `post_model_request`, when the request is found in the session transcript | the response in the transcript; `tool_calls` is a JSON list of `{id, name}` |
| `agentguard.request.effort`, `agentguard.request.summary` | `post_model_request`, same condition | the turn's `turn_context` in the transcript |
| `output.value` | `stop`, `subagent_stop` | `last_assistant_message` |
| `codex.stop_hook_active` | `stop`, `subagent_stop` | `stop_hook_active` |
| `codex.agent_transcript_path` | `subagent_stop` | `agent_transcript_path` |
| `tool.name`, `tool.parameters`, `codex.permission.description` | `permission_request` | `tool_name`, `tool_input`, `tool_input.description` |
| `codex.compact.trigger` | `pre_compact`, `post_compact` | `trigger` |

An attribute is left off the span when Codex does not send the field. A
`post_model_request` span with status `failed` also has the OTel span status
`ERROR`. Token counts are passed through as Codex reports them; whether
`input_tokens` already includes the cached tokens is not yet confirmed (see
[`docs/todo.md`](../docs/todo.md), item 0.4).

### Prompts, model requests and final responses

These are three separate records, so counting one does not count another:

- **Prompt** — one `user_prompt_submit` span per prompt. It is not an LLM
  call: it has no duration and no token usage.
- **Model request** — one `pre_model_request` / `post_model_request` pair per
  attempt. Only `post_model_request` is an LLM-kind span, so there is one LLM
  call per attempt, with its real latency and token usage. A retry is a new
  pair with the same `codex.request.id` and the next `codex.request.attempt`.
- **Final response** — one `stop` span per completed turn, with the assistant's
  last message and no usage. `Stop` ends a turn, not the session. An
  interrupted turn produces an `interrupt` span instead.

Subagent hooks carry the parent's `session.id`; `agentguard.subagent.id`
identifies the child.

### The response of a model request

The `PostModelRequest` payload has the token usage of a request and none of
its content. The plugin reads the content from the session transcript
(`transcript_path`) and adds it to the `post_model_request` row or span:

| Hook-event row (`event_data`) | Span attribute | Content |
|---|---|---|
| `response.text` | `agentguard.response.text` | The assistant text of the response, cut to `AGENTGUARD_LLM_CONTENT_CHARS`. Left out when `AGENTGUARD_LLM_CONTENT=false`. |
| `response.text_chars` | `agentguard.response.text_chars` | Length of the text before the cut |
| `response.tool_calls` | `agentguard.response.tool_calls` | The tool calls the response asked for, as `{id, name}`. The id is the model's call id (the transcript's `call_id`); see the note on tool call ids below. Inputs and results are on the tool events. |
| `response.phase` | `agentguard.response.phase` | `commentary` or `final_answer`, when Codex records it |
| `request.effort`, `request.summary` | `agentguard.request.effort`, `agentguard.request.summary` | The reasoning settings of the turn |

Notes:

- When the hook runs, the transcript holds the items of the response and not
  yet the `token_usage_record` line that closes the request: Codex writes that
  line after the hook has returned (seen with Codex 0.172.0). The plugin takes
  the response items written since the previous request of the turn. In a
  transcript that already has the closing line, the request is found by its
  `response_id`, or by its turn and token counts when there is no id.
- The plugin does not wait in the usual case. Only when the transcript has
  nothing of the request yet does it wait, up to 0.25 seconds; Codex waits for
  the hook during that time.
- The fields are left out for a failed or cancelled attempt, for a compaction
  request (its summary is not a response item), and when the transcript cannot
  be read or has a format this version does not know.
- **Tool call ids.** For a function the model calls directly (`spawn_agent`,
  `wait_agent`), the id equals the `tool_use_id` of the tool hooks. For shell
  commands it does not: the model calls `exec` with a script, and each command
  the script runs is a tool call with a `tool_use_id` of its own (`exec-…`).
  One `exec` call can run several commands. To link them, use time: Codex
  starts the tool calls of a request before or about when it reports the
  request as completed, so they begin between its `pre_model_request` and the
  next one.
- `PostModelRequest` and the tool hooks of the same response run at about the
  same time, in no fixed order. The duration of a request can include the
  start of its tool calls, and its `post_model_request` row can arrive after
  the `pre_tool_use` row of a call it asked for.
- Reasoning content is not sent: the transcript holds it encrypted. Its size
  is `reasoning_output_tokens` in the token usage.
- The span attributes are AgentGuard's own names, not OpenInference's
  `llm.output_messages`, so the app does not show a line of commentary before
  a tool call as the assistant's reply.

### What the AgentGuard app shows

With the app's current OpenInference views (app 0.4.0), a Codex session gives:

- `agentguard_cim_event`: `session_start` / `session_end`, `llm_request` /
  `llm_response` per model request, and `tool_invoke` / `tool_complete`, each
  with agent type `codex`, the model, the provider, and `cwd` in
  `raw_event_data`.
- `agentguard_cim_metrics`: `llm.call`, `llm.latency_ms` and the token metrics,
  one set per model request.

The prompt text, the reply text and the live `session_start` are in
`otel_traces` (the `user_prompt_submit`, `stop` and `session_start` spans) but
the app does not turn them into CIM events yet; that is
[timeplus-io/apps#69](https://github.com/timeplus-io/apps/issues/69).

### Pairing and timing

Each hook is its own process, so opening events record their start time on
disk, in `~/.agentguard/<agent-id>/codex-starts/`, and the closing event's
span starts there. Tool calls are paired by session, turn and `tool_use_id`
(so overlapping tool calls do not overwrite each other's start time), model
requests by request id and attempt number, subagents by subagent id,
compactions by turn, and the session by session id. Without a matching opening event the
span is still emitted, with no duration. Entries nobody collected are removed
after 24 hours.

### Observe only

The plugin never answers a hook. It writes nothing to stdout and exits 0, which
Codex treats as "no opinion": `PermissionRequest` is recorded and the approval
decision stays with Codex's normal flow, `Stop` does not continue the turn, and
`PreCompact` does not stop a compaction. Hook events this plugin does not know
are ignored, so a newer Codex can add hooks without breaking it.

The model request hooks run once per attempt, and each hook is a new process
(about 0.15 s on a laptop with a reachable endpoint). Remove `PreModelRequest`
and `PostModelRequest` from your configuration if you do not need per-attempt
status and token usage.

## Development

```bash
make test    # unit tests; the end-to-end OTel tests are skipped unless the SDK is installed
make build   # sdist + wheel into dist/ (needs hatch)
```

The plugin writes nothing to stdout and returns 0 even when it fails — any
error goes to stderr — so hook output cannot alter a Codex turn.

### Local end-to-end test

```bash
cd /path/to/AgentGuard

# 1. venv with the plugin and the in-repo SDK (drop `-e sdk/python` to use the PyPI release)
uv venv ~/venvs/agentguard-codex --python 3.12
uv pip install --python ~/venvs/agentguard-codex/bin/python \
  -e sdk/python -e agents/codex/agentguard-plugin

# 2. merge this package's hooks.json into ~/.codex/hooks.json, replacing
#    "command" with the venv's absolute path plus the plugin's env vars:
#      "command": "env AGENTGUARD_AGENT_ID=codex-local \
#         OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
#         /Users/you/venvs/agentguard-codex/bin/agentguard-codex"

# 3. start Codex, run /hooks, review and trust the AgentGuard entries, quit
codex

# 4. run a turn
codex exec --skip-git-repo-check -s workspace-write \
  "Run pwd, then create done.txt containing ok."

# 5. inspect the exported spans at the configured OTLP endpoint (the app's
#    otel_traces, or any local OTLP collector), then remove the AgentGuard
#    entries from ~/.codex/hooks.json
```

## Publishing

Releases are published to PyPI by CI:

1. Bump `version` in `pyproject.toml` and `__version__` in `agentguard_codex/__init__.py`, and merge.
2. Publish a GitHub Release tagged `codex-plugin-v<version>` (for example `codex-plugin-v0.1.1`).

The `Publish Codex plugin` workflow tests, builds and uploads `timeplus-agentguard-codex-plugin`. It fails if the tag does not match the package version. Running it manually builds and validates without uploading; `make check` does the same locally (needs `hatch` and `twine`).
