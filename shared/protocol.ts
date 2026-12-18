export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
  url?: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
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

export interface PiModel {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface RpcSessionState {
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

export interface UserAgentMessage {
  role: "user";
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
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
  details?: Record<string, unknown> & { outputMimeType?: string };
  isError: boolean;
  durationMs?: number;
  timestamp: number;
}

export interface BashExecutionAgentMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled?: boolean;
  truncated?: boolean;
  timestamp: number;
}

export interface CompactionSummaryAgentMessage {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}

export interface CompactionPointAgentMessage {
  role: "compactionPoint";
  tokensBefore: number;
  timestamp: number;
}

export interface BranchSummaryAgentMessage {
  role: "branchSummary";
  summary: string;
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

export interface SystemAgentMessage {
  role: "system";
  content: string | TextContent[];
  timestamp: number;
}

export type AgentMessage =
  | SystemAgentMessage
  | UserAgentMessage
  | AssistantAgentMessage
  | ToolResultAgentMessage
  | BashExecutionAgentMessage
  | CompactionSummaryAgentMessage
  | CompactionPointAgentMessage
  | BranchSummaryAgentMessage
  | CustomAgentMessage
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

export interface ExtensionUiStatus {
  key: string;
  text: string;
}

export function isBackgroundStatus(key: string): boolean {
  return key === "background" || key === "bg";
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface SessionStats {
  sessionFile?: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  contextUsage?: ContextUsage;
}

export interface SubagentItem {
  ref: string;
  name: string;
  type?: string;
  model?: string;
  thinking?: string;
  status: "starting" | "running" | "idle" | "stopped";
  currentTool?: string;
  turns: number;
  tokens: number;
  startedAt: number;
  activeMs: number;
  runStartedAt?: number;
}

export interface BackgroundTaskItem {
  id: string;
  startedAt: number;
}

export interface SkillItem {
  name: string;
  command: string;
  description?: string;
}

export interface McpServerItem {
  name: string;
  state: "connected" | "needs-auth" | "failed" | "disabled" | "disconnected" | "starting";
  exposure: "codemode" | "deferred" | "direct" | "hidden";
  toolCount?: number;
  error?: string;
}

export type McpAction = "login" | "reconnect";

export type QueuedPromptItem = { id: string; text: string; images?: ImageContent[] };

export interface SessionDialog {
  id: string;
  method: "confirm" | "select" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export type DialogResponse = { cancelled: true } | { confirmed: boolean } | { value: string };

export type SessionLifecycle = "active" | "archived";

export interface SessionMeta {
  id: string;
  cwd: string;
  title: string;
  sessionFile?: string;
  lifecycle?: SessionLifecycle;
  archiveReason?: string;
  scopeLabel?: string;
  scopeRoot?: string;
}

export interface SessionNotification {
  sessionId: string;
  title: string;
  kind: "done" | "error" | "dialog";
  body: string;
}

export type SessionUiMessage =
  | {
      type: "init";
      state: RpcSessionState;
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
    }
  | { type: "messages_replaced"; messages: AgentMessage[] }
  | { type: "queue_state"; items: QueuedPromptItem[] }
  | { type: "send_result"; clientId: string; ok: boolean; error?: string }
  | { type: "rpc_event"; event: Record<string, unknown> }
  | { type: "state_update"; state: RpcSessionState; thinkingLevels?: string[] }
  | { type: "statuses"; statuses: ExtensionUiStatus[] }
  | { type: "widgets"; widgets: ExtensionUiWidget[] }
  | { type: "subagents"; agents: SubagentItem[] }
  | { type: "background_tasks"; tasks: BackgroundTaskItem[] }
  | { type: "mcp_servers"; servers: McpServerItem[] }
  | { type: "mcp_action_result"; serverName: string }
  | { type: "stats_update"; stats: SessionStats }
  | { type: "set_editor_text"; text: string }
  | { type: "restore_draft"; text: string; images?: ImageContent[] }
  | { type: "error"; message: string }
  | { type: "session_lifecycle"; lifecycle: SessionLifecycle; reason?: string }
  | { type: "process_exit"; code: number | null; signal: string | null };

export type ServerEvent =
  | SessionUiMessage
  | { type: "session_meta"; session: SessionMeta }
  | { type: "session_notification"; notification: SessionNotification }
  | { type: "ui_dialog"; dialog: SessionDialog }
  | { type: "ui_dialog_closed"; id: string }
  | { type: "ui_notice"; level: "info" | "warning" | "error"; message: string };

export type HostToWebviewMessage =
  | SessionUiMessage
  | { type: "copy_result"; requestId: string; ok: boolean };

export type SessionAction =
  | { type: "respond_dialog"; id: string; response: DialogResponse }
  | { type: "refresh_mcp" }
  | { type: "mcp_action"; action: McpAction; serverName: string }
  | { type: "send"; message: string; images?: ImageContent[]; clientId?: string }
  | { type: "abort" }
  | { type: "set_model"; provider: string; modelId: string }
  | { type: "set_thinking_level"; level: string }
  | { type: "cancel_steer"; id: string }
  | { type: "send_steer_now" }
  | { type: "compact" };

export type WebviewToHostMessage =
  | Exclude<SessionAction, { type: "respond_dialog" }>
  | { type: "ready" }
  | { type: "copy_text"; text: string; requestId?: string }
  | { type: "save_markdown"; text: string }
  | { type: "open_file"; href: string }
  | { type: "open_external"; href: string }
  | { type: "archive"; reason?: string; force?: boolean }
  | { type: "reopen" };

// Strictest common image envelope across Anthropic (1568px, 5 MB base64),
// OpenAI (2048px), Gemini (768px tiles), and pi's resizeImage early-return (2000px, < 4.5 MB base64).
export const MAX_IMAGE_DIMENSION = 1568;
export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_ENCODED_BYTES = 4 * 1024 * 1024;
export const IMAGE_LOSSY_QUALITY = 0.8;
export const MAX_IMAGES_PER_MESSAGE = 8;
export const MAX_ATTACHMENTS = 10;
export const MAX_TOTAL_IMAGE_ENCODED_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_CHARS = 512_000;
export const MAX_REQUEST_BYTES = MAX_TOTAL_IMAGE_ENCODED_BYTES + 2 * 1024 * 1024;
