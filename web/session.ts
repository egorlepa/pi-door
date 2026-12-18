import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { isBackgroundStatus } from "../shared/protocol";
import type {
  AgentMessage, BackgroundTaskItem, DialogResponse, SessionDialog, ExtensionUiStatus, ExtensionUiWidget, ImageContent, PiModel,
  RpcSessionState, ServerEvent, SessionAction, SessionLifecycle, SessionMeta, SessionNotification, SessionStats, SkillItem, SubagentItem,
} from "../shared/protocol";
import { parseUserMessage } from "../shared/attached-files";
import { initialSessionState, reduceHostMessage } from "../shared/session-state";
import { parseMcpStatusMessage } from "./mcp-status";
import { loadScopesCatalog, resolveSessionScope } from "./scopes";
import { enrichSessionMessages, filterModelsByPatterns, readEnabledModelPatterns } from "./sessions";
import { collectRestoredDraft, planClearedQueue, queueCandidates, toQueuedPromptItem, type QueuedPrompt, type QueueKind, type RpcQueue } from "./queue";
import { PiRpcClient, resolvePiBinary } from "./rpc-client";

import type { SessionAttention, SessionRecord, SessionSummary } from "../shared/client";

type RpcRecord = Record<string, unknown>;
type Send = (message: ServerEvent) => void;
export interface SubscribeOptions {
  inlineImages?: boolean;
}
export interface StoredImage {
  mimeType: string;
  bytes: Buffer;
}
type Command = { name: string; source?: string; description?: string; sourceInfo?: { path?: string } };
const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/avif"]);
const TOOL_EVENTS = new Set(["tool_execution_start", "tool_execution_update", "tool_execution_end"]);
const UI_EVENTS = new Set([
  "agent_start", "agent_settled", "turn_start", "message_start", "message_update", "message_end",
  "thinking_level_changed", "compaction_start", "compaction_end", ...TOOL_EVENTS,
]);

function publicModel({ provider, id, name, reasoning, contextWindow, maxTokens }: PiModel): PiModel {
  return { provider, id, name, reasoning, contextWindow, maxTokens };
}

function parseBackgroundTasks(raw: unknown): BackgroundTaskItem[] {
  if (!Array.isArray(raw)) return [];
  const tasks: BackgroundTaskItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { id, startedAt } = item as Record<string, unknown>;
    if (typeof id === "string" && id && typeof startedAt === "number" && Number.isFinite(startedAt)) {
      tasks.push({ id, startedAt });
    }
  }
  return tasks;
}

export class WebSession {
  private readonly rpc: PiRpcClient;
  private readonly subscribers = new Map<Send, Required<SubscribeOptions>>();
  private readonly images = new Map<string, StoredImage>();
  private readonly imageUrlPrefix: string;
  private readonly activeTools = new Map<string, RpcRecord>();
  private readonly statuses = new Map<string, ExtensionUiStatus>();
  private readonly widgets = new Map<string, ExtensionUiWidget>();
  private readonly backgroundStatuses = new Set<string>();
  private readonly sendRequests = new Map<string, Promise<ServerEvent>>();
  private inFlightActions = 0;
  private idleSince?: number;
  private hasActivity: boolean;
  private view = initialSessionState;
  private rpcState?: RpcSessionState;
  private availableModels: PiModel[] = [];
  private skills: SkillItem[] = [];
  private exit?: Extract<ServerEvent, { type: "process_exit" }>;
  private lifecycle: SessionLifecycle = "active";
  private archiveReason?: string;
  private pendingArchive?: { by: "agent" | "user"; reason?: string };
  private archivedByServer = false;
  private closingByServer = false;
  private mcpAvailable = false;
  private mcpProbe?: Promise<void>;
  private statsRefresh?: Promise<void>;
  private statsDirty = false;
  private messagesSync?: Promise<void>;
  private messagesSyncDirty = false;
  private title = "";
  private updatedAt: number;
  private queue: QueuedPrompt[] = [];
  private compactToken?: symbol;
  private compactionEndCount = 0;
  private waitingForCompactionRetry = false;
  private flushScheduled = false;
  private aborting = false;
  private stopPendingSteer?: () => Promise<ServerEvent | undefined>;
  private lastAssistantFailed = false;
  private attentionState?: Exclude<SessionAttention, "dialog">;
  private attentionAt?: number;
  private dialogAttentionAt?: number;
  private lastActiveWork = false;
  private submitting?: { item: QueuedPrompt; kind: QueueKind; queued: boolean };
  private readonly dialogs = new Map<string, { dialog: SessionDialog; timer?: ReturnType<typeof setTimeout> }>();
  private mutation = Promise.resolve();
  readonly ready: Promise<void>;

  constructor(
    readonly record: SessionRecord,
    sessionArgs: string[],
    piPath?: string,
    private readonly onCatalogChange = () => {},
    private readonly onNotify?: (notification: SessionNotification) => void,
    private readonly onArchived?: (session: WebSession) => void,
    private readonly onIdleChange?: (session: WebSession, idle: boolean) => void,
  ) {
    this.hasActivity = Boolean(record.sessionFile);
    this.imageUrlPrefix = `/api/sessions/${encodeURIComponent(record.id)}/images/`;
    this.updatedAt = record.updatedAt ?? record.createdAt;
    // Resolve executable and PATH entries before switching to the selected project folder.
    const binary = resolvePiBinary(piPath);
    this.rpc = new PiRpcClient({ cwd: record.cwd, piPath: binary, extraArgs: sessionArgs });
    this.rpc.on("event", (event: RpcRecord) => this.onEvent(event));
    this.rpc.on("extension_ui_request", (event: RpcRecord) => this.onUiRequest(event));
    this.rpc.on("error", (error: Error) => this.emit({ type: "error", message: error.message }));
    this.rpc.on("exit", (code: number | null, signal: string | null) => {
      this.exit = { type: "process_exit", code, signal };
      this.backgroundStatuses.clear();
      this.clearDialogs();
      if (this.archivedByServer || this.closingByServer) return;
      if (this.lifecycle === "archived" || this.pendingArchive) {
        this.lifecycle = "archived";
        const reason = this.archiveReason ?? this.pendingArchive?.reason;
        this.archiveReason = reason;
        this.emit({ type: "session_lifecycle", lifecycle: "archived", ...(reason ? { reason } : {}) });
        this.onArchived?.(this);
        this.catalogChanged();
        return;
      }
      if (code !== 0 || signal !== null) {
        this.attentionState = "error";
        this.attentionAt = Date.now();
      }
      this.emit(this.exit);
      this.catalogChanged();
    });
    this.rpc.start();
    this.ready = this.initialize();
  }

  get stopped(): boolean { return Boolean(this.exit); }

  get currentLifecycle(): SessionLifecycle { return this.pendingArchive ? "archived" : this.lifecycle; }

  get currentModel(): PiModel | undefined { return this.rpcState?.model; }

  get currentThinkingLevel(): string | undefined { return this.rpcState?.thinkingLevel; }

  get visibleModels(): readonly PiModel[] { return this.view.models; }

  get visibleThinkingLevels(): readonly string[] { return this.view.thinkingLevels; }

  get hasActiveWork(): boolean {
    if (this.stopped) return false;
    return this.view.isStreaming
      || this.isCompactionPending
      || this.activeTools.size > 0
      || this.backgroundStatuses.size > 0
      || this.view.backgroundTasks.length > 0
      || this.view.subagents.some((agent) => agent.status === "starting" || agent.status === "running");
  }

  markArchivedByServer(reason?: string): void {
    this.archivedByServer = true;
    this.closingByServer = true;
    this.lifecycle = "archived";
    this.archiveReason = reason;
    this.attentionState = undefined;
    this.attentionAt = undefined;
    this.dialogAttentionAt = undefined;
  }

  markSeen(): void {
    if (!this.attentionState) return;
    this.attentionState = undefined;
    this.attentionAt = undefined;
    this.onCatalogChange();
  }

  getImage(hash: string): StoredImage | undefined {
    return this.images.get(hash);
  }

  private storeImage(image: ImageContent): ImageContent {
    if (typeof image.data !== "string" || !image.data || typeof image.mimeType !== "string") return image;
    const lowered = image.mimeType.toLowerCase();
    if (!SAFE_IMAGE_MIMES.has(lowered)) return image;
    const mimeType = lowered === "image/jpg" ? "image/jpeg" : lowered;
    const bytes = Buffer.from(image.data, "base64");
    const hash = createHash("sha256").update(mimeType).update("\0").update(bytes).digest("hex").slice(0, 32);
    if (!this.images.has(hash)) this.images.set(hash, { mimeType, bytes });
    return { type: "image", mimeType, data: "", url: `${this.imageUrlPrefix}${hash}` };
  }

  private sanitizeContentArray(content: unknown[]): unknown[] {
    let changed = false;
    const next = content.map((item) => {
      if (!item || typeof item !== "object") return item;
      const block = item as Record<string, unknown>;
      if (block.type === "thinking" && "thinkingSignature" in block) {
        changed = true;
        const { thinkingSignature: _dropped, ...rest } = block;
        return rest;
      }
      if (block.type === "image" && typeof block.data === "string" && block.data) {
        const externalized = this.storeImage(block as unknown as ImageContent);
        if (externalized !== item) changed = true;
        return externalized;
      }
      return item;
    });
    return changed ? next : content;
  }

  private sanitizeMessage<T extends AgentMessage>(message: T): T {
    if (!message || typeof message !== "object") return message;
    const raw = message as unknown as { content?: unknown };
    if (!Array.isArray(raw.content)) return message;
    const content = this.sanitizeContentArray(raw.content);
    return content === raw.content ? message : { ...message, content } as T;
  }

  private sanitizeResultContainer(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    const container = value as { content?: unknown };
    if (!Array.isArray(container.content)) return value;
    const content = this.sanitizeContentArray(container.content);
    return content === container.content ? value : { ...container, content };
  }

  private sanitizeRpcEvent(event: RpcRecord): RpcRecord {
    let next = event;
    const set = (key: string, value: unknown) => {
      if (value === next[key]) return;
      if (next === event) next = { ...event };
      next[key] = value;
    };
    if (event.message && typeof event.message === "object") {
      set("message", this.sanitizeMessage(event.message as AgentMessage));
    }
    if (event.assistantMessageEvent && typeof event.assistantMessageEvent === "object") {
      const ame = event.assistantMessageEvent as RpcRecord;
      let nextAme = ame;
      if (ame.partial && typeof ame.partial === "object") {
        const sanitized = this.sanitizeMessage(ame.partial as AgentMessage);
        if (sanitized !== ame.partial) nextAme = { ...nextAme, partial: sanitized };
      }
      if (ame.message && typeof ame.message === "object") {
        const sanitized = this.sanitizeMessage(ame.message as AgentMessage);
        if (sanitized !== ame.message) nextAme = { ...nextAme, message: sanitized };
      }
      if (nextAme !== ame) set("assistantMessageEvent", nextAme);
    }
    if (event.partialResult && typeof event.partialResult === "object") {
      set("partialResult", this.sanitizeResultContainer(event.partialResult));
    }
    if (event.result && typeof event.result === "object") {
      set("result", this.sanitizeResultContainer(event.result));
    }
    return next;
  }

  private materializeImage(image: ImageContent): ImageContent {
    if (image.data || !image.url || !image.url.startsWith(this.imageUrlPrefix)) return image;
    const hash = image.url.slice(this.imageUrlPrefix.length);
    const stored = this.images.get(hash);
    if (!stored) return image;
    return { type: "image", mimeType: stored.mimeType, data: stored.bytes.toString("base64") };
  }

  private materializeContentArray(content: unknown[]): unknown[] {
    let changed = false;
    const next = content.map((item) => {
      if (!item || typeof item !== "object") return item;
      const block = item as Record<string, unknown>;
      if (block.type === "image" && typeof block.url === "string" && !block.data) {
        const hydrated = this.materializeImage(block as unknown as ImageContent);
        if (hydrated !== item) changed = true;
        return hydrated;
      }
      return item;
    });
    return changed ? next : content;
  }

  private materializeMessage<T extends AgentMessage>(message: T): T {
    if (!message || typeof message !== "object") return message;
    const raw = message as unknown as { content?: unknown };
    if (!Array.isArray(raw.content)) return message;
    const content = this.materializeContentArray(raw.content);
    return content === raw.content ? message : { ...message, content } as T;
  }

  private materializeResultContainer(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    const container = value as { content?: unknown };
    if (!Array.isArray(container.content)) return value;
    const content = this.materializeContentArray(container.content);
    return content === container.content ? value : { ...container, content };
  }

  private materializeEvent(message: ServerEvent): ServerEvent {
    switch (message.type) {
      case "init": {
        let changed = false;
        const messages = message.messages.map((item) => {
          const hydrated = this.materializeMessage(item);
          if (hydrated !== item) changed = true;
          return hydrated;
        });
        return changed ? { ...message, messages } : message;
      }
      case "messages_replaced": {
        let changed = false;
        const messages = message.messages.map((item) => {
          const hydrated = this.materializeMessage(item);
          if (hydrated !== item) changed = true;
          return hydrated;
        });
        return changed ? { ...message, messages } : message;
      }
      case "queue_state": {
        let changed = false;
        const items = message.items.map((item) => {
          if (!item.images?.length) return item;
          let imagesChanged = false;
          const images = item.images.map((img) => {
            const hydrated = this.materializeImage(img);
            if (hydrated !== img) imagesChanged = true;
            return hydrated;
          });
          if (!imagesChanged) return item;
          changed = true;
          return { ...item, images };
        });
        return changed ? { ...message, items } : message;
      }
      case "rpc_event": {
        const event = message.event;
        let next = event;
        const set = (key: string, value: unknown) => {
          if (value === next[key]) return;
          if (next === event) next = { ...event };
          next[key] = value;
        };
        if (event.message && typeof event.message === "object") {
          set("message", this.materializeMessage(event.message as AgentMessage));
        }
        if (event.partialResult && typeof event.partialResult === "object") {
          set("partialResult", this.materializeResultContainer(event.partialResult));
        }
        if (event.result && typeof event.result === "object") {
          set("result", this.materializeResultContainer(event.result));
        }
        return next === event ? message : { ...message, event: next };
      }
      default:
        return message;
    }
  }

  private queuedPromptItems() {
    return this.queue.map((item) => {
      const queued = toQueuedPromptItem(item);
      return queued.images?.length
        ? { ...queued, images: queued.images.map((image) => this.storeImage(image)) }
        : queued;
    });
  }

  private get isCompactionPending(): boolean {
    return Boolean(this.compactToken) || this.view.isCompacting;
  }

  private get isIdle(): boolean {
    if (this.stopped) return true;
    return !this.view.isStreaming
      && !this.isCompactionPending
      && !this.messagesSync
      && !this.waitingForCompactionRetry
      && !this.flushScheduled
      && !this.aborting
      && this.queue.length === 0
      && this.dialogs.size === 0
      && this.activeTools.size === 0
      && this.backgroundStatuses.size === 0
      && this.view.backgroundTasks.length === 0
      && !this.view.subagents.some((agent) => agent.status === "starting" || agent.status === "running");
  }

  get isEmpty(): boolean {
    return !this.hasActivity
      && !this.view.isStreaming
      && !this.isCompactionPending
      && this.view.messages.length === 0
      && this.queue.length === 0
      && this.activeTools.size === 0;
  }

  private get canEvict(): boolean {
    return this.subscribers.size === 0 && this.inFlightActions === 0 && this.isIdle;
  }

  get isIdleEvictable(): boolean {
    return this.canEvict;
  }

  get canReload(): boolean {
    return this.inFlightActions === 0 && this.isIdle;
  }

  private syncIdleState(now = Date.now()): void {
    const wasIdle = this.idleSince !== undefined;
    if (this.canEvict) this.idleSince ??= now;
    else this.idleSince = undefined;
    const isIdle = this.idleSince !== undefined;
    if (wasIdle !== isIdle) this.onIdleChange?.(this, isIdle);
    const activeWork = this.hasActiveWork;
    if (activeWork !== this.lastActiveWork) {
      this.lastActiveWork = activeWork;
      if (!this.isEmpty) this.onCatalogChange();
    }
  }

  idleDurationMs(now = Date.now()): number {
    this.syncIdleState(now);
    return this.idleSince === undefined ? 0 : Math.max(0, now - this.idleSince);
  }

  summary(): SessionSummary {
    const isArchived = this.currentLifecycle === "archived";
    const hasDialog = !isArchived && this.dialogs.size > 0;
    const attention: SessionAttention | undefined = isArchived
      ? undefined
      : hasDialog
        ? "dialog"
        : this.attentionState;
    const attentionAt = isArchived
      ? undefined
      : hasDialog
        ? this.dialogAttentionAt
        : this.attentionAt;
    const activeWork = !isArchived && this.hasActiveWork;
    return {
      ...this.record,
      updatedAt: this.updatedAt,
      sessionFile: this.rpcState?.sessionFile ?? this.record.sessionFile,
      title: this.title || basename(this.record.cwd) || this.record.cwd,
      status: this.stopped ? "stopped" : this.view.isStreaming || this.isCompactionPending ? "running" : "idle",
      lifecycle: this.lifecycle,
      ...(this.archiveReason ? { archiveReason: this.archiveReason } : {}),
      ...(attention ? { attention, ...(attentionAt ? { attentionAt } : {}) } : {}),
      ...(activeWork ? { activeWork: true } : {}),
    };
  }

  private async initialize(): Promise<void> {
    const [state, history, available, thinking, commands, enabledModels] = await Promise.all([
      this.rpc.request<RpcSessionState>({ type: "get_state" }),
      this.rpc.request<{ messages: AgentMessage[] }>({ type: "get_messages" }),
      this.rpc.request<{ models: PiModel[] }>({ type: "get_available_models" }),
      this.rpc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" }),
      this.rpc.request<{ commands: Command[] }>({ type: "get_commands" }),
      readEnabledModelPatterns(),
    ]);
    this.rpcState = { ...state, model: state.model && publicModel(state.model) };
    this.availableModels = available.models.map(publicModel);
    this.title = state.sessionName || this.title || this.titleFrom(history.messages);
    const hasArchiveCommand = commands.commands.some((cmd) => cmd.source === "extension" && cmd.name === "archive");
    this.skills = [
      ...commands.commands.filter((cmd) => cmd.source === "skill" && cmd.name.startsWith("skill:"))
        .map((cmd) => ({ name: cmd.name.slice(6), command: cmd.name, description: cmd.description })),
      ...(hasArchiveCommand ? [{ name: "archive", command: "archive", description: "Archive this session and stop its pi process" }] : []),
      { name: "reload", command: "reload", description: "Reload configs, extensions, skills, and MCP servers" },
    ];
    this.mcpAvailable = commands.commands.some((cmd) => cmd.source === "extension" && cmd.name === "mcp" && cmd.sourceInfo?.path === "builtin:mcp");
    const sanitizedMessages = history.messages
      .filter((message) => message.role !== "system")
      .map((message) => this.sanitizeMessage(message));
    const enrichedMessages = await enrichSessionMessages(
      this.rpcState.sessionFile ?? this.record.sessionFile,
      sanitizedMessages,
      { models: this.availableModels, currentModel: this.rpcState.model },
    );
    if (enrichedMessages.length > 0) this.hasActivity = true;
    this.view = reduceHostMessage(this.view, {
      ...this.snapshot(),
      messages: enrichedMessages,
      models: filterModelsByPatterns(available.models, enabledModels, state.model).map(publicModel),
      thinkingLevels: thinking.levels,
    });
    await this.refreshStats();
    void this.refreshMcp();
    this.syncIdleState();
  }

  private snapshot(): Extract<ServerEvent, { type: "init" }> {
    if (!this.rpcState) throw new Error("Pi did not initialize.");
    return {
      type: "init",
      state: { ...this.rpcState, isStreaming: this.view.isStreaming, isCompacting: this.view.isCompacting },
      messages: this.view.messages,
      models: this.view.models,
      thinkingLevels: this.view.thinkingLevels,
      statuses: this.view.statuses,
      widgets: this.view.widgets,
      subagents: this.view.subagents,
      backgroundTasks: this.view.backgroundTasks,
      skills: this.skills,
      stats: this.view.stats ?? undefined,
      lifecycle: this.lifecycle,
      ...(this.archiveReason ? { archiveReason: this.archiveReason } : {}),
    };
  }

  private meta(): SessionMeta {
    const scope = resolveSessionScope(this.record.cwd, loadScopesCatalog());
    return {
      id: this.record.id,
      cwd: this.record.cwd,
      title: this.title || basename(this.record.cwd) || this.record.cwd,
      sessionFile: this.rpcState?.sessionFile ?? this.record.sessionFile,
      lifecycle: this.lifecycle,
      ...(this.archiveReason ? { archiveReason: this.archiveReason } : {}),
      ...scope,
    };
  }

  private emitMeta(): void {
    this.emit({ type: "session_meta", session: this.meta() });
  }

  initialEvents(options?: SubscribeOptions): ServerEvent[] {
    const inlineImages = options?.inlineImages === true;
    const events: ServerEvent[] = [];
    const push = (message: ServerEvent) => {
      events.push(inlineImages ? this.materializeEvent(message) : message);
    };
    push(this.snapshot());
    push({ type: "session_meta", session: this.meta() });
    if (this.view.streamingMsg) {
      push({ type: "rpc_event", event: { type: "message_start", message: this.view.streamingMsg } });
    }
    for (const event of this.activeTools.values()) push({ type: "rpc_event", event });
    push({ type: "queue_state", items: this.queuedPromptItems() });
    for (const { dialog } of this.dialogs.values()) push({ type: "ui_dialog", dialog });
    push({ type: "mcp_servers", servers: this.view.mcpServers });
    if (this.view.errorMsg) push({ type: "error", message: this.view.errorMsg });
    if (this.exit) push(this.exit);
    return events;
  }

  subscribe(send: Send, options?: SubscribeOptions): () => void {
    const inlineImages = options?.inlineImages === true;
    for (const event of this.initialEvents(options)) send(event);
    this.subscribers.set(send, { inlineImages });
    this.syncIdleState();
    return () => { this.unsubscribe(send); };
  }

  hasSubscriber(send: Send): boolean {
    return this.subscribers.has(send);
  }

  unsubscribe(send: Send): void {
    this.subscribers.delete(send);
    this.syncIdleState();
  }

  detachSubscribers(): void {
    this.subscribers.clear();
    this.syncIdleState();
  }

  private emit(message: ServerEvent): void {
    this.view = reduceHostMessage(this.view, message);
    this.syncIdleState();
    let materialized: ServerEvent | undefined;
    for (const [send, { inlineImages }] of this.subscribers) {
      if (inlineImages) {
        materialized ??= this.materializeEvent(message);
        send(materialized);
      } else {
        send(message);
      }
    }
  }

  private notify(kind: SessionNotification["kind"], body: string): void {
    const notification: SessionNotification = {
      sessionId: this.record.id,
      title: this.summary().title,
      kind,
      body,
    };
    this.emit({ type: "session_notification", notification });
    this.onNotify?.(notification);
  }

  private catalogChanged(): void {
    this.updatedAt = Date.now();
    this.onCatalogChange();
  }

  private titleFrom(messages: AgentMessage[]): string {
    const user = messages.find((message) => message.role === "user");
    const raw = typeof user?.content === "string" ? user.content : user?.content.find((block) => block.type === "text")?.text;
    if (!raw) return "";
    const parsed = parseUserMessage(raw);
    const skillLabel = parsed.skill ? `/${parsed.skill.name}` : "";
    const textLabel = [skillLabel, parsed.text].filter(Boolean).join(" ");
    const label = textLabel || parsed.files.map((file) => file.name).join(", ");
    return label.replace(/\s+/g, " ").trim().slice(0, 100);
  }

  private onEvent(event: RpcRecord): void {
    const type = String(event.type);
    if (type === "session_info_changed" && typeof event.name === "string" && event.name !== this.title) {
      this.title = event.name;
      this.emitMeta();
    }
    if (type === "queue_update") {
      this.updateQueue(event);
      return;
    }
    if (!UI_EVENTS.has(type)) {
      if (type === "session_info_changed") this.catalogChanged();
      return;
    }
    if (event.message && (event.message as AgentMessage).role === "system") return;
    if (type === "message_start" && (event.message as AgentMessage)?.role !== "assistant") return;
    event = this.sanitizeRpcEvent(event);
    if (TOOL_EVENTS.has(type) && typeof event.toolCallId === "string") {
      const previous = this.activeTools.get(event.toolCallId);
      this.activeTools.set(event.toolCallId, { ...event, args: previous?.args ?? event.args });
    }
    const wasEmpty = this.isEmpty;
    if (type === "agent_start" || type === "turn_start" || type === "message_start" || type === "message_end") {
      this.hasActivity = true;
    }
    let refreshStats = type === "agent_settled" || type === "compaction_end";
    if (type === "agent_start") {
      this.lastAssistantFailed = false;
      this.attentionState = undefined;
      this.attentionAt = undefined;
    }
    if (type === "message_end") {
      const message = event.message as AgentMessage;
      if (message?.role === "toolResult") this.activeTools.delete(message.toolCallId);
      if (message?.role === "assistant") {
        refreshStats = true;
        this.lastAssistantFailed = message.stopReason === "error";
        if (
          message.model
          && this.rpcState?.model
          && (message.model !== this.rpcState.model.id
            || (message.provider && message.provider !== this.rpcState.model.provider))
        ) {
          void this.refreshState();
        }
      }
      if (!this.title && message?.role === "user") {
        const nextTitle = this.titleFrom([message]);
        if (nextTitle) { this.title = nextTitle; this.emitMeta(); this.catalogChanged(); }
      }
    }
    if (type === "agent_settled") this.activeTools.clear();
    if (type === "thinking_level_changed" && this.rpcState && typeof event.level === "string") {
      this.rpcState = { ...this.rpcState, thinkingLevel: event.level };
    }
    this.emit({ type: "rpc_event", event });
    if (type === "agent_settled" && event.aborted !== true) {
      if (this.pendingArchive) {
        if (!this.lastAssistantFailed) {
          this.notify(
            "done",
            this.pendingArchive.reason ? `Archived: ${this.pendingArchive.reason}` : "Session archived",
          );
        }
      } else {
        this.attentionState = this.lastAssistantFailed ? "error" : "done";
        this.attentionAt = Date.now();
        this.notify(
          this.lastAssistantFailed ? "error" : "done",
          this.lastAssistantFailed ? "Response failed" : "Response ready",
        );
      }
    }
    if (refreshStats) void this.refreshStats();
    if ((wasEmpty && !this.isEmpty) || type === "agent_start" || type === "agent_settled" || type === "compaction_start" || type === "compaction_end") this.catalogChanged();
    if (type === "compaction_end") {
      this.compactionEndCount++;
      this.compactToken = undefined;
      const failed = event.aborted === true || Boolean(event.errorMessage);
      if (!failed) void this.syncMessagesAfterCompaction();
      this.waitingForCompactionRetry = !failed && event.willRetry === true && !this.view.isStreaming;
      if (failed) this.discardCompactionQueue();
      else if (!this.waitingForCompactionRetry) this.scheduleCompactionFlush();
    } else if (this.waitingForCompactionRetry && (type === "agent_start" || type === "agent_settled")) {
      this.waitingForCompactionRetry = false;
      if (event.aborted === true) this.discardCompactionQueue();
      else this.scheduleCompactionFlush();
    }
    this.syncIdleState();
  }

  private onUiRequest(event: RpcRecord): void {
    switch (event.method) {
      case "notify": {
        if (typeof event.message !== "string") break;
        if (event.notifyType === "info" && this.mcpProbe) {
          const servers = parseMcpStatusMessage(event.message);
          if (servers) { this.emit({ type: "mcp_servers", servers }); break; }
        }
        const level = event.notifyType === "error" || event.notifyType === "warning" ? event.notifyType : "info";
        this.emit({ type: "ui_notice", level, message: event.message });
        break;
      }
      case "setTitle":
        if (typeof event.title === "string" && event.title !== this.title) { this.title = event.title; this.emitMeta(); this.catalogChanged(); }
        break;
      case "setStatus": {
        const { statusKey: key, statusText: text } = event;
        if (typeof key !== "string") break;
        if (isBackgroundStatus(key)) {
          if (typeof text === "string" && text) this.backgroundStatuses.add(key);
          else this.backgroundStatuses.delete(key);
          this.syncIdleState();
          break;
        }
        if (key === "background_data") {
          let tasks: BackgroundTaskItem[] = [];
          if (typeof text === "string") {
            try {
              tasks = parseBackgroundTasks(JSON.parse(text));
            } catch { /* An invalid extension status is ignored. */ }
          }
          this.emit({ type: "background_tasks", tasks });
          break;
        }
        if (key === "subagents_data") {
          let agents: SubagentItem[] = [];
          if (typeof text === "string") {
            try {
              const parsed: unknown = JSON.parse(text);
              if (Array.isArray(parsed)) agents = parsed as SubagentItem[];
            } catch { /* An invalid extension status is ignored. */ }
          }
          this.emit({ type: "subagents", agents });
          break;
        }
        if (key === "lifecycle_data") {
          if (typeof text === "string") {
            try {
              const parsed = JSON.parse(text) as { state?: unknown; by?: unknown; reason?: unknown };
              if (parsed.state === "archived") {
                const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : undefined;
                const by = parsed.by === "user" ? "user" : "agent";
                this.pendingArchive = { by, reason };
                this.archiveReason = reason;
              } else if (parsed.state === "active") {
                this.pendingArchive = undefined;
                this.lifecycle = "active";
                this.archiveReason = undefined;
              }
            } catch { /* An invalid extension status is ignored. */ }
          }
          break;
        }
        if (typeof text === "string" && text) this.statuses.set(key, { key, text });
        else this.statuses.delete(key);
        this.emit({ type: "statuses", statuses: [...this.statuses.values()] });
        break;
      }
      case "setWidget": {
        const { widgetKey: key, widgetLines: lines } = event;
        if (typeof key !== "string" || key === "subagents") break;
        if (Array.isArray(lines) && lines.length) {
          const placement = event.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor";
          this.widgets.set(key, { key, lines: lines.filter((line) => typeof line === "string"), placement });
        } else this.widgets.delete(key);
        this.emit({ type: "widgets", widgets: [...this.widgets.values()] });
        break;
      }
      case "set_editor_text":
        if (typeof event.text === "string") this.emit({ type: "set_editor_text", text: event.text });
        break;
      case "confirm":
      case "select":
      case "input":
      case "editor":
        this.openDialog(event, event.method);
        break;
    }
  }

  private openDialog(event: RpcRecord, method: SessionDialog["method"]): void {
    if (typeof event.id !== "string" || this.dialogs.has(event.id)) return;
    const id = event.id;
    if (this.aborting) {
      this.rpc.sendUiResponse({ id, cancelled: true });
      return;
    }
    const dialog: SessionDialog = {
      id, method, title: typeof event.title === "string" ? event.title : method,
      message: typeof event.message === "string" ? event.message : undefined,
      placeholder: typeof event.placeholder === "string" ? event.placeholder : undefined,
      prefill: typeof event.prefill === "string" ? event.prefill : undefined,
      options: Array.isArray(event.options) ? event.options.filter((item): item is string => typeof item === "string") : undefined,
    };
    const timer = typeof event.timeout === "number" && Number.isFinite(event.timeout) && event.timeout > 0
      ? setTimeout(() => this.respondDialog(id, { cancelled: true }), Math.min(event.timeout, 2_147_483_647)) : undefined;
    this.dialogs.set(id, { dialog, timer });
    this.dialogAttentionAt = Date.now();
    this.emit({ type: "ui_dialog", dialog });
    this.catalogChanged();
    this.notify("dialog", dialog.title ? `Action required: ${dialog.title.slice(0, 120)}` : "Action required");
  }

  private respondDialog(id: string, response: DialogResponse): void {
    const pending = this.dialogs.get(id);
    if (!pending) return;
    const { dialog, timer } = pending;
    if (!("cancelled" in response)) {
      const valid = dialog.method === "confirm" ? "confirmed" in response :
        "value" in response && (dialog.method !== "select" || dialog.options?.includes(response.value));
      if (!valid) throw new Error("Invalid response for this dialog.");
    }
    this.rpc.sendUiResponse({ id, ...response });
    this.dialogs.delete(id);
    clearTimeout(timer);
    if (this.dialogs.size === 0) this.dialogAttentionAt = undefined;
    this.emit({ type: "ui_dialog_closed", id });
    this.onCatalogChange();
  }

  private cancelDialogs(): void {
    for (const id of this.dialogs.keys()) this.respondDialog(id, { cancelled: true });
  }

  private clearDialogs(): void {
    for (const [id, { timer }] of this.dialogs) {
      clearTimeout(timer);
      this.emit({ type: "ui_dialog_closed", id });
    }
    this.dialogs.clear();
    this.dialogAttentionAt = undefined;
  }

  private postQueue(): void { this.emit({ type: "queue_state", items: this.queuedPromptItems() }); }

  private updateQueue(event: RpcRecord): void {
    const previous = [...this.queue];
    this.queue = (["steering", "followUp"] as const).flatMap((kind): QueuedPrompt[] => {
      const texts = event[kind];
      if (!Array.isArray(texts)) return [];
      const updates = texts.filter((text): text is string => typeof text === "string");
      const candidates = queueCandidates(previous, kind, updates);
      return updates.map((text): QueuedPrompt => {
        const index = candidates.findIndex((item) => item.rpc?.text === text);
        if (index >= 0) return candidates.splice(index, 1)[0]!;
        const submitting = this.submitting;
        if (submitting?.kind === kind && !submitting.queued) {
          submitting.queued = true;
          return { ...submitting.item, origin: "rpc", rpc: { kind, text } };
        }
        return { id: randomUUID(), text, origin: "rpc", rpc: { kind, text } };
      });
    });
    this.queue.push(...previous.filter((item) => !item.rpc && !this.queue.some(({ id }) => id === item.id)));
    this.postQueue();
  }

  private async sendPrompt(item: QueuedPrompt): Promise<void> {
    const kind = item.rpc?.kind ?? "steering";
    const command = item.rpc
      ? { type: kind === "steering" ? "steer" : "follow_up", message: item.rpc.text, images: item.images }
      : { type: "prompt", message: item.text, images: item.images, streamingBehavior: "steer" };
    this.submitting = { item, kind, queued: false };
    try {
      const result = await this.rpc.request<{ disposition?: string }>(command);
      const queued = result?.disposition ? result.disposition === "queued" : this.submitting.queued;
      this.queue = this.queue.filter((entry) => entry.id !== item.id || (queued && entry.rpc));
      this.postQueue();
    } finally {
      this.submitting = undefined;
    }
  }

  private discardCompactionQueue(): void {
    // Explicit abort restores buffered prompts to the requesting client's draft.
    if (this.aborting || !this.queue.some(({ origin }) => origin === "compaction")) return;
    this.queue = this.queue.filter(({ origin }) => origin !== "compaction");
    this.postQueue();
  }

  private scheduleCompactionFlush(): void {
    if (this.flushScheduled || !this.queue.some(({ origin }) => origin === "compaction")) return;
    this.flushScheduled = true;
    this.syncIdleState();
    void this.mutate(async () => {
      try {
        this.flushScheduled = false;
        while (!this.aborting && !this.isCompactionPending && !this.waitingForCompactionRetry) {
          const item = this.queue.find(({ origin }) => origin === "compaction");
          if (!item) return;
          await this.sendPrompt(item);
        }
      } finally {
        this.syncIdleState();
      }
    }).catch((error) => this.emit({ type: "error", message: String(error) }));
  }

  private async compactSession(): Promise<void> {
    let token: symbol | undefined;
    let endCountBefore = 0;
    const claimed = await this.mutate(async () => {
      if (
        this.stopped
        || this.aborting
        || this.isCompactionPending
        || this.view.isStreaming
        || this.waitingForCompactionRetry
        || this.flushScheduled
        || this.queue.length > 0
        || Boolean(this.messagesSync)
      ) {
        return false;
      }
      token = Symbol("compact");
      this.compactToken = token;
      endCountBefore = this.compactionEndCount;
      this.syncIdleState();
      return true;
    });
    if (!claimed) return;
    try {
      await this.rpc.request({ type: "compact" });
    } catch (error) {
      // Pi emits compaction_end with errorMessage/aborted before rejecting the RPC request.
      // Only propagate failures when no compaction_end event was observed (e.g. transport failure).
      if (this.compactionEndCount === endCountBefore) throw error;
    } finally {
      if (this.compactToken === token) {
        this.compactToken = undefined;
      }
      this.syncIdleState();
      if (!this.aborting && !this.isCompactionPending && !this.waitingForCompactionRetry) {
        this.scheduleCompactionFlush();
      }
    }
  }

  private async abortRun(): Promise<ServerEvent | undefined> {
    if (this.stopPendingSteer) return this.stopPendingSteer();
    if (this.aborting) return;
    this.aborting = true;
    this.syncIdleState();
    let started = false;
    const abort = this.mutate(async () => {
      started = true;
      try {
        const previous = this.queue.map((item): QueuedPrompt => item.rpc ? item : { ...item, origin: "compaction" });
        let cleared: RpcQueue | undefined;
        try {
          cleared = await this.rpc.request<RpcQueue>({ type: "clear_queue" });
        } catch (error) {
          this.emit({ type: "error", message: String(error) });
        }
        const draft = collectRestoredDraft(previous, cleared, { includeCompaction: true });
        this.queue = this.queue.filter(({ id }) => !draft.restoredIds.has(id));
        this.postQueue();
        const stop = this.rpc.request({ type: "abort" });
        this.cancelDialogs();
        try {
          await stop;
        } catch (error) {
          this.emit({ type: "error", message: String(error) });
        }
        return draft.text || draft.images.length ? { type: "restore_draft", text: draft.text, images: draft.images } as const : undefined;
      } finally {
        this.aborting = false;
        this.syncIdleState();
      }
    });
    // A command waiting for a dialog can hold the mutation queue. Dismiss that dialog first.
    queueMicrotask(() => { if (!started) this.cancelDialogs(); });
    return abort;
  }

  private async sendSteerNow(): Promise<ServerEvent | undefined> {
    if (this.aborting || this.isCompactionPending || this.queue.length === 0) return;
    this.aborting = true;
    let ownsAbort = true;
    const token = { stopRequested: false };
    const releaseAbort = () => {
      if (!ownsAbort) return;
      ownsAbort = false;
      this.stopPendingSteer = undefined;
      this.aborting = false;
      this.syncIdleState();
    };
    this.syncIdleState();
    let started = false;
    const run = this.mutate(async (): Promise<ServerEvent | undefined> => {
      started = true;
      try {
        if (!token.stopRequested && (this.isCompactionPending || this.queue.length === 0)) return;
        const previous = this.queue.map((item): QueuedPrompt => item.rpc ? item : { ...item, origin: "compaction" });
        let cleared: RpcQueue | undefined;
        try {
          cleared = await this.rpc.request<RpcQueue>({ type: "clear_queue" });
        } catch (error) {
          this.emit({ type: "error", message: String(error) });
          if (!token.stopRequested) return;
        }
        const draft = collectRestoredDraft(previous, cleared, { includeCompaction: true });
        this.queue = this.queue.filter(({ id }) => !draft.restoredIds.has(id));
        this.postQueue();
        const restore: ServerEvent | undefined = draft.text || draft.images.length
          ? { type: "restore_draft", text: draft.text, images: draft.images }
          : undefined;
        if (!restore && !token.stopRequested) return;
        if (this.isCompactionPending && !token.stopRequested) return restore;

        const stop = this.rpc.request({ type: "abort" });
        this.cancelDialogs();
        try {
          await stop;
        } catch (error) {
          this.emit({ type: "error", message: String(error) });
          return restore;
        }

        if (token.stopRequested) return restore;

        releaseAbort();

        try {
          await this.sendPrompt({
            id: randomUUID(),
            text: draft.text,
            images: draft.images.length ? draft.images : undefined,
            origin: "rpc",
          });
        } catch (error) {
          this.emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
          return restore;
        }
        return undefined;
      } finally {
        releaseAbort();
        if (!this.aborting && !this.isCompactionPending && !this.waitingForCompactionRetry) {
          this.scheduleCompactionFlush();
        }
      }
    });
    // A command waiting for a dialog can hold the mutation queue. Dismiss that dialog first.
    queueMicrotask(() => { if (!started) this.cancelDialogs(); });
    this.stopPendingSteer = () => {
      token.stopRequested = true;
      this.stopPendingSteer = undefined;
      return run;
    };
    return run.then((result) => token.stopRequested ? undefined : result);
  }

  private syncMessagesAfterCompaction(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.messagesSync) {
      this.messagesSyncDirty = true;
      return this.messagesSync;
    }
    this.messagesSync = (async () => {
      try {
        do {
          this.messagesSyncDirty = false;
          const history = await this.rpc.request<{ messages: AgentMessage[] }>({ type: "get_messages" });
          if (!this.stopped && Array.isArray(history?.messages)) {
            const sanitized = history.messages
              .filter((message) => message.role !== "system")
              .map((message) => this.sanitizeMessage(message));
            const messages = await enrichSessionMessages(
              this.rpcState?.sessionFile ?? this.record.sessionFile,
              sanitized,
              { models: this.availableModels.length > 0 ? this.availableModels : this.view.models, currentModel: this.rpcState?.model },
            );
            if (!this.stopped) this.emit({ type: "messages_replaced", messages });
          }
        } while (this.messagesSyncDirty && !this.stopped);
      } catch {
      } finally {
        this.messagesSync = undefined;
        this.messagesSyncDirty = false;
        this.syncIdleState();
      }
    })();
    this.syncIdleState();
    return this.messagesSync;
  }

  private refreshStats(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.statsRefresh) {
      this.statsDirty = true;
      return this.statsRefresh;
    }
    this.statsRefresh = (async () => {
      try {
        do {
          this.statsDirty = false;
          const stats = await this.rpc.request<SessionStats>({ type: "get_session_stats" });
          if (!this.stopped) this.emit({ type: "stats_update", stats });
        } while (this.statsDirty && !this.stopped);
      } catch {
      } finally {
        this.statsRefresh = undefined;
        this.statsDirty = false;
      }
    })();
    return this.statsRefresh;
  }

  private refreshMcp(): Promise<void> {
    if (!this.mcpAvailable || this.stopped) return Promise.resolve();
    return this.mcpProbe ??= this.rpc.request({ type: "prompt", message: "/mcp" }, null).then(() => {}, () => {})
      .finally(() => { this.mcpProbe = undefined; });
  }

  private async refreshState(): Promise<void> {
    const [state, thinking] = await Promise.all([
      this.rpc.request<RpcSessionState>({ type: "get_state" }),
      this.rpc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" }),
    ]);
    this.rpcState = { ...state, model: state.model && publicModel(state.model) };
    this.emit({ type: "state_update", state: { ...this.rpcState, isStreaming: this.view.isStreaming, isCompacting: this.view.isCompacting }, thinkingLevels: thinking.levels });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(operation);
    this.mutation = result.then(() => {}, () => {});
    return result;
  }

  async action(message: SessionAction): Promise<ServerEvent | undefined> {
    this.inFlightActions++;
    this.syncIdleState();
    try {
      return await this.runAction(message);
    } finally {
      this.inFlightActions--;
      this.syncIdleState();
    }
  }

  private async runAction(message: SessionAction): Promise<ServerEvent | undefined> {
    if (message.type === "send") {
      const { clientId, images } = message;
      if (!clientId) throw new Error("A prompt request ID is required.");
      const existing = this.sendRequests.get(clientId);
      if (existing) return existing;
      if (this.sendRequests.size >= 256) this.sendRequests.delete(this.sendRequests.keys().next().value!);
      const request = this.mutate(async (): Promise<ServerEvent> => {
        try {
          if (!message.message.trim() && !images?.length) throw new Error("Enter a message or attach an image.");
          const item: QueuedPrompt = { id: randomUUID(), text: message.message, images, origin: "compaction" };
          if (this.aborting || this.isCompactionPending || this.waitingForCompactionRetry || this.flushScheduled) {
            this.queue.push(item);
            this.postQueue();
          } else await this.sendPrompt(item);
          return { type: "send_result", clientId, ok: true };
        } catch (error) {
          return { type: "send_result", clientId, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      });
      this.sendRequests.set(clientId, request);
      return request;
    }
    switch (message.type) {
      case "respond_dialog": this.respondDialog(message.id, message.response); break;
      case "abort":
        return this.abortRun();
      case "send_steer_now":
        return this.sendSteerNow();
      case "compact":
        await this.compactSession();
        break;
      case "set_model":
      case "set_thinking_level":
        await this.mutate(async () => {
          await this.rpc.request(message);
          await this.refreshState();
          if (message.type === "set_model") await this.refreshStats();
        });
        break;
      case "cancel_steer":
        await this.mutate(async () => {
          const target = this.queue.find((item) => item.id === message.id);
          if (!target) return;
          if (!target.rpc) { this.queue = this.queue.filter((item) => item !== target); this.postQueue(); return; }
          const previous = [...this.queue];
          const cleared = await this.rpc.request<RpcQueue>({ type: "clear_queue" });
          const plan = planClearedQueue(previous, this.queue, cleared, { excludeId: target.id });
          this.queue = plan.queuedPrompts;
          this.postQueue();
          for (const item of plan.replayOrder) {
            if (this.aborting) break;
            if (item.rpc?.kind === "steering" && !this.view.isStreaming) continue;
            try {
              await this.sendPrompt(item);
            } catch (error) {
              this.emit({ type: "error", message: `Queued prompt could not be restored to Pi: ${String(error)}` });
            }
          }
        });
        break;
      case "refresh_mcp":
        await this.refreshMcp();
        return { type: "mcp_servers", servers: this.view.mcpServers };
      case "mcp_action": {
        const name = message.serverName;
        if (this.mcpAvailable && /^[A-Za-z0-9._-]+$/.test(name) && this.view.mcpServers.some((server) => server.name === name)) {
          try {
            await this.rpc.request({ type: "prompt", message: `/mcp ${message.action} ${name}` }, null);
            await this.mcpProbe;
            await this.refreshMcp();
          } catch (error) {
            this.emit({ type: "error", message: error instanceof Error ? error.message : String(error) });
          }
        } else {
          this.emit({ type: "error", message: "MCP action unavailable for this server." });
        }
        return { type: "mcp_action_result", serverName: name };
      }
    }
  }

  close(): Promise<void> { this.closingByServer = true; this.clearDialogs(); return this.rpc.disposeAsync(); }
}
