import type {
  AttachedFile,
  AgentListPeer, AgentListResult, AgentMessage, AgentSendResult, AssistantAgentMessage, AssistantBlock,
  BackgroundTaskItem, BackgroundTaskSummary, ExtensionUiStatus, ExtensionUiWidget, ImageContent,
  McpServerItem, McpServerStatus, ModelChangeAgentMessage, PiModel, QueuedPromptItem,
  SessionAction, SessionEvent, SessionLifecycle, SessionSnapshot, SessionStats, SkillItem,
  SkillSummary, SnapshotViewOptions, StopReason, SubagentItem, SubagentViewMeta, TextContent,
  ToolDisplay, ToolExecutionState, ToolResultAgentMessage, UiSessionState, WireContentBlock, WireEntry,
  WireExtensionUiWidget, WireQueuedPromptItem, WireSessionStats,
} from "./protocol";
import { parseAttachedFiles } from "./attached-files";
import { randomClientId } from "./client-id";

export type ToolRuns = ReadonlyMap<string, ToolExecutionState>;
interface ModelIdRef { provider?: string; modelId: string; }
export interface PendingImage extends ImageContent { id: string; name: string; }
export interface PendingFile { id: string; name: string; content: string; size: number; }
interface Draft { text: string; images: PendingImage[]; files: PendingFile[]; decodingCount: number; generation: number; }
interface SubmittedDraft { clientId: string; text: string; images: PendingImage[]; files: PendingFile[]; }

const MAX_TRACKED_FINALIZED_ENTRIES = 256;
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export const blobUrl = (hash: string): string => `/api/blobs/${encodeURIComponent(hash)}`;

export function adaptStopReason(stopReason: StopReason | undefined): string | undefined {
  switch (stopReason) {
    case "tool_use": return "toolUse";
    case "end_turn": return "stop";
    case "max_tokens": return "length";
    case "stop_sequence": return "stopSequence";
    case "aborted": return "aborted";
    case "error": return "error";
    default: return undefined;
  }
}

function adaptImageBlock(block: Extract<WireContentBlock, { type: "image" }>): ImageContent {
  const url = block.url ?? (block.blobHash ? blobUrl(block.blobHash) : undefined);
  return {
    type: "image",
    data: block.data ?? "",
    mimeType: block.mimeType,
    ...(url !== undefined ? { url } : {}),
  };
}

export function adaptQueuedPrompt(q: WireQueuedPromptItem): QueuedPromptItem {
  const images = q.images
    ?.filter((b): b is Extract<WireContentBlock, { type: "image" }> => b.type === "image")
    .map(adaptImageBlock)
    .filter((img) => Boolean(img.data || img.url));
  return {
    id: q.id,
    text: q.text,
    ...(q.skill ? { skill: q.skill } : {}),
    ...(q.files?.length ? { files: q.files } : {}),
    ...(images?.length ? { images } : {}),
  };
}

function adaptTextOrImageBlocks(blocks: readonly WireContentBlock[]): (TextContent | ImageContent)[] {
  const out: (TextContent | ImageContent)[] = [];
  for (const b of blocks) {
    if (b.type === "text") out.push({ type: "text", text: b.text });
    else if (b.type === "image") out.push(adaptImageBlock(b));
  }
  return out;
}

function adaptAssistantBlocks(blocks: readonly WireContentBlock[]): AssistantBlock[] {
  const out: AssistantBlock[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      out.push({ type: "text", text: b.text });
    } else if (b.type === "thinking") {
      out.push({
        type: "thinking",
        thinking: b.thinking,
        ...(b.redacted ? { redacted: true } : {}),
        ...(b.durationMs !== undefined ? { durationMs: b.durationMs } : {}),
        streaming: false,
      });
    } else if (b.type === "toolCall") {
      out.push({ type: "toolCall", id: b.id, name: b.name, arguments: isRecord(b.arguments) ? b.arguments : {} });
    }
  }
  return out;
}

export function entryToMessages(entry: WireEntry): AgentMessage[] {
  const ts = entry.createdAt;
  const p = entry.payload;
  switch (p.kind) {
    case "user":
      return [{
        role: "user",
        content: adaptTextOrImageBlocks(p.content),
        ...(p.skill ? { skill: p.skill } : {}),
        ...(p.files && p.files.length > 0 ? { files: p.files } : {}),
        timestamp: ts,
      }];
    case "assistant": {
      const stopReason = adaptStopReason(p.stopReason);
      return [{
        role: "assistant",
        content: adaptAssistantBlocks(p.content),
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.provider !== undefined ? { provider: p.provider } : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(p.errorMessage !== undefined ? { errorMessage: p.errorMessage } : {}),
        timestamp: ts,
      }];
    }
    case "tool_result":
      return [{
        role: "toolResult",
        toolCallId: p.toolCallId,
        toolName: p.toolName,
        content: adaptTextOrImageBlocks(p.content),
        ...(p.display ? { display: p.display } : {}),
        ...(isRecord(p.details) ? { details: p.details } : {}),
        isError: p.isError,
        ...(p.durationMs !== undefined ? { durationMs: p.durationMs } : {}),
        timestamp: ts,
      }];
    case "compaction":
      return [{ role: "compactionSummary", summary: p.summary, tokensBefore: p.tokensBefore, timestamp: ts }];
    case "branch_summary":
      return [{ role: "branchSummary", summary: p.summary, timestamp: ts }];
    case "model_change":
      return [{
        role: "modelChange",
        provider: p.provider,
        modelId: p.modelId,
        ...(p.modelName !== undefined ? { modelName: p.modelName } : {}),
        ...(p.previousProvider !== undefined ? { previousProvider: p.previousProvider } : {}),
        ...(p.previousModelId !== undefined ? { previousModelId: p.previousModelId } : {}),
        timestamp: ts,
      }];
    case "custom":
      return [{
        role: "custom",
        customType: p.customType,
        content: adaptTextOrImageBlocks(p.content),
        display: p.display ?? false,
        ...(isRecord(p.details) ? { details: p.details } : {}),
        timestamp: ts,
      }];
    case "harness_event":
      return [{ role: "harnessEvent", event: p.event, timestamp: ts }];
    case "system_update":
      return [{ role: "system", content: p.content, timestamp: ts }];
  }
}

export function entriesToMessages(entries: readonly WireEntry[]): AgentMessage[] {
  let compIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.payload.kind === "compaction") {
      compIdx = i;
      break;
    }
  }
  if (compIdx < 0) return entries.flatMap(entryToMessages);

  const compEntry = entries[compIdx]!;
  const compPayload = compEntry.payload as Extract<WireEntry["payload"], { kind: "compaction" }>;
  let startIdx = compIdx;
  if (compPayload.keptFromEntryId) {
    const keptIdx = entries.slice(0, compIdx).findIndex((e) => e.id === compPayload.keptFromEntryId);
    if (keptIdx >= 0) startIdx = keptIdx;
  }

  const keptMessages = entries.slice(startIdx, compIdx).flatMap(entryToMessages);
  const afterMessages = entries.slice(compIdx + 1).flatMap(entryToMessages);
  const summaryMsg: AgentMessage = {
    role: "compactionSummary",
    summary: compPayload.summary,
    tokensBefore: compPayload.tokensBefore,
    timestamp: compEntry.createdAt,
  };

  if (!keptMessages.some(isVisibleTranscriptMessage)) {
    return [summaryMsg, ...keptMessages, ...afterMessages];
  }

  const pointMsg: AgentMessage = {
    role: "compactionPoint",
    tokensBefore: compPayload.tokensBefore,
    timestamp: compEntry.createdAt,
  };
  return [summaryMsg, ...keptMessages, pointMsg, ...afterMessages];
}

export function adaptStats(stats: WireSessionStats): SessionStats {
  const { input, output, cacheRead, cacheWrite } = stats.tokens;
  return {
    ...stats,
    tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite },
  };
}

export function adaptSkill(skill: SkillSummary): SkillItem {
  const isBuiltin = !skill.path && (skill.name === "reload" || skill.name === "archive" || skill.name === "compact");
  const command = isBuiltin || skill.name.startsWith("skill:") ? skill.name : `skill:${skill.name}`;
  return { name: skill.name, command, ...(skill.description ? { description: skill.description } : {}) };
}

export function adaptMcpServer(server: McpServerStatus): McpServerItem {
  const s = server.status.toLowerCase();
  const state: McpServerItem["state"] =
    s === "connected" ? "connected"
      : s === "needs-auth" || s === "needs_auth" || s === "auth_required" || server.oauthRequired ? "needs-auth"
        : s === "failed" || s === "error" ? "failed"
          : s === "disabled" ? "disabled"
            : s === "starting" || s === "connecting" ? "starting"
              : "disconnected";
  return { name: server.name, state, toolCount: server.toolCount, ...(server.error !== undefined ? { error: server.error } : {}) };
}

export function adaptWidget(widget: WireExtensionUiWidget): ExtensionUiWidget {
  const placement: ExtensionUiWidget["placement"] =
    widget.placement === "aboveEditor" || widget.placement === "above_editor" ? "aboveEditor"
      : widget.placement === "belowEditor" || widget.placement === "below_editor" ? "belowEditor"
        : undefined;
  return { key: widget.key, lines: widget.lines, ...(placement ? { placement } : {}) };
}

export const adaptBackgroundTasks = (tasks: readonly BackgroundTaskSummary[]): BackgroundTaskItem[] =>
  tasks.filter((t) => t.running).map((t) => ({ id: t.id, startedAt: t.startedAt }));

export function synthesizeSubagentViewMeta(
  snapshot: SessionSnapshot,
  options?: { parentTitle?: string; summary?: SubagentItem },
): SubagentViewMeta | undefined {
  const parentId = snapshot.meta.parentSessionId;
  if (!parentId) return undefined;
  const sub = options?.summary;
  const status: SubagentViewMeta["status"] = sub?.status ?? (
    snapshot.isStreaming || snapshot.status === "running" ? "running"
      : snapshot.status === "idle" ? "idle" : "stopped"
  );
  const { input, output, cacheRead, cacheWrite } = snapshot.stats.tokens;
  return {
    parentId,
    ...(options?.parentTitle ? { parentTitle: options.parentTitle } : {}),
    id: snapshot.meta.id,
    ref: sub?.ref ?? snapshot.meta.id.slice(0, 8),
    name: sub?.name?.trim() || snapshot.meta.title.trim() || "Subagent",
    ...(sub?.type ? { type: sub.type } : {}),
    cwd: sub?.cwd ?? snapshot.meta.cwd,
    model: sub?.model ?? snapshot.model.id,
    thinking: sub?.thinking ?? snapshot.thinkingLevel,
    status,
    ...(sub?.currentTool ? { currentTool: sub.currentTool } : {}),
    turns: sub?.turns ?? snapshot.stats.assistantMessages,
    tokens: sub?.tokens ?? (input + output + cacheRead + cacheWrite),
    startedAt: sub?.startedAt ?? snapshot.entries[0]?.createdAt ?? Date.now(),
    activeMs: sub?.activeMs ?? 0,
    ...(sub?.runStartedAt !== undefined ? { runStartedAt: sub.runStartedAt } : {}),
  };
}

/** Queued messages as one draft, in the order they were sent. A skill goes back to the command that invoked it. */
export function draftFromQueue(items: readonly QueuedPromptItem[]): { text: string; files: AttachedFile[]; images: ImageContent[] } {
  return {
    text: items.map((item) => [item.skill ? `/${item.skill.name}` : "", item.text].filter(Boolean).join(" ")).filter(Boolean).join("\n\n"),
    files: items.flatMap((item) => item.files ?? []),
    images: items.flatMap((item) => item.images ?? []),
  };
}

export function normalizeSendAction(action: SessionAction): SessionAction {
  if (action.type === "send" && (!action.images || action.images.length === 0) && (!action.files || action.files.length === 0) && action.message.trim() === "/reload") {
    return { type: "reload" };
  }
  return action;
}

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

const modelRefOf = (model: { provider?: string; id: string }): ModelIdRef =>
  ({ provider: model.provider, modelId: model.id });

function lastEstablishedModel(messages: readonly AgentMessage[]): ModelIdRef | undefined {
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
  previous?: ModelIdRef,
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
  previous?: ModelIdRef,
): ModelChangeAgentMessage =>
  makeModelChangeMessage({ provider: model.provider, modelId: model.id, modelName: model.name }, timestamp, models, previous);

function applyTrailingModelChange(
  messages: AgentMessage[],
  pending: ModelChangeAgentMessage,
  fallbackPrevious: PiModel | undefined,
  models: readonly PiModel[],
): AgentMessage[] {
  const next = [...messages];
  while (next.length > 0 && next.at(-1)?.role === "modelChange") next.pop();
  const previous = lastEstablishedModel(next) ?? (fallbackPrevious ? modelRefOf(fallbackPrevious) : undefined);
  if (!previous || sameModelRef(previous, pending)) return next;
  next.push(makeModelChangeMessage(pending, pending.timestamp, models, previous));
  return next;
}

export const getContextTone = (percent: number | null | undefined): "ok" | "warn" | "crit" =>
  percent == null ? "ok" : percent >= 90 ? "crit" : percent >= 70 ? "warn" : "ok";

export const formatCost = (cost: number): string =>
  "$" + cost.toFixed(cost >= 0.01 ? 2 : 4);

export interface CacheHitStats {
  percent: number;
  cacheRead: number;
  totalInput: number;
  tone: "ok" | "warn" | "miss";
}

export function computeCacheHit(
  usage: { input: number; cacheRead: number; cacheWrite: number } | null | undefined,
  assistantMessages?: number,
): CacheHitStats | null {
  if (!usage) return null;
  const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
  if (totalInput <= 0) return null;
  const percent = Math.round((usage.cacheRead / totalInput) * 100);
  // First turn of a fresh session is naturally cold; avoid false miss alarms until turn 2+.
  const coldFirstTurn = assistantMessages !== undefined && assistantMessages <= 1;
  const tone: "ok" | "warn" | "miss" =
    percent >= 80 || coldFirstTurn ? "ok" : percent >= 40 ? "warn" : "miss";
  return { percent, cacheRead: usage.cacheRead, totalInput, tone };
}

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

/** Providers expose harness tools as `mcp__tools__<name>`; real MCP tools keep their server in the label. */
export function describeToolName(name: string): { short: string; label: string; server?: string } {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!match) return { short: name, label: name };
  const [, server, short] = match as unknown as [string, string, string];
  return server === "tools" ? { short, label: short } : { short, label: `${server} / ${short}`, server };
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
  } else if (name === "agent_send") {
    raw = pick("to");
    mono = true;
  } else if (name === "agent_stop") {
    raw = pick("target") || pick("ref") || pick("id");
    mono = true;
  } else if (name === "bg_stop") {
    raw = pick("id") || (args.all === true ? "all" : "") || pick("ref");
    mono = true;
  } else if (name === "agent_list") {
    raw = "";
  } else {
    raw = pick("path") || pick("query") || pick("command") || pick("description") || pick("url") || pick("name");
  }
  const single = raw.replace(/\s+/g, " ").trim();
  return { text: single.length > 96 ? `${single.slice(0, 93)}...` : single, mono };
}

export function summarizeToolMeta(name: string, args: Record<string, unknown> | undefined, run: ToolExecutionState | undefined): string {
  if (run?.status === "error") return "error";
  if (run?.status === "stopped") return "stopped";
  if (run?.status === "running") return "running";
  if (run?.agentList) {
    const { peers, olderDormant } = run.agentList;
    const base = `${peers.length} ${peers.length === 1 ? "agent" : "agents"}`;
    return olderDormant ? `${base} (+${olderDormant} older)` : base;
  }
  if (run?.agentSend) {
    const base = run.agentSend.delivered === "triggered" ? "sent" : `queued (${run.agentSend.mode})`;
    return run.agentSend.revived ? `${base} · revived` : base;
  }
  if (run?.backgroundTaskId) return "bg";
  if (name === "agent_spawn" && run?.spawnedSubagentRef) return run.spawnedSubagentRef;
  if (run?.durationMs !== undefined) return formatDuration(run.durationMs);
  if (name === "read" && args && typeof args.offset === "number") return `:${args.offset}`;
  return "";
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch { return {}; }
}

const STREAMED_FIELD = /"([^"\\]*(?:\\.[^"\\]*)*)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)("?)/gs;
const STREAMED_PREVIEW_MIN = 160;

/** What can already be told about a call whose arguments are still being written: its finished text fields, and the
    beginning of a long unfinished one. A short one is left out, it would only flash before the description. */
export function readStreamedArgs(raw: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [, key = "", value = "", closed] of raw.matchAll(STREAMED_FIELD)) {
    if (!closed && value.length < STREAMED_PREVIEW_MIN) continue;
    try {
      const text = JSON.parse(`"${closed ? value : value.replace(/\\u[0-9a-f]{0,3}$/i, "")}"`) as string;
      // A script usually starts by entering the project, which says nothing about it.
      args[key] = closed ? text : text.replace(/^\s*cd\s+[^\s;&]+\s*(?:&&|;|\n)\s*/, "");
    } catch { /* The next delta completes it. */ }
  }
  return args;
}

function recordFinalized(prev: readonly string[], entryId: string): readonly string[] {
  if (prev.includes(entryId)) return prev;
  const next = prev.length >= MAX_TRACKED_FINALIZED_ENTRIES ? prev.slice(prev.length - MAX_TRACKED_FINALIZED_ENTRIES + 1) : prev;
  return [...next, entryId];
}

function seedFinalized(entries: readonly WireEntry[]): string[] {
  const ids: string[] = [];
  for (const entry of entries.slice(-MAX_TRACKED_FINALIZED_ENTRIES)) {
    if (entry.payload.kind === "assistant" && !ids.includes(entry.id)) ids.push(entry.id);
  }
  return ids;
}

function closeOtherThinkingBlocks(blocks: AssistantBlock[], activeIdx: number, ts: number): void {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (i !== activeIdx && b?.type === "thinking" && b.streaming !== false) {
      blocks[i] = {
        ...b,
        durationMs: b.durationMs ?? (b.startedAt === undefined ? undefined : Math.max(0, ts - b.startedAt)),
        streaming: false,
      };
    }
  }
}

function finalizeStreamingBlocks(msg: AssistantAgentMessage, ts: number): AssistantAgentMessage {
  return {
    ...msg,
    content: msg.content.map((b) => {
      if (b?.type === "thinking") {
        return {
          ...b,
          durationMs: b.durationMs ?? (b.startedAt === undefined ? undefined : Math.max(0, ts - b.startedAt)),
          streaming: false,
        };
      }
      if (b?.type === "toolCall" && b.partialJson !== undefined) {
        return { type: "toolCall", id: b.id, name: b.name, arguments: safeParseJsonObject(b.partialJson) };
      }
      return b;
    }),
  };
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

function extractToolDetails(
  toolName: string,
  display: ToolDisplay | undefined,
  details: ToolResultAgentMessage["details"],
) {
  if (display) {
    switch (display.kind) {
      case "markdown":
        return { outputMimeType: "text/markdown" };
      case "background_task":
        return { backgroundTaskId: display.id || undefined };
      case "subagent_spawn":
        return { spawnedSubagentRef: display.ref || undefined };
      case "agent_list":
        return display.peers.length > 0
          ? { agentList: { peers: display.peers, olderDormant: display.olderDormant } }
          : {};
      case "agent_send":
        return {
          agentSend: {
            to: display.to,
            delivered: display.delivered,
            mode: display.mode,
            revived: display.revived === true,
          },
        };
    }
  }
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
  ...extractToolDetails(msg.toolName, msg.display, msg.details),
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

/** Tool runs for a reloaded history. While the session works, a call without a result is still running, unless this page
    has already seen how it ended: results are stored only when the whole parallel batch is done. */
function reloadToolRuns(known: ToolRuns, messages: AgentMessage[], active: boolean): Map<string, ToolExecutionState> {
  const rebuilt = buildToolRunsFromMessages(messages, active) as Map<string, ToolExecutionState>;
  if (!active) return rebuilt;
  for (const [id, run] of known) {
    if (rebuilt.get(id)?.status === "running") rebuilt.set(id, run);
  }
  return rebuilt;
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
    ...state, isStreaming: false, turnFinished: false, streamingMsg: null, activeTurnEntryId: null,
    pendingModelChange: null, toolRuns: running ?? toolRuns, messages,
  };
}

const resetLiveWork = (state: SessionState): SessionState => ({
  ...finishRun(state), isCompacting: false, pausedForRestart: false, queuedPrompts: [], backgroundTasks: [],
  mcpServers: [], mcpBusy: new Set(), pendingSend: null,
});

export interface SessionState {
  loaded: boolean;
  lastSeq: number;
  activeTurnEntryId: string | null;
  finalizedEntryIds: readonly string[];
  messages: AgentMessage[];
  streamingMsg: AssistantAgentMessage | null;
  pendingModelChange: ModelChangeAgentMessage | null;
  toolRuns: ToolRuns;
  isStreaming: boolean;
  isCompacting: boolean;
  pausedForRestart: boolean;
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
  loaded: false, lastSeq: 0, activeTurnEntryId: null, finalizedEntryIds: [],
  messages: [], streamingMsg: null, pendingModelChange: null, toolRuns: new Map(),
  isStreaming: false, isCompacting: false, pausedForRestart: false, turnFinished: false, runStartedAt: null,
  queuedPrompts: [], models: [], thinkingLevels: [], thinkingLevel: "",
  statuses: [], widgets: [], subagents: [], backgroundTasks: [], skills: [], mcpServers: [], mcpBusy: new Set(),
  stats: null, postCompactTokens: null, warnings: [], errorMsg: null, exited: null, lifecycle: "active", archiveReason: undefined,
  subagentView: null,
  draft: { text: "", images: [], files: [], decodingCount: 0, generation: 0 }, pendingSend: null, editorFocusRequest: 0,
};

const applySessionSnapshotState = (state: SessionState, snapshot: UiSessionState, thinkingLevels = state.thinkingLevels) => ({
  ...state,
  currentModel: snapshot.model,
  thinkingLevel: snapshot.thinkingLevel ?? "",
  isStreaming: Boolean(snapshot.isStreaming),
  isCompacting: Boolean(snapshot.isCompacting),
  thinkingLevels,
});

function applyModelUpdate(state: SessionState, nextModel: PiModel | undefined, thinkingLevels: string[], thinkingLevel: string, isStreaming: boolean, isCompacting: boolean): SessionState {
  const next = { ...state, currentModel: nextModel, thinkingLevel, isStreaming, isCompacting, thinkingLevels };
  if (!state.loaded || !nextModel) return next;
  const prevRef = state.currentModel ? modelRefOf(state.currentModel) : undefined;
  if (sameModelRef(prevRef, modelRefOf(nextModel))) return next;
  if (!state.messages.some(isVisibleTranscriptMessage) && state.streamingMsg === null) return { ...next, pendingModelChange: null };
  const change = modelChangeOf(nextModel, Date.now(), state.models, prevRef);
  return state.streamingMsg
    ? { ...next, pendingModelChange: change }
    : { ...next, messages: applyTrailingModelChange(state.messages, change, state.currentModel, state.models), pendingModelChange: null };
}

function appendCommittedMessage(state: SessionState, message: AgentMessage): SessionState {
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
    ...state, messages, streamingMsg: null, activeTurnEntryId: null, pendingModelChange: null, toolRuns,
    turnFinished: state.turnFinished || Boolean(message.stopReason && message.stopReason !== "toolUse"),
  };
}

function applyMessagesReplaced(state: SessionState, messages: AgentMessage[], extra?: Partial<SessionState>): SessionState {
  const subagentActive = state.subagentView !== null && (state.subagentView.status === "starting" || state.subagentView.status === "running");
  const rebuilt = reloadToolRuns(state.toolRuns, messages, state.subagentView ? subagentActive : state.isStreaming);
  if (!state.subagentView) {
    for (const [id, run] of state.toolRuns) {
      if (run.status === "running" && !rebuilt.has(id)) rebuilt.set(id, run);
    }
  }
  return { ...state, messages, pendingModelChange: null, toolRuns: rebuilt, ...extra };
}

function applyNotice(state: SessionState, level: string, message: string): SessionState {
  const text = message.trim();
  if (!text) return state;
  const rawLevel = level.toLowerCase();
  if (rawLevel === "error") return { ...state, errorMsg: text };
  if (rawLevel !== "warning" && rawLevel !== "warn") return state;
  if (state.warnings.includes(text)) return state;
  return { ...state, warnings: state.warnings.length >= 5 ? [...state.warnings.slice(-4), text] : [...state.warnings, text] };
}

export function reduceWireSnapshot(state: SessionState, snapshot: SessionSnapshot, options?: SnapshotViewOptions): SessionState {
  const messages = entriesToMessages(snapshot.entries);
  const subagentView = options?.readOnlySubagent
    ? (synthesizeSubagentViewMeta(snapshot, { parentTitle: options.parentTitle, summary: options.subagentSummary }) ?? null)
    : null;
  const subagentActive = subagentView !== null && (subagentView.status === "starting" || subagentView.status === "running");
  const stats = adaptStats(snapshot.stats);
  return {
    ...state,
    loaded: true,
    lastSeq: snapshot.lastSeq,
    activeTurnEntryId: null,
    finalizedEntryIds: seedFinalized(snapshot.entries),
    currentModel: snapshot.model,
    thinkingLevel: snapshot.thinkingLevel,
    thinkingLevels: snapshot.thinkingLevels,
    isStreaming: subagentView ? subagentActive : snapshot.isStreaming,
    isCompacting: subagentView ? false : snapshot.isCompacting,
    pausedForRestart: Boolean(snapshot.pausedForRestart),
    messages,
    streamingMsg: null,
    pendingModelChange: null,
    warnings: [],
    errorMsg: null,
    exited: null,
    lifecycle: snapshot.meta.lifecycle,
    archiveReason: snapshot.meta.archiveReason,
    subagentView,
    runStartedAt: subagentView ? (subagentActive ? (subagentView.runStartedAt ?? subagentView.startedAt) : null) : state.runStartedAt,
    toolRuns: reloadToolRuns(state.toolRuns, messages, subagentView ? subagentActive : snapshot.isStreaming),
    models: snapshot.models,
    statuses: snapshot.statuses,
    widgets: snapshot.widgets.map(adaptWidget),
    subagents: snapshot.subagents,
    backgroundTasks: adaptBackgroundTasks(snapshot.backgroundTasks),
    skills: snapshot.skills.map(adaptSkill),
    mcpServers: snapshot.mcpServers.map(adaptMcpServer),
    queuedPrompts: snapshot.queue.map(adaptQueuedPrompt),
    stats,
    postCompactTokens: stats.contextUsage?.tokens != null ? null : state.postCompactTokens,
    editorFocusRequest: state.loaded || subagentView ? state.editorFocusRequest : state.editorFocusRequest + 1,
  };
}

function emptyAssistantMsg(state: SessionState, ts: number): AssistantAgentMessage {
  return {
    role: "assistant",
    content: [],
    ...(state.currentModel?.id ? { model: state.currentModel.id } : {}),
    ...(state.currentModel?.provider ? { provider: state.currentModel.provider } : {}),
    timestamp: ts,
  };
}

export function reduceWireEvent(state: SessionState, ev: SessionEvent): SessionState {
  const p = ev.payload;
  switch (p.type) {
    case "turn_started":
      return {
        ...state,
        activeTurnEntryId: p.entryId,
        isStreaming: true,
        pausedForRestart: false,
        turnFinished: false,
        errorMsg: null,
        streamingMsg: emptyAssistantMsg(state, ev.ts),
      };

    case "content_delta": {
      const starting = state.activeTurnEntryId !== p.entryId || !state.streamingMsg;
      const current = starting ? emptyAssistantMsg(state, ev.ts) : state.streamingMsg!;
      const blocks = [...current.content];
      const idx = p.blockIndex;
      const existing = blocks[idx];
      closeOtherThinkingBlocks(blocks, idx, ev.ts);
      const d = p.delta;
      if (d.deltaType === "text") {
        blocks[idx] = existing?.type === "text" ? { type: "text", text: existing.text + d.text } : { type: "text", text: d.text };
      } else if (d.deltaType === "thinking") {
        blocks[idx] = existing?.type === "thinking"
          ? { ...existing, thinking: existing.thinking + d.thinking }
          : { type: "thinking", thinking: d.thinking, startedAt: ev.ts, streaming: true };
      } else if (d.deltaType === "tool_call_start") {
        blocks[idx] = { type: "toolCall", id: d.id, name: d.name, arguments: {}, partialJson: "" };
      } else if (d.deltaType === "tool_call_args" && existing?.type === "toolCall") {
        // Parallel calls stream one after another within a turn: read each as soon as its own JSON is closed.
        const partialJson = (existing.partialJson ?? "") + d.partialJson;
        blocks[idx] = {
          ...existing, partialJson,
          ...(partialJson.trimEnd().endsWith("}") ? { arguments: safeParseJsonObject(partialJson) } : {}),
        };
      }
      return {
        ...state,
        activeTurnEntryId: p.entryId,
        isStreaming: true,
        turnFinished: starting ? false : state.turnFinished,
        errorMsg: starting ? null : state.errorMsg,
        streamingMsg: { ...current, content: blocks },
      };
    }

    case "turn_ended": {
      const active = state.activeTurnEntryId === p.entryId ? state.streamingMsg : null;
      let next: SessionState = { ...state, activeTurnEntryId: null };
      if (!next.finalizedEntryIds.includes(p.entryId)) {
        next = { ...next, finalizedEntryIds: recordFinalized(next.finalizedEntryIds, p.entryId) };
        const stopReason = adaptStopReason(p.stopReason);
        if (active) {
          const finalized: AssistantAgentMessage = {
            ...finalizeStreamingBlocks(active, ev.ts),
            ...(stopReason !== undefined ? { stopReason } : {}),
            ...(p.errorMessage !== undefined ? { errorMessage: p.errorMessage } : {}),
            timestamp: ev.ts,
          };
          next = appendCommittedMessage(next, finalized);
        } else if (p.errorMessage) {
          next = appendCommittedMessage(next, {
            ...emptyAssistantMsg(next, ev.ts),
            ...(stopReason !== undefined ? { stopReason } : {}),
            errorMessage: p.errorMessage,
          });
        }
      }
      return p.stopReason !== "tool_use" ? finishRun({ ...next, streamingMsg: null }, p.stopReason === "aborted") : { ...next, streamingMsg: null };
    }

    case "entry_appended": {
      const entry = p.entry;
      // P0 invariant: deduplicate persisted entries strictly by entry.seq <= lastSeq.
      // Never compare ephemeral event seq against lastSeq.
      const persistedSeq = typeof entry.seq === "number" ? entry.seq : ev.seq;
      if (persistedSeq <= state.lastSeq) return state;
      const lastSeq = Math.max(state.lastSeq, persistedSeq, typeof ev.seq === "number" ? ev.seq : 0);
      let next: SessionState = { ...state, lastSeq };
      if (entry.payload.kind === "assistant") {
        if (next.finalizedEntryIds.includes(entry.id)) return next;
        next = {
          ...next,
          finalizedEntryIds: recordFinalized(next.finalizedEntryIds, entry.id),
          ...(next.activeTurnEntryId === entry.id ? { activeTurnEntryId: null, streamingMsg: null } : {}),
        };
      }
      for (const msg of entryToMessages(entry)) next = appendCommittedMessage(next, msg);
      return next;
    }

    case "entries_replaced": {
      const lastSeq = p.entries.length > 0
        ? p.entries.reduce((max, entry) => (typeof entry.seq === "number" && entry.seq > max ? entry.seq : max), 0)
        : (typeof ev.seq === "number" ? ev.seq : state.lastSeq);
      return applyMessagesReplaced(state, entriesToMessages(p.entries), {
        activeTurnEntryId: null,
        streamingMsg: null,
        finalizedEntryIds: seedFinalized(p.entries),
        lastSeq,
      });
    }

    case "tool_started":
      return {
        ...state,
        toolRuns: new Map(state.toolRuns).set(p.toolCallId, {
          toolCallId: p.toolCallId,
          toolName: p.toolName,
          args: isRecord(p.args) ? p.args : {},
          status: "running",
          output: "",
        }),
      };

    case "tool_output_delta": {
      const prev = state.toolRuns.get(p.toolCallId);
      return {
        ...state,
        toolRuns: new Map(state.toolRuns).set(p.toolCallId, {
          toolCallId: p.toolCallId,
          toolName: prev?.toolName ?? "tool",
          args: prev?.args ?? {},
          status: "running",
          output: (prev?.output ?? "") + p.chunk,
          images: prev?.images,
          durationMs: prev?.durationMs,
        }),
      };
    }

    case "tool_finished": {
      const prev = state.toolRuns.get(p.toolCallId);
      const details = isRecord(p.details) ? p.details as ToolResultAgentMessage["details"] : undefined;
      return {
        ...state,
        toolRuns: new Map(state.toolRuns).set(p.toolCallId, {
          toolCallId: p.toolCallId,
          toolName: prev?.toolName ?? p.toolName,
          args: prev?.args ?? {},
          status: p.isError ? "error" : "done",
          output: prev?.output ?? "",
          ...extractToolDetails(prev?.toolName ?? p.toolName, p.display, details),
          images: prev?.images,
          durationMs: p.durationMs,
        }),
      };
    }

    case "queue_updated":
      return { ...state, queuedPrompts: p.items.map(adaptQueuedPrompt) };

    case "compaction_state": {
      if (p.active) return { ...state, isCompacting: true, errorMsg: null };
      const error = typeof p.error === "string" && p.error.length > 0 ? p.error : null;
      const stats = !error && state.stats?.contextUsage
        ? { ...state.stats, contextUsage: { ...state.stats.contextUsage, tokens: null, percent: null } }
        : state.stats;
      return { ...state, isCompacting: false, stats, errorMsg: error ?? null };
    }

    case "subagents_updated":
      return { ...state, subagents: p.agents };
    case "background_tasks_updated":
      return { ...state, backgroundTasks: adaptBackgroundTasks(p.tasks) };
    case "skills_updated":
      return { ...state, skills: p.skills.map(adaptSkill) };
    case "mcp_servers_updated":
      return { ...state, mcpServers: p.servers.map(adaptMcpServer) };
    case "statuses_updated":
      return { ...state, statuses: p.statuses };
    case "widgets_updated":
      return { ...state, widgets: p.widgets.map(adaptWidget) };
    case "stats_updated": {
      const stats = adaptStats(p.stats);
      return { ...state, stats, postCompactTokens: stats.contextUsage?.tokens != null ? null : state.postCompactTokens };
    }
    case "session_meta_updated": {
      let next = {
        ...applyModelUpdate(state, p.model, p.thinkingLevels, p.thinkingLevel, p.status === "running", state.isCompacting),
        pausedForRestart: Boolean(p.pausedForRestart),
      };
      if (p.meta.lifecycle !== state.lifecycle) {
        next = p.meta.lifecycle === "archived"
          ? { ...resetLiveWork(next), subagents: [], exited: null, lifecycle: "archived", archiveReason: p.meta.archiveReason }
          : { ...next, exited: null, lifecycle: "active", archiveReason: undefined };
      }
      return next;
    }
    case "notice":
      return applyNotice(state, p.level, p.message);
    case "dialog_requested":
    case "dialog_closed":
      return state;
  }
}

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

export function reduceSessionMessage(state: SessionState, msg: import("./protocol").SessionUiMessage): SessionState {
  const next: SessionState = (() => {
    switch (msg.type) {
      case "wire_snapshot": return reduceWireSnapshot(state, msg.snapshot, msg.options);
      case "wire_event": return reduceWireEvent(state, msg.event);
      case "init": {
        const subagentView = msg.subagent ?? null;
        const subagentActive = subagentView !== null && (subagentView.status === "starting" || subagentView.status === "running");
        const nextSnapshot = subagentView ? { ...msg.state, isStreaming: subagentActive, isCompacting: false } : msg.state;
        return {
          ...applySessionSnapshotState(state, nextSnapshot, msg.thinkingLevels),
          messages: msg.messages, streamingMsg: null, activeTurnEntryId: null, pendingModelChange: null,
          warnings: [], errorMsg: null, exited: null,
          lifecycle: msg.lifecycle ?? "active", archiveReason: msg.archiveReason, subagentView,
          runStartedAt: subagentView ? (subagentActive ? (subagentView.runStartedAt ?? subagentView.startedAt) : null) : state.runStartedAt,
          toolRuns: reloadToolRuns(state.toolRuns, msg.messages, Boolean(nextSnapshot.isStreaming)), models: msg.models,
          statuses: msg.statuses, widgets: msg.widgets, subagents: msg.subagents ?? [],
          backgroundTasks: msg.backgroundTasks ?? [], skills: msg.skills, stats: msg.stats ?? null,
          postCompactTokens: msg.stats?.contextUsage?.tokens != null ? null : state.postCompactTokens,
          loaded: true,
          editorFocusRequest: state.loaded || subagentView ? state.editorFocusRequest : state.editorFocusRequest + 1,
        };
      }
      case "messages_replaced": return applyMessagesReplaced(state, msg.messages);
      case "state_update":
        return applyModelUpdate(
          state, msg.state.model, msg.thinkingLevels ?? state.thinkingLevels,
          msg.state.thinkingLevel ?? "", Boolean(msg.state.isStreaming), Boolean(msg.state.isCompacting),
        );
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
      case "restore_draft": {
        const parsed = parseAttachedFiles(msg.text);
        const restoredImages: PendingImage[] = (msg.images ?? []).map((img) => ({
          id: randomClientId(), type: "image", data: img.data, mimeType: img.mimeType, name: "Restored image",
        }));
        const restoredFiles: PendingFile[] = [...parsed.files, ...(msg.files ?? [])].map((file) => ({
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
      case "ui_notice": return applyNotice(state, msg.level, msg.message);
      case "session_lifecycle":
        return msg.lifecycle === "archived"
          ? { ...resetLiveWork(state), subagents: [], exited: null, lifecycle: "archived" as const, archiveReason: msg.reason }
          : { ...state, exited: null, lifecycle: "active" as const, archiveReason: undefined };
    }
  })();
  const runStartedAt = next.isStreaming || next.isCompacting || next.pausedForRestart ? next.runStartedAt ?? Date.now() : null;
  return runStartedAt === next.runStartedAt ? next : { ...next, runStartedAt };
}

export function getActivityLabel(state: SessionState): string | null {
  if (state.isCompacting) return "Compacting...";
  if (state.pausedForRestart) return "Paused for restart...";
  if (!state.isStreaming || state.turnFinished) return null;
  if (state.subagentView) {
    if (state.subagentView.currentTool) return `Running ${state.subagentView.currentTool}...`;
    if (state.subagentView.status === "starting") return "Starting...";
  }
  const running = [...state.toolRuns.values()].filter((run) => run.status === "running");
  if (running.length > 1) return `Running ${running.length} tools...`;
  if (running[0]) return `Running ${running[0].toolName}...`;
  const lastBlock = state.streamingMsg?.content.at(-1);
  if (lastBlock?.type === "toolCall") return `Calling ${lastBlock.name}...`;
  if (lastBlock?.type === "text" && lastBlock.text) return "Responding...";
  return "Working...";
}

export function canSubmit(state: SessionState): boolean {
  const { loaded, exited, lifecycle, subagentView, pendingSend, draft } = state;
  return loaded && !exited && lifecycle !== "archived" && !subagentView && !pendingSend && draft.decodingCount === 0
    && (draft.text.trim().length > 0 || draft.images.length > 0 || draft.files.length > 0);
}

export function canTriggerComposerAction(state: SessionState): boolean {
  const { loaded, exited, lifecycle, subagentView, pendingSend, isStreaming, isCompacting, pausedForRestart, draft } = state;
  return loaded && !exited && lifecycle !== "archived" && !subagentView
    && !pendingSend && !isStreaming && !isCompacting && !pausedForRestart
    && draft.decodingCount === 0 && draft.images.length === 0;
}

export function composeActionMessage(command: string, draftText: string): string {
  const cmd = command.trim();
  const trimmed = draftText.trim();
  if (!trimmed) return cmd;
  if (trimmed === cmd || trimmed.startsWith(`${cmd} `) || trimmed.startsWith(`${cmd}	`) || trimmed.startsWith(`${cmd}
`)) {
    return trimmed;
  }
  return `${cmd} ${trimmed}`;
}
