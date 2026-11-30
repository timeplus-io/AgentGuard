import { readFileSync } from "fs";
import { homedir } from "os";

const MAX_MESSAGES = parseInt(process.env.AGENTGUARD_TRANSCRIPT_MESSAGES ?? "50", 10);
const MAX_CONTENT_CHARS = parseInt(process.env.AGENTGUARD_TRANSCRIPT_CONTENT_CHARS ?? "10000", 10);

export type TranscriptMessage = {
  role: string;
  timestamp: string;
  content: unknown;
};

/** Token counts as the Anthropic API reports them: input_tokens excludes cached tokens. */
type TokenCounts = {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
};

/** The settings a request was sent with. Only the ones the transcript records are set. */
export type LlmRequestSettings = {
  /** What made the request, e.g. `repl_main_thread`. */
  query_source?: string;
  max_tokens?: number;
  effort?: string;
  /** Thinking mode, e.g. `adaptive`. */
  thinking?: string;
};

/** One model request (one API response), rebuilt from the transcript. */
export type LlmCall = TokenCounts & {
  message_id: string;
  request_id: string;
  model: string;
  stop_reason: string;
  /** Id of the turn (the prompt) the request belongs to; "" when the transcript has none. */
  prompt_id: string;
  /** ISO time of the last transcript entry of the response. */
  timestamp: string;
  /** ISO time the request was sent; "" when the transcript does not record it. */
  started_at: string;
  /** Request-to-response time; null when the transcript does not record the request. */
  duration_ms: number | null;
  is_sidechain: boolean;
  /** The text blocks of the response, joined by a newline. Not cut. */
  text: string;
  /** The tool calls the response asked for; `id` is the `tool_use_id` of the tool hooks. */
  tool_calls: { id: string; name: string }[];
  /** Thinking tokens of the response; null when the usage does not report them. */
  thinking_tokens: number | null;
  /** Time spent thinking; null when the transcript does not record it. */
  thinking_duration_ms: number | null;
  /** null when the transcript has no `api-request` entry for the request. */
  request: LlmRequestSettings | null;
  /**
   * What the usage of the response says besides the token counts, with the
   * names of the Anthropic API: `service_tier`, `speed`, `inference_geo`,
   * `cache_creation` (cache writes by lifetime) and `server_tool_use`.
   * Only what the transcript has.
   */
  usage_detail: Record<string, unknown>;
  /** The model Claude Code asked for; the response can come from another. "" when not recorded. */
  requested_model: string;
};

export type ModelUsage = TokenCounts & {
  model: string;
  total_tokens: number;
  duration_ms: number;
  llm_calls: number;
};

/** Token usage of one turn: the model requests since the previous Stop. */
export type TranscriptUsage = TokenCounts & {
  scope: "turn";
  total_tokens: number;
  duration_ms: number;
  /** Model of the last request of the turn. */
  model: string;
  llm_calls: number;
  /** Prompt size of the last main-thread request: input + cache read + cache write. */
  context_tokens: number;
  /** The same counts split by model, in order of first use. */
  models: ModelUsage[];
};

function toNum(v: unknown): number {
  return typeof v === "number" ? v : 0;
}

function resolvePath(p: string): string {
  return p.startsWith("~/") ? p.replace("~", homedir()) : p;
}

function truncateContent(content: unknown): unknown {
  if (typeof content === "string") {
    return content.length > MAX_CONTENT_CHARS
      ? content.slice(0, MAX_CONTENT_CHARS) + `...[truncated ${content.length - MAX_CONTENT_CHARS} chars]`
      : content;
  }
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block !== "object" || block === null) return block;
      const b = block as Record<string, unknown>;
      if (typeof b["text"] === "string") {
        return { ...b, text: truncateContent(b["text"]) };
      }
      if (Array.isArray(b["content"])) {
        return { ...b, content: truncateContent(b["content"]) };
      }
      return b;
    });
  }
  return content;
}

/**
 * Reads a Claude Code transcript JSONL file and returns the last MAX_MESSAGES messages.
 * Each message contains the role, timestamp, and (truncated) content blocks.
 * Returns an empty array if the file cannot be read or parsed.
 */
export function readTranscript(transcriptPath: string): TranscriptMessage[] {
  try {
    const resolvedPath = resolvePath(transcriptPath);
    const raw = readFileSync(resolvedPath, "utf8");
    const messages: TranscriptMessage[] = [];

    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as Record<string, unknown>;
        const msg = entry["message"] as Record<string, unknown> | undefined;
        if (!msg) continue;
        messages.push({
          role: typeof msg["role"] === "string"
            ? msg["role"]
            : String(entry["type"] ?? "unknown"),
          timestamp: typeof entry["timestamp"] === "string" ? entry["timestamp"] : "",
          content: truncateContent(msg["content"]),
        });
      } catch {
        // skip malformed lines
      }
    }

    return messages.slice(-MAX_MESSAGES);
  } catch {
    return [];
  }
}

const TOKEN_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
] as const;

// Claude Code writes these after the Stop hooks of a turn have run, so the
// entries after the last one belong to the turn that is ending now.
const TURN_END_SUBTYPES = new Set(["stop_hook_summary", "turn_duration"]);

function toStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function toObj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

const USAGE_TEXT_FIELDS = ["service_tier", "speed", "inference_geo"] as const;
const USAGE_COUNT_GROUPS = ["cache_creation", "server_tool_use"] as const;

/** Copies the non-token fields of a response's usage into `detail`. */
function readUsageDetail(usage: Record<string, unknown>, detail: Record<string, unknown>): void {
  for (const f of USAGE_TEXT_FIELDS) {
    if (toStr(usage[f])) detail[f] = toStr(usage[f]);
  }
  for (const g of USAGE_COUNT_GROUPS) {
    const counts = Object.entries(toObj(usage[g])).filter(([, v]) => typeof v === "number");
    if (counts.length > 0) detail[g] = Object.fromEntries(counts);
  }
}

/** The settings of a request, from its `api-request` transcript entry. */
function requestSettings(entry: Record<string, unknown>): LlmRequestSettings {
  const params = toObj(entry["params"]);
  const settings: LlmRequestSettings = {};
  if (toStr(entry["querySource"])) settings.query_source = toStr(entry["querySource"]);
  if (typeof params["max_tokens"] === "number") settings.max_tokens = params["max_tokens"];
  const effort = toStr(toObj(params["output_config"])["effort"]);
  if (effort) settings.effort = effort;
  const thinking = toStr(toObj(params["thinking"])["type"]);
  if (thinking) settings.thinking = thinking;
  return settings;
}

/**
 * Reads a Claude Code transcript JSONL file and returns its model requests,
 * oldest first. With `sinceLastStop` (the default) only the requests after the
 * last end-of-turn marker are returned, i.e. the turn that is ending; a
 * transcript without markers is read from the start.
 *
 * Claude Code writes one assistant entry per content block, and they all repeat
 * the `message.id` and `usage` of the response, so entries are merged by
 * `message.id`. The request time and settings come from the `api-request` entry
 * that the assistant entry names in `requestRef`.
 *
 * The response of a call is its text blocks and the tool calls it asked for.
 * Thinking is reported by size only: Claude Code stores a thinking block
 * without its text.
 *
 * Returns an empty array if the file cannot be read.
 */
export function readTranscriptCalls(
  transcriptPath: string,
  opts: { sinceLastStop?: boolean } = {},
): LlmCall[] {
  const sinceLastStop = opts.sinceLastStop ?? true;
  const requestTimes = new Map<string, string>();
  const requestSettingsById = new Map<string, LlmRequestSettings>();
  // A transcript can hold the same entry twice (a resumed session copies
  // entries): the content of an entry is read once.
  const seenEntries = new Set<string>();
  const requestRefs = new Map<string, string>();
  let calls = new Map<string, LlmCall>();
  // User entries (prompts and tool results) carry the id of their turn;
  // assistant entries do not, so a request takes the id last seen before it.
  let promptId = "";
  try {
    const raw = readFileSync(resolvePath(transcriptPath), "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as Record<string, unknown>;
        const type = entry["type"];

        if (type === "api-request") {
          const id = toStr(entry["id"]);
          if (id) {
            requestTimes.set(id, toStr(entry["timestamp"]));
            requestSettingsById.set(id, requestSettings(entry));
          }
          continue;
        }
        if (type === "system" && TURN_END_SUBTYPES.has(toStr(entry["subtype"]))) {
          if (sinceLastStop) calls = new Map();
          continue;
        }
        if (type === "user") {
          if (toStr(entry["promptId"])) promptId = toStr(entry["promptId"]);
          continue;
        }
        if (type !== "assistant") continue;

        const msg = entry["message"] as Record<string, unknown> | undefined;
        if (!msg || msg["role"] !== "assistant") continue;
        const usage = msg["usage"] as Record<string, unknown> | undefined;
        const model = toStr(msg["model"]);
        // Messages Claude Code makes up itself (API errors, interrupts) are not requests.
        if (!usage || model === "<synthetic>") continue;

        const key = toStr(msg["id"]) || toStr(entry["uuid"]) || `line-${calls.size}`;
        let call = calls.get(key);
        if (!call) {
          call = {
            message_id: toStr(msg["id"]),
            request_id: toStr(entry["requestId"]),
            model,
            stop_reason: "",
            prompt_id: promptId,
            timestamp: "",
            started_at: "",
            duration_ms: null,
            is_sidechain: entry["isSidechain"] === true,
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            text: "",
            tool_calls: [],
            thinking_tokens: null,
            thinking_duration_ms: null,
            request: null,
            usage_detail: {},
            requested_model: "",
          };
          calls.set(key, call);
        }
        // Repeated entries normally carry the same usage; take the largest
        // value in case an early entry was written before the final count.
        for (const f of TOKEN_FIELDS) call[f] = Math.max(call[f], toNum(usage[f]));
        if (!call.model) call.model = model;
        if (toStr(msg["stop_reason"])) call.stop_reason = toStr(msg["stop_reason"]);
        const ts = toStr(entry["timestamp"]);
        if (ts > call.timestamp) call.timestamp = ts;
        const ref = toStr(entry["requestRef"]);
        if (ref) requestRefs.set(key, ref);

        readUsageDetail(usage, call.usage_detail);
        if (toStr(entry["requestedModel"])) call.requested_model = toStr(entry["requestedModel"]);
        const thinkingTokens = toObj(usage["output_tokens_details"])["thinking_tokens"];
        if (typeof thinkingTokens === "number") {
          call.thinking_tokens = Math.max(call.thinking_tokens ?? 0, thinkingTokens);
        }
        const uuid = toStr(entry["uuid"]);
        if (uuid && seenEntries.has(uuid)) continue;
        if (uuid) seenEntries.add(uuid);
        if (typeof entry["thinkingDurationMs"] === "number") {
          call.thinking_duration_ms = (call.thinking_duration_ms ?? 0) + entry["thinkingDurationMs"];
        }
        for (const b of Array.isArray(msg["content"]) ? msg["content"] : []) {
          const blk = toObj(b);
          if (blk["type"] === "text" && toStr(blk["text"])) {
            call.text = call.text ? `${call.text}\n${toStr(blk["text"])}` : toStr(blk["text"]);
          } else if (blk["type"] === "tool_use" && toStr(blk["id"])
            && !call.tool_calls.some((t) => t.id === blk["id"])) {
            call.tool_calls.push({ id: toStr(blk["id"]), name: toStr(blk["name"]) });
          }
        }
      } catch {
        // skip malformed lines
      }
    }
  } catch {
    return [];
  }

  for (const [key, call] of calls) {
    call.request = requestSettingsById.get(requestRefs.get(key) ?? "") ?? null;
    const startedAt = requestTimes.get(requestRefs.get(key) ?? "") ?? "";
    const ms = Date.parse(call.timestamp) - Date.parse(startedAt);
    if (startedAt && Number.isFinite(ms) && ms >= 0) {
      call.started_at = startedAt;
      call.duration_ms = ms;
    }
  }
  return [...calls.values()];
}

/** Sums model requests into the usage of one turn, in total and per model. */
export function summarizeCalls(calls: LlmCall[]): TranscriptUsage {
  const result: TranscriptUsage = {
    scope: "turn",
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    total_tokens: 0,
    duration_ms: 0,
    model: "",
    llm_calls: 0,
    context_tokens: 0,
    models: [],
  };
  const byModel = new Map<string, ModelUsage>();
  for (const call of calls) {
    let m = byModel.get(call.model);
    if (!m) {
      m = {
        model: call.model,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        total_tokens: 0,
        duration_ms: 0,
        llm_calls: 0,
      };
      byModel.set(call.model, m);
    }
    for (const target of [result, m]) {
      for (const f of TOKEN_FIELDS) target[f] += call[f];
      target.total_tokens += call.input_tokens + call.output_tokens;
      target.duration_ms += call.duration_ms ?? 0;
      target.llm_calls++;
    }
    if (call.model) result.model = call.model;
    if (!call.is_sidechain) {
      result.context_tokens =
        call.input_tokens + call.cache_read_input_tokens + call.cache_creation_input_tokens;
    }
  }
  result.models = [...byModel.values()];
  return result;
}

// Claude Code buffers transcript writes: when the Stop hook starts, the last
// response of the turn (the one that ended it) is usually not in the file yet;
// it lands about 100 ms later. Read too early and that request is lost for
// good, because the next Stop only reads what follows this turn's end marker.
const FLUSH_WAIT_MS = 1500;
const FLUSH_POLL_MS = 50;

/** True once the transcript holds the response that ended the turn. */
function turnIsComplete(calls: LlmCall[]): boolean {
  const last = calls[calls.length - 1];
  return last !== undefined && last.stop_reason !== "tool_use";
}

/**
 * The model requests of the turn that is ending, for the Stop hook. Re-reads
 * the transcript until its last request is the one that ended the turn (any
 * stop reason but `tool_use`), for at most `waitMs`; then returns what is there.
 */
export async function readTurnCalls(
  transcriptPath: string,
  opts: { waitMs?: number; pollMs?: number } = {},
): Promise<LlmCall[]> {
  const deadline = Date.now() + (opts.waitMs ?? FLUSH_WAIT_MS);
  const pollMs = opts.pollMs ?? FLUSH_POLL_MS;
  for (;;) {
    const calls = readTranscriptCalls(transcriptPath);
    if (turnIsComplete(calls) || Date.now() >= deadline) return calls;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Token usage of the turn that is ending: the model requests since the previous
 * Stop, counted once each. Returns a zero-value struct if the file cannot be
 * read or the turn made no model request.
 */
export function readTranscriptUsage(transcriptPath: string): TranscriptUsage {
  return summarizeCalls(readTranscriptCalls(transcriptPath));
}
