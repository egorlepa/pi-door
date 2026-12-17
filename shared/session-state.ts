import type {
  AgentListPeer,
  AgentListResult,
  AgentMessage,
  AgentSendResult,
  AssistantAgentMessage,
  AssistantBlock,
  BackgroundTaskItem,
  ExtensionUiStatus,
  ExtensionUiWidget,
  HostToWebviewMessage,
  ServerEvent,
  ImageContent,
  McpServerItem,
  ModelChangeAgentMessage,
  PiModel,
  QueuedPromptItem,
  RpcSessionState,
  SessionLifecycle,
  SessionStats,
  SkillItem,
  SubagentItem,
  TextContent,
  ToolExecutionState,
  ToolResultAgentMessage,
} from "./protocol";
import { parseAttachedFiles } from "./attached-files";
import { randomClientId } from "./client-id";

export function extractTextOnly(content: string | (TextContent | ImageContent)[] | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .filter(Boolean)
    .join("\n");
}

export function extractImages(content: string | (TextContent | ImageContent)[] | undefined): ImageContent[] {
  if (!content || typeof content === "string") return [];
  return content.filter((block): block is ImageContent => block.type === "image" && Boolean(block.data || block.url));
}

export function imageSrc(image: ImageContent): string {
  return image.url || `data:${image.mimeType};base64,${image.data}`;
}

export function formatDuration(ms?: number): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

export function formatTokens(n: number): string {
  if (!n || n <= 0) return "0";
  if (n < 1000) return String(n);
  if (n < 100000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function shortModelName(model?: string): string {
  if (!model) return "default";
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

export interface ModelRef {
  provider?: string;
  modelId: string;
}

export function sameModelRef(
  a?: { provider?: string; modelId?: string },
  b?: { provider?: string; modelId?: string },
): boolean {
  if (!a?.modelId || !b?.modelId) return false;
  if (a.modelId !== b.modelId) return false;
  if (a.provider && b.provider) return a.provider === b.provider;
  return true;
}

function resolveModelName(
  model: { provider?: string; modelId: string; modelName?: string },
  models: readonly PiModel[] = [],
): string | undefined {
  if (model.modelName) return model.modelName;
  const exact = models.find((m) => m.id === model.modelId && (!model.provider || m.provider === model.provider));
  if (exact?.name) return exact.name;
  const byId = models.find((m) => m.id === model.modelId);
  return byId?.name;
}

export function formatModelDisplayName(
  model: { provider?: string; modelId: string; modelName?: string },
  models: readonly PiModel[] = [],
): string {
  return resolveModelName(model, models) || shortModelName(model.modelId);
}

export function isVisibleTranscriptMessage(msg: AgentMessage): boolean {
  if (msg.role === "system" || msg.role === "toolResult" || msg.role === "modelChange" || msg.role === "compactionPoint") return false;
  if (msg.role === "custom" && msg.display === false) return false;
  return true;
}

function lastEstablishedModel(messages: readonly AgentMessage[]): ModelRef | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "modelChange") {
      return { provider: msg.provider, modelId: msg.modelId };
    }
    if (msg.role === "assistant" && msg.model) {
      return { provider: msg.provider, modelId: msg.model };
    }
  }
  return undefined;
}

function makeModelChangeMessage(
  model: { provider?: string; modelId: string; modelName?: string },
  timestamp: number,
  models: readonly PiModel[] = [],
  previous?: ModelRef,
): ModelChangeAgentMessage {
  const modelName = resolveModelName(model, models);
  return {
    role: "modelChange",
    ...(model.provider ? { provider: model.provider } : {}),
    modelId: model.modelId,
    ...(modelName ? { modelName } : {}),
    ...(previous?.provider ? { previousProvider: previous.provider } : {}),
    ...(previous?.modelId ? { previousModelId: previous.modelId } : {}),
    timestamp,
  };
}

function applyTrailingModelChange(
  messages: AgentMessage[],
  nextChange: ModelChangeAgentMessage,
  fallbackModel?: PiModel,
  models: readonly PiModel[] = [],
): AgentMessage[] {
  let end = messages.length;
  let firstStripped: ModelChangeAgentMessage | undefined;
  while (end > 0 && messages[end - 1].role === "modelChange") {
    firstStripped = messages[end - 1] as ModelChangeAgentMessage;
    end--;
  }
  const base = end === messages.length ? messages : messages.slice(0, end);
  const established: ModelRef | undefined =
    lastEstablishedModel(base)
    ?? (firstStripped?.previousModelId
      ? { provider: firstStripped.previousProvider, modelId: firstStripped.previousModelId }
      : undefined)
    ?? (fallbackModel?.id ? { provider: fallbackModel.provider, modelId: fallbackModel.id } : undefined);

  if (established && sameModelRef(established, nextChange)) {
    return base;
  }
  return [...base, makeModelChangeMessage(nextChange, nextChange.timestamp, models, established)];
}

export function normalizeModelChangeMessages(
  messages: readonly AgentMessage[],
  options?: {
    initialModel?: ModelRef;
    currentModel?: PiModel;
    models?: readonly PiModel[];
  },
): AgentMessage[] {
  const models = options?.models ?? [];
  const out: AgentMessage[] = [];
  let hasVisible = false;
  let lastModel: ModelRef | undefined = options?.initialModel;
  let pending: ModelChangeAgentMessage | undefined;

  const flushPending = () => {
    if (!pending) return;
    if (hasVisible) {
      if (!lastModel || !sameModelRef(lastModel, pending)) {
        out.push(makeModelChangeMessage(pending, pending.timestamp, models, lastModel));
        lastModel = { provider: pending.provider, modelId: pending.modelId };
      }
    } else {
      lastModel = { provider: pending.provider, modelId: pending.modelId };
    }
    pending = undefined;
  };

  for (const msg of messages) {
    if (msg.role === "modelChange") {
      if (!hasVisible) {
        lastModel = { provider: msg.provider, modelId: msg.modelId };
        pending = undefined;
      } else {
        pending = msg;
      }
      continue;
    }

    if (msg.role === "compactionPoint") {
      flushPending();
      out.push(msg);
      continue;
    }

    if (!isVisibleTranscriptMessage(msg)) {
      out.push(msg);
      continue;
    }

    if (msg.role === "assistant") {
      const msgModel = msg.model ? { provider: msg.provider, modelId: msg.model } : undefined;
      if (pending && msgModel && lastModel && sameModelRef(lastModel, msgModel) && !sameModelRef(pending, msgModel)) {
        // Model switch happened while this assistant turn was still streaming on the previous model.
        out.push(msg);
        hasVisible = true;
        continue;
      }
      flushPending();
      if (msgModel) {
        if (hasVisible && lastModel && !sameModelRef(lastModel, msgModel)) {
          out.push(makeModelChangeMessage(msgModel, msg.timestamp, models, lastModel));
        }
        lastModel = msgModel;
      }
      out.push(msg);
      hasVisible = true;
      continue;
    }

    flushPending();
    out.push(msg);
    hasVisible = true;
  }

  if (!pending && options?.currentModel && hasVisible && lastModel) {
    const currentRef = { provider: options.currentModel.provider, modelId: options.currentModel.id };
    if (!sameModelRef(lastModel, currentRef)) {
      pending = makeModelChangeMessage(
        { provider: options.currentModel.provider, modelId: options.currentModel.id, modelName: options.currentModel.name },
        Date.now(),
        models,
        lastModel,
      );
    }
  }
  flushPending();
  return out;
}

export function getContextTone(percent: number | null | undefined): "ok" | "warn" | "crit" {
  if (percent === null || percent === undefined) return "ok";
  if (percent >= 90) return "crit";
  if (percent >= 70) return "warn";
  return "ok";
}

export function formatCost(cost: number): string {
  if (cost >= 0.01) return "$" + cost.toFixed(2);
  return "$" + cost.toFixed(4);
}

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function summarizeCustomEvent(
  customType: string,
  text: string,
): { title: string; summary: string; meta: string; tone: "event" | "error" } {
  const firstLine =
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const tagMatch = firstLine.match(/^<([a-zA-Z0-9_-]+)([^>]*)>/);
  if (!tagMatch) {
    const clipped = firstLine.length <= 240 ? firstLine : `${firstLine.slice(0, 237)}...`;
    return { title: customType, summary: clipped, meta: "", tone: "event" };
  }

  const tagName = tagMatch[1];
  const attrStr = tagMatch[2] ?? "";
  const attrs: Record<string, string> = Object.create(null);
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }

  const summaryParts: string[] = [];
  if (attrs.name) summaryParts.push(attrs.name);
  else if (attrs.description) summaryParts.push(attrs.description);
  else if (attrs.from) summaryParts.push(`from ${attrs.from}`);
  if (tagName === "agent_message" && attrs.name && attrs.from) summaryParts.push(attrs.from);
  if (attrs.ref && !summaryParts.includes(attrs.ref)) summaryParts.push(attrs.ref);
  else if (attrs.id && !attrs.name && !attrs.description) summaryParts.push(attrs.id);

  const metaParts: string[] = [];
  if (attrs.status) metaParts.push(attrs.status);
  if (attrs.reason) metaParts.push(attrs.reason);
  if (attrs.elapsed) metaParts.push(attrs.elapsed);
  if (attrs.tokens) metaParts.push(attrs.tokens);

  const statusVal = (attrs.status || attrs.reason || "").toLowerCase();
  const tone =
    statusVal.includes("error") || statusVal.includes("fail") || statusVal.includes("timeout")
      ? "error"
      : "event";

  const summary = summaryParts.join(" · ");
  return {
    title: tagName || customType,
    summary: summary.length <= 240 ? summary : `${summary.slice(0, 237)}...`,
    meta: metaParts.join(" · "),
    tone,
  };
}

export function summarizeToolArgs(
  name: string,
  args: Record<string, unknown> | undefined,
): { text: string; mono: boolean } {
  if (!args || typeof args !== "object") return { text: "", mono: false };
  const pick = (key: string): string => {
    const val = args[key];
    if (typeof val === "string") return val;
    if (Array.isArray(val)) return val.map(String).join(", ");
    return "";
  };

  let raw = "";
  let mono = false;
  if (name === "bash" || name === "monitor") {
    const desc = pick("description").trim();
    if (desc) {
      raw = desc;
      mono = false;
    } else {
      raw = pick("command");
      mono = true;
    }
  } else if (name === "read" || name === "write" || name === "edit") {
    raw = pick("path");
    mono = true;
  } else if (name === "skill" || name === "agent_spawn") {
    raw = pick("name");
  } else if (name === "tool_search") {
    raw = pick("names");
    mono = true;
  } else if (name === "web_search") {
    raw = pick("query");
  } else {
    for (const val of Object.values(args)) {
      if (typeof val === "string" && val.trim()) {
        raw = val;
        break;
      }
    }
  }

  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return { text: "", mono };
  const text = singleLine.length <= 240 ? singleLine : `${singleLine.slice(0, 237)}...`;
  return { text, mono };
}

function applyAssistantDelta(
  current: AssistantAgentMessage,
  ev: Record<string, unknown>,
): AssistantAgentMessage {
  const blocks: AssistantBlock[] = [...current.content];
  const idx = typeof ev.contentIndex === "number" ? ev.contentIndex : blocks.length;
  const evType = ev.type;

  switch (evType) {
    case "text_start": {
      blocks[idx] = { type: "text", text: "" };
      break;
    }
    case "text_delta": {
      const existing = blocks[idx];
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      blocks[idx] = {
        type: "text",
        text: (existing && existing.type === "text" ? existing.text : "") + delta,
      };
      break;
    }
    case "text_end": {
      const content = typeof ev.content === "string" ? ev.content : "";
      blocks[idx] = { type: "text", text: content };
      break;
    }
    case "thinking_start": {
      blocks[idx] = {
        type: "thinking",
        thinking: "",
        startedAt: Date.now(),
        streaming: true,
      };
      break;
    }
    case "thinking_delta": {
      const existing = blocks[idx];
      const prev = existing && existing.type === "thinking" ? existing : undefined;
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      blocks[idx] = {
        type: "thinking",
        thinking: (prev?.thinking ?? "") + delta,
        startedAt: prev?.startedAt ?? Date.now(),
        streaming: true,
      };
      break;
    }
    case "thinking_end": {
      const existing = blocks[idx];
      const prev = existing && existing.type === "thinking" ? existing : undefined;
      const content = typeof ev.content === "string" ? ev.content : "";
      const durationMs =
        prev?.durationMs ?? (prev?.startedAt ? Date.now() - prev.startedAt : undefined);
      blocks[idx] = {
        type: "thinking",
        thinking: content,
        startedAt: prev?.startedAt,
        durationMs,
        streaming: false,
      };
      break;
    }
    case "toolcall_start": {
      blocks[idx] = {
        type: "toolCall",
        id: typeof ev.id === "string" ? ev.id : `call-${idx}`,
        name: typeof ev.toolName === "string" ? ev.toolName : "tool",
        arguments: {},
        partialJson: "",
      };
      break;
    }
    case "toolcall_delta": {
      const existing = blocks[idx];
      const delta = typeof ev.delta === "string" ? ev.delta : "";
      if (existing && existing.type === "toolCall") {
        blocks[idx] = {
          ...existing,
          partialJson: (existing.partialJson ?? "") + delta,
        };
      }
      break;
    }
    case "toolcall_end": {
      const tc = ev.toolCall as Record<string, unknown> | undefined;
      if (tc) {
        blocks[idx] = {
          type: "toolCall",
          id: typeof tc.id === "string" ? tc.id : `call-${idx}`,
          name: typeof tc.name === "string" ? tc.name : "tool",
          arguments: (tc.arguments && typeof tc.arguments === "object"
            ? tc.arguments
            : {}) as Record<string, unknown>,
        };
      }
      break;
    }
    default:
      return current;
  }

  return { ...current, content: blocks };
}

export type ToolRuns = ReadonlyMap<string, ToolExecutionState>;

function isAgentListPeer(value: unknown): value is AgentListPeer {
  if (!value || typeof value !== "object") return false;
  const peer = value as Record<string, unknown>;
  return typeof peer.ref === "string" && typeof peer.status === "string" &&
    typeof peer.cwd === "string" && (peer.title === undefined || typeof peer.title === "string");
}

function getAgentList(toolName: string, details: ToolResultAgentMessage["details"]): AgentListResult | undefined {
  if (toolName !== "agent_list" || !details) return undefined;
  const { peers, olderDormant } = details;
  if (!Array.isArray(peers) || peers.length === 0 || !peers.every(isAgentListPeer)) return undefined;
  return {
    peers,
    olderDormant: typeof olderDormant === "number" && Number.isSafeInteger(olderDormant) && olderDormant > 0
      ? olderDormant
      : undefined,
  };
}

function getAgentSend(toolName: string, details: ToolResultAgentMessage["details"]): AgentSendResult | undefined {
  if (toolName !== "agent_send" || !details) return undefined;
  const { to, delivered, mode, revived } = details;
  if (typeof to !== "string" || !to || (delivered !== "triggered" && delivered !== "queued") ||
      (mode !== "steer" && mode !== "followUp")) return undefined;
  return { to, delivered, mode, revived: revived === true };
}

function getSpawnedSubagentRef(toolName: string, details: ToolResultAgentMessage["details"]): string | undefined {
  if (toolName === "agent_spawn" && typeof details?.ref === "string") return details.ref || undefined;
}

function getBackgroundTaskId(toolName: string, details: ToolResultAgentMessage["details"]): string | undefined {
  if ((toolName === "bash" || toolName === "monitor") && details?.kind === toolName &&
    (details.backgrounded === true || details.autoBackgrounded === true) && typeof details.id === "string") {
    return details.id || undefined;
  }
}

function toolRunFromResult(msg: ToolResultAgentMessage, previous?: ToolExecutionState): ToolExecutionState {
  return {
    toolCallId: msg.toolCallId,
    toolName: msg.toolName,
    args: previous?.args ?? {},
    status: msg.isError ? "error" : "done",
    output: extractTextOnly(msg.content),
    outputMimeType: msg.details?.outputMimeType,
    agentList: getAgentList(msg.toolName, msg.details),
    agentSend: getAgentSend(msg.toolName, msg.details),
    spawnedSubagentRef: getSpawnedSubagentRef(msg.toolName, msg.details),
    backgroundTaskId: getBackgroundTaskId(msg.toolName, msg.details),
    images: extractImages(msg.content),
    durationMs: msg.durationMs ?? previous?.durationMs,
  };
}

export function buildToolRunsFromMessages(messages: AgentMessage[]): ToolRuns {
  const runs = new Map<string, ToolExecutionState>();
  for (const msg of messages) {
    if (msg.role === "assistant") {
      const fallbackStatus: ToolExecutionState["status"] = msg.stopReason === "aborted" ? "stopped" : "done";
      for (const block of msg.content) {
        if (block?.type === "toolCall") {
          runs.set(block.id, {
            toolCallId: block.id,
            toolName: block.name,
            args: block.arguments ?? {},
            status: fallbackStatus,
            output: "",
          });
        }
      }
    } else if (msg.role === "toolResult") {
      runs.set(msg.toolCallId, toolRunFromResult(msg, runs.get(msg.toolCallId)));
    }
  }
  return runs;
}

function reduceToolExecution(toolRuns: ToolRuns, ev: Record<string, unknown>): ToolRuns {
  if (typeof ev.toolCallId !== "string" || !ev.toolCallId) return toolRuns;
  const id = ev.toolCallId;
  const previous = toolRuns.get(id);
  const toolName = previous?.toolName ?? (typeof ev.toolName === "string" ? ev.toolName : "tool");
  const args = ev.args && typeof ev.args === "object" ? ev.args as Record<string, unknown> : {};
  const ended = ev.type === "tool_execution_end";
  const result = (ended ? ev.result : ev.partialResult) as
    Partial<Pick<ToolResultAgentMessage, "content" | "details">> | undefined;
  const images = extractImages(result?.content);
  return new Map(toolRuns).set(id, {
    toolCallId: id,
    toolName,
    args: previous?.args ?? args,
    status: ended ? (ev.isError === true ? "error" : "done") : "running",
    output: extractTextOnly(result?.content),
    outputMimeType: result?.details?.outputMimeType,
    agentList: ended ? getAgentList(toolName, result?.details) : undefined,
    agentSend: ended ? getAgentSend(toolName, result?.details) : undefined,
    spawnedSubagentRef: ended ? getSpawnedSubagentRef(toolName, result?.details) : undefined,
    backgroundTaskId: ended ? getBackgroundTaskId(toolName, result?.details) : undefined,
    images: images.length > 0 ? images : previous?.images,
    durationMs: typeof ev.durationMs === "number" ? ev.durationMs : previous?.durationMs,
  });
}

function finishAssistantMessage(message: AssistantAgentMessage, streaming: AssistantAgentMessage): AssistantAgentMessage {
  const now = Date.now();
  return {
    ...message,
    content: message.content.map((block, index) => {
      if (block?.type !== "thinking") return block;
      const previous = streaming.content[index];
      if (previous?.type !== "thinking") return block;
      const durationMs = previous.durationMs ??
        (previous.startedAt === undefined ? block.durationMs : now - previous.startedAt);
      return { ...block, durationMs, streaming: false };
    }),
  };
}

function finishRun(state: WebviewSessionState, aborted = false): WebviewSessionState {
  const { streamingMsg, toolRuns } = state;
  const unfinishedStatus: ToolExecutionState["status"] = aborted ? "stopped" : "error";
  const running = new Map(toolRuns);
  let runsChanged = false;
  for (const [id, run] of running) {
    if (run.status === "running") {
      running.set(id, { ...run, status: unfinishedStatus });
      runsChanged = true;
    }
  }
  for (const block of streamingMsg?.content ?? []) {
    if (block?.type === "toolCall" && block.partialJson !== undefined && !running.has(block.id)) {
      running.set(block.id, {
        toolCallId: block.id,
        toolName: block.name,
        args: block.arguments,
        status: unfinishedStatus,
        output: "",
      });
      runsChanged = true;
    }
  }
  let messages = streamingMsg?.content.some(Boolean)
    ? [...state.messages, finishAssistantMessage(streamingMsg, streamingMsg)]
    : state.messages;
  if (state.pendingModelChange && messages.some(isVisibleTranscriptMessage)) {
    messages = applyTrailingModelChange(messages, state.pendingModelChange, state.currentModel, state.models);
  }
  return {
    ...state,
    isStreaming: false,
    turnFinished: false,
    streamingMsg: null,
    pendingModelChange: null,
    toolRuns: runsChanged ? running : toolRuns,
    messages,
  };
}

export interface PendingImage extends ImageContent {
  id: string;
  name: string;
}

export interface PendingFile {
  id: string;
  name: string;
  content: string;
  size: number;
}

interface Draft {
  text: string;
  images: PendingImage[];
  files: PendingFile[];
  decodingCount: number;
  generation: number;
}

interface SubmittedDraft {
  clientId: string;
  text: string;
  images: PendingImage[];
  files: PendingFile[];
}

export interface WebviewSessionState {
  loaded: boolean;
  messages: AgentMessage[];
  streamingMsg: AssistantAgentMessage | null;
  pendingModelChange: ModelChangeAgentMessage | null;
  toolRuns: ToolRuns;
  isStreaming: boolean;
  isCompacting: boolean;
  runStartedAt: number | null;
  turnFinished: boolean;
  queuedPrompts: QueuedPromptItem[];
  models: PiModel[];
  thinkingLevels: string[];
  currentModel?: PiModel;
  thinkingLevel: string;
  statuses: ExtensionUiStatus[];
  widgets: ExtensionUiWidget[];
  subagents: SubagentItem[];
  backgroundTasks: BackgroundTaskItem[];
  skills: SkillItem[];
  mcpServers: McpServerItem[];
  mcpBusy: ReadonlySet<string>;
  stats: SessionStats | null;
  postCompactTokens: number | null;
  errorMsg: string | null;
  exited: string | null;
  lifecycle: SessionLifecycle;
  archiveReason?: string;
  draft: Draft;
  pendingSend: SubmittedDraft | null;
  editorFocusRequest: number;
}

export const initialSessionState: WebviewSessionState = {
  loaded: false,
  messages: [],
  streamingMsg: null,
  pendingModelChange: null,
  toolRuns: new Map(),
  isStreaming: false,
  isCompacting: false,
  turnFinished: false,
  runStartedAt: null,
  queuedPrompts: [],
  models: [],
  thinkingLevels: [],
  thinkingLevel: "",
  statuses: [],
  widgets: [],
  subagents: [],
  backgroundTasks: [],
  skills: [],
  mcpServers: [],
  mcpBusy: new Set(),
  stats: null,
  postCompactTokens: null,
  errorMsg: null,
  exited: null,
  lifecycle: "active",
  archiveReason: undefined,
  draft: { text: "", images: [], files: [], decodingCount: 0, generation: 0 },
  pendingSend: null,
  editorFocusRequest: 0,
};

function applySessionSnapshot(state: WebviewSessionState, snapshot: RpcSessionState, thinkingLevels = state.thinkingLevels) {
  return {
    ...state,
    currentModel: snapshot.model,
    thinkingLevel: snapshot.thinkingLevel ?? "",
    isStreaming: Boolean(snapshot.isStreaming),
    isCompacting: Boolean(snapshot.isCompacting),
    thinkingLevels,
  };
}

function restoreSubmittedDraft(state: WebviewSessionState): Draft {
  if (!state.pendingSend) return state.draft;
  const { text, images, files } = state.pendingSend;
  return {
    ...state.draft,
    text: [text, state.draft.text].filter(Boolean).join("\n\n"),
    images: [...images, ...state.draft.images],
    files: [...files, ...state.draft.files],
  };
}

function reduceRpcEvent(state: WebviewSessionState, ev: Record<string, unknown>): WebviewSessionState {
  switch (ev.type) {
    case "agent_start":
      return { ...state, isStreaming: true, turnFinished: false, errorMsg: null };
    case "turn_start":
      return { ...state, turnFinished: false };
    case "agent_settled":
      return finishRun(state, ev.aborted === true);
    case "message_start": {
      const message = ev.message as AgentMessage | undefined;
      if (message?.role !== "assistant") return state;
      return {
        ...state,
        streamingMsg: { ...message, content: Array.isArray(message.content) ? message.content : [] },
      };
    }
    case "message_update": {
      const event = ev.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!event) return state;
      const previous = state.streamingMsg ?? { role: "assistant", content: [], timestamp: Date.now() };
      return { ...state, streamingMsg: applyAssistantDelta(previous, event) };
    }
    case "message_end": {
      const message = ev.message as AgentMessage | undefined;
      if (!message) return state;
      if (message.role === "assistant") {
        const finalized = state.streamingMsg && Array.isArray(message.content)
          ? finishAssistantMessage(message, state.streamingMsg)
          : message;
        let toolRuns = state.toolRuns;
        if (finalized.stopReason === "aborted") {
          let updated: Map<string, ToolExecutionState> | undefined;
          for (const block of finalized.content) {
            if (block?.type !== "toolCall") continue;
            const existing = toolRuns.get(block.id);
            if (!existing || existing.status === "running") {
              updated ??= new Map(toolRuns);
              updated.set(block.id, {
                toolCallId: block.id,
                toolName: existing?.toolName ?? block.name,
                args: existing?.args ?? block.arguments ?? {},
                status: "stopped",
                output: existing?.output ?? "",
                outputMimeType: existing?.outputMimeType,
                images: existing?.images,
                durationMs: existing?.durationMs,
              });
            }
          }
          if (updated) toolRuns = updated;
        }
        let messages = state.messages;
        const previousModel = lastEstablishedModel(messages);
        const finalizedModel = finalized.model ? { provider: finalized.provider, modelId: finalized.model } : undefined;
        if (finalizedModel && previousModel && messages.some(isVisibleTranscriptMessage) && !sameModelRef(previousModel, finalizedModel)) {
          messages = [...messages, makeModelChangeMessage(finalizedModel, finalized.timestamp, state.models, previousModel)];
        }
        messages = [...messages, finalized];
        if (state.pendingModelChange) {
          const fallback = finalizedModel
            ? { provider: finalizedModel.provider ?? "", id: finalizedModel.modelId }
            : state.currentModel;
          messages = applyTrailingModelChange(messages, state.pendingModelChange, fallback, state.models);
        } else if (
          state.currentModel
          && finalizedModel
          && !sameModelRef(finalizedModel, { provider: state.currentModel.provider, modelId: state.currentModel.id })
          && (!previousModel || sameModelRef(previousModel, finalizedModel))
        ) {
          const currentChange = makeModelChangeMessage(
            { provider: state.currentModel.provider, modelId: state.currentModel.id, modelName: state.currentModel.name },
            Date.now(),
            state.models,
            finalizedModel,
          );
          messages = applyTrailingModelChange(messages, currentChange, undefined, state.models);
        }
        return {
          ...state,
          messages,
          streamingMsg: null,
          pendingModelChange: null,
          toolRuns,
          turnFinished: state.turnFinished || Boolean(
            message.stopReason && message.stopReason !== "toolUse" && state.queuedPrompts.length === 0,
          ),
        };
      }
      const toolRuns = message.role === "toolResult"
        ? new Map(state.toolRuns).set(message.toolCallId, toolRunFromResult(message, state.toolRuns.get(message.toolCallId)))
        : state.toolRuns;
      return { ...state, messages: [...state.messages, message], toolRuns };
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return { ...state, toolRuns: reduceToolExecution(state.toolRuns, ev) };
    case "thinking_level_changed":
      return typeof ev.level === "string" ? { ...state, thinkingLevel: ev.level } : state;
    case "compaction_start":
      return { ...state, isCompacting: true, errorMsg: null };
    case "compaction_end": {
      const result = ev.result as { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
      const error = typeof ev.errorMessage === "string" && ev.errorMessage.length > 0 ? ev.errorMessage : null;
      const estimatedTokens = result?.estimatedTokensAfter;
      const succeeded = !ev.aborted && !ev.errorMessage;
      const stats = succeeded && state.stats?.contextUsage
        ? {
          ...state.stats,
          contextUsage: {
            ...state.stats.contextUsage,
            tokens: null,
            percent: null,
          },
        }
        : state.stats;
      return {
        ...state,
        isCompacting: false,
        stats,
        postCompactTokens: succeeded && typeof estimatedTokens === "number" && estimatedTokens > 0
          ? estimatedTokens : null,
        errorMsg: succeeded ? null : (error ?? state.errorMsg),
        messages: succeeded && result?.summary
          ? [
            ...state.messages,
            state.messages.some(isVisibleTranscriptMessage)
              ? {
                role: "compactionPoint",
                tokensBefore: result.tokensBefore ?? 0,
                timestamp: Date.now(),
              }
              : {
                role: "compactionSummary",
                summary: result.summary,
                tokensBefore: result.tokensBefore ?? 0,
                timestamp: Date.now(),
              },
          ]
          : state.messages,
      };
    }
    default:
      return state;
  }
}

export function reduceHostState(state: WebviewSessionState, msg: ServerEvent | HostToWebviewMessage): WebviewSessionState {
  if (state.exited && msg.type !== "restore_draft" && msg.type !== "init" && msg.type !== "session_lifecycle") return state;
  switch (msg.type) {
    case "init":
      return {
        ...applySessionSnapshot(state, msg.state, msg.thinkingLevels),
        messages: msg.messages,
        streamingMsg: null,
        pendingModelChange: null,
        errorMsg: null,
        exited: null,
        lifecycle: msg.lifecycle ?? "active",
        archiveReason: msg.archiveReason,
        toolRuns: buildToolRunsFromMessages(msg.messages),
        models: msg.models,
        statuses: msg.statuses,
        widgets: msg.widgets,
        subagents: msg.subagents ?? [],
        backgroundTasks: msg.backgroundTasks ?? [],
        skills: msg.skills,
        stats: msg.stats ?? null,
        postCompactTokens: msg.stats?.contextUsage?.tokens != null ? null : state.postCompactTokens,
        loaded: true,
        editorFocusRequest: state.loaded ? state.editorFocusRequest : state.editorFocusRequest + 1,
      };
    case "messages_replaced": {
      const rebuilt = new Map(buildToolRunsFromMessages(msg.messages));
      for (const [id, run] of state.toolRuns) {
        if (run.status === "running" && !rebuilt.has(id)) {
          rebuilt.set(id, run);
        }
      }
      return {
        ...state,
        messages: msg.messages,
        pendingModelChange: null,
        toolRuns: rebuilt,
      };
    }
    case "state_update": {
      const next = applySessionSnapshot(state, msg.state, msg.thinkingLevels);
      const nextModel = msg.state.model;
      if (!state.loaded || !nextModel) return next;
      const prevRef = state.currentModel ? { provider: state.currentModel.provider, modelId: state.currentModel.id } : undefined;
      const nextRef = { provider: nextModel.provider, modelId: nextModel.id };
      if (sameModelRef(prevRef, nextRef)) return next;
      const hasVisible = state.messages.some(isVisibleTranscriptMessage) || state.streamingMsg !== null;
      if (!hasVisible) return { ...next, pendingModelChange: null };
      const change = makeModelChangeMessage(
        { provider: nextModel.provider, modelId: nextModel.id, modelName: nextModel.name },
        Date.now(),
        state.models,
        prevRef,
      );
      if (state.streamingMsg) {
        return { ...next, pendingModelChange: change };
      }
      return {
        ...next,
        messages: applyTrailingModelChange(state.messages, change, state.currentModel, state.models),
        pendingModelChange: null,
      };
    }
    case "statuses":
      return { ...state, statuses: msg.statuses };
    case "widgets":
      return { ...state, widgets: msg.widgets };
    case "subagents":
      return { ...state, subagents: msg.agents ?? [] };
    case "background_tasks":
      return { ...state, backgroundTasks: msg.tasks ?? [] };
    case "mcp_servers":
      return { ...state, mcpServers: msg.servers };
    case "mcp_action_result": {
      const mcpBusy = new Set(state.mcpBusy);
      mcpBusy.delete(msg.serverName);
      return { ...state, mcpBusy };
    }
    case "stats_update":
      return {
        ...state,
        stats: msg.stats,
        postCompactTokens: msg.stats.contextUsage?.tokens != null ? null : state.postCompactTokens,
      };
    case "set_editor_text":
      return {
        ...state,
        draft: { ...state.draft, text: msg.text },
        editorFocusRequest: state.editorFocusRequest + 1,
      };
    case "restore_draft": {
      const parsed = parseAttachedFiles(msg.text);
      const restoredImages: PendingImage[] = (msg.images ?? []).map((img) => ({
        id: randomClientId(),
        type: "image",
        data: img.data,
        mimeType: img.mimeType,
        name: "Restored image",
      }));
      const restoredFiles: PendingFile[] = parsed.files.map((file) => ({
        id: randomClientId(),
        name: file.name,
        content: file.content,
        size: new TextEncoder().encode(file.content).byteLength,
      }));
      return {
        ...state,
        draft: {
          ...state.draft,
          text: [parsed.text, state.draft.text].filter(Boolean).join("\n\n"),
          images: [...restoredImages, ...state.draft.images],
          files: [...restoredFiles, ...state.draft.files],
        },
        editorFocusRequest: state.editorFocusRequest + 1,
      };
    }
    case "queue_state":
      return { ...state, queuedPrompts: msg.items };
    case "send_result":
      if (state.pendingSend?.clientId !== msg.clientId) return state;
      return msg.ok
        ? { ...state, pendingSend: null }
        : { ...state, pendingSend: null, draft: restoreSubmittedDraft(state), errorMsg: msg.error || "Failed to send message." };
    case "error":
      return { ...state, errorMsg: msg.message };
    case "session_lifecycle":
      if (msg.lifecycle === "archived") {
        return {
          ...finishRun(state),
          isCompacting: false,
          queuedPrompts: [],
          subagents: [],
          backgroundTasks: [],
          mcpServers: [],
          mcpBusy: new Set(),
          exited: null,
          lifecycle: "archived",
          archiveReason: msg.reason,
          pendingSend: null,
        };
      }
      return {
        ...state,
        exited: null,
        lifecycle: "active",
        archiveReason: undefined,
      };
    case "process_exit": {
      const now = Date.now();
      return {
        ...finishRun(state),
        isCompacting: false,
        queuedPrompts: [],
        subagents: state.subagents.map((agent) => agent.status === "stopped" ? agent : {
          ...agent,
          status: "stopped",
          currentTool: undefined,
          activeMs: agent.activeMs + (agent.runStartedAt === undefined ? 0 : Math.max(0, now - agent.runStartedAt)),
          runStartedAt: undefined,
        }),
        backgroundTasks: [],
        mcpServers: [],
        mcpBusy: new Set(),
        exited: `pi process exited (code=${msg.code ?? "null"}${msg.signal ? `, signal=${msg.signal}` : ""})`,
        pendingSend: null,
        draft: restoreSubmittedDraft(state),
      };
    }
    case "rpc_event":
      return reduceRpcEvent(state, msg.event);
    default:
      return state;
  }
}

export function reduceHostMessage(state: WebviewSessionState, msg: ServerEvent | HostToWebviewMessage): WebviewSessionState {
  const next = reduceHostState(state, msg);
  const runStartedAt = next.isStreaming || next.isCompacting ? next.runStartedAt ?? Date.now() : null;
  return runStartedAt === next.runStartedAt ? next : { ...next, runStartedAt };
}

export function getActivityLabel(state: WebviewSessionState): string | null {
  if (state.isCompacting) return "Compacting...";
  if (!state.isStreaming || state.turnFinished) return null;
  let runningTool: ToolExecutionState | undefined;
  for (const run of state.toolRuns.values()) {
    if (run.status === "running") runningTool = run;
  }
  if (runningTool) return `Running ${runningTool.toolName}...`;
  const lastBlock = state.streamingMsg?.content.at(-1);
  if (lastBlock?.type === "thinking" && lastBlock.streaming) return null;
  if (lastBlock?.type === "toolCall") return `Calling ${lastBlock.name}...`;
  if (lastBlock?.type === "text" && lastBlock.text) return "Responding...";
  return "Working...";
}

export function canSubmit(state: WebviewSessionState): boolean {
  const { loaded, exited, lifecycle, pendingSend, draft } = state;
  return loaded && !exited && lifecycle !== "archived" && !pendingSend && draft.decodingCount === 0 &&
    (draft.text.trim().length > 0 || draft.images.length > 0 || draft.files.length > 0);
}
