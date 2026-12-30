// Unified protocol types matching core/crates/door-proto JSON wire formats
// alongside the compact transcript view types rendered by ui/.

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
  blobHash?: string;
  url?: string;
}

interface ThinkingContent {
  type: "thinking";
  thinking: string;
  signature?: string;
  redacted?: boolean;
  startedAt?: number;
  durationMs?: number;
  streaming?: boolean;
}

export interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  partialJson?: string;
}

export type AssistantBlock = TextContent | ThinkingContent | ToolCallBlock;

// Wire content block emitted by door-proto (image.data is optional when blobHash/url is set).
export type WireContentBlock =
  | TextContent
  | { type: "image"; data?: string; mimeType: string; blobHash?: string; url?: string }
  | { type: "thinking"; thinking: string; signature?: string; redacted?: boolean; durationMs?: number }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export interface PiModel {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AttachedFile {
  name: string;
  content: string;
}

export interface UserSkill {
  name: string;
  location: string;
  content: string;
}

export type AgentSendMode = "steer" | "followUp";
export type DeliveryStatus = "triggered" | "queued";
export type BackgroundTaskKind = "bash" | "monitor";
export type BackgroundTaskEventKind = "exit" | "stdout" | "ended";

export type HarnessEvent =
  | {
      eventKind: "background_task";
      id: string;
      taskKind: BackgroundTaskKind;
      event: BackgroundTaskEventKind;
      command?: string;
      description?: string;
      status: string;
      exitCode?: number;
      elapsedSeconds?: number;
      output?: string;
      logCapped?: boolean;
      logError?: string;
    }
  | {
      eventKind: "subagent_result";
      subagentId: string;
      ref: string;
      name?: string;
      status: string;
      text: string;
      template?: string;
      model?: string;
      turns?: number;
      tokens?: number;
    }
  | {
      eventKind: "agent_message";
      fromSessionId: string;
      fromRef: string;
      fromName?: string;
      fromRole?: string;
      fromCwd?: string;
      mode: AgentSendMode;
      text: string;
    };

export type ToolDisplay =
  | { kind: "markdown" }
  | { kind: "background_task"; id: string; taskKind: BackgroundTaskKind }
  | { kind: "subagent_spawn"; ref: string; sessionId: string }
  | { kind: "agent_list"; peers: AgentListPeer[]; olderDormant?: number }
  | { kind: "agent_send"; to: string; delivered: DeliveryStatus; mode: AgentSendMode; revived?: boolean };

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "aborted"
  | "error";

export type EntryPayload =
  | { kind: "user"; content: WireContentBlock[]; source?: string; skill?: UserSkill; files?: AttachedFile[] }
  | {
      kind: "assistant";
      content: WireContentBlock[];
      model?: string;
      provider?: string;
      stopReason?: StopReason;
      errorMessage?: string;
      usage?: TokenUsage;
    }
  | {
      kind: "tool_result";
      toolCallId: string;
      toolName: string;
      content: WireContentBlock[];
      isError: boolean;
      durationMs?: number;
      display?: ToolDisplay;
      details?: Record<string, unknown>;
      fullOutputBlob?: string;
    }
  | { kind: "system_update"; section: string; content: string }
  | { kind: "compaction"; summary: string; tokensBefore: number; keptFromEntryId?: string }
  | { kind: "branch_summary"; summary: string }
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
      content: WireContentBlock[];
      display?: boolean;
      details?: Record<string, unknown>;
    }
  | {
      kind: "harness_event";
      event: HarnessEvent;
    };

export interface WireEntry {
  id: string;
  sessionId: string;
  seq: number;
  parentEntryId?: string;
  msgId?: string;
  payload: EntryPayload;
  createdAt: number;
}

export type SessionLifecycle = "active" | "archived";
export type SessionStatus = "saved" | "idle" | "running" | "stopped";
export type SessionAttention = "none" | "done" | "error" | "dialog";
export type SubagentStatus = "starting" | "running" | "idle" | "stopped";

export interface UiSessionState {
  model?: PiModel;
  thinkingLevel: string;
  isStreaming: boolean;
  isCompacting: boolean;
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  messageCount: number;
  pendingMessageCount: number;
}

export interface AssistantAgentMessage {
  role: "assistant";
  content: AssistantBlock[];
  model?: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  timestamp: number;
}

export interface ToolResultAgentMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  display?: ToolDisplay;
  details?: Record<string, unknown> & { outputMimeType?: string };
  isError: boolean;
  durationMs?: number;
  timestamp: number;
}

export interface HarnessEventAgentMessage {
  role: "harnessEvent";
  event: HarnessEvent;
  timestamp: number;
}

export interface CustomAgentMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  details?: Record<string, unknown>;
  display?: boolean;
  timestamp: number;
}

export interface ModelChangeAgentMessage {
  role: "modelChange";
  provider?: string;
  modelId: string;
  modelName?: string;
  previousProvider?: string;
  previousModelId?: string;
  timestamp: number;
}

export type AgentMessage =
  | { role: "system"; content: string | TextContent[]; timestamp: number }
  | { role: "user"; content: string | (TextContent | ImageContent)[]; skill?: UserSkill; files?: AttachedFile[]; timestamp: number }
  | AssistantAgentMessage
  | ToolResultAgentMessage
  | { role: "compactionSummary"; summary: string; tokensBefore: number; timestamp: number }
  | { role: "compactionPoint"; tokensBefore: number; timestamp: number }
  | { role: "branchSummary"; summary: string; timestamp: number }
  | CustomAgentMessage
  | HarnessEventAgentMessage
  | ModelChangeAgentMessage;

export interface AgentListPeer {
  ref: string;
  status: string;
  title?: string;
  cwd: string;
}

export interface AgentListResult {
  peers: AgentListPeer[];
  olderDormant?: number;
}

export interface AgentSendResult {
  to: string;
  delivered: "triggered" | "queued";
  mode: "steer" | "followUp";
  revived?: boolean;
}

export interface ToolExecutionState {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error" | "stopped";
  output: string;
  outputMimeType?: string;
  agentList?: AgentListResult;
  agentSend?: AgentSendResult;
  spawnedSubagentRef?: string;
  backgroundTaskId?: string;
  images?: ImageContent[];
  durationMs?: number;
}

export interface ExtensionUiWidget {
  key: string;
  lines: string[];
  placement?: "aboveEditor" | "belowEditor";
}

export interface WireExtensionUiWidget {
  key: string;
  lines: string[];
  placement?: string;
}

export interface ExtensionUiStatus {
  key: string;
  text: string;
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface WireSessionStats {
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: TokenUsage;
  lastTurnUsage?: TokenUsage;
  cost: number;
  contextUsage?: ContextUsage;
}

export interface SessionStats extends Omit<WireSessionStats, "tokens"> {
  tokens: TokenUsage & { total: number };
}

export interface SubagentItem {
  id?: string;
  nodeId?: string;
  ref: string;
  name: string;
  type?: string;
  cwd?: string;
  model?: string;
  thinking?: string;
  status: SubagentStatus;
  currentTool?: string;
  turns: number;
  tokens: number;
  startedAt: number;
  activeMs: number;
  runStartedAt?: number;
}

export interface SubagentSummary extends SubagentItem {
  id: string;
  nodeId: string;
}

export interface BackgroundTaskItem {
  id: string;
  startedAt: number;
}

export interface BackgroundTaskSummary extends BackgroundTaskItem {
  kind: string;
  command: string;
  running: boolean;
  exitCode?: number;
}

export interface ComposerAction {
  label: string;
  command: string;
  icon?: string;
  title?: string;
}

export interface UiConfigResponse {
  composerActions: ComposerAction[];
}

export interface SkillSummary {
  name: string;
  description: string;
  path?: string;
}

export interface SkillItem {
  name: string;
  command: string;
  description?: string;
}

export interface McpServerStatus {
  name: string;
  status: string;
  transport: string;
  toolCount: number;
  oauthRequired?: boolean;
  error?: string;
  scope: string;
}

export interface McpServerItem {
  name: string;
  state: "connected" | "needs-auth" | "failed" | "disabled" | "disconnected" | "starting";
  toolCount?: number;
  error?: string;
}

export type McpAction = "reconnect" | "disconnect" | "login" | "logout";

export interface WireQueuedPromptItem {
  id: string;
  mode: string;
  text: string;
  skill?: UserSkill;
  files?: AttachedFile[];
  images?: WireContentBlock[];
  imageCount: number;
  createdAt: number;
}

export type QueuedPromptItem = { id: string; text: string; skill?: UserSkill; files?: AttachedFile[]; images?: ImageContent[] };

export type SessionDialog =
  | { kind: "confirm"; id: string; title: string; message: string }
  | { kind: "select"; id: string; title: string; options: string[] }
  | { kind: "input"; id: string; title: string; placeholder?: string }
  | { kind: "oauth"; id: string; title: string; url: string; serverName: string };

export type DialogResponse =
  | { kind: "confirm"; confirmed: boolean }
  | { kind: "select"; value: string | null }
  | { kind: "input"; value: string | null }
  | { kind: "cancelled" };

export interface SubagentViewMeta {
  parentId: string;
  parentTitle?: string;
  id: string;
  ref: string;
  name: string;
  type?: string;
  cwd?: string;
  model?: string;
  thinking?: string;
  status: SubagentStatus;
  currentTool?: string;
  turns: number;
  tokens: number;
  startedAt: number;
  activeMs: number;
  runStartedAt?: number;
}

export interface SessionMeta {
  id: string;
  nodeId: string;
  cwd: string;
  title: string;
  lifecycle: SessionLifecycle;
  archiveReason?: string;
  scopeLabel?: string;
  scopeRoot?: string;
  parentSessionId?: string;
}

export interface SessionSnapshot {
  meta: SessionMeta;
  status: SessionStatus;
  model: PiModel;
  thinkingLevel: string;
  thinkingLevels: string[];
  isStreaming: boolean;
  isCompacting: boolean;
  pausedForRestart?: boolean;
  lastSeq: number;
  entries: WireEntry[];
  models: PiModel[];
  queue: WireQueuedPromptItem[];
  statuses: ExtensionUiStatus[];
  widgets: WireExtensionUiWidget[];
  subagents: SubagentSummary[];
  backgroundTasks: BackgroundTaskSummary[];
  skills: SkillSummary[];
  mcpServers: McpServerStatus[];
  stats: WireSessionStats;
  activeDialog?: SessionDialog;
}

export type StreamDelta =
  | { deltaType: "text"; text: string }
  | { deltaType: "thinking"; thinking: string }
  | { deltaType: "tool_call_start"; id: string; name: string }
  | { deltaType: "tool_call_args"; partialJson: string };

export type SessionEventPayload =
  | { type: "turn_started"; entryId: string }
  | { type: "content_delta"; entryId: string; blockIndex: number; delta: StreamDelta }
  | { type: "turn_ended"; entryId: string; stopReason: StopReason; usage: TokenUsage; errorMessage?: string }
  | { type: "entry_appended"; entry: WireEntry }
  | { type: "entries_replaced"; entries: WireEntry[] }
  | { type: "tool_started"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool_output_delta"; toolCallId: string; chunk: string }
  | {
      type: "tool_finished";
      toolCallId: string;
      toolName: string;
      isError: boolean;
      durationMs: number;
      display?: ToolDisplay;
      details?: Record<string, unknown>;
    }
  | { type: "queue_updated"; items: WireQueuedPromptItem[] }
  | { type: "compaction_state"; active: boolean; error?: string }
  | { type: "subagents_updated"; agents: SubagentSummary[] }
  | { type: "background_tasks_updated"; tasks: BackgroundTaskSummary[] }
  | { type: "skills_updated"; skills: SkillSummary[] }
  | { type: "mcp_servers_updated"; servers: McpServerStatus[] }
  | { type: "statuses_updated"; statuses: ExtensionUiStatus[] }
  | { type: "widgets_updated"; widgets: WireExtensionUiWidget[] }
  | { type: "stats_updated"; stats: WireSessionStats }
  | {
      type: "session_meta_updated";
      meta: SessionMeta;
      model: PiModel;
      thinkingLevel: string;
      thinkingLevels: string[];
      status: SessionStatus;
      pausedForRestart?: boolean;
    }
  | { type: "dialog_requested"; dialog: SessionDialog }
  | { type: "dialog_closed"; id: string }
  | { type: "notice"; level: string; message: string };

export interface SessionEvent {
  sessionId: string;
  seq: number;
  ts: number;
  payload: SessionEventPayload;
}

export interface SnapshotViewOptions {
  parentTitle?: string;
  subagentSummary?: SubagentItem;
  readOnlySubagent?: boolean;
}

export type SessionUiMessage =
  | {
      type: "init";
      state: UiSessionState;
      messages: AgentMessage[];
      models: PiModel[];
      thinkingLevels: string[];
      statuses: ExtensionUiStatus[];
      widgets: ExtensionUiWidget[];
      subagents: SubagentItem[];
      backgroundTasks?: BackgroundTaskItem[];
      skills: SkillItem[];
      stats?: SessionStats;
      lifecycle?: SessionLifecycle;
      archiveReason?: string;
      subagent?: SubagentViewMeta;
    }
  | { type: "wire_snapshot"; snapshot: SessionSnapshot; options?: SnapshotViewOptions }
  | { type: "wire_event"; event: SessionEvent }
  | { type: "messages_replaced"; messages: AgentMessage[] }
  | { type: "queue_state"; items: QueuedPromptItem[] }
  | { type: "send_result"; clientId: string; ok: boolean; error?: string }
  | { type: "state_update"; state: UiSessionState; thinkingLevels?: string[] }
  | { type: "statuses"; statuses: ExtensionUiStatus[] }
  | { type: "widgets"; widgets: ExtensionUiWidget[] }
  | { type: "subagents"; agents: SubagentItem[] }
  | { type: "subagent_view_update"; subagent: SubagentViewMeta }
  | { type: "background_tasks"; tasks: BackgroundTaskItem[] }
  | { type: "mcp_servers"; servers: McpServerItem[] }
  | { type: "mcp_action_result"; serverName: string }
  | { type: "stats_update"; stats: SessionStats }
  | { type: "restore_draft"; text: string; images?: ImageContent[]; files?: AttachedFile[] }
  | { type: "error"; message: string }
  | { type: "ui_notice"; level: "info" | "warning" | "error"; message: string }
  | { type: "session_lifecycle"; lifecycle: SessionLifecycle; reason?: string };

export type SessionAction =
  | { type: "send"; message: string; images?: ImageContent[]; files?: AttachedFile[]; clientId: string; mode?: string; /** Draft only: start the session without opening it. */ stay?: boolean }
  | { type: "abort"; takeQueue?: boolean }
  | { type: "set_model"; provider: string; modelId: string }
  | { type: "set_thinking_level"; level: string }
  | { type: "cancel_queued"; id: string }
  | { type: "send_steer_now" }
  | { type: "compact" }
  | { type: "reload" }
  | { type: "refresh_mcp" }
  | { type: "mcp_action"; action: McpAction; serverName: string }
  | { type: "respond_dialog"; id: string; response: DialogResponse }
  | { type: "regenerate_title" };

export interface ActionAck {
  ok: boolean;
  clientId?: string;
  error?: string;
  /** Queued messages handed back by an abort with `takeQueue`. */
  returned?: WireQueuedPromptItem[];
}

export interface NodeInfo {
  id: string;
  label: string;
  local: boolean;
  online: boolean;
  description?: string;
  activeUrl?: string;
  lastSeenAt?: number;
  lastError?: string;
  canSpawn?: boolean;
}

export interface CreateSessionRequest {
  nodeId?: string;
  cwd: string;
  title?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  initialMessage?: string;
  initialImages?: WireContentBlock[];
}

// Strictest common image envelope across Anthropic (1568px, 5 MB base64),
// OpenAI (2048px), Gemini (768px tiles), and pi's resizeImage early-return (2000px, < 4.5 MB base64).
export const MAX_IMAGE_DIMENSION = 1568;
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
export const IMAGE_LOSSY_QUALITY = 0.8;
export const MAX_IMAGES_PER_MESSAGE = 8;
export const MAX_ATTACHMENTS = 10;
export const MAX_TOTAL_IMAGE_ENCODED_BYTES = 10 * 1024 * 1024;
