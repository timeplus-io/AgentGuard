import { hostname } from "os";

/**
 * Which Timeplus HTTP surface receives hook events.
 *  - "timeplusd": timeplusd's own HTTP interface (port 3218) — the default.
 *  - "rest":      the Timeplus REST API served by the web console / API
 *                 server (port 8000, or its HTTPS ingress) — for deployments
 *                 where timeplusd is not directly reachable. Same Basic-auth
 *                 username/password as timeplusd, or an API key (`apiKey`).
 */
export type IngestApi = "timeplusd" | "rest";

/** Unknown / unset values fall back to the default (timeplusd). */
export function resolveIngestApi(raw: string | undefined): IngestApi {
  const v = raw?.trim().toLowerCase();
  return v === "rest" ? "rest" : "timeplusd";
}

export type AgentGuardConfig = {
  timeplusUrl: string;
  ingestApi: IngestApi;
  workspace: string;
  database: string;
  stream: string;
  username: string;
  password: string;
  /**
   * A Timeplus REST API key (`tpk_...`), sent in place of the username and
   * password. Used in "rest" mode only: timeplusd does not accept a key.
   */
  apiKey: string;
  agentId: string;
  deploymentId: string;
  deploymentName: string;
  agentguardUrl: string;
  holdFailPolicy: "deny" | "allow";
  holdsEnabled: boolean;
  /** Send the response text of each model request on its `llm_call` row. */
  llmContent: boolean;
  /** The response text of an `llm_call` row is cut to this many characters. */
  llmContentChars: number;
};

const DEFAULTS: AgentGuardConfig = {
  timeplusUrl: "http://localhost:3218",
  ingestApi: "timeplusd",
  workspace: "default",
  database: "ag",
  stream: "agentguard_hook_events",
  username: "proton",
  password: "",
  apiKey: "",
  agentId: "",
  deploymentId: "default",
  deploymentName: "Default",
  agentguardUrl: "http://localhost:8080",
  holdFailPolicy: "deny",
  holdsEnabled: false,
  llmContent: true,
  llmContentChars: 4000,
};

/** On unless set to a value that says off. */
function resolveSwitch(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (v === undefined || v === "") return fallback;
  return !["false", "0", "off", "no"].includes(v);
}

/** A whole number of 0 or more; anything else gives the default. */
function resolveCount(raw: string | undefined, fallback: number): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return fallback;
  return parseInt(raw.trim(), 10);
}

export function resolveConfig(): AgentGuardConfig {
  return {
    timeplusUrl: process.env.AGENTGUARD_TIMEPLUS_URL || DEFAULTS.timeplusUrl,
    ingestApi: resolveIngestApi(process.env.AGENTGUARD_INGEST_API),
    workspace: process.env.AGENTGUARD_WORKSPACE || DEFAULTS.workspace,
    database: process.env.AGENTGUARD_DATABASE || DEFAULTS.database,
    stream: process.env.AGENTGUARD_STREAM || DEFAULTS.stream,
    username: process.env.AGENTGUARD_USERNAME || DEFAULTS.username,
    password: process.env.AGENTGUARD_PASSWORD ?? DEFAULTS.password,
    apiKey: process.env.AGENTGUARD_API_KEY?.trim() || DEFAULTS.apiKey,
    agentId: process.env.AGENTGUARD_AGENT_ID || hostname(),
    deploymentId: process.env.AGENTGUARD_DEPLOYMENT_ID || DEFAULTS.deploymentId,
    deploymentName: process.env.AGENTGUARD_DEPLOYMENT_NAME || DEFAULTS.deploymentName,
    agentguardUrl: process.env.AGENTGUARD_URL ?? DEFAULTS.agentguardUrl,
    holdFailPolicy: (process.env.AGENTGUARD_HOLDS_FAIL_POLICY === "allow") ? "allow" : "deny",
    holdsEnabled: process.env.AGENTGUARD_HOLDS_ENABLED?.toLowerCase() === "true",
    llmContent: resolveSwitch(process.env.AGENTGUARD_LLM_CONTENT, DEFAULTS.llmContent),
    llmContentChars: resolveCount(process.env.AGENTGUARD_LLM_CONTENT_CHARS, DEFAULTS.llmContentChars),
  };
}
