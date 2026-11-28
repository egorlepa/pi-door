import { useEffect, useRef, useState } from "preact/hooks";
import type {
  AgentListPeer,
  AgentListResult,
  AgentMessage,
  AgentSendResult,
  AssistantAgentMessage,
  AssistantBlock,
  ExtensionUiStatus,
  ExtensionUiWidget,
  HostToWebviewMessage,
  ImageContent,
  McpAction,
  McpServerItem,
  PiModel,
  QueuedPromptItem,
  RpcSessionState,
  SessionStats,
  SkillItem,
  SubagentItem,
  TextContent,
  ToolExecutionState,
  ToolResultAgentMessage,
  WebviewToHostMessage,
} from "../protocol";

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  setState(state: unknown): void;
};

interface HostBridge {
  send(msg: WebviewToHostMessage): void;
  setState(state: unknown): void;
  onMessage(handler: (msg: HostToWebviewMessage) => void): () => void;
}

function createVsCodeBridge(): HostBridge {
  const api = acquireVsCodeApi();
  return {
    send(msg) {
      api.postMessage(msg);
    },
    setState(state) {
      api.setState(state);
    },
    onMessage(handler) {
      const listener = (ev: MessageEvent) => {
        if (ev.data && typeof ev.data === "object") {
          handler(ev.data as HostToWebviewMessage);
        }
      };
      window.addEventListener("message", listener);
      return () => window.removeEventListener("message", listener);
    },
  };
}

let hostBridge: HostBridge | undefined;

export function getHostBridge(): HostBridge {
  return (hostBridge ??= createVsCodeBridge());
}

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
  return content.filter((block): block is ImageContent => block.type === "image" && Boolean(block.data));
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
  return {
    ...state,
    isStreaming: false,
    turnFinished: false,
    streamingMsg: null,
    toolRuns: runsChanged ? running : toolRuns,
    messages: streamingMsg?.content.some(Boolean)
      ? [...state.messages, finishAssistantMessage(streamingMsg, streamingMsg)]
      : state.messages,
  };
}

const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_LIMIT = "Attachments are limited to 10 images and 25 MB of encoded data.";

interface PendingImage extends ImageContent {
  id: string;
  name: string;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read image"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
    reader.onabort = () => reject(new Error("Image read was interrupted"));
    reader.readAsDataURL(blob);
  });
}

function decodeImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode image"));
    img.src = dataUrl;
  });
}

function imagePayload(dataUrl: string, mimeType: string): string {
  const prefix = `data:${mimeType};base64,`;
  if (!dataUrl.startsWith(prefix)) throw new Error("Invalid image data");
  const data = dataUrl.slice(prefix.length);
  if (data.length > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_LIMIT);
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error("Invalid image data");
  }
  return data;
}

function convertImageToPng(img: HTMLImageElement): string {
  const { naturalWidth: width, naturalHeight: height } = img;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(img, 0, 0);
  return imagePayload(canvas.toDataURL("image/png"), "image/png");
}

async function fileToPendingImage(file: File): Promise<PendingImage> {
  const name = file.name || "Clipboard image";
  try {
    if (file.size > MAX_IMAGE_BYTES) throw new Error("Image too large (max 20 MB)");
    if (Math.ceil(file.size / 3) * 4 > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_LIMIT);
    const dataUrl = await readBlobAsDataUrl(file);
    const img = await decodeImage(dataUrl);
    const supported = SUPPORTED_IMAGE_MIMES.has(file.type);
    const mimeType = supported ? file.type : "image/png";
    const data = supported ? imagePayload(dataUrl, mimeType) : convertImageToPng(img);
    return { id: crypto.randomUUID(), type: "image", data, mimeType, name };
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface Draft {
  text: string;
  images: PendingImage[];
  decodingCount: number;
  generation: number;
}

interface SubmittedDraft {
  clientId: string;
  text: string;
  images: PendingImage[];
}

export interface WebviewSessionState {
  loaded: boolean;
  messages: AgentMessage[];
  streamingMsg: AssistantAgentMessage | null;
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
  skills: SkillItem[];
  mcpServers: McpServerItem[];
  mcpBusy: ReadonlySet<string>;
  stats: SessionStats | null;
  postCompactTokens: number | null;
  errorMsg: string | null;
  exited: string | null;
  draft: Draft;
  pendingSend: SubmittedDraft | null;
  editorFocusRequest: number;
}

export const initialSessionState: WebviewSessionState = {
  loaded: false,
  messages: [],
  streamingMsg: null,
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
  skills: [],
  mcpServers: [],
  mcpBusy: new Set(),
  stats: null,
  postCompactTokens: null,
  errorMsg: null,
  exited: null,
  draft: { text: "", images: [], decodingCount: 0, generation: 0 },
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
  const { text, images } = state.pendingSend;
  return {
    ...state.draft,
    text: [text, state.draft.text].filter(Boolean).join("\n\n"),
    images: [...images, ...state.draft.images],
  };
}

function reduceRpcEvent(state: WebviewSessionState, ev: Record<string, unknown>): WebviewSessionState {
  switch (ev.type) {
    case "agent_start":
      return { ...state, isStreaming: true, turnFinished: false };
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
        return {
          ...state,
          messages: [...state.messages, finalized],
          streamingMsg: null,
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
      return { ...state, isCompacting: true };
    case "compaction_end": {
      const result = ev.result as { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
      const error = typeof ev.errorMessage === "string" && ev.errorMessage.length > 0 ? ev.errorMessage : null;
      const estimatedTokens = result?.estimatedTokensAfter;
      const succeeded = !ev.aborted && !ev.errorMessage;
      return {
        ...state,
        isCompacting: false,
        postCompactTokens: succeeded && typeof estimatedTokens === "number" && estimatedTokens > 0
          ? estimatedTokens : null,
        errorMsg: error ?? state.errorMsg,
        messages: succeeded && result?.summary
          ? [...state.messages, {
            role: "compactionSummary",
            summary: result.summary,
            tokensBefore: result.tokensBefore ?? 0,
            timestamp: Date.now(),
          }]
          : state.messages,
      };
    }
    default:
      return state;
  }
}

export function reduceHostState(state: WebviewSessionState, msg: HostToWebviewMessage): WebviewSessionState {
  if (state.exited) return state;
  switch (msg.type) {
    case "init":
      return {
        ...applySessionSnapshot(state, msg.state, msg.thinkingLevels),
        messages: msg.messages,
        toolRuns: buildToolRunsFromMessages(msg.messages),
        models: msg.models,
        statuses: msg.statuses,
        widgets: msg.widgets,
        subagents: msg.subagents ?? [],
        skills: msg.skills,
        stats: msg.stats ?? null,
        postCompactTokens: msg.stats?.contextUsage?.tokens != null ? null : state.postCompactTokens,
        loaded: true,
        editorFocusRequest: state.editorFocusRequest + 1,
      };
    case "state_update":
      return applySessionSnapshot(state, msg.state, msg.thinkingLevels);
    case "statuses":
      return { ...state, statuses: msg.statuses };
    case "widgets":
      return { ...state, widgets: msg.widgets };
    case "subagents":
      return { ...state, subagents: msg.agents ?? [] };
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
      const restoredImages: PendingImage[] = (msg.images ?? []).map((img) => ({
        id: crypto.randomUUID(),
        type: "image",
        data: img.data,
        mimeType: img.mimeType,
        name: "Restored image",
      }));
      return {
        ...state,
        draft: {
          ...state.draft,
          text: [msg.text, state.draft.text].filter(Boolean).join("\n\n"),
          images: [...restoredImages, ...state.draft.images],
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

export function reduceHostMessage(state: WebviewSessionState, msg: HostToWebviewMessage): WebviewSessionState {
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
  const { loaded, exited, pendingSend, draft } = state;
  return loaded && !exited && !pendingSend && draft.decodingCount === 0 &&
    (draft.text.trim().length > 0 || draft.images.length > 0);
}

export function useSessionState() {
  const [state, setState] = useState(initialSessionState);
  const current = useRef(state);
  const updateState = (update: (previous: WebviewSessionState) => WebviewSessionState) => {
    const next = update(current.current);
    if (next === current.current) return;
    current.current = next;
    setState(next);
  };

  useEffect(() => {
    const bridge = getHostBridge();
    const unsubscribe = bridge.onMessage((msg) => {
      if (msg.type === "persist_meta") {
        bridge.setState({ sessionFile: msg.sessionFile, cwd: msg.cwd, title: msg.title });
      } else {
        updateState((previous) => reduceHostMessage(previous, msg));
      }
    });
    bridge.send({ type: "ready" });
    return unsubscribe;
  }, []);

  const runMcpAction = (action: McpAction, serverName: string) => {
    if (current.current.exited || current.current.mcpBusy.has(serverName)) return;
    updateState((previous) => ({ ...previous, mcpBusy: new Set(previous.mcpBusy).add(serverName) }));
    getHostBridge().send({ type: "mcp_action", action, serverName });
  };

  const setDraftText = (text: string) => {
    updateState((previous) => ({ ...previous, draft: { ...previous.draft, text } }));
  };

  const removeImage = (id: string) => {
    updateState((previous) => ({
      ...previous,
      draft: { ...previous.draft, images: previous.draft.images.filter((image) => image.id !== id) },
    }));
  };

  const addImageFiles = async (files: Iterable<File>) => {
    const { draft, pendingSend, exited } = current.current;
    if (exited) return;
    const imageFiles = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    // Reserve room for the submitted images until the host confirms they can be discarded.
    const capacity = MAX_ATTACHMENTS - draft.images.length - draft.decodingCount - (pendingSend?.images.length ?? 0);
    const batch = imageFiles.slice(0, capacity);
    updateState((previous) => ({
      ...previous,
      draft: { ...previous.draft, decodingCount: previous.draft.decodingCount + batch.length },
      errorMsg: batch.length < imageFiles.length ? ATTACHMENT_LIMIT : previous.errorMsg,
    }));
    const results = await Promise.allSettled(batch.map(fileToPendingImage));
    updateState((previous) => {
      if (previous.draft.generation !== draft.generation) return previous;
      const images = [...previous.draft.images];
      let totalBytes = [...images, ...(previous.pendingSend?.images ?? [])]
        .reduce((bytes, image) => bytes + image.data.length, 0);
      const errors = new Set<string>();
      if (batch.length < imageFiles.length) errors.add(ATTACHMENT_LIMIT);
      for (const result of results) {
        if (result.status === "rejected") {
          errors.add(result.reason instanceof Error ? result.reason.message : String(result.reason));
        } else if (totalBytes + result.value.data.length > MAX_ATTACHMENT_BYTES) {
          errors.add(ATTACHMENT_LIMIT);
        } else {
          images.push(result.value);
          totalBytes += result.value.data.length;
        }
      }
      return {
        ...previous,
        draft: { ...previous.draft, images, decodingCount: previous.draft.decodingCount - batch.length },
        errorMsg: errors.size > 0 ? [...errors].join(" ") : previous.errorMsg,
      };
    });
  };

  const submit = (): boolean => {
    const state = current.current;
    if (!canSubmit(state)) return false;
    const { draft } = state;
    const clientId = crypto.randomUUID();
    const images = draft.images.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
    updateState((previous) => ({
      ...previous,
      draft: { text: "", images: [], generation: draft.generation + 1, decodingCount: 0 },
      pendingSend: { clientId, text: draft.text, images: draft.images },
      errorMsg: null,
    }));
    try {
      getHostBridge().send({
        type: "send",
        clientId,
        message: draft.text.trim(),
        images: images.length > 0 ? images : undefined,
      });
    } catch (error) {
      updateState((previous) => reduceHostMessage(previous, {
        type: "send_result",
        clientId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
      return false;
    }
    return true;
  };

  return { state, setDraftText, removeImage, addImageFiles, submit, runMcpAction };
}
