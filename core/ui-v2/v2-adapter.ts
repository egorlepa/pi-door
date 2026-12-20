import type { SessionSummary } from "../../shared/client";
import type {
  AgentMessage,
  AssistantAgentMessage,
  AssistantBlock,
  BackgroundTaskItem,
  ExtensionUiWidget,
  ImageContent,
  McpServerItem,
  PiModel,
  QueuedPromptItem,
  RpcSessionState,
  ServerEvent,
  SessionAction,
  SessionDialog,
  SessionLifecycle,
  SessionMeta,
  SessionStats,
  SessionUiMessage,
  SkillItem,
  SubagentItem,
  SubagentViewMeta,
  TextContent,
} from "../../shared/protocol";
import type {
  V2BackgroundTaskSummary,
  V2ContentBlock,
  V2DialogResponse,
  V2Entry,
  V2ExtensionUiWidget,
  V2McpServerStatus,
  V2ModelRef,
  V2QueuedPromptItem,
  V2SessionAction,
  V2SessionDialog,
  V2SessionEvent,
  V2SessionMeta,
  V2SessionSnapshot,
  V2SessionStats,
  V2SessionStatus,
  V2SessionSummary,
  V2SkillSummary,
  V2StopReason,
  V2SubagentSummary,
} from "./v2-types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function blobUrl(blobHash: string): string {
  return `/api/blobs/${encodeURIComponent(blobHash)}`;
}

export function adaptStopReason(stopReason: V2StopReason | undefined): string | undefined {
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

export function adaptModel(model: V2ModelRef): PiModel {
  return {
    provider: model.provider,
    id: model.id,
    ...(model.name !== undefined ? { name: model.name } : {}),
    ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
  };
}

export function adaptSubagent(sub: V2SubagentSummary): SubagentItem {
  return {
    id: sub.id,
    ref: sub.ref,
    name: sub.name,
    ...(sub.type !== undefined ? { type: sub.type } : {}),
    ...(sub.cwd !== undefined ? { cwd: sub.cwd } : {}),
    ...(sub.model !== undefined ? { model: sub.model } : {}),
    ...(sub.thinking !== undefined ? { thinking: sub.thinking } : {}),
    status: sub.status,
    ...(sub.currentTool !== undefined ? { currentTool: sub.currentTool } : {}),
    turns: sub.turns,
    tokens: sub.tokens,
    startedAt: sub.startedAt,
    activeMs: sub.activeMs,
    ...(sub.runStartedAt !== undefined ? { runStartedAt: sub.runStartedAt } : {}),
  };
}

export function adaptSummary(v2: V2SessionSummary): SessionSummary {
  const attention = v2.attention === "none" ? undefined : v2.attention;
  return {
    id: v2.id,
    cwd: v2.cwd,
    title: v2.title,
    createdAt: v2.createdAt,
    updatedAt: v2.updatedAt,
    status: v2.status,
    lifecycle: v2.lifecycle,
    ...(v2.archiveReason !== undefined ? { archiveReason: v2.archiveReason } : {}),
    ...(attention !== undefined ? { attention } : {}),
    ...(attention !== undefined && v2.attentionAt !== undefined ? { attentionAt: v2.attentionAt } : {}),
    activeWork: v2.activeWork,
    ...(v2.scopeLabel !== undefined ? { scopeLabel: v2.scopeLabel } : {}),
    ...(v2.scopeRoot !== undefined ? { scopeRoot: v2.scopeRoot } : {}),
    ...(v2.subagents && v2.subagents.length > 0 ? { subagents: v2.subagents.map(adaptSubagent) } : {}),
  };
}

export function adaptImageBlock(block: Extract<V2ContentBlock, { type: "image" }>): ImageContent {
  const url = block.url ?? (block.blobHash ? blobUrl(block.blobHash) : undefined);
  return {
    type: "image",
    data: block.data ?? "",
    mimeType: block.mimeType,
    ...(url !== undefined ? { url } : {}),
  };
}

function adaptTextOrImageBlocks(blocks: readonly V2ContentBlock[]): (TextContent | ImageContent)[] {
  const out: (TextContent | ImageContent)[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      out.push(adaptImageBlock(block));
    }
  }
  return out;
}

function adaptAssistantBlocks(blocks: readonly V2ContentBlock[]): AssistantBlock[] {
  const out: AssistantBlock[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      out.push({
        type: "thinking",
        thinking: block.thinking,
        ...(block.redacted ? { redacted: true } : {}),
        ...(block.durationMs !== undefined ? { durationMs: block.durationMs } : {}),
        streaming: false,
      });
    } else if (block.type === "toolCall") {
      out.push({
        type: "toolCall",
        id: block.id,
        name: block.name,
        arguments: isRecord(block.arguments) ? block.arguments : {},
      });
    }
  }
  return out;
}

export function adaptEntryToMessages(entry: V2Entry): AgentMessage[] {
  const ts = entry.createdAt;
  const p = entry.payload;
  switch (p.kind) {
    case "user": {
      const content = adaptTextOrImageBlocks(p.content);
      return [{ role: "user", content, timestamp: ts }];
    }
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
    case "tool_result": {
      return [{
        role: "toolResult",
        toolCallId: p.toolCallId,
        toolName: p.toolName,
        content: adaptTextOrImageBlocks(p.content),
        ...(isRecord(p.details) ? { details: p.details } : {}),
        isError: p.isError,
        ...(p.durationMs !== undefined ? { durationMs: p.durationMs } : {}),
        timestamp: ts,
      }];
    }
    case "compaction":
      return [{
        role: "compactionSummary",
        summary: p.summary,
        tokensBefore: p.tokensBefore,
        timestamp: ts,
      }];
    case "branch_summary":
      return [{
        role: "branchSummary",
        summary: p.summary,
        timestamp: ts,
      }];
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
    case "system_update":
      return [{
        role: "system",
        content: p.content,
        timestamp: ts,
      }];
    default:
      return [];
  }
}

export function adaptStats(v2: V2SessionStats): SessionStats {
  const { input, output, cacheRead, cacheWrite } = v2.tokens;
  return {
    userMessages: v2.userMessages,
    assistantMessages: v2.assistantMessages,
    toolCalls: v2.toolCalls,
    toolResults: v2.toolResults,
    totalMessages: v2.totalMessages,
    tokens: {
      input,
      output,
      cacheRead,
      cacheWrite,
      total: input + output + cacheRead + cacheWrite,
    },
    cost: v2.cost,
    ...(v2.contextUsage ? { contextUsage: v2.contextUsage } : {}),
  };
}

export function adaptSkill(v2: V2SkillSummary): SkillItem {
  const isBuiltin = !v2.path && (v2.name === "reload" || v2.name === "archive");
  const command = isBuiltin || v2.name.startsWith("skill:") ? v2.name : `skill:${v2.name}`;
  return {
    name: v2.name,
    command,
    ...(v2.description ? { description: v2.description } : {}),
  };
}

export function adaptMcpServer(v2: V2McpServerStatus): McpServerItem {
  const normalized = v2.status.toLowerCase();
  let state: McpServerItem["state"];
  if (normalized === "connected") state = "connected";
  else if (normalized === "needs-auth" || normalized === "needs_auth" || normalized === "auth_required" || v2.oauthRequired) state = "needs-auth";
  else if (normalized === "failed" || normalized === "error") state = "failed";
  else if (normalized === "disabled") state = "disabled";
  else if (normalized === "starting" || normalized === "connecting") state = "starting";
  else state = "disconnected";

  return {
    name: v2.name,
    state,
    exposure: "direct",
    toolCount: v2.toolCount,
    ...(v2.error !== undefined ? { error: v2.error } : {}),
  };
}

export function adaptWidget(v2: V2ExtensionUiWidget): ExtensionUiWidget {
  let placement: ExtensionUiWidget["placement"];
  if (v2.placement === "aboveEditor" || v2.placement === "above_editor") placement = "aboveEditor";
  else if (v2.placement === "belowEditor" || v2.placement === "below_editor") placement = "belowEditor";
  return {
    key: v2.key,
    lines: v2.lines,
    ...(placement ? { placement } : {}),
  };
}

export function adaptQueueItem(v2: V2QueuedPromptItem): QueuedPromptItem {
  return {
    id: v2.id,
    text: v2.text,
  };
}

export function adaptBackgroundTasks(tasks: readonly V2BackgroundTaskSummary[]): BackgroundTaskItem[] {
  return tasks
    .filter((t) => t.running)
    .map((t) => ({ id: t.id, startedAt: t.startedAt }));
}

export function adaptDialog(dialog: V2SessionDialog): SessionDialog {
  switch (dialog.kind) {
    case "confirm":
      return { id: dialog.id, method: "confirm", title: dialog.title, message: dialog.message };
    case "select":
      return { id: dialog.id, method: "select", title: dialog.title, options: dialog.options };
    case "input":
      return {
        id: dialog.id,
        method: "input",
        title: dialog.title,
        ...(dialog.placeholder !== undefined ? { placeholder: dialog.placeholder } : {}),
      };
    case "oauth":
      return {
        id: dialog.id,
        method: "oauth",
        title: dialog.title,
        message: `Open the authorization page for ${dialog.serverName}. This dialog closes automatically once login completes.`,
        url: dialog.url,
      };
  }
}

export function adaptMeta(meta: V2SessionMeta, subagent?: SubagentViewMeta): SessionMeta {
  return {
    id: meta.id,
    cwd: meta.cwd,
    title: meta.title,
    lifecycle: meta.lifecycle,
    ...(meta.archiveReason !== undefined ? { archiveReason: meta.archiveReason } : {}),
    ...(meta.scopeLabel !== undefined ? { scopeLabel: meta.scopeLabel } : {}),
    ...(meta.scopeRoot !== undefined ? { scopeRoot: meta.scopeRoot } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

export function synthesizeSubagentViewMeta(
  snapshot: V2SessionSnapshot,
  options?: { parentTitle?: string; summary?: SubagentItem },
): SubagentViewMeta | undefined {
  const parentId = snapshot.meta.parentSessionId;
  if (!parentId) return undefined;
  const sub = options?.summary;
  const status: SubagentViewMeta["status"] = sub?.status ?? (
    snapshot.isStreaming || snapshot.status === "running"
      ? "running"
      : snapshot.status === "idle"
        ? "idle"
        : "stopped"
  );
  const firstEntryTs = snapshot.entries[0]?.createdAt ?? Date.now();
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
    tokens: sub?.tokens ?? (
      snapshot.stats.tokens.input +
      snapshot.stats.tokens.output +
      snapshot.stats.tokens.cacheRead +
      snapshot.stats.tokens.cacheWrite
    ),
    startedAt: sub?.startedAt ?? firstEntryTs,
    activeMs: sub?.activeMs ?? 0,
    ...(sub?.runStartedAt !== undefined ? { runStartedAt: sub.runStartedAt } : {}),
  };
}

export interface SnapshotAdaptOptions {
  parentTitle?: string;
  subagentSummary?: SubagentItem;
  readOnlySubagent?: boolean;
}

export function adaptSnapshotToInit(
  snapshot: V2SessionSnapshot,
  options?: SnapshotAdaptOptions,
): Extract<SessionUiMessage, { type: "init" }> {
  const messages = snapshot.entries.flatMap(adaptEntryToMessages);
  const subagent = options?.readOnlySubagent
    ? synthesizeSubagentViewMeta(snapshot, { parentTitle: options.parentTitle, summary: options.subagentSummary })
    : undefined;
  const state: RpcSessionState = {
    model: adaptModel(snapshot.model),
    thinkingLevel: snapshot.thinkingLevel,
    isStreaming: snapshot.isStreaming,
    isCompacting: snapshot.isCompacting,
    sessionId: snapshot.meta.id,
    sessionName: snapshot.meta.title,
    messageCount: messages.length,
    pendingMessageCount: snapshot.queue.length,
  };
  return {
    type: "init",
    state,
    messages,
    models: snapshot.models.map(adaptModel),
    thinkingLevels: snapshot.thinkingLevels,
    statuses: snapshot.statuses,
    widgets: snapshot.widgets.map(adaptWidget),
    subagents: snapshot.subagents.map(adaptSubagent),
    backgroundTasks: adaptBackgroundTasks(snapshot.backgroundTasks),
    skills: snapshot.skills.map(adaptSkill),
    stats: adaptStats(snapshot.stats),
    lifecycle: snapshot.meta.lifecycle,
    ...(snapshot.meta.archiveReason !== undefined ? { archiveReason: snapshot.meta.archiveReason } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

export function adaptSnapshotToEvents(
  snapshot: V2SessionSnapshot,
  options?: SnapshotAdaptOptions,
): ServerEvent[] {
  const init = adaptSnapshotToInit(snapshot, options);
  const events: ServerEvent[] = [
    { type: "session_meta", session: adaptMeta(snapshot.meta, init.subagent) },
    init,
    { type: "queue_state", items: snapshot.queue.map(adaptQueueItem) },
    { type: "mcp_servers", servers: snapshot.mcpServers.map(adaptMcpServer) },
  ];
  if (snapshot.activeDialog) {
    events.push({ type: "ui_dialog", dialog: adaptDialog(snapshot.activeDialog) });
  }
  return events;
}

interface StreamingTextBlock {
  type: "text";
  text: string;
}

interface StreamingThinkingBlock {
  type: "thinking";
  thinking: string;
  startedAt: number;
  closed?: boolean;
}

interface StreamingToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  partialJson: string;
}

type StreamingBlock = StreamingTextBlock | StreamingThinkingBlock | StreamingToolCallBlock;

interface ActiveTurnState {
  entryId: string;
  startedAt: number;
  blocks: Map<number, StreamingBlock>;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const MAX_TRACKED_FINALIZED_ENTRIES = 256;

export class V2EventTranslator {
  private activeTurn: ActiveTurnState | null = null;
  private finalizedEntryIds = new Set<string>();
  private toolOutputs = new Map<string, string>();
  private dialogKinds = new Map<string, V2SessionDialog["kind"]>();
  private currentModel: PiModel | undefined;
  private lifecycle: SessionLifecycle = "active";
  private isCompacting = false;
  private sessionId = "";
  private sessionTitle = "";
  private thinkingLevel = "";
  private thinkingLevels: string[] = [];
  private status: V2SessionStatus = "idle";
  private lastSeq = 0;
  private messageCount = 0;
  private pendingMessageCount = 0;

  syncFromSnapshot(snapshot: V2SessionSnapshot): void {
    this.activeTurn = null;
    this.toolOutputs.clear();
    this.finalizedEntryIds.clear();
    this.dialogKinds.clear();
    this.currentModel = adaptModel(snapshot.model);
    this.lifecycle = snapshot.meta.lifecycle;
    this.isCompacting = snapshot.isCompacting;
    this.sessionId = snapshot.meta.id;
    this.sessionTitle = snapshot.meta.title;
    this.thinkingLevel = snapshot.thinkingLevel;
    this.thinkingLevels = [...snapshot.thinkingLevels];
    this.status = snapshot.status;
    this.lastSeq = snapshot.lastSeq;
    this.messageCount = snapshot.entries.reduce((count, entry) => count + adaptEntryToMessages(entry).length, 0);
    this.pendingMessageCount = snapshot.queue.length;
    for (const entry of snapshot.entries.slice(-MAX_TRACKED_FINALIZED_ENTRIES)) {
      if (entry.payload.kind === "assistant") {
        this.recordFinalizedEntry(entry.id);
      }
    }
    if (snapshot.activeDialog) {
      this.dialogKinds.set(snapshot.activeDialog.id, snapshot.activeDialog.kind);
    }
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  getDialogKind(id: string): V2SessionDialog["kind"] | undefined {
    return this.dialogKinds.get(id);
  }

  private recordFinalizedEntry(entryId: string): void {
    this.finalizedEntryIds.add(entryId);
    if (this.finalizedEntryIds.size > MAX_TRACKED_FINALIZED_ENTRIES) {
      const oldest = this.finalizedEntryIds.values().next().value;
      if (oldest !== undefined) this.finalizedEntryIds.delete(oldest);
    }
  }

  private buildFinalizedAssistantMessage(
    turn: ActiveTurnState,
    stopReason: V2StopReason,
    ts: number,
    errorMessage?: string,
  ): AssistantAgentMessage {
    const indices = [...turn.blocks.keys()].sort((a, b) => a - b);
    const content: AssistantBlock[] = [];
    for (const idx of indices) {
      const block = turn.blocks.get(idx);
      if (!block) continue;
      if (block.type === "text") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "thinking") {
        content.push({
          type: "thinking",
          thinking: block.thinking,
          startedAt: block.startedAt,
          durationMs: Math.max(0, ts - block.startedAt),
          streaming: false,
        });
      } else if (block.type === "toolCall") {
        content.push({
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: safeParseJsonObject(block.partialJson),
        });
      }
    }
    const adaptedStop = adaptStopReason(stopReason);
    return {
      role: "assistant",
      content,
      ...(this.currentModel?.id ? { model: this.currentModel.id } : {}),
      ...(this.currentModel?.provider ? { provider: this.currentModel.provider } : {}),
      ...(adaptedStop !== undefined ? { stopReason: adaptedStop } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      timestamp: ts,
    };
  }

  translate(ev: V2SessionEvent): ServerEvent[] {
    const p = ev.payload;
    switch (p.type) {
      case "turn_started": {
        this.activeTurn = { entryId: p.entryId, startedAt: ev.ts, blocks: new Map() };
        this.status = "running";
        return [
          { type: "rpc_event", event: { type: "agent_start" } },
          { type: "rpc_event", event: { type: "turn_start" } },
          {
            type: "rpc_event",
            event: {
              type: "message_start",
              message: {
                role: "assistant",
                content: [],
                ...(this.currentModel?.id ? { model: this.currentModel.id } : {}),
                ...(this.currentModel?.provider ? { provider: this.currentModel.provider } : {}),
                timestamp: ev.ts,
              },
            },
          },
        ];
      }

      case "content_delta": {
        const out: ServerEvent[] = [];
        if (!this.activeTurn || this.activeTurn.entryId !== p.entryId) {
          this.activeTurn = { entryId: p.entryId, startedAt: ev.ts, blocks: new Map() };
          this.status = "running";
          out.push(
            { type: "rpc_event", event: { type: "agent_start" } },
            {
              type: "rpc_event",
              event: {
                type: "message_start",
                message: {
                  role: "assistant",
                  content: [],
                  ...(this.currentModel?.id ? { model: this.currentModel.id } : {}),
                  ...(this.currentModel?.provider ? { provider: this.currentModel.provider } : {}),
                  timestamp: ev.ts,
                },
              },
            },
          );
        }

        const blocks = this.activeTurn.blocks;
        const idx = p.blockIndex;
        const existing = blocks.get(idx);
        const delta = p.delta;

        // Close any open thinking block at another index once a subsequent block starts.
        for (const [otherIdx, other] of blocks) {
          if (otherIdx !== idx && other.type === "thinking" && !other.closed) {
            other.closed = true;
            out.push({
              type: "rpc_event",
              event: {
                type: "message_update",
                assistantMessageEvent: { type: "thinking_end", contentIndex: otherIdx, content: other.thinking },
              },
            });
          }
        }

        switch (delta.deltaType) {
          case "text": {
            if (existing?.type !== "text") {
              blocks.set(idx, { type: "text", text: delta.text });
              out.push({
                type: "rpc_event",
                event: { type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: idx } },
              });
            } else {
              existing.text += delta.text;
            }
            out.push({
              type: "rpc_event",
              event: {
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", contentIndex: idx, delta: delta.text },
              },
            });
            break;
          }
          case "thinking": {
            if (existing?.type !== "thinking") {
              blocks.set(idx, { type: "thinking", thinking: delta.thinking, startedAt: ev.ts });
              out.push({
                type: "rpc_event",
                event: { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: idx } },
              });
            } else {
              existing.thinking += delta.thinking;
            }
            out.push({
              type: "rpc_event",
              event: {
                type: "message_update",
                assistantMessageEvent: { type: "thinking_delta", contentIndex: idx, delta: delta.thinking },
              },
            });
            break;
          }
          case "tool_call_start": {
            blocks.set(idx, { type: "toolCall", id: delta.id, name: delta.name, partialJson: "" });
            out.push({
              type: "rpc_event",
              event: {
                type: "message_update",
                assistantMessageEvent: {
                  type: "toolcall_start",
                  contentIndex: idx,
                  id: delta.id,
                  toolName: delta.name,
                },
              },
            });
            break;
          }
          case "tool_call_args": {
            const chunk = delta.partialJson;
            if (existing?.type === "toolCall") {
              existing.partialJson += chunk;
            }
            out.push({
              type: "rpc_event",
              event: {
                type: "message_update",
                assistantMessageEvent: {
                  type: "toolcall_delta",
                  contentIndex: idx,
                  delta: chunk,
                },
              },
            });
            break;
          }
        }
        return out;
      }

      case "turn_ended": {
        const out: ServerEvent[] = [];
        const turn = this.activeTurn?.entryId === p.entryId ? this.activeTurn : null;
        this.activeTurn = null;
        if (!this.finalizedEntryIds.has(p.entryId)) {
          this.recordFinalizedEntry(p.entryId);
          if (turn) {
            const message = this.buildFinalizedAssistantMessage(turn, p.stopReason, ev.ts, p.errorMessage);
            this.messageCount += 1;
            out.push({ type: "rpc_event", event: { type: "message_end", message } });
          } else if (p.errorMessage) {
            this.messageCount += 1;
            out.push({
              type: "rpc_event",
              event: {
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [],
                  ...(this.currentModel?.id ? { model: this.currentModel.id } : {}),
                  ...(this.currentModel?.provider ? { provider: this.currentModel.provider } : {}),
                  stopReason: adaptStopReason(p.stopReason),
                  errorMessage: p.errorMessage,
                  timestamp: ev.ts,
                },
              },
            });
          }
        }
        if (p.stopReason !== "tool_use") {
          this.status = "idle";
          out.push({
            type: "rpc_event",
            event: { type: "agent_settled", aborted: p.stopReason === "aborted" },
          });
        }
        return out;
      }

      case "entry_appended": {
        const entry = p.entry;
        const persistedSeq = typeof entry.seq === "number" ? entry.seq : ev.seq;
        if (persistedSeq <= this.lastSeq) {
          return [];
        }
        this.lastSeq = Math.max(this.lastSeq, persistedSeq, typeof ev.seq === "number" ? ev.seq : 0);
        if (entry.payload.kind === "assistant") {
          if (this.finalizedEntryIds.has(entry.id)) {
            return [];
          }
          this.recordFinalizedEntry(entry.id);
          if (this.activeTurn?.entryId === entry.id) {
            this.activeTurn = null;
          }
        }
        const messages = adaptEntryToMessages(entry);
        this.messageCount += messages.length;
        return messages.map((message) => ({
          type: "rpc_event",
          event: { type: "message_end", message },
        }));
      }

      case "entries_replaced": {
        this.activeTurn = null;
        this.toolOutputs.clear();
        this.finalizedEntryIds.clear();
        const lastEntrySeq = p.entries.length > 0
          ? p.entries.reduce((max, entry) => (typeof entry.seq === "number" && entry.seq > max ? entry.seq : max), 0)
          : (typeof ev.seq === "number" ? ev.seq : this.lastSeq);
        this.lastSeq = lastEntrySeq;
        for (const entry of p.entries.slice(-MAX_TRACKED_FINALIZED_ENTRIES)) {
          if (entry.payload.kind === "assistant") {
            this.recordFinalizedEntry(entry.id);
          }
        }
        const messages = p.entries.flatMap(adaptEntryToMessages);
        this.messageCount = messages.length;
        return [{ type: "messages_replaced", messages }];
      }

      case "tool_started": {
        this.toolOutputs.set(p.toolCallId, "");
        return [{
          type: "rpc_event",
          event: {
            type: "tool_execution_start",
            toolCallId: p.toolCallId,
            toolName: p.toolName,
            args: isRecord(p.args) ? p.args : {},
          },
        }];
      }

      case "tool_output_delta": {
        const next = (this.toolOutputs.get(p.toolCallId) ?? "") + p.chunk;
        this.toolOutputs.set(p.toolCallId, next);
        return [{
          type: "rpc_event",
          event: {
            type: "tool_execution_update",
            toolCallId: p.toolCallId,
            partialResult: { content: [{ type: "text", text: next }] },
          },
        }];
      }

      case "tool_finished": {
        const output = this.toolOutputs.get(p.toolCallId) ?? "";
        this.toolOutputs.delete(p.toolCallId);
        return [{
          type: "rpc_event",
          event: {
            type: "tool_execution_end",
            toolCallId: p.toolCallId,
            toolName: p.toolName,
            isError: p.isError,
            durationMs: p.durationMs,
            result: {
              content: output ? [{ type: "text", text: output }] : [],
              ...(isRecord(p.details) ? { details: p.details } : {}),
            },
          },
        }];
      }

      case "queue_updated":
        this.pendingMessageCount = p.items.length;
        return [{ type: "queue_state", items: p.items.map(adaptQueueItem) }];

      case "compaction_state": {
        this.isCompacting = p.active;
        if (p.active) {
          return [{ type: "rpc_event", event: { type: "compaction_start" } }];
        }
        return [{
          type: "rpc_event",
          event: {
            type: "compaction_end",
            ...(p.error ? { errorMessage: p.error } : {}),
          },
        }];
      }

      case "subagents_updated":
        return [{ type: "subagents", agents: p.agents.map(adaptSubagent) }];

      case "background_tasks_updated":
        return [{ type: "background_tasks", tasks: adaptBackgroundTasks(p.tasks) }];

      case "mcp_servers_updated":
        return [{ type: "mcp_servers", servers: p.servers.map(adaptMcpServer) }];

      case "statuses_updated":
        return [{ type: "statuses", statuses: p.statuses }];

      case "widgets_updated":
        return [{ type: "widgets", widgets: p.widgets.map(adaptWidget) }];

      case "stats_updated":
        return [{ type: "stats_update", stats: adaptStats(p.stats) }];

      case "session_meta_updated": {
        const prevLifecycle = this.lifecycle;
        this.currentModel = adaptModel(p.model);
        this.lifecycle = p.meta.lifecycle;
        this.sessionId = p.meta.id;
        this.sessionTitle = p.meta.title;
        this.thinkingLevel = p.thinkingLevel;
        this.thinkingLevels = [...p.thinkingLevels];
        this.status = p.status;

        const out: ServerEvent[] = [
          { type: "session_meta", session: adaptMeta(p.meta) },
          {
            type: "state_update",
            state: {
              model: this.currentModel,
              thinkingLevel: p.thinkingLevel,
              isStreaming: p.status === "running",
              isCompacting: this.isCompacting,
              sessionId: p.meta.id,
              sessionName: p.meta.title,
              messageCount: this.messageCount,
              pendingMessageCount: this.pendingMessageCount,
            },
            thinkingLevels: p.thinkingLevels,
          },
        ];
        if (p.meta.lifecycle !== prevLifecycle) {
          out.push({
            type: "session_lifecycle",
            lifecycle: p.meta.lifecycle,
            ...(p.meta.archiveReason !== undefined ? { reason: p.meta.archiveReason } : {}),
          });
        }
        return out;
      }

      case "dialog_requested":
        this.dialogKinds.set(p.dialog.id, p.dialog.kind);
        return [{ type: "ui_dialog", dialog: adaptDialog(p.dialog) }];

      case "dialog_closed":
        this.dialogKinds.delete(p.id);
        return [{ type: "ui_dialog_closed", id: p.id }];

      case "notice": {
        const rawLevel = p.level.toLowerCase();
        const level: "info" | "warning" | "error" =
          rawLevel === "error" ? "error"
            : rawLevel === "warning" || rawLevel === "warn" ? "warning"
              : "info";
        return [{ type: "ui_notice", level, message: p.message }];
      }
    }
  }
}

export function adaptActionToV2(
  action: SessionAction,
  dialogKind?: V2SessionDialog["kind"],
): V2SessionAction {
  switch (action.type) {
    case "send": {
      const images: V2ContentBlock[] = (action.images ?? []).map((img) => ({
        type: "image",
        data: img.data,
        mimeType: img.mimeType,
        ...(img.url !== undefined ? { url: img.url } : {}),
      }));
      if (images.length === 0 && action.message.trim() === "/reload") {
        return { type: "reload" };
      }
      return {
        type: "send",
        message: action.message,
        images,
        clientId: action.clientId,
      };
    }
    case "abort":
      return { type: "abort" };
    case "set_model":
      return { type: "set_model", provider: action.provider, modelId: action.modelId };
    case "set_thinking_level":
      return { type: "set_thinking_level", level: action.level };
    case "cancel_steer":
      return { type: "cancel_queued", id: action.id };
    case "send_steer_now":
      return { type: "send_steer_now" };
    case "compact":
      return { type: "compact" };
    case "refresh_mcp":
      return { type: "refresh_mcp" };
    case "mcp_action":
      return { type: "mcp_action", action: action.action, serverName: action.serverName };
    case "respond_dialog": {
      let response: V2DialogResponse;
      if ("cancelled" in action.response) {
        response = { kind: "cancelled" };
      } else if ("confirmed" in action.response) {
        response = { kind: "confirm", confirmed: action.response.confirmed };
      } else {
        response = dialogKind === "select"
          ? { kind: "select", value: action.response.value }
          : { kind: "input", value: action.response.value };
      }
      return { type: "respond_dialog", id: action.id, response };
    }
  }
}
