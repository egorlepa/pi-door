import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { resolveFileLink } from "./file-links";
import { parseMcpStatusMessage } from "./mcp-status";
import { sendDesktopNotification } from "./notifications";
import { collectRestoredDraft, planClearedQueue, toQueuedPromptItem, type QueueKind, type QueuedPrompt, type RpcQueue } from "./queue";
import { PiRpcClient } from "./rpc-client";
import { filterModelsByPatterns, readEnabledModelPatterns } from "./sessions";
import type {
  AgentMessage,
  ExtensionUiStatus,
  ExtensionUiWidget,
  HostToWebviewMessage,
  ImageContent,
  McpAction,
  McpServerItem,
  PiModel,
  RpcSessionState,
  SessionStats,
  SubagentItem,
  WebviewToHostMessage,
} from "./protocol";
import type { LiveSessionSummary, LiveStatus } from "./sidebar";
import { searchWorkspaceFiles } from "./workspace-files";

function createNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

function getWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
): string {
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview.css"));
  const nonce = createNonce();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Pi Door</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

interface RpcCommand {
  name: string;
  description?: string;
  source: string;
  sourceInfo?: { path?: string };
}

function messageForError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function existingSessionFile(file: string): string | undefined {
  try {
    const resolved = fs.realpathSync(file);
    return fs.statSync(resolved).isFile() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function isDirectory(directory: unknown): directory is string {
  if (typeof directory !== "string" || !directory.trim()) return false;
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function publicModel(model: PiModel | undefined): PiModel | undefined {
  if (typeof model?.provider !== "string" || typeof model.id !== "string") return undefined;
  const { provider, id, name, reasoning, contextWindow, maxTokens } = model;
  return {
    provider,
    id,
    name: typeof name === "string" ? name : undefined,
    reasoning: typeof reasoning === "boolean" ? reasoning : undefined,
    contextWindow: typeof contextWindow === "number" ? contextWindow : undefined,
    maxTokens: typeof maxTokens === "number" ? maxTokens : undefined,
  };
}

export class SessionPanel {
  readonly id = crypto.randomUUID();
  readonly panel: vscode.WebviewPanel;
  private readonly rpc: PiRpcClient;
  private readonly statuses = new Map<string, string>();
  private readonly widgets = new Map<string, ExtensionUiWidget>();
  private subagents: SubagentItem[] = [];
  private mcpAvailable = false;
  private mcpServers: McpServerItem[] = [];
  private mcpProbe?: Promise<void>;
  private readonly mcpActions = new Set<string>();
  private webviewReady = false;
  private disposed = false;
  private isStreaming = false;
  private completionFailed = false;
  private isCompacting = false;
  private queuedPrompts: QueuedPrompt[] = [];
  private legacyQueueIds: string[] = [];
  private queueOperations = Promise.resolve();
  private configQueue = Promise.resolve();
  private static dialogQueue = Promise.resolve();
  private readonly dialogs = new Map<vscode.CancellationTokenSource, ReturnType<typeof setTimeout> | undefined>();
  private queueSubmission?: { item: QueuedPrompt; kind: QueueKind; added: QueuedPrompt[] };
  private clearingQueue?: { beforeClear: QueuedPrompt[]; sawEmpty: boolean };
  private rebuildingQueue = false;
  private aborting = false;
  private waitingForCompactionRetry = false;
  private compactionGeneration = 0;
  private initialMessages?: HostToWebviewMessage[];
  private sessionFileRequest = 0;
  private sessionFileSnapshot = 0;
  private streamingVersion = 0;
  private compactingVersion = 0;
  private sessionFile?: string;
  private title: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly cwd: string,
    initialSessionFile: string | undefined,
    initialTitle: string,
    private readonly output: vscode.OutputChannel,
    private readonly onChanged: () => void,
    private readonly onDisposed: (self: SessionPanel) => void,
    existingPanel?: vscode.WebviewPanel,
  ) {
    this.sessionFile = initialSessionFile;
    this.title = initialTitle;

    if (existingPanel) {
      this.panel = existingPanel;
      this.panel.title = initialTitle;
      this.panel.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      };
    } else {
      this.panel = vscode.window.createWebviewPanel(
        "piDoor.session",
        initialTitle,
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
        },
      );
    }

    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, "media", "pi-icon.svg");
    this.panel.webview.html = getWebviewHtml(this.panel.webview, extensionUri);

    const piPath = vscode.workspace.getConfiguration("piDoor").get<string>("piPath") ?? "";
    this.rpc = new PiRpcClient({
      cwd: this.cwd,
      sessionFile: initialSessionFile,
      piPath,
    });

    this.wireRpc();
    this.wireWebview();

    this.panel.onDidDispose(() => {
      this.dispose();
    });
  }

  getSessionFile(): string | undefined {
    return this.sessionFile;
  }

  getSummary(): LiveSessionSummary {
    const status: LiveStatus = this.isStreaming || this.isCompacting ? "running" : "idle";
    return {
      id: this.id,
      sessionFile: this.sessionFile,
      title: this.title,
      status,
      reveal: () => this.panel.reveal(),
    };
  }

  reveal(): void {
    this.panel.reveal();
  }

  private post(msg: HostToWebviewMessage): void {
    if (this.disposed || !this.webviewReady) return;
    if (this.initialMessages && msg.type !== "init") {
      this.initialMessages.push(msg);
      return;
    }
    void Promise.resolve(this.panel.webview.postMessage(msg)).catch(() => {});
  }

  private persistMeta(): void {
    this.post({
      type: "persist_meta",
      sessionFile: this.sessionFile,
      cwd: this.cwd,
      title: this.title,
    });
  }

  private updateSessionFile(file: string | undefined, request: number): void {
    if (this.disposed || request < this.sessionFileSnapshot) return;
    this.sessionFileSnapshot = request;
    const resolved = file ? path.resolve(this.cwd, file) : undefined;
    const canonical = resolved ? existingSessionFile(resolved) ?? resolved : undefined;
    if (canonical === this.sessionFile) return;
    this.sessionFile = canonical;
    this.persistMeta();
    this.onChanged();
  }

  private setTitle(nextTitle: string): void {
    const clean = nextTitle.replace(/\s+/g, " ").trim();
    if (!clean || this.disposed) return;
    const title = clean.length <= 60 ? clean : `${clean.slice(0, 57)}...`;
    if (title === this.title) return;
    this.title = title;
    this.panel.title = title;
    this.persistMeta();
    this.onChanged();
  }

  private getStatusesArray(): ExtensionUiStatus[] {
    return Array.from(this.statuses.entries()).map(([key, text]) => ({ key, text }));
  }

  private getWidgetsArray(): ExtensionUiWidget[] {
    return Array.from(this.widgets.values());
  }

  private reportError(err: unknown): void {
    this.post({ type: "error", message: messageForError(err) });
  }

  private async notifyCompletion(failed: boolean): Promise<void> {
    if (!vscode.workspace.getConfiguration("piDoor").get("completionNotifications", true)) return;

    const title = this.title;
    const status = failed ? "Сессия завершилась с ошибкой" : "Ответ готов";
    try {
      await sendDesktopNotification(title, status, this.extensionUri.fsPath, vscode.env.remoteName, (asset, error) => {
        this.output.appendLine(`[Pi Door] Notification ${asset} failed: ${messageForError(error)}`);
      });
    } catch (error) {
      this.output.appendLine(`[Pi Door] Desktop notification failed: ${messageForError(error)}`);
      const fallback = `${title} - ${status}`;
      if (failed) void vscode.window.showWarningMessage(fallback);
      else void vscode.window.showInformationMessage(fallback);
    }
  }

  private postQueue(): void {
    const items = this.queuedPrompts.map(toQueuedPromptItem);
    const steering = this.queuedPrompts.filter((item) => item.rpc?.kind !== "followUp");
    this.legacyQueueIds = steering.map((item) => item.id);
    this.post({ type: "queue_state", items });
    this.post({
      type: "rpc_event",
      event: {
        type: "queue_update",
        steering: steering.map(({ text, images }) =>
          text || (images?.length ? `[${images.length} image${images.length === 1 ? "" : "s"}]` : ""),
        ),
        followUp: this.queuedPrompts.filter((item) => item.rpc?.kind === "followUp").map(({ text }) => text),
      },
    });
  }

  private enqueueQueueOperation(operation: () => Promise<void>): Promise<void> {
    const result = this.queueOperations.then(async () => {
      if (!this.disposed) await operation();
    });
    this.queueOperations = result.catch(() => {});
    return result;
  }

  private updateRpcQueue(event: RpcQueue): void {
    const clearing = this.clearingQueue;
    if (clearing && !clearing.sawEmpty) {
      clearing.sawEmpty = !event.steering?.length && !event.followUp?.length;
    }
    this.reconcileRpcQueue(event);
    if (clearing && !clearing.sawEmpty) clearing.beforeClear = this.queuedPrompts;
    if (!this.queueSubmission && !this.rebuildingQueue) this.postQueue();
  }

  private reconcileRpcQueue(event: RpcQueue): void {
    const retained = new Set<QueuedPrompt>();
    const added: QueuedPrompt[] = [];
    for (const kind of ["steering", "followUp"] as const) {
      const before = this.queuedPrompts.filter((item) => item.rpc?.kind === kind);
      const after = event[kind] ?? [];
      // Pi appends new items and consumes the first occurrence when duplicate texts are queued.
      const removing = after.length < before.length;
      if (removing) before.reverse();
      let previous = 0;
      const texts = removing ? [...after].reverse() : after;
      for (const text of texts) {
        const match = before.findIndex((item, index) => index >= previous && item.rpc?.text === text);
        if (match >= 0) {
          retained.add(before[match]);
          previous = match + 1;
          continue;
        }
        const item: QueuedPrompt = { id: crypto.randomUUID(), text, origin: "rpc", rpc: { kind, text } };
        added.push(item);
        if (this.queueSubmission?.kind === kind) this.queueSubmission.added.push(item);
      }
    }
    this.queuedPrompts = this.queuedPrompts.filter((item) => !item.rpc || retained.has(item)).concat(added);
  }

  private removeQueuedPrompt(item: QueuedPrompt): void {
    this.queuedPrompts = this.queuedPrompts.filter((queued) => queued.id !== item.id);
  }

  private async submitPrompt(item: QueuedPrompt, type: "prompt" | "steer" | "follow_up" = "prompt", rpcText = item.text): Promise<void> {
    const submission: NonNullable<SessionPanel["queueSubmission"]> = {
      item,
      kind: type === "follow_up" ? "followUp" : "steering",
      added: [],
    };
    this.queueSubmission = submission;
    try {
      const response = await this.rpc.request<{ disposition?: string }>({
        type,
        message: rpcText,
        ...(type === "prompt" ? { streamingBehavior: "steer" } : {}),
        ...(item.images ? { images: item.images } : {}),
      });
      if (this.disposed) return;
      // Pi emits the queue update with expanded text before acknowledging the submission.
      const { added } = submission;
      const queued = response?.disposition === "queued" || !response?.disposition
        ? [...added].reverse().find((entry) => entry.rpc?.text === rpcText) ?? added.at(-1)
        : undefined;
      const queuedIndex = queued ? this.queuedPrompts.indexOf(queued) : -1;
      const itemIndex = this.queuedPrompts.indexOf(item);
      if (queuedIndex >= 0 && queued?.rpc) {
        const accepted = { ...item, origin: "rpc", rpc: queued.rpc } as const;
        if (itemIndex >= 0) {
          this.queuedPrompts[itemIndex] = accepted;
          this.removeQueuedPrompt(queued);
        } else {
          this.queuedPrompts[queuedIndex] = accepted;
        }
      } else {
        this.removeQueuedPrompt(item);
      }
      if (response?.disposition === "handled") void this.refreshStats();
    } finally {
      this.queueSubmission = undefined;
      if (!this.rebuildingQueue) this.postQueue();
    }
  }

  private async cancelQueuedPrompt(id: string): Promise<void> {
    const item = this.queuedPrompts.find((queued) => queued.id === id);
    if (!item) return;
    if (!item.rpc) {
      this.removeQueuedPrompt(item);
      this.postQueue();
      return;
    }

    const clearing = { beforeClear: this.queuedPrompts, sawEmpty: false };
    this.clearingQueue = clearing;
    this.rebuildingQueue = true;
    try {
      const previous = await this.rpc.request<RpcQueue>({ type: "clear_queue" });
      this.clearingQueue = undefined;
      if (this.disposed) return;

      // Keep copies in the host until Pi acknowledges replay, including when the run ends during clear_queue.
      const { queuedPrompts, held, replayOrder } = planClearedQueue(
        clearing.beforeClear,
        this.queuedPrompts,
        previous,
        { excludeId: item.id },
      );
      this.queuedPrompts = queuedPrompts;
      const errors: string[] = [];
      for (const original of replayOrder) {
        const queued = held.get(original.id);
        if (!queued) continue;
        if (this.disposed) return;
        const rpc = original.rpc!;
        if (rpc.kind === "steering" && !this.isStreaming) continue;
        try {
          await this.submitPrompt(queued, rpc.kind === "steering" ? "steer" : "follow_up", rpc.text);
        } catch (err) {
          errors.push(messageForError(err));
        }
      }
      if ([...held.values()].some((queued) => this.queuedPrompts.includes(queued))) {
        this.reportError(["Some prompts could not be restored to the pi queue and are still held in this tab.", ...errors].join(" "));
      }
    } finally {
      this.clearingQueue = undefined;
      this.rebuildingQueue = false;
      this.postQueue();
    }
  }

  private async abortRun(): Promise<void> {
    this.compactionGeneration++;
    const compactionItems = this.queuedPrompts.filter((item) => item.origin === "compaction");
    if (compactionItems.length > 0) {
      this.queuedPrompts = this.queuedPrompts.filter((item) => item.origin !== "compaction");
    }

    const ownClearing = !this.clearingQueue;
    const clearing = this.clearingQueue ?? { beforeClear: this.queuedPrompts, sawEmpty: false };
    if (ownClearing) this.clearingQueue = clearing;

    let cleared: RpcQueue | undefined;
    try {
      // Follow pi RPC Esc contract: clear_queue before abort, then restore queued items to the composer.
      cleared = await this.rpc.request<RpcQueue>({ type: "clear_queue" });
    } catch (err) {
      if (!this.disposed) this.reportError(err);
    } finally {
      if (ownClearing && this.clearingQueue === clearing) this.clearingQueue = undefined;
    }

    if (this.disposed) return;

    const { text, images, restoredIds } = collectRestoredDraft(
      [...clearing.beforeClear, ...compactionItems],
      cleared,
      { includeCompaction: true },
    );
    if (restoredIds.size > 0) {
      this.queuedPrompts = this.queuedPrompts.filter((item) => !restoredIds.has(item.id));
    }
    if (text || images.length > 0) {
      this.post({
        type: "restore_draft",
        text,
        ...(images.length > 0 ? { images } : {}),
      });
    }
    this.postQueue();

    await this.rpc.request({ type: "abort" });
  }

  private discardCompactionQueue(): void {
    this.compactionGeneration++;
    this.queuedPrompts = this.queuedPrompts.filter((item) => item.origin !== "compaction");
    this.postQueue();
  }

  private flushCompactionQueue(generation: number): void {
    void this.enqueueQueueOperation(async () => {
      while (!this.disposed && !this.isCompacting && !this.waitingForCompactionRetry && generation === this.compactionGeneration) {
        const item = this.queuedPrompts.find((queued) => queued.origin === "compaction");
        if (!item) return;
        await this.submitPrompt(item);
      }
    }).catch((err) => this.reportError(err));
  }

  private async requestStats(): Promise<SessionStats> {
    const request = ++this.sessionFileRequest;
    const stats = await this.rpc.request<SessionStats>({ type: "get_session_stats" });
    if (stats && "sessionFile" in stats) this.updateSessionFile(stats.sessionFile, request);
    return stats;
  }

  private async refreshStats(): Promise<void> {
    if (this.disposed || !this.webviewReady) return;
    try {
      const stats = await this.requestStats();
      if (stats) this.post({ type: "stats_update", stats });
    } catch {
      // Ignore transient stats errors during shutdown or startup
    }
  }

  private wireRpc(): void {
    this.rpc.on("stderr", (chunk: string) => {
      if (this.disposed) return;
      this.output.append(`[pi ${this.title}] ${chunk}`);
    });

    this.rpc.on("error", (err: Error) => {
      if (this.disposed) return;
      this.output.appendLine(`[pi ${this.title}] error: ${err.message}`);
      this.reportError(err);
    });

    this.rpc.on("exit", (code: number | null, signal: string | null) => {
      if (this.disposed) return;
      this.isStreaming = false;
      this.isCompacting = false;
      this.streamingVersion++;
      this.compactingVersion++;
      this.waitingForCompactionRetry = false;
      this.compactionGeneration++;
      this.queuedPrompts = [];
      this.postQueue();
      this.post({ type: "process_exit", code, signal });
      this.onChanged();
    });

    this.rpc.on("event", (event: Record<string, unknown>) => {
      if (this.disposed) return;
      const eventType = event.type;
      if (eventType === "queue_update") {
        const strings = (values: unknown) => Array.isArray(values)
          ? values.filter((value): value is string => typeof value === "string")
          : [];
        this.updateRpcQueue({ steering: strings(event.steering), followUp: strings(event.followUp) });
        return;
      }
      this.post({ type: "rpc_event", event });
      if (eventType === "agent_start" || eventType === "agent_settled") {
        this.isStreaming = eventType === "agent_start";
        this.streamingVersion++;
        this.onChanged();
        if (eventType === "agent_settled") {
          const failed = this.completionFailed;
          this.completionFailed = false;
          if (event.aborted !== true) void this.notifyCompletion(failed);
          this.postQueue();
          void this.refreshStats();
        }
        if (this.waitingForCompactionRetry) {
          this.waitingForCompactionRetry = false;
          if (event.aborted) this.discardCompactionQueue();
          else this.flushCompactionQueue(this.compactionGeneration);
        }
      } else if (eventType === "compaction_start") {
        this.isCompacting = true;
        this.compactingVersion++;
        this.compactionGeneration++;
        this.onChanged();
      } else if (eventType === "compaction_end") {
        this.isCompacting = false;
        this.compactingVersion++;
        this.waitingForCompactionRetry = false;
        this.onChanged();
        void this.refreshStats();
        if (event.aborted || event.errorMessage) {
          this.discardCompactionQueue();
          if (typeof event.errorMessage === "string" && event.errorMessage) {
            if (this.isStreaming) this.completionFailed = true;
            this.reportError(event.errorMessage);
          }
        } else {
          // Pi keeps isStreaming set during in-run retries. If a retry has yet to start, wait for its lifecycle event.
          this.waitingForCompactionRetry = event.willRetry === true && !this.isStreaming;
          if (!this.waitingForCompactionRetry) this.flushCompactionQueue(this.compactionGeneration);
        }
      } else if (eventType === "turn_end") {
        void this.refreshStats();
      } else if (eventType === "session_info_changed") {
        const name = typeof event.name === "string" ? event.name.trim() : "";
        if (name) this.setTitle(name);
        void this.refreshStats();
      } else if (eventType === "message_end") {
        const msg = event.message as Record<string, unknown> | undefined;
        if (msg?.role === "assistant") {
          this.completionFailed = msg.stopReason === "error" || msg.stopReason === "aborted";
        } else if (msg?.role === "user" && this.title === "New Session") {
          const text = typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter((b): b is { type: "text"; text: string } => b && b.type === "text")
                  .map((b) => b.text)
                  .join(" ")
              : "";
          if (text.trim()) this.setTitle(text);
        }
      }
    });

    this.rpc.on("extension_ui_request", (req: Record<string, unknown>) => {
      if (this.disposed) return;
      switch (req.method) {
        case "confirm":
        case "select":
        case "input":
        case "editor":
          this.enqueueDialog(req, req.method);
          break;
        default:
          void this.handleUiRequest(req).catch((err) => this.reportError(err));
      }
    });
  }

  private async handleUiRequest(req: Record<string, unknown>): Promise<void> {
    const method = typeof req.method === "string" ? req.method : "";

    switch (method) {
      case "notify": {
        const message = typeof req.message === "string" ? req.message : "";
        const notifyType = req.notifyType;
        if (notifyType === "info" && this.mcpProbe) {
          const servers = parseMcpStatusMessage(message);
          if (servers !== null) {
            this.mcpServers = servers;
            this.post({ type: "mcp_servers", servers });
            return;
          }
        }
        if (notifyType === "error") {
          await vscode.window.showErrorMessage(message);
        } else if (notifyType === "warning") {
          await vscode.window.showWarningMessage(message);
        } else {
          await vscode.window.showInformationMessage(message);
        }
        return;
      }

      case "setStatus": {
        const key = typeof req.statusKey === "string" ? req.statusKey : "";
        const text = typeof req.statusText === "string" ? req.statusText : undefined;
        if (!key || key === "bg") return;
        if (key === "subagents_data") {
          if (!text) {
            this.subagents = [];
          } else {
            try {
              const parsed = JSON.parse(text);
              this.subagents = Array.isArray(parsed) ? (parsed as SubagentItem[]) : [];
            } catch {
              this.subagents = [];
            }
          }
          this.post({ type: "subagents", agents: this.subagents });
          return;
        }
        if (text) {
          this.statuses.set(key, text);
        } else {
          this.statuses.delete(key);
        }
        this.post({ type: "statuses", statuses: this.getStatusesArray() });
        return;
      }

      case "setWidget": {
        const key = typeof req.widgetKey === "string" ? req.widgetKey : "";
        const lines = Array.isArray(req.widgetLines)
          ? req.widgetLines.filter((l): l is string => typeof l === "string")
          : undefined;
        const placement =
          req.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor";
        if (!key) return;
        if (key === "subagents") {
          // Rendered via dedicated Agents pill + popover from subagents_data
          return;
        }
        if (lines && lines.length > 0) {
          this.widgets.set(key, { key, lines, placement });
        } else {
          this.widgets.delete(key);
        }
        this.post({ type: "widgets", widgets: this.getWidgetsArray() });
        return;
      }

      case "setTitle": {
        const title = typeof req.title === "string" ? req.title : "";
        if (title) this.setTitle(title);
        return;
      }

      case "set_editor_text": {
        const text = typeof req.text === "string" ? req.text : "";
        this.post({ type: "set_editor_text", text });
        return;
      }

    }
  }

  private enqueueDialog(req: Record<string, unknown>, method: "confirm" | "select" | "input" | "editor"): void {
    if (typeof req.id !== "string" || !req.id) return;
    const id = req.id;
    const source = new vscode.CancellationTokenSource();
    let responded = false;
    const respond = (response: Record<string, unknown>) => {
      if (this.disposed || responded) return;
      responded = true;
      try {
        this.rpc.sendUiResponse({ id, ...response });
      } catch (err) {
        this.reportError(err);
      }
    };
    const timeout = typeof req.timeout === "number" && req.timeout > 0 && Number.isFinite(req.timeout)
      ? setTimeout(() => {
          source.cancel();
          respond({ cancelled: true });
        }, Math.min(req.timeout, 2_147_483_647))
      : undefined;
    this.dialogs.set(source, timeout);
    // Quick Pick and Input Box share the same UI across session tabs.
    SessionPanel.dialogQueue = SessionPanel.dialogQueue.then(async () => {
      if (this.disposed || source.token.isCancellationRequested) return;
      try {
        respond(await this.showDialog(req, method, source.token));
      } catch (err) {
        this.reportError(err);
        respond({ cancelled: true });
      }
    }).finally(() => {
      clearTimeout(timeout);
      this.dialogs.delete(source);
      source.dispose();
    }).catch((err) => this.reportError(err));
  }

  private async showDialog(
    req: Record<string, unknown>,
    method: "confirm" | "select" | "input" | "editor",
    token: vscode.CancellationToken,
  ): Promise<Record<string, unknown>> {
    const titles = { confirm: "Confirm", select: "Select", input: "Input", editor: "Edit" };
    const title = typeof req.title === "string" ? req.title : titles[method];
    if (method === "confirm") {
      const placeHolder = typeof req.message === "string" ? req.message : undefined;
      const picked = await vscode.window.showQuickPick(["Yes", "No"], { title, placeHolder }, token);
      return picked === undefined ? { cancelled: true } : { confirmed: picked === "Yes" };
    }
    if (method === "select") {
      const options = Array.isArray(req.options)
        ? req.options.filter((value): value is string => typeof value === "string")
        : [];
      const value = await vscode.window.showQuickPick(options, { title }, token);
      return value === undefined ? { cancelled: true } : { value };
    }
    const options = method === "editor"
      ? { title, value: typeof req.prefill === "string" ? req.prefill : undefined }
      : { title, placeHolder: typeof req.placeholder === "string" ? req.placeholder : undefined };
    const value = await vscode.window.showInputBox(options, token);
    return value === undefined ? { cancelled: true } : { value };
  }

  private wireWebview(): void {
    this.panel.webview.onDidReceiveMessage((msg: WebviewToHostMessage) => {
      void this.handleWebviewMessage(msg);
    });
  }

  private async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    if (this.disposed) return;
    try {
      switch (msg.type) {
        case "ready": {
          if (this.initialMessages) return;
          this.webviewReady = true;
          this.initialMessages = [];
          try {
            this.rpc.start();
            await this.sendInitialState();
          } finally {
            const buffered = this.initialMessages;
            this.initialMessages = undefined;
            for (const message of buffered) this.post(message);
            this.postQueue();
            this.persistMeta();
          }
          void this.refreshMcpServers();
          return;
        }
        case "refresh_mcp": {
          void this.refreshMcpServers();
          return;
        }
        case "mcp_action": {
          await this.handleMcpAction(msg.action, msg.serverName);
          return;
        }
        case "search_files": {
          if (typeof msg.query !== "string" || typeof msg.requestId !== "string") return;
          const files = await searchWorkspaceFiles(this.cwd, msg.query).catch(() => []);
          this.post({ type: "file_search_results", requestId: msg.requestId, files });
          return;
        }
        case "send": {
          await this.handleSend(msg);
          return;
        }
        case "abort": {
          if (this.aborting) return;
          this.aborting = true;
          try {
            await this.abortRun();
          } finally {
            this.aborting = false;
          }
          return;
        }
        case "cancel_steer": {
          const id = msg.id ?? this.legacyQueueIds[msg.index ?? -1];
          const item = this.queuedPrompts.find((queued) => queued.id === id);
          if (!item) return;
          if (item.origin === "compaction" && item !== this.queueSubmission?.item) {
            this.removeQueuedPrompt(item);
            this.postQueue();
          } else {
            await this.enqueueQueueOperation(() => this.cancelQueuedPrompt(item.id));
          }
          return;
        }
        case "set_model": {
          await this.enqueueConfigChange({ type: "set_model", provider: msg.provider, modelId: msg.modelId }, true);
          return;
        }
        case "set_thinking_level": {
          await this.enqueueConfigChange({ type: "set_thinking_level", level: msg.level });
          return;
        }
        case "compact": {
          await this.rpc.request({ type: "compact" });
          void this.refreshStats();
          return;
        }
        case "copy_text": {
          let ok = false;
          try {
            await vscode.env.clipboard.writeText(msg.text);
            ok = true;
          } catch (err) {
            if (msg.requestId === undefined) this.reportError(err);
          }
          if (msg.requestId !== undefined) this.post({ type: "copy_result", requestId: msg.requestId, ok });
          return;
        }
        case "save_markdown": {
          await this.saveMarkdown(msg.text);
          return;
        }
        case "open_file": {
          await this.handleOpenFile(msg.href);
          return;
        }
      }
    } catch (err) {
      this.reportError(err);
    }
  }

  private async saveMarkdown(text: string): Promise<void> {
    if (typeof text !== "string" || !text.trim()) return;
    const stem = `pi-answer-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    let fileName = `${stem}.md`;
    for (let suffix = 2; ; suffix++) {
      try {
        await fs.promises.writeFile(path.join(this.cwd, fileName), text, { flag: "wx" });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        fileName = `${stem}-${suffix}.md`;
      }
    }
    const action = await vscode.window.showInformationMessage(`Saved ${fileName}`, "Open");
    if (action === "Open") {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(path.join(this.cwd, fileName)));
    }
  }

  private getTargetViewColumn(): vscode.ViewColumn {
    const panelColumn = this.panel.viewColumn;
    const otherGroup = vscode.window.tabGroups.all.find(
      (group) => group.viewColumn !== panelColumn,
    );
    if (otherGroup) return otherGroup.viewColumn;
    return panelColumn === vscode.ViewColumn.One
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.One;
  }

  private async handleOpenFile(href: string): Promise<void> {
    if (typeof href !== "string" || !href.trim()) return;
    const workspaceDirs = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    const resolved = await resolveFileLink(href, [this.cwd, ...workspaceDirs]);
    if (!resolved) {
      void vscode.window.showWarningMessage(`File not found: ${href.slice(0, 200)}`);
      return;
    }

    const uri = vscode.Uri.file(resolved.resolvedPath);
    if (resolved.isDirectory) {
      await vscode.commands.executeCommand("revealInExplorer", uri);
      return;
    }

    const viewColumn = this.getTargetViewColumn();
    if (resolved.startLine !== undefined) {
      const doc = await vscode.workspace.openTextDocument(uri);
      const maxLine = Math.max(1, doc.lineCount);
      const startLineIdx = Math.min(resolved.startLine, maxLine) - 1;
      const startLineText = doc.lineAt(startLineIdx);
      const startColIdx = resolved.startCol !== undefined
        ? Math.min(Math.max(0, resolved.startCol - 1), startLineText.text.length)
        : 0;
      const startPos = new vscode.Position(startLineIdx, startColIdx);

      let endPos = startPos;
      if (resolved.endLine !== undefined) {
        const endLineIdx = Math.min(resolved.endLine, maxLine) - 1;
        const endLineText = doc.lineAt(endLineIdx);
        const endColIdx = resolved.endCol !== undefined
          ? Math.min(Math.max(0, resolved.endCol - 1), endLineText.text.length)
          : endLineText.text.length;
        endPos = new vscode.Position(endLineIdx, endColIdx);
      }

      await vscode.window.showTextDocument(doc, {
        viewColumn,
        selection: new vscode.Range(startPos, endPos),
        preview: true,
      });
      return;
    }

    await vscode.commands.executeCommand("vscode.open", uri, {
      viewColumn,
      preview: true,
    });
  }

    private async handleSend(msg: Extract<WebviewToHostMessage, { type: "send" }>): Promise<void> {
    let error: string | undefined;
    try {
      const text = msg.message.trim();
      const images = Array.isArray(msg.images) && msg.images.length > 0 ? msg.images : undefined;
      if (!text && !images) throw new Error("Enter a message or attach an image.");
      const item: QueuedPrompt = { id: crypto.randomUUID(), text, images, origin: "compaction" };
      const queueForCompaction = () => {
        if (!this.isCompacting && !this.waitingForCompactionRetry) return false;
        this.queuedPrompts.push(item);
        this.postQueue();
        return true;
      };
      if (!queueForCompaction()) {
        await this.enqueueQueueOperation(async () => {
          if (!queueForCompaction()) await this.submitPrompt(item);
        });
      }
    } catch (err) {
      error = messageForError(err);
    }
    if (msg.clientId !== undefined) {
      this.post({ type: "send_result", clientId: msg.clientId, ok: error === undefined, error });
    } else if (error !== undefined) {
      this.reportError(error);
    }
  }

  private stateSnapshot(applyFlags = false): Promise<RpcSessionState> {
    const streamingVersion = this.streamingVersion;
    const compactingVersion = this.compactingVersion;
    const request = ++this.sessionFileRequest;
    return this.rpc.request<RpcSessionState>({ type: "get_state" }).then((state) => {
      if (this.disposed) return state;
      this.updateSessionFile(state.sessionFile, request);
      if (applyFlags) {
        if (this.streamingVersion === streamingVersion) this.isStreaming = state.isStreaming;
        if (this.compactingVersion === compactingVersion) this.isCompacting = Boolean(state.isCompacting);
        this.onChanged();
      }
      return { ...state, model: publicModel(state.model), sessionFile: this.sessionFile };
    });
  }

  private enqueueConfigChange(command: Record<string, unknown>, refreshThinkingLevels = false): Promise<void> {
    const next = this.configQueue.then(async () => {
      if (this.disposed) return;
      await this.rpc.request(command);
      const [state, levels] = await Promise.all([
        this.stateSnapshot(),
        refreshThinkingLevels
          ? this.rpc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" })
          : undefined,
      ]);
      this.post({
        type: "state_update",
        state: { ...state, isStreaming: this.isStreaming, isCompacting: this.isCompacting },
        thinkingLevels: levels?.levels,
      });
      if (refreshThinkingLevels) void this.refreshStats();
    });
    this.configQueue = next.catch(() => {});
    return next;
  }

  private refreshMcpServers(): Promise<void> {
    if (!this.mcpAvailable || this.disposed) return Promise.resolve();
    // The built-in status command can wait for server startup before sending its notification.
    return this.mcpProbe ??= this.rpc.request({ type: "prompt", message: "/mcp" }, null)
      .then(() => {}, () => {})
      .finally(() => { this.mcpProbe = undefined; });
  }

  private async handleMcpAction(action: McpAction, serverName: string): Promise<void> {
    if (this.mcpActions.has(serverName)) return;
    try {
      const known = this.mcpServers.some((server) => server.name === serverName);
      if (!this.mcpAvailable || (action !== "login" && action !== "reconnect") ||
          typeof serverName !== "string" || /[\s\x00-\x1f\x7f]/.test(serverName) ||
          (!known && !/^[A-Za-z0-9._-]+$/.test(serverName))) {
        throw new Error("Invalid MCP server action.");
      }
      this.mcpActions.add(serverName);
      try {
        // Sign-in can wait for user input in the browser or in a VS Code dialog.
        await this.rpc.request({ type: "prompt", message: `/mcp ${action} ${serverName}` }, null);
      } finally {
        // An existing probe may have captured the state before the action completed.
        await this.mcpProbe;
        await this.refreshMcpServers();
      }
    } catch (err) {
      if (!this.disposed) void vscode.window.showErrorMessage(messageForError(err));
    } finally {
      this.mcpActions.delete(serverName);
      this.post({ type: "mcp_action_result", serverName });
    }
  }

  private async sendInitialState(): Promise<void> {
    const titleBeforeInit = this.title;
    const [state, messagesRes, modelsRes, thinkingRes, enabledPatterns, stats, commandsRes] = await Promise.all([
      this.stateSnapshot(true),
      this.rpc.request<{ messages: AgentMessage[] }>({ type: "get_messages" }),
      this.rpc.request<{ models: PiModel[] }>({ type: "get_available_models" }),
      this.rpc.request<{ levels: string[] }>({ type: "get_available_thinking_levels" }),
      readEnabledModelPatterns(),
      this.requestStats().catch(() => undefined),
      this.rpc.request<{ commands: RpcCommand[] }>({ type: "get_commands" }).catch(() => undefined),
    ]);

    const commands = Array.isArray(commandsRes?.commands) ? commandsRes.commands : [];
    // Without the registered built-in, a prompt starting with /mcp could reach the model.
    this.mcpAvailable = commands.some((command) =>
      command.source === "extension" && command.name === "mcp" && command.sourceInfo?.path === "builtin:mcp");
    if (!this.mcpAvailable) this.mcpServers = [];
    const skills = commands
      .filter((command) => command.source === "skill" && command.name.startsWith("skill:") && command.name.length > 6)
      .map(({ name: command, description }) => ({ name: command.slice(6), command, description }));

    if (this.title === titleBeforeInit && state.sessionName?.trim()) this.setTitle(state.sessionName);
    const models = (modelsRes.models ?? []).map(publicModel).filter((model) => model !== undefined);
    this.post({
      type: "init",
      state: { ...state, sessionFile: this.sessionFile },
      messages: messagesRes.messages ?? [],
      models: filterModelsByPatterns(models, enabledPatterns, state.model),
      thinkingLevels: thinkingRes.levels ?? [],
      statuses: this.getStatusesArray(),
      widgets: this.getWidgetsArray(),
      subagents: this.subagents,
      skills,
      stats,
    });
  }

  dispose(): void {
    void this.disposeAsync();
  }

  disposeAsync(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      for (const [source, timeout] of this.dialogs) {
        clearTimeout(timeout);
        source.cancel();
      }
      const shutdown = this.rpc.disposeAsync();
      this.onDisposed(this);
      return shutdown;
    }
    return this.rpc.disposeAsync();
  }
}

export class SessionTabManager {
  private readonly panels = new Set<SessionPanel>();
  private readonly closing = new Set<Promise<void>>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly output: vscode.OutputChannel,
    private readonly onChanged: () => void,
  ) {}

  getLiveSessions(): LiveSessionSummary[] {
    return Array.from(this.panels).map((p) => p.getSummary());
  }

  openNewSession(cwd: string): SessionPanel {
    return this.createPanel(cwd, undefined, "New Session");
  }

  private findOpenSession(file: string): SessionPanel | undefined {
    return [...this.panels].find((panel) => {
      const current = panel.getSessionFile();
      return current && (existingSessionFile(current) ?? current) === file;
    });
  }

  openExistingSession(cwd: string, sessionFile: string, title?: string): SessionPanel | undefined {
    const absolute = path.resolve(cwd, sessionFile);
    const canonical = existingSessionFile(absolute);
    const existing = this.findOpenSession(canonical ?? absolute);
    if (existing) {
      existing.reveal();
      return existing;
    }
    if (!canonical) {
      void Promise.resolve(vscode.window.showWarningMessage("The saved Pi session file is unavailable.")).catch(() => {});
      return undefined;
    }
    return this.createPanel(cwd, canonical, title || "Session");
  }

  restorePanel(
    webviewPanel: vscode.WebviewPanel,
    rawState: unknown,
    fallbackCwd: string,
  ): SessionPanel {
    const saved =
      rawState && typeof rawState === "object"
        ? (rawState as { sessionFile?: unknown; cwd?: unknown; title?: unknown })
        : {};
    const cwd = isDirectory(saved.cwd) ? saved.cwd : fallbackCwd;
    const rawFile = typeof saved.sessionFile === "string" && saved.sessionFile
      ? path.resolve(cwd, saved.sessionFile)
      : undefined;
    const sessionFile = rawFile ? existingSessionFile(rawFile) : undefined;
    if (rawFile) {
      const existing = this.findOpenSession(sessionFile ?? rawFile);
      if (existing) {
        webviewPanel.dispose();
        existing.reveal();
        return existing;
      }
      if (!sessionFile) {
        void Promise.resolve(vscode.window.showWarningMessage(
          "The saved Pi session file is unavailable. Opened a new session.",
        )).catch(() => {});
        return this.createPanel(cwd, undefined, "New Session", webviewPanel);
      }
    }
    const title = typeof saved.title === "string" && saved.title.trim()
      ? saved.title.trim()
      : sessionFile ? "Session" : "New Session";
    return this.createPanel(cwd, sessionFile, title, webviewPanel);
  }

  private createPanel(
    cwd: string,
    sessionFile: string | undefined,
    title: string,
    existingPanel?: vscode.WebviewPanel,
  ): SessionPanel {
    const panel = new SessionPanel(
      this.extensionUri,
      cwd,
      sessionFile,
      title,
      this.output,
      () => this.onChanged(),
      (disposed) => {
        this.panels.delete(disposed);
        const shutdown = disposed.disposeAsync();
        this.closing.add(shutdown);
        void shutdown.then(() => this.closing.delete(shutdown), () => this.closing.delete(shutdown));
        this.onChanged();
      },
      existingPanel,
    );
    this.panels.add(panel);
    this.onChanged();
    return panel;
  }

  async disposeAll(): Promise<void> {
    for (const panel of this.panels) {
      panel.dispose();
      panel.panel.dispose();
    }
    await Promise.allSettled(this.closing);
  }
}
