import type {
  AgentListPeer, AgentListResult, AgentMessage, AgentSendResult, AssistantAgentMessage, AssistantBlock,
  BackgroundTaskItem, ExtensionUiStatus, ExtensionUiWidget, ImageContent, McpServerItem,
  ModelChangeAgentMessage, PiModel, QueuedPromptItem, RpcSessionState, ServerEvent, SessionLifecycle,
  SessionStats, SkillItem, SubagentItem, SubagentViewMeta, TextContent, ToolExecutionState, ToolResultAgentMessage,
} from "./protocol";
import { parseAttachedFiles } from "./attached-files";
import { randomClientId } from "./client-id";

export type ToolRuns = ReadonlyMap<string, ToolExecutionState>;
export interface ModelRef { provider?: string; modelId: string; }
export interface PendingImage extends ImageContent { id: string; name: string; }
export interface PendingFile { id: string; name: string; content: string; size: number; }
interface Draft { text: string; images: PendingImage[]; files: PendingFile[]; decodingCount: number; generation: number; }
interface SubmittedDraft { clientId: string; text: string; images: PendingImage[]; files: PendingFile[]; }

export function extractTextOnly(content: string | (TextContent | ImageContent)[] | undefined): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  return content.filter((b): b is TextContent => b.type === "text").map((b) => b.text).filter(Boolean).join("\n");
}

export function extractImages(content: string | (TextContent | ImageContent)[] | undefined): ImageContent[] {
  if (!content || typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image" && Boolean(b.data || b.url));
}

export const imageSrc = (image: ImageContent): string =>
  image.url || `data:${image.mimeType};base64,${image.data}`;

export const formatDuration = (ms?: number): string =>
  ms === undefined ? "" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;

export function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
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
  return model.split("/").at(-1) || model;
}

function sameModelRef(a?: { provider?: string; modelId?: string }, b?: { provider?: string; modelId?: string }): boolean {
  if (!a?.modelId || !b?.modelId || a.modelId !== b.modelId) return false;
  return a.provider && b.provider ? a.provider === b.provider : true;
}

function resolveModelName(model: { provider?: string; modelId: string; modelName?: string }, models: readonly PiModel[] = []): string | undefined {
  if (model.modelName) return model.modelName;
  return models.find((m) => m.id === model.modelId && (!model.provider || m.provider === model.provider))?.name
    ?? models.find((m) => m.id === model.modelId)?.name;
}

export const formatModelDisplayName = (
  model: { provider?: string; modelId: string; modelName?: string },
  models: readonly PiModel[] = [],
): string => resolveModelName(model, models) || shortModelName(model.modelId);

export const isVisibleTranscriptMessage = (msg: AgentMessage): boolean =>
  msg.role !== "system" && msg.role !== "toolResult" && msg.role !== "modelChange" && msg.role !== "compactionPoint"
  && !(msg.role === "custom" && msg.display === false);

const modelRefOf = (model: { provider?: string; id: string }): ModelRef =>
  ({ provider: model.provider, modelId: model.id });

function lastEstablishedModel(messages: readonly AgentMessage[]): ModelRef | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "modelChange") return { provider: msg.provider, modelId: msg.modelId };
    if (msg.role === "assistant" && msg.model) return { provider: msg.provider, modelId: msg.model };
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

const modelChangeOf = (
  model: { provider?: string; id: string; name?: string },
  timestamp: number,
  models: readonly PiModel[],
  previous?: ModelRef,
): ModelChangeAgentMessage =>
  makeModelChangeMessage({ provider: model.provider, modelId: model.id, modelName: model.name }, timestamp, models, previous);

function applyTrailingModelChange(
  messages: AgentMessage[],
  nextChange: ModelChangeAgentMessage,
  fallbackModel?: PiModel,
  models: readonly PiModel[] = [],
): AgentMessage[] {
  let end = messages.length;
  let firstStripped: ModelChangeAgentMessage | undefined;
  while (end > 0 && messages[end - 1].role === "modelChange") {
    firstStripped = messages[--end] as ModelChangeAgentMessage;
  }
  const base = end === messages.length ? messages : messages.slice(0, end);
  const established: ModelRef | undefined =
    lastEstablishedModel(base)
    ?? (firstStripped?.previousModelId ? { provider: firstStripped.previousProvider, modelId: firstStripped.previousModelId } : undefined)
    ?? (fallbackModel?.id ? modelRefOf(fallbackModel) : undefined);

  return established && sameModelRef(established, nextChange)
    ? base
    : [...base, makeModelChangeMessage(nextChange, nextChange.timestamp, models, established)];
}

export function normalizeModelChangeMessages(
  messages: readonly AgentMessage[],
  options?: { initialModel?: ModelRef; currentModel?: PiModel; models?: readonly PiModel[] },
): AgentMessage[] {
  const models = options?.models ?? [];
  const out: AgentMessage[] = [];
  let hasVisible = false;
  let lastModel: ModelRef | undefined = options?.initialModel;
  let pending: ModelChangeAgentMessage | undefined;

  const flushPending = () => {
    if (!pending) return;
    if (!hasVisible || !lastModel || !sameModelRef(lastModel, pending)) {
      if (hasVisible) out.push(makeModelChangeMessage(pending, pending.timestamp, models, lastModel));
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

  if (!pending && options?.currentModel && hasVisible && lastModel && !sameModelRef(lastModel, modelRefOf(options.currentModel))) {
    pending = modelChangeOf(options.currentModel, Date.now(), models, lastModel);
  }
  flushPending();
  return out;
}

export const getContextTone = (percent: number | null | undefined): "ok" | "warn" | "crit" =>
  percent == null ? "ok" : percent >= 90 ? "crit" : percent >= 70 ? "warn" : "ok";

export const formatCost = (cost: number): string =>
  "$" + cost.toFixed(cost >= 0.01 ? 2 : 4);

const clipText = (text: string): string => text.length <= 240 ? text : `${text.slice(0, 237)}...`;

const XML_ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&" };

export function summarizeCustomEvent(
  customType: string,
  text: string,
): { title: string; summary: string; meta: string; tone: "event" | "error" } {
  const firstLine = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const tagMatch = firstLine.match(/^<([a-zA-Z0-9_-]+)([^>]*)>/);
  if (!tagMatch) return { title: customType, summary: clipText(firstLine), meta: "", tone: "event" };

  const [, tagName, attrStr = ""] = tagMatch;
  const attrs: Record<string, string> = Object.create(null);
  for (const m of attrStr.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) {
    attrs[m[1]] = m[2].replace(/&(quot|apos|lt|gt|amp);/g, (_, k: string) => XML_ENTITIES[k]);
  }

  const summaryParts: string[] = [];
  if (attrs.name) summaryParts.push(attrs.name);
  else if (attrs.description) summaryParts.push(attrs.description);
  else if (attrs.from) summaryParts.push(`from ${attrs.from}`);
  if (tagName === "agent_message" && attrs.name && attrs.from) summaryParts.push(attrs.from);
  if (attrs.ref && !summaryParts.includes(attrs.ref)) summaryParts.push(attrs.ref);
  else if (attrs.id && !attrs.name && !attrs.description) summaryParts.push(attrs.id);

  const meta = [attrs.status, attrs.reason, attrs.elapsed, attrs.tokens].filter(Boolean).join(" · ");
  const statusVal = (attrs.status || attrs.reason || "").toLowerCase();
  const tone = /error|fail|timeout/.test(statusVal) ? "error" : "event";
  return { title: tagName || customType, summary: clipText(summaryParts.join(" · ")), meta, tone };
}

export function summarizeToolArgs(name: string, args: Record<string, unknown> | undefined): { text: string; mono: boolean } {
  if (!args || typeof args !== "object") return { text: "", mono: false };
  const pick = (key: string) => {
    const val = args[key];
    return typeof val === "string" ? val : Array.isArray(val) ? val.map(String).join(", ") : "";
  };

  let raw = "";
  let mono = false;
  if (name === "bash" || name === "monitor") {
    const desc = pick("description").trim();
    raw = desc || pick("command");
    mono = !desc;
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
    raw = Object.values(args).find((v): v is string => typeof v === "string" && Boolean(v.trim())) ?? "";
  }

  const singleLine = raw.replace(/\s+/g, " ").trim();
  return { text: singleLine ? clipText(singleLine) : "", mono };
}

function applyAssistantDelta(current: AssistantAgentMessage, ev: Record<string, unknown>): AssistantAgentMessage {
  const blocks: AssistantBlock[] = [...current.content];
  const idx = typeof ev.contentIndex === "number" ? ev.contentIndex : blocks.length;
  const existing = blocks[idx];
  const delta = typeof ev.delta === "string" ? ev.delta : "";
  const content = typeof ev.content === "string" ? ev.content : "";

  switch (ev.type) {
    case "text_start": blocks[idx] = { type: "text", text: "" }; break;
    case "text_delta": blocks[idx] = { type: "text", text: (existing?.type === "text" ? existing.text : "") + delta }; break;
    case "text_end": blocks[idx] = { type: "text", text: content }; break;
    case "thinking_start": blocks[idx] = { type: "thinking", thinking: "", startedAt: Date.now(), streaming: true }; break;
    case "thinking_delta": {
      const prev = existing?.type === "thinking" ? existing : undefined;
      blocks[idx] = { type: "thinking", thinking: (prev?.thinking ?? "") + delta, startedAt: prev?.startedAt ?? Date.now(), streaming: true };
      break;
    }
    case "thinking_end": {
      const prev = existing?.type === "thinking" ? existing : undefined;
      const durationMs = prev?.durationMs ?? (prev?.startedAt ? Date.now() - prev.startedAt : undefined);
      blocks[idx] = { type: "thinking", thinking: content, startedAt: prev?.startedAt, durationMs, streaming: false };
      break;
    }
    case "toolcall_start":
      blocks[idx] = {
        type: "toolCall",
        id: typeof ev.id === "string" ? ev.id : `call-${idx}`,
        name: typeof ev.toolName === "string" ? ev.toolName : "tool",
        arguments: {},
        partialJson: "",
      };
      break;
    case "toolcall_delta":
      if (existing?.type === "toolCall") blocks[idx] = { ...existing, partialJson: (existing.partialJson ?? "") + delta };
      break;
    case "toolcall_end": {
      const tc = ev.toolCall as Record<string, unknown> | undefined;
      if (!tc) break;
      blocks[idx] = {
        type: "toolCall",
        id: typeof tc.id === "string" ? tc.id : `call-${idx}`,
        name: typeof tc.name === "string" ? tc.name : "tool",
        arguments: (tc.arguments && typeof tc.arguments === "object" ? tc.arguments : {}) as Record<string, unknown>,
      };
      break;
    }
    default: return current;
  }
  return { ...current, content: blocks };
}

function isAgentListPeer(value: unknown): value is AgentListPeer {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return typeof p.ref === "string" && typeof p.status === "string" && typeof p.cwd === "string"
    && (p.title === undefined || typeof p.title === "string");
}

function getAgentList(toolName: string, details: ToolResultAgentMessage["details"]): AgentListResult | undefined {
  if (toolName !== "agent_list" || !details || !Array.isArray(details.peers) || details.peers.length === 0 || !details.peers.every(isAgentListPeer)) {
    return undefined;
  }
  const { peers, olderDormant } = details;
  return { peers, olderDormant: typeof olderDormant === "number" && Number.isSafeInteger(olderDormant) && olderDormant > 0 ? olderDormant : undefined };
}

function getAgentSend(toolName: string, details: ToolResultAgentMessage["details"]): AgentSendResult | undefined {
  if (toolName !== "agent_send" || !details) return undefined;
  const { to, delivered, mode, revived } = details;
  if (typeof to !== "string" || !to || (delivered !== "triggered" && delivered !== "queued") || (mode !== "steer" && mode !== "followUp")) {
    return undefined;
  }
  return { to, delivered, mode, revived: revived === true };
}

function extractToolDetails(toolName: string, details: ToolResultAgentMessage["details"]) {
  return {
    outputMimeType: details?.outputMimeType,
    agentList: getAgentList(toolName, details),
    agentSend: getAgentSend(toolName, details),
    spawnedSubagentRef: toolName === "agent_spawn" && typeof details?.ref === "string" ? details.ref || undefined : undefined,
    backgroundTaskId: (toolName === "bash" || toolName === "monitor") && details?.kind === toolName
      && (details.backgrounded === true || details.autoBackgrounded === true) && typeof details.id === "string"
      ? details.id || undefined : undefined,
  };
}

const toolRunFromResult = (msg: ToolResultAgentMessage, previous?: ToolExecutionState): ToolExecutionState => ({
  toolCallId: msg.toolCallId,
  toolName: msg.toolName,
  args: previous?.args ?? {},
  status: msg.isError ? "error" : "done",
  output: extractTextOnly(msg.content),
  ...extractToolDetails(msg.toolName, msg.details),
  images: extractImages(msg.content),
  durationMs: msg.durationMs ?? previous?.durationMs,
});

export function buildToolRunsFromMessages(messages: AgentMessage[], markTrailingPendingAsRunning = false): ToolRuns {
  const runs = new Map<string, ToolExecutionState>();
  let trailingAssistantIdx = -1;
  if (markTrailingPendingAsRunning) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const role = messages[i]?.role;
      if (role === "toolResult") continue;
      if (role === "assistant") trailingAssistantIdx = i;
      break;
    }
  }
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "assistant") {
      const isTrailingPending = i === trailingAssistantIdx && msg.stopReason !== "aborted" && msg.stopReason !== "error";
      const status: ToolExecutionState["status"] = msg.stopReason === "aborted" ? "stopped" : isTrailingPending ? "running" : "done";
      for (const b of msg.content) {
        if (b?.type === "toolCall") runs.set(b.id, { toolCallId: b.id, toolName: b.name, args: b.arguments ?? {}, status, output: "" });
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
  const result = (ended ? ev.result : ev.partialResult) as Partial<Pick<ToolResultAgentMessage, "content" | "details">> | undefined;
  const images = extractImages(result?.content);
  return new Map(toolRuns).set(id, {
    toolCallId: id,
    toolName,
    args: previous?.args ?? args,
    status: ended ? (ev.isError === true ? "error" : "done") : "running",
    output: extractTextOnly(result?.content),
    ...(ended ? extractToolDetails(toolName, result?.details) : { outputMimeType: result?.details?.outputMimeType }),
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
      const durationMs = previous.durationMs ?? (previous.startedAt === undefined ? block.durationMs : now - previous.startedAt);
      return { ...block, durationMs, streaming: false };
    }),
  };
}

function finishRun(state: SessionState, aborted = false): SessionState {
  const { streamingMsg, toolRuns } = state;
  const status: ToolExecutionState["status"] = aborted ? "stopped" : "error";
  let running: Map<string, ToolExecutionState> | undefined;
  for (const [id, run] of toolRuns) {
    if (run.status === "running") {
      running ??= new Map(toolRuns);
      running.set(id, { ...run, status });
    }
  }
  for (const b of streamingMsg?.content ?? []) {
    if (b?.type === "toolCall" && b.partialJson !== undefined && !(running ?? toolRuns).has(b.id)) {
      running ??= new Map(toolRuns);
      running.set(b.id, { toolCallId: b.id, toolName: b.name, args: b.arguments, status, output: "" });
    }
  }
  let messages = streamingMsg?.content.some(Boolean)
    ? [...state.messages, finishAssistantMessage(streamingMsg, streamingMsg)]
    : state.messages;
  if (state.pendingModelChange && messages.some(isVisibleTranscriptMessage)) {
    messages = applyTrailingModelChange(messages, state.pendingModelChange, state.currentModel, state.models);
  }
  return {
    ...state, isStreaming: false, turnFinished: false, streamingMsg: null, pendingModelChange: null,
    toolRuns: running ?? toolRuns, messages,
  };
}

const resetLiveWork = (state: SessionState): SessionState => ({
  ...finishRun(state), isCompacting: false, queuedPrompts: [], backgroundTasks: [],
  mcpServers: [], mcpBusy: new Set(), pendingSend: null,
});

export interface SessionState {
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
  warnings: string[];
  errorMsg: string | null;
  exited: string | null;
  lifecycle: SessionLifecycle;
  archiveReason?: string;
  subagentView: SubagentViewMeta | null;
  draft: Draft;
  pendingSend: SubmittedDraft | null;
  editorFocusRequest: number;
}

export const initialSessionState: SessionState = {
  loaded: false, messages: [], streamingMsg: null, pendingModelChange: null, toolRuns: new Map(),
  isStreaming: false, isCompacting: false, turnFinished: false, runStartedAt: null,
  queuedPrompts: [], models: [], thinkingLevels: [], thinkingLevel: "",
  statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], mcpServers: [], mcpBusy: new Set(),
  stats: null, postCompactTokens: null, warnings: [], errorMsg: null, exited: null, lifecycle: "active", archiveReason: undefined,
  subagentView: null,
  draft: { text: "", images: [], files: [], decodingCount: 0, generation: 0 }, pendingSend: null, editorFocusRequest: 0,
};

const applySessionSnapshot = (state: SessionState, snapshot: RpcSessionState, thinkingLevels = state.thinkingLevels) => ({
  ...state,
  currentModel: snapshot.model,
  thinkingLevel: snapshot.thinkingLevel ?? "",
  isStreaming: Boolean(snapshot.isStreaming),
  isCompacting: Boolean(snapshot.isCompacting),
  thinkingLevels,
});

function mergeDraft(draft: Draft, text: string, images: PendingImage[], files: PendingFile[]): Draft {
  return {
    ...draft,
    text: [text, draft.text].filter(Boolean).join("\n\n"),
    images: [...images, ...draft.images],
    files: [...files, ...draft.files],
  };
}

const restoreSubmittedDraft = (state: SessionState): Draft =>
  state.pendingSend ? mergeDraft(state.draft, state.pendingSend.text, state.pendingSend.images, state.pendingSend.files) : state.draft;

function reduceRpcEvent(state: SessionState, ev: Record<string, unknown>): SessionState {
  switch (ev.type) {
    case "agent_start": return { ...state, isStreaming: true, turnFinished: false, errorMsg: null };
    case "turn_start": return { ...state, turnFinished: false };
    case "agent_settled": return finishRun(state, ev.aborted === true);
    case "message_start": {
      const message = ev.message as AgentMessage | undefined;
      if (message?.role !== "assistant") return state;
      return { ...state, streamingMsg: { ...message, content: Array.isArray(message.content) ? message.content : [] } };
    }
    case "message_update": {
      const event = ev.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!event) return state;
      return { ...state, streamingMsg: applyAssistantDelta(state.streamingMsg ?? { role: "assistant", content: [], timestamp: Date.now() }, event) };
    }
    case "message_end": {
      const message = ev.message as AgentMessage | undefined;
      if (!message) return state;
      if (message.role !== "assistant") {
        const toolRuns = message.role === "toolResult"
          ? new Map(state.toolRuns).set(message.toolCallId, toolRunFromResult(message, state.toolRuns.get(message.toolCallId)))
          : state.toolRuns;
        return { ...state, messages: [...state.messages, message], toolRuns };
      }
      const finalized = state.streamingMsg && Array.isArray(message.content)
        ? finishAssistantMessage(message, state.streamingMsg)
        : message;
      let toolRuns = state.toolRuns;
      if (finalized.stopReason === "aborted") {
        let updated: Map<string, ToolExecutionState> | undefined;
        for (const b of finalized.content) {
          if (b?.type !== "toolCall") continue;
          const prev = toolRuns.get(b.id);
          if (!prev || prev.status === "running") {
            updated ??= new Map(toolRuns);
            updated.set(b.id, {
              toolCallId: b.id, toolName: prev?.toolName ?? b.name, args: prev?.args ?? b.arguments ?? {},
              status: "stopped", output: prev?.output ?? "", outputMimeType: prev?.outputMimeType,
              images: prev?.images, durationMs: prev?.durationMs,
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
        const fallback = finalizedModel ? { provider: finalizedModel.provider ?? "", id: finalizedModel.modelId } : state.currentModel;
        messages = applyTrailingModelChange(messages, state.pendingModelChange, fallback, state.models);
      } else if (
        state.currentModel && finalizedModel && !sameModelRef(finalizedModel, modelRefOf(state.currentModel))
        && (!previousModel || sameModelRef(previousModel, finalizedModel))
      ) {
        messages = applyTrailingModelChange(messages, modelChangeOf(state.currentModel, Date.now(), state.models, finalizedModel), undefined, state.models);
      }
      return {
        ...state, messages, streamingMsg: null, pendingModelChange: null, toolRuns,
        turnFinished: state.turnFinished || Boolean(message.stopReason && message.stopReason !== "toolUse" && state.queuedPrompts.length === 0),
      };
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
      const est = result?.estimatedTokensAfter;
      const ok = !ev.aborted && !ev.errorMessage;
      const stats = ok && state.stats?.contextUsage
        ? { ...state.stats, contextUsage: { ...state.stats.contextUsage, tokens: null, percent: null } }
        : state.stats;
      const entry = ok && result?.summary
        ? state.messages.some(isVisibleTranscriptMessage)
          ? { role: "compactionPoint" as const, tokensBefore: result.tokensBefore ?? 0, timestamp: Date.now() }
          : { role: "compactionSummary" as const, summary: result.summary, tokensBefore: result.tokensBefore ?? 0, timestamp: Date.now() }
        : null;
      return {
        ...state, isCompacting: false, stats,
        postCompactTokens: ok && typeof est === "number" && est > 0 ? est : null,
        errorMsg: ok ? null : (error ?? state.errorMsg),
        messages: entry ? [...state.messages, entry] : state.messages,
      };
    }
    default: return state;
  }
}

function reduceSessionState(state: SessionState, msg: ServerEvent): SessionState {
  if (state.exited && msg.type !== "restore_draft" && msg.type !== "init" && msg.type !== "session_lifecycle") return state;
  switch (msg.type) {
    case "init": {
      const subagentView = msg.subagent ?? null;
      const subagentActive = subagentView !== null && (subagentView.status === "starting" || subagentView.status === "running");
      const nextSnapshot = subagentView ? { ...msg.state, isStreaming: subagentActive, isCompacting: false } : msg.state;
      return {
        ...applySessionSnapshot(state, nextSnapshot, msg.thinkingLevels),
        messages: msg.messages, streamingMsg: null, pendingModelChange: null, warnings: [], errorMsg: null, exited: null,
        lifecycle: msg.lifecycle ?? "active", archiveReason: msg.archiveReason, subagentView,
        runStartedAt: subagentView ? (subagentActive ? (subagentView.runStartedAt ?? subagentView.startedAt) : null) : state.runStartedAt,
        toolRuns: buildToolRunsFromMessages(msg.messages, subagentActive), models: msg.models,
        statuses: msg.statuses, widgets: msg.widgets, subagents: msg.subagents ?? [],
        backgroundTasks: msg.backgroundTasks ?? [], skills: msg.skills, stats: msg.stats ?? null,
        postCompactTokens: msg.stats?.contextUsage?.tokens != null ? null : state.postCompactTokens,
        loaded: true,
        editorFocusRequest: state.loaded || subagentView ? state.editorFocusRequest : state.editorFocusRequest + 1,
      };
    }
    case "messages_replaced": {
      const subagentActive = state.subagentView !== null && (state.subagentView.status === "starting" || state.subagentView.status === "running");
      const rebuilt = buildToolRunsFromMessages(msg.messages, subagentActive) as Map<string, ToolExecutionState>;
      if (!state.subagentView) {
        for (const [id, run] of state.toolRuns) {
          if (run.status === "running" && !rebuilt.has(id)) rebuilt.set(id, run);
        }
      }
      return { ...state, messages: msg.messages, pendingModelChange: null, toolRuns: rebuilt };
    }
    case "state_update": {
      const next = applySessionSnapshot(state, msg.state, msg.thinkingLevels);
      const nextModel = msg.state.model;
      if (!state.loaded || !nextModel) return next;
      const prevRef = state.currentModel ? modelRefOf(state.currentModel) : undefined;
      if (sameModelRef(prevRef, modelRefOf(nextModel))) return next;
      if (!state.messages.some(isVisibleTranscriptMessage) && state.streamingMsg === null) return { ...next, pendingModelChange: null };
      const change = modelChangeOf(nextModel, Date.now(), state.models, prevRef);
      return state.streamingMsg
        ? { ...next, pendingModelChange: change }
        : { ...next, messages: applyTrailingModelChange(state.messages, change, state.currentModel, state.models), pendingModelChange: null };
    }
    case "statuses": return { ...state, statuses: msg.statuses };
    case "widgets": return { ...state, widgets: msg.widgets };
    case "subagents": return { ...state, subagents: msg.agents ?? [] };
    case "subagent_view_update": {
      const subagent = msg.subagent;
      const isStreaming = subagent.status === "starting" || subagent.status === "running";
      const runStartedAt = isStreaming ? (subagent.runStartedAt ?? state.runStartedAt ?? subagent.startedAt) : null;
      const toolRuns = isStreaming === state.isStreaming ? state.toolRuns : buildToolRunsFromMessages(state.messages, isStreaming);
      return { ...state, subagentView: subagent, isStreaming, turnFinished: false, runStartedAt, toolRuns };
    }
    case "background_tasks": return { ...state, backgroundTasks: msg.tasks ?? [] };
    case "mcp_servers": return { ...state, mcpServers: msg.servers };
    case "mcp_action_result": {
      const mcpBusy = new Set(state.mcpBusy);
      mcpBusy.delete(msg.serverName);
      return { ...state, mcpBusy };
    }
    case "stats_update":
      return { ...state, stats: msg.stats, postCompactTokens: msg.stats.contextUsage?.tokens != null ? null : state.postCompactTokens };
    case "set_editor_text":
      return { ...state, draft: { ...state.draft, text: msg.text }, editorFocusRequest: state.editorFocusRequest + 1 };
    case "restore_draft": {
      const parsed = parseAttachedFiles(msg.text);
      const restoredImages: PendingImage[] = (msg.images ?? []).map((img) => ({
        id: randomClientId(), type: "image", data: img.data, mimeType: img.mimeType, name: "Restored image",
      }));
      const restoredFiles: PendingFile[] = parsed.files.map((file) => ({
        id: randomClientId(), name: file.name, content: file.content, size: new TextEncoder().encode(file.content).byteLength,
      }));
      return {
        ...state,
        draft: mergeDraft(state.draft, parsed.text, restoredImages, restoredFiles),
        editorFocusRequest: state.editorFocusRequest + 1,
      };
    }
    case "queue_state": return { ...state, queuedPrompts: msg.items };
    case "send_result":
      if (state.pendingSend?.clientId !== msg.clientId) return state;
      return msg.ok
        ? { ...state, pendingSend: null }
        : { ...state, pendingSend: null, draft: restoreSubmittedDraft(state), errorMsg: msg.error || "Failed to send message." };
    case "error": return { ...state, errorMsg: msg.message };
    case "ui_notice": {
      const text = msg.message.trim();
      if (!text) return state;
      if (msg.level === "error") return { ...state, errorMsg: text };
      if (msg.level !== "warning") return state;
      if (state.warnings.includes(text)) return state;
      const warnings = state.warnings.length >= 5 ? [...state.warnings.slice(-4), text] : [...state.warnings, text];
      return { ...state, warnings };
    }
    case "session_lifecycle":
      return msg.lifecycle === "archived"
        ? { ...resetLiveWork(state), subagents: [], exited: null, lifecycle: "archived", archiveReason: msg.reason }
        : { ...state, exited: null, lifecycle: "active", archiveReason: undefined };
    case "process_exit": {
      const now = Date.now();
      return {
        ...resetLiveWork(state),
        subagents: state.subagents.map((a) => a.status === "stopped" ? a : {
          ...a, status: "stopped", currentTool: undefined,
          activeMs: a.activeMs + (a.runStartedAt === undefined ? 0 : Math.max(0, now - a.runStartedAt)),
          runStartedAt: undefined,
        }),
        exited: `pi process exited (code=${msg.code ?? "null"}${msg.signal ? `, signal=${msg.signal}` : ""})`,
        draft: restoreSubmittedDraft(state),
      };
    }
    case "rpc_event": return reduceRpcEvent(state, msg.event);
    default: return state;
  }
}

export function reduceSessionMessage(state: SessionState, msg: ServerEvent): SessionState {
  const next = reduceSessionState(state, msg);
  const runStartedAt = next.isStreaming || next.isCompacting ? next.runStartedAt ?? Date.now() : null;
  return runStartedAt === next.runStartedAt ? next : { ...next, runStartedAt };
}

export function getActivityLabel(state: SessionState): string | null {
  if (state.isCompacting) return "Compacting...";
  if (!state.isStreaming || state.turnFinished) return null;
  if (state.subagentView) {
    if (state.subagentView.currentTool) return `Running ${state.subagentView.currentTool}...`;
    if (state.subagentView.status === "starting") return "Starting...";
  }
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

export function canSubmit(state: SessionState): boolean {
  const { loaded, exited, lifecycle, subagentView, pendingSend, draft } = state;
  return loaded && !exited && lifecycle !== "archived" && !subagentView && !pendingSend && draft.decodingCount === 0
    && (draft.text.trim().length > 0 || draft.images.length > 0 || draft.files.length > 0);
}
