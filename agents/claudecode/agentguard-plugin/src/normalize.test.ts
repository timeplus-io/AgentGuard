import { describe, it, expect } from "vitest";
import {
  normalize, normalizeContextEvent, normalizeLlmCallEvents, inferProvider,
  completedSubagent, normalizeSyntheticSubagentEnd,
} from "./normalize.js";
import type { LlmCall } from "./transcript.js";

import type { AgentGuardConfig } from "./config.js";

const BASE_CONFIG: AgentGuardConfig = {
  timeplusUrl: "http://localhost:3218",
  ingestApi: "timeplusd",
  workspace: "default",
  database: "ag",
  stream: "agentguard_hook_events",
  username: "proton",
  password: "",
  apiKey: "",
  agentId: "test-agent",
  deploymentId: "test-deploy",
  deploymentName: "Test",
  agentguardUrl: "http://localhost:8080",
  holdFailPolicy: "deny",
  holdsEnabled: false,
  llmContent: true,
  llmContentChars: 4000,
};

describe("normalize", () => {
  it("sets agent_type to 'claudecode'", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    expect(e.agent_type).toBe("claudecode");
  });

  it("sets hook_decision to 'observe' always", () => {
    const e = normalize({ hook_event_name: "PreToolUse", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_decision).toBe("observe");
    expect(e.block_reason).toBe("");
  });

  it("maps session_id from input", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "sess-abc" }, BASE_CONFIG);
    expect(e.session_id).toBe("sess-abc");
  });

  it("populates agent_id and deployment fields from config", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    expect(e.agent_id).toBe("test-agent");
    expect(e.deployment_id).toBe("test-deploy");
    expect(e.deployment_name).toBe("Test");
  });

  it("maps PreToolUse → hook_name 'before_tool_call' with tool_name", () => {
    const e = normalize({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_name: "Bash",
      tool_use_id: "tu-123",
      tool_input: { command: "ls" },
    }, BASE_CONFIG);
    expect(e.hook_name).toBe("before_tool_call");
    expect(e.tool_name).toBe("Bash");
    expect(e.run_id).toBe("s1");
  });

  it("maps PostToolUse → 'after_tool_call' with tool_name", () => {
    const e = normalize({
      hook_event_name: "PostToolUse",
      session_id: "s1",
      tool_name: "Write",
      tool_use_id: "tu-456",
    }, BASE_CONFIG);
    expect(e.hook_name).toBe("after_tool_call");
    expect(e.tool_name).toBe("Write");
    expect(e.run_id).toBe("s1");
  });

  it("maps PostToolUseFailure → 'tool_call_failure'", () => {
    const e = normalize({
      hook_event_name: "PostToolUseFailure",
      session_id: "s1",
      tool_name: "Bash",
      tool_use_id: "tu-789",
    }, BASE_CONFIG);
    expect(e.hook_name).toBe("tool_call_failure");
  });

  it("maps SessionStart → 'session_start' with model", () => {
    const e = normalize({
      hook_event_name: "SessionStart",
      session_id: "s1",
      model: "claude-opus-4-5",
    }, BASE_CONFIG);
    expect(e.hook_name).toBe("session_start");
    expect(e.model).toBe("claude-opus-4-5");
  });

  it("maps SessionEnd → 'session_end'", () => {
    const e = normalize({ hook_event_name: "SessionEnd", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe("session_end");
  });

  it("maps UserPromptSubmit → 'user_prompt_submit'", () => {
    const e = normalize({ hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "hello" }, BASE_CONFIG);
    expect(e.hook_name).toBe("user_prompt_submit");
  });

  it("maps SubagentStart → 'subagent_spawning'", () => {
    const e = normalize({ hook_event_name: "SubagentStart", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe("subagent_spawning");
  });

  it("maps SubagentStop → 'subagent_ended'", () => {
    const e = normalize({ hook_event_name: "SubagentStop", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe("subagent_ended");
  });

  it("maps Stop → 'llm_output'", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe("llm_output");
  });

  it("maps PermissionDenied → 'permission_denied'", () => {
    const e = normalize({ hook_event_name: "PermissionDenied", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe("permission_denied");
  });

  it("maps InstructionsLoaded → 'instructions_loaded' and keeps the file details in event_data", () => {
    const e = normalize({
      hook_event_name: "InstructionsLoaded", session_id: "s1",
      file_path: "/repo/CLAUDE.md", memory_type: "Project", load_reason: "session_start",
    }, BASE_CONFIG);
    expect(e.hook_name).toBe("instructions_loaded");
    expect(e.tool_name).toBe("");
    expect(JSON.parse(e.event_data)).toMatchObject({ file_path: "/repo/CLAUDE.md", memory_type: "Project", load_reason: "session_start" });
  });

  it("maps PreCompact → 'pre_compact' and PostCompact → 'post_compact'", () => {
    expect(normalize({ hook_event_name: "PreCompact", session_id: "s1", trigger: "auto" }, BASE_CONFIG).hook_name).toBe("pre_compact");
    const post = normalize({ hook_event_name: "PostCompact", session_id: "s1", trigger: "manual" }, BASE_CONFIG);
    expect(post.hook_name).toBe("post_compact");
    expect(JSON.parse(post.event_data).trigger).toBe("manual");
  });

  it.each([
    ["PermissionRequest", "permission_request"],
    ["Notification", "notification"],
    ["StopFailure", "stop_failure"],
    ["TaskCreated", "task_created"],
    ["TaskCompleted", "task_completed"],
    ["PostModelSwitch", "model_switched"],
    ["ConfigChange", "config_change"],
  ])("maps %s → '%s'", (event, hookName) => {
    const e = normalize({ hook_event_name: event, session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe(hookName);
    expect(e.hook_decision).toBe("observe");
  });

  it("keeps tool_name only for tool-call hooks, not for PermissionRequest", () => {
    const e = normalize({ hook_event_name: "PermissionRequest", session_id: "s1", tool_name: "Bash" }, BASE_CONFIG);
    expect(e.tool_name).toBe("");
    expect(JSON.parse(e.event_data).tool_name).toBe("Bash");
  });

  it("falls back to lowercased hook_event_name for unknown events", () => {
    const e = normalize({ hook_event_name: "SomeNewEvent", session_id: "s1" }, BASE_CONFIG);
    expect(e.hook_name).toBe("somenewevent");
  });

  it("stores full input JSON in event_data", () => {
    const input = { hook_event_name: "Stop", session_id: "s1", some_field: 42 };
    const e = normalize(input, BASE_CONFIG);
    expect(JSON.parse(e.event_data)).toEqual(input);
  });

  it("sets run_id to session_id for all events (no run concept in Claude Code)", () => {
    const tool = normalize({ hook_event_name: "PreToolUse", session_id: "s1", tool_use_id: "tu-abc" }, BASE_CONFIG);
    expect(tool.run_id).toBe("s1");
    const stop = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    expect(stop.run_id).toBe("s1");
  });

  it("defaults model to empty string for non-SessionStart events", () => {
    const e = normalize({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash" }, BASE_CONFIG);
    expect(e.model).toBe("");
  });

  it("defaults session_key to empty string always", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    expect(e.session_key).toBe("");
  });

  it("infers provider from model on SessionStart", () => {
    const direct = normalize({ hook_event_name: "SessionStart", session_id: "s1", model: "claude-sonnet-4-6" }, BASE_CONFIG);
    expect(direct.provider).toBe("anthropic");

    const vertex = normalize({ hook_event_name: "SessionStart", session_id: "s1", model: "claude-sonnet-4-6@20251001" }, BASE_CONFIG);
    expect(vertex.provider).toBe("vertex");

    const bedrock = normalize({ hook_event_name: "SessionStart", session_id: "s1", model: "anthropic.claude-3-5-sonnet-20241022-v2:0" }, BASE_CONFIG);
    expect(bedrock.provider).toBe("bedrock");
  });

  it("infers provider from _llm_usage.model on Stop events", () => {
    const vertex = normalize({
      hook_event_name: "Stop",
      session_id: "s1",
      _llm_usage: { model: "claude-opus-4-6@20251001", llm_calls: 1 },
    }, BASE_CONFIG);
    expect(vertex.model).toBe("claude-opus-4-6@20251001");
    expect(vertex.provider).toBe("vertex");
  });

  it("sets provider to empty string when model is unknown (non-LLM events)", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    expect(e.model).toBe("");
    expect(e.provider).toBe("");
  });

  it("event_time is epoch milliseconds", () => {
    const before = Date.now();
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    const after = Date.now();
    expect(typeof e.event_time).toBe("number");
    expect(e.event_time).toBeGreaterThanOrEqual(before);
    expect(e.event_time).toBeLessThanOrEqual(after);
  });

  it("never embeds _transcript in regular hook event_data", () => {
    const e = normalize({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG);
    const data = JSON.parse(e.event_data);
    expect(data["_transcript"]).toBeUndefined();
  });
});

describe("normalizeContextEvent", () => {
  const transcript = [
    { role: "user", timestamp: "2026-01-01T00:00:00.000Z", content: [{ type: "text", text: "Hello" }] },
    { role: "assistant", timestamp: "2026-01-01T00:00:01.000Z", content: [{ type: "text", text: "Hi" }] },
  ];

  it("produces hook_name 'prompt_context' for UserPromptSubmit trigger", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "UserPromptSubmit", session_id: "s1" },
      BASE_CONFIG, "prompt_context", transcript,
    );
    expect(e.hook_name).toBe("prompt_context");
  });

  it("produces hook_name 'llm_context' for Stop trigger", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1" },
      BASE_CONFIG, "llm_context", transcript,
    );
    expect(e.hook_name).toBe("llm_context");
  });

  it("carries session_id from triggering input", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "sess-xyz" },
      BASE_CONFIG, "llm_context", transcript,
    );
    expect(e.session_id).toBe("sess-xyz");
  });

  it("sets run_id to session_id, tool_name/model/provider to empty strings", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1" },
      BASE_CONFIG, "llm_context", transcript,
    );
    expect(e.run_id).toBe("s1");
    expect(e.tool_name).toBe("");
    expect(e.model).toBe("");
    expect(e.provider).toBe("");
  });

  it("embeds messages array and message_count in event_data", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1" },
      BASE_CONFIG, "llm_context", transcript,
    );
    const data = JSON.parse(e.event_data);
    expect(data["message_count"]).toBe(2);
    expect(data["messages"]).toEqual(transcript);
  });

  it("sets agent_type to 'claudecode'", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1" },
      BASE_CONFIG, "llm_context", transcript,
    );
    expect(e.agent_type).toBe("claudecode");
  });

  it("sets hook_decision to 'observe'", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1" },
      BASE_CONFIG, "llm_context", transcript,
    );
    expect(e.hook_decision).toBe("observe");
  });
});

describe("normalizeLlmCallEvents", () => {
  const call: LlmCall = {
    message_id: "msg_1", request_id: "req_1", model: "claude-fable-5-2", stop_reason: "tool_use",
    prompt_id: "",
    timestamp: "2026-01-01T00:00:03.000Z", started_at: "2026-01-01T00:00:00.500Z", duration_ms: 2500,
    is_sidechain: false,
    input_tokens: 100, output_tokens: 40, cache_creation_input_tokens: 7, cache_read_input_tokens: 5000,
    text: "", tool_calls: [], thinking_tokens: null, thinking_duration_ms: null, request: null,
    usage_detail: {}, requested_model: "",
  };
  const input = { hook_event_name: "Stop", session_id: "s1" };

  it("builds one llm_call row per request, timed at the response", () => {
    const events = normalizeLlmCallEvents(input, BASE_CONFIG, [call, { ...call, message_id: "msg_2" }]);
    expect(events).toHaveLength(2);
    const e = events[0];
    expect(e.hook_name).toBe("llm_call");
    expect(e.event_time).toBe(Date.parse("2026-01-01T00:00:03.000Z"));
    expect(e.session_id).toBe("s1");
    expect(e.run_id).toBe("s1");
    expect(e.model).toBe("claude-fable-5-2");
    expect(e.provider).toBe("anthropic");
    expect(e.agent_type).toBe("claudecode");
    expect(JSON.parse(e.event_data)).toEqual({
      message_id: "msg_1", request_id: "req_1", model: "claude-fable-5-2", stop_reason: "tool_use",
      usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 7, total_tokens: 140 },
      duration_ms: 2500, started_at: "2026-01-01T00:00:00.500Z",
      is_sidechain: false,
      response: { text: "", text_chars: 0, tool_calls: [] },
    });
  });

  it("adds the response and the request settings (#330)", () => {
    const [e] = normalizeLlmCallEvents(input, BASE_CONFIG, [{
      ...call,
      text: "I will read the file.",
      tool_calls: [{ id: "toolu_1", name: "Read" }],
      thinking_tokens: 120, thinking_duration_ms: 800,
      request: { query_source: "repl_main_thread", max_tokens: 128000, effort: "medium", thinking: "adaptive" },
    }]);
    const data = JSON.parse(e.event_data) as Record<string, unknown>;
    expect(data.response).toEqual({
      text: "I will read the file.", text_chars: 21,
      tool_calls: [{ id: "toolu_1", name: "Read" }],
      thinking_tokens: 120, thinking_duration_ms: 800,
    });
    expect(data.request).toEqual({ query_source: "repl_main_thread", max_tokens: 128000, effort: "medium", thinking: "adaptive" });
  });

  it("adds the usage detail to usage and the requested model to request (#330)", () => {
    const [e] = normalizeLlmCallEvents(input, BASE_CONFIG, [{
      ...call,
      usage_detail: { service_tier: "standard", cache_creation: { ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 0 } },
      requested_model: "claude-fable-5-2",
    }]);
    const data = JSON.parse(e.event_data) as Record<string, unknown>;
    expect(data.usage).toEqual({
      input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 7, total_tokens: 140,
      service_tier: "standard", cache_creation: { ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 0 },
    });
    expect(data.request).toEqual({ requested_model: "claude-fable-5-2" });
  });

  it("cuts the response text to the limit and keeps its full length", () => {
    const [e] = normalizeLlmCallEvents(input, { ...BASE_CONFIG, llmContentChars: 10 }, [{ ...call, text: "x".repeat(25) }]);
    expect(JSON.parse(e.event_data).response).toEqual({ text: "x".repeat(10), text_chars: 25, tool_calls: [] });
  });

  it("sends no response text when content is off, but keeps its length and the tool calls", () => {
    const [e] = normalizeLlmCallEvents(input, { ...BASE_CONFIG, llmContent: false },
      [{ ...call, text: "secret", tool_calls: [{ id: "toolu_1", name: "Read" }] }]);
    expect(JSON.parse(e.event_data).response).toEqual({ text_chars: 6, tool_calls: [{ id: "toolu_1", name: "Read" }] });
  });

  it("leaves the request out when the transcript does not record it or has no settings", () => {
    for (const request of [null, {}]) {
      const [e] = normalizeLlmCallEvents(input, BASE_CONFIG, [{ ...call, request }]);
      expect("request" in (JSON.parse(e.event_data) as object)).toBe(false);
    }
  });

  it("leaves duration_ms out when the request time is unknown", () => {
    const [e] = normalizeLlmCallEvents(input, BASE_CONFIG, [{ ...call, duration_ms: null, started_at: "" }]);
    const data = JSON.parse(e.event_data) as Record<string, unknown>;
    expect("duration_ms" in data).toBe(false);
    expect("started_at" in data).toBe(false);
  });

  it("falls back to the current time when the response has no timestamp", () => {
    const before = Date.now();
    const [e] = normalizeLlmCallEvents(input, BASE_CONFIG, [{ ...call, timestamp: "" }]);
    expect(e.event_time).toBeGreaterThanOrEqual(before);
  });

  it("marks the requests of a sub-agent", () => {
    const [e] = normalizeLlmCallEvents(
      { hook_event_name: "SubagentStop", session_id: "s1" }, BASE_CONFIG, [call],
      { agent_id: "a1b2", agent_type: "Explore" },
    );
    expect(e.session_id).toBe("s1");
    expect(JSON.parse(e.event_data)).toMatchObject({
      is_sidechain: true, subagent_id: "a1b2", subagent_type: "Explore",
    });
  });
});

describe("run_id is the turn id (#325)", () => {
  it("uses prompt_id when the hook has one", () => {
    const e = normalize({ hook_event_name: "PreToolUse", session_id: "s1", prompt_id: "p1" }, BASE_CONFIG);
    expect(e.run_id).toBe("p1");
    expect(e.session_id).toBe("s1");
  });

  it("falls back to session_id without a prompt_id", () => {
    expect(normalize({ hook_event_name: "SessionStart", session_id: "s1" }, BASE_CONFIG).run_id).toBe("s1");
    expect(normalize({ hook_event_name: "Stop", session_id: "s1", prompt_id: "" }, BASE_CONFIG).run_id).toBe("s1");
    expect(normalize({ hook_event_name: "Stop", session_id: "s1", prompt_id: 7 }, BASE_CONFIG).run_id).toBe("s1");
  });

  it("carries the prompt_id of the triggering hook into context events", () => {
    const e = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1", prompt_id: "p1" }, BASE_CONFIG, "llm_context", [],
    );
    expect(e.run_id).toBe("p1");
    expect(JSON.parse(e.event_data)).toEqual({ prompt_id: "p1", message_count: 0, messages: [] });

    const noTurn = normalizeContextEvent(
      { hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG, "llm_context", [],
    );
    expect(noTurn.run_id).toBe("s1");
    expect("prompt_id" in (JSON.parse(noTurn.event_data) as object)).toBe(false);
  });

  it("gives llm_call rows the turn of the request, then of the hook, then the session", () => {
    const call: LlmCall = {
      message_id: "m", request_id: "r", model: "claude-fable-5-2", stop_reason: "", prompt_id: "p-call",
      timestamp: "2026-01-01T00:00:03.000Z", started_at: "", duration_ms: null, is_sidechain: false,
      input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
      text: "", tool_calls: [], thinking_tokens: null, thinking_duration_ms: null, request: null,
    usage_detail: {}, requested_model: "",
    };
    const hook = { hook_event_name: "Stop", session_id: "s1", prompt_id: "p-hook" };
    const [own, fromHook] = normalizeLlmCallEvents(hook, BASE_CONFIG, [call, { ...call, prompt_id: "" }]);
    expect(own.run_id).toBe("p-call");
    expect(JSON.parse(own.event_data)).toMatchObject({ prompt_id: "p-call" });
    expect(fromHook.run_id).toBe("p-hook");
    expect(JSON.parse(fromHook.event_data)).toMatchObject({ prompt_id: "p-hook" });
    const [none] = normalizeLlmCallEvents({ hook_event_name: "Stop", session_id: "s1" }, BASE_CONFIG, [{ ...call, prompt_id: "" }]);
    expect(none.run_id).toBe("s1");
    expect("prompt_id" in (JSON.parse(none.event_data) as object)).toBe(false);
  });
});

describe("sub-agent start and end (#309)", () => {
  const agentResult = {
    hook_event_name: "PostToolUse", session_id: "s1", prompt_id: "p1", tool_name: "Agent", tool_use_id: "toolu_1",
    tool_response: { status: "completed", agentId: "a1b2", agentType: "web-fetch",
      totalDurationMs: 4446, totalTokens: 5728, totalToolUseCount: 1 },
  };

  it("finds the sub-agent of a foreground Agent call that completed", () => {
    expect(completedSubagent(agentResult)).toEqual({ agent_id: "a1b2", agent_type: "web-fetch" });
  });

  it("finds none for a background launch, another tool, another hook or a missing id", () => {
    const launched = { ...agentResult, tool_response: { status: "async_launched", isAsync: true, agentId: "a1b2" } };
    expect(completedSubagent(launched)).toBeNull();
    expect(completedSubagent({ ...agentResult, tool_name: "Bash" })).toBeNull();
    expect(completedSubagent({ ...agentResult, hook_event_name: "PreToolUse" })).toBeNull();
    expect(completedSubagent({ ...agentResult, tool_response: { status: "completed" } })).toBeNull();
    expect(completedSubagent({ ...agentResult, tool_response: undefined })).toBeNull();
  });

  it("builds a subagent_ended row with the fields of the real one, marked synthetic", () => {
    const e = normalizeSyntheticSubagentEnd(
      agentResult, BASE_CONFIG, { agent_id: "a1b2", agent_type: "web-fetch" }, "/t/s1/subagents/agent-a1b2.jsonl",
    );
    expect(e.hook_name).toBe("subagent_ended");
    expect(e.session_id).toBe("s1");
    expect(e.run_id).toBe("p1");
    expect(e.agent_type).toBe("claudecode");
    expect(JSON.parse(e.event_data)).toEqual({
      session_id: "s1", prompt_id: "p1", hook_event_name: "SubagentStop",
      agent_id: "a1b2", agent_type: "web-fetch", agent_transcript_path: "/t/s1/subagents/agent-a1b2.jsonl",
      synthetic: true, source: "agent_tool_result", tool_use_id: "toolu_1",
      total_duration_ms: 4446, total_tokens: 5728, total_tool_use_count: 1,
    });
  });

  it("marks the SubagentStop of an internal helper, and only that", () => {
    const helper = normalize({ hook_event_name: "SubagentStop", session_id: "s1", agent_id: "h1", agent_type: "" }, BASE_CONFIG);
    expect(JSON.parse(helper.event_data)).toMatchObject({ internal_helper: true });
    const real = normalize({ hook_event_name: "SubagentStop", session_id: "s1", agent_id: "a1", agent_type: "Explore" }, BASE_CONFIG);
    expect("internal_helper" in (JSON.parse(real.event_data) as object)).toBe(false);
    const start = normalize({ hook_event_name: "SubagentStart", session_id: "s1", agent_id: "a1" }, BASE_CONFIG);
    expect("internal_helper" in (JSON.parse(start.event_data) as object)).toBe(false);
  });
});

describe("inferProvider", () => {
  it("returns 'anthropic' for a plain Claude model name", () => {
    expect(inferProvider("claude-sonnet-4-6")).toBe("anthropic");
    expect(inferProvider("claude-opus-4-5")).toBe("anthropic");
    expect(inferProvider("claude-3-5-sonnet-20241022")).toBe("anthropic");
  });

  it("returns 'vertex' for Vertex AI model IDs (contain '@')", () => {
    expect(inferProvider("claude-sonnet-4-6@20251001")).toBe("vertex");
    expect(inferProvider("claude-opus-4-6@20251001")).toBe("vertex");
    expect(inferProvider("claude-3-5-sonnet-v2@20241022")).toBe("vertex");
  });

  it("returns 'bedrock' for AWS Bedrock model IDs", () => {
    expect(inferProvider("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("bedrock");
    expect(inferProvider("us.anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("bedrock");
    expect(inferProvider("eu.anthropic.claude-3-opus-20240229-v1:0")).toBe("bedrock");
    expect(inferProvider("ap.anthropic.claude-3-haiku-20240307-v1:0")).toBe("bedrock");
  });

  it("returns 'anthropic' for an empty string (callers must guard with model ? inferProvider(model) : '')", () => {
    expect(inferProvider("")).toBe("anthropic");
  });
});
