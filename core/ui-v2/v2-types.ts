// TypeScript contracts matching core/crates/door-proto and core/crates/door-server JSON wire formats.

export interface V2ModelRef {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface V2TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type V2StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "aborted"
  | "error";

export type V2ContentBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      data?: string;
      mimeType: string;
      blobHash?: string;
      url?: string;
    }
  | {
      type: "thinking";
      thinking: string;
      signature?: string;
      redacted?: boolean;
      durationMs?: number;
    }
  | {
      type: "toolCall";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    };

export type V2EntryKind =
  | "user"
  | "assistant"
  | "tool_result"
  | "system_update"
  | "compaction"
  | "branch_summary"
  | "model_change"
  | "custom";

export type V2EntryPayload =
  | {
      kind: "user";
      content: V2ContentBlock[];
      source?: string;
    }
  | {
      kind: "assistant";
      content: V2ContentBlock[];
      model?: string;
      provider?: string;
      stopReason?: V2StopReason;
      errorMessage?: string;
      usage?: V2TokenUsage;
    }
  | {
      kind: "tool_result";
      toolCallId: string;
      toolName: string;
      content: V2ContentBlock[];
      isError: boolean;
      durationMs?: number;
      details?: Record<string, unknown>;
      fullOutputBlob?: string;
    }
  | {
      kind: "system_update";
      section: string;
      content: string;
    }
  | {
      kind: "compaction";
      summary: string;
      tokensBefore: number;
      keptFromEntryId?: string;
    }
  | {
      kind: "branch_summary";
      summary: string;
    }
  | {
      kind: "model_change";
      provider: string;
      modelId: string;
      modelName?: string;
      previousProvider?: string;
      previousModelId?: string;
    }
  | {
      kind: "custom";
      customType: string;
      content: V2ContentBlock[];
      display?: boolean;
      details?: Record<string, unknown>;
    };

export interface V2Entry {
  id: string;
  sessionId: string;
  seq: number;
  parentEntryId?: string;
  msgId?: string;
  payload: V2EntryPayload;
  createdAt: number;
}

export type V2SessionLifecycle = "active" | "archived";
export type V2SessionStatus = "saved" | "idle" | "running" | "stopped";
export type V2SessionAttention = "none" | "done" | "error" | "dialog";
export type V2SubagentStatus = "starting" | "running" | "idle" | "stopped";

export interface V2SubagentSummary {
  id: string;
  nodeId: string;
  ref: string;
  name: string;
  type?: string;
  cwd?: string;
  model?: string;
  thinking?: string;
  status: V2SubagentStatus;
  currentTool?: string;
  turns: number;
  tokens: number;
  startedAt: number;
  activeMs: number;
  runStartedAt?: number;
}

export interface V2BackgroundTaskSummary {
  id: string;
  kind: string;
  command: string;
  startedAt: number;
  running: boolean;
  exitCode?: number;
}

export interface V2SkillSummary {
  name: string;
  description: string;
  path?: string;
}

export interface V2McpServerStatus {
  name: string;
  status: string;
  transport: string;
  toolCount: number;
  oauthRequired?: boolean;
  error?: string;
  scope: string;
}

export type V2McpAction = "reconnect" | "disconnect" | "login" | "logout" | "trust";

export interface V2ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface V2SessionStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: V2TokenUsage;
  cost: number;
  contextUsage?: V2ContextUsage;
}

export interface V2QueuedPromptItem {
  id: string;
  mode: string;
  text: string;
  imageCount: number;
  createdAt: number;
}

export interface V2ExtensionUiStatus {
  key: string;
  text: string;
}

export interface V2ExtensionUiWidget {
  key: string;
  lines: string[];
  placement?: string;
}

export type V2SessionDialog =
  | { kind: "confirm"; id: string; title: string; message: string }
  | { kind: "select"; id: string; title: string; options: string[] }
  | { kind: "input"; id: string; title: string; placeholder?: string }
  | {
      kind: "oauth";
      id: string;
      title: string;
      url: string;
      serverName: string;
    };

export type V2DialogResponse =
  | { kind: "confirm"; confirmed: boolean }
  | { kind: "select"; value: string | null }
  | { kind: "input"; value: string | null }
  | { kind: "cancelled" };

export interface V2SessionSummary {
  id: string;
  nodeId: string;
  parentSessionId?: string;
  parentNodeId?: string;
  cwd: string;
  title: string;
  status: V2SessionStatus;
  lifecycle: V2SessionLifecycle;
  archiveReason?: string;
  attention: V2SessionAttention;
  attentionAt?: number;
  activeWork: boolean;
  scopeLabel?: string;
  scopeRoot?: string;
  model: V2ModelRef;
  thinkingLevel: string;
  lastSeq: number;
  lastSeenSeq: number;
  createdAt: number;
  updatedAt: number;
  subagents?: V2SubagentSummary[];
}

export interface V2SessionMeta {
  id: string;
  nodeId: string;
  cwd: string;
  title: string;
  lifecycle: V2SessionLifecycle;
  archiveReason?: string;
  scopeLabel?: string;
  scopeRoot?: string;
  parentSessionId?: string;
}

export interface V2SessionSnapshot {
  meta: V2SessionMeta;
  status: V2SessionStatus;
  model: V2ModelRef;
  thinkingLevel: string;
  thinkingLevels: string[];
  isStreaming: boolean;
  isCompacting: boolean;
  lastSeq: number;
  entries: V2Entry[];
  models: V2ModelRef[];
  queue: V2QueuedPromptItem[];
  statuses: V2ExtensionUiStatus[];
  widgets: V2ExtensionUiWidget[];
  subagents: V2SubagentSummary[];
  backgroundTasks: V2BackgroundTaskSummary[];
  skills: V2SkillSummary[];
  mcpServers: V2McpServerStatus[];
  stats: V2SessionStats;
  activeDialog?: V2SessionDialog;
}

export type V2StreamDelta =
  | { deltaType: "text"; text: string }
  | { deltaType: "thinking"; thinking: string }
  | { deltaType: "tool_call_start"; id: string; name: string }
  | {
      deltaType: "tool_call_args";
      partialJson: string;
    };

export type V2SessionEventPayload =
  | { type: "turn_started"; entryId: string }
  | {
      type: "content_delta";
      entryId: string;
      blockIndex: number;
      delta: V2StreamDelta;
    }
  | {
      type: "turn_ended";
      entryId: string;
      stopReason: V2StopReason;
      usage: V2TokenUsage;
      errorMessage?: string;
    }
  | { type: "entry_appended"; entry: V2Entry }
  | { type: "entries_replaced"; entries: V2Entry[] }
  | {
      type: "tool_started";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | { type: "tool_output_delta"; toolCallId: string; chunk: string }
  | {
      type: "tool_finished";
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs: number;
      details?: Record<string, unknown>;
    }
  | { type: "queue_updated"; items: V2QueuedPromptItem[] }
  | { type: "compaction_state"; active: boolean; error?: string }
  | { type: "subagents_updated"; agents: V2SubagentSummary[] }
  | { type: "background_tasks_updated"; tasks: V2BackgroundTaskSummary[] }
  | { type: "mcp_servers_updated"; servers: V2McpServerStatus[] }
  | { type: "statuses_updated"; statuses: V2ExtensionUiStatus[] }
  | { type: "widgets_updated"; widgets: V2ExtensionUiWidget[] }
  | { type: "stats_updated"; stats: V2SessionStats }
  | {
      type: "session_meta_updated";
      meta: V2SessionMeta;
      model: V2ModelRef;
      thinkingLevel: string;
      thinkingLevels: string[];
      status: V2SessionStatus;
    }
  | { type: "dialog_requested"; dialog: V2SessionDialog }
  | { type: "dialog_closed"; id: string }
  | { type: "notice"; level: string; message: string };

export interface V2SessionEvent {
  sessionId: string;
  seq: number;
  ts: number;
  payload: V2SessionEventPayload;
}

export type V2SessionAction =
  | {
      type: "send";
      message: string;
      images?: V2ContentBlock[];
      clientId: string;
      mode?: string;
    }
  | { type: "abort" }
  | { type: "set_model"; provider: string; modelId: string }
  | { type: "set_thinking_level"; level: string }
  | { type: "cancel_queued"; id: string }
  | { type: "send_steer_now" }
  | { type: "compact" }
  | { type: "reload" }
  | { type: "refresh_mcp" }
  | { type: "mcp_action"; action: V2McpAction; serverName: string }
  | { type: "respond_dialog"; id: string; response: V2DialogResponse }
  | { type: "fork"; entryId: string };

export interface V2ActionAck {
  ok: boolean;
  clientId?: string;
  error?: string;
}

export interface V2CreateSessionRequest {
  cwd: string;
  title?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  initialMessage?: string;
  initialImages?: V2ContentBlock[];
}

export interface V2SessionsResponse {
  sessions: V2SessionSummary[];
}

export interface V2SessionResponse {
  session: V2SessionSummary;
}

export interface V2FileWatchEvent {
  dirs?: string[];
  files?: string[];
  dir: string;
  filename?: string;
  kind: string;
}
