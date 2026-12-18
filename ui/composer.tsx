import { attachLightDismissFallback } from "./dialog";
import { useHostBridge, useViewActive, type ResolvedHostFiles } from "./host";
import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { McpAction, McpServerItem, PiModel, SessionStats, SubagentItem } from "../shared/protocol";
import { formatFileSize } from "./attachments";
import { findSkillTrigger } from "./autocomplete";
import { AutocompletePopup, useComposerAutocomplete } from "./composer-autocomplete";
import {
  canSubmit, formatCost, formatElapsed, formatTokens, getContextTone, shortModelName,
  type WebviewSessionState,
} from "../shared/session-state";

function SendIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 13V3M8 3L3.75 7.25M8 3L12.25 7.25"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function SteerIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 13V9C4 6.8 5.8 5 8 5H12.5M12.5 5L9.5 2M12.5 5L9.5 8"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.8" fill="currentColor" />
    </svg>
  );
}

function ArchiveIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="3" rx="0.75" stroke="currentColor" stroke-width="1.35" />
      <path d="M3 5.5v7.25a.75.75 0 0 0 .75.75h8.5a.75.75 0 0 0 .75-.75V5.5" stroke="currentColor" stroke-width="1.35" />
      <path d="M6.25 8.5h3.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 3.25V12.75M3.25 8H12.75"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
      />
    </svg>
  );
}

export function FileIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 2.25h5.25L12.5 5.5v8.25a.75.75 0 0 1-.75.75H4.25a.75.75 0 0 1-.75-.75V3a.75.75 0 0 1 .5-.75Z"
        stroke="currentColor"
        stroke-width="1.3"
        stroke-linejoin="round"
      />
      <path d="M9 2.5V5.75H12.25" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
    </svg>
  );
}

export function CloseIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 4L12 12M12 4L4 12"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
      />
    </svg>
  );
}

function ContextRingIcon({ percent }: { percent: number | null | undefined }) {
  const r = 6.5;
  const circ = 2 * Math.PI * r;
  const clamped =
    percent === null || percent === undefined ? 0 : Math.max(0, Math.min(100, percent));
  const offset = circ * (1 - clamped / 100);
  const tone = getContextTone(percent);

  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <circle
        cx="9"
        cy="9"
        r={r}
        class="context-ring-track"
        stroke-width="2"
      />
      {clamped > 0 && (
        <circle
          cx="9"
          cy="9"
          r={r}
          class={`context-ring-fill context-${tone}`}
          stroke-width="2"
          stroke-dasharray={circ}
          stroke-dashoffset={offset}
          stroke-linecap="round"
          transform="rotate(-90 9 9)"
        />
      )}
    </svg>
  );
}

const supportsFieldSizing =
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

function supportsPopover(): boolean {
  return typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
}

function supportsAnchorPositioning(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("position-area", "block-start");
}

function clearPopoverFallbackStyles(popoverEl: HTMLElement): void {
  popoverEl.style.removeProperty("position");
  popoverEl.style.removeProperty("inset");
  popoverEl.style.removeProperty("left");
  popoverEl.style.removeProperty("right");
  popoverEl.style.removeProperty("top");
  popoverEl.style.removeProperty("bottom");
  popoverEl.style.removeProperty("margin");
  popoverEl.style.removeProperty("max-height");
}

function positionPopoverFallback(triggerEl: HTMLElement | null, popoverEl: HTMLElement): void {
  if ((supportsAnchorPositioning() && supportsPopover()) || !triggerEl) return;
  const margin = 8;
  const gap = 6;
  const rect = triggerEl.getBoundingClientRect();
  popoverEl.style.position = "fixed";
  popoverEl.style.inset = "auto";
  popoverEl.style.margin = "0";
  const popRect = popoverEl.getBoundingClientRect();
  const width = popRect.width || 260;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  const left = Math.max(margin, Math.min(rect.left, maxLeft));
  const spaceAbove = rect.top - gap - margin;
  const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
  const clampMaxHeight = (available: number) => `${Math.max(120, Math.min(380, Math.floor(available)))}px`;
  if (spaceAbove < 120 && spaceBelow > spaceAbove) {
    popoverEl.style.top = `${Math.max(margin, Math.min(window.innerHeight - margin - 40, rect.bottom + gap))}px`;
    popoverEl.style.bottom = "auto";
    popoverEl.style.maxHeight = clampMaxHeight(spaceBelow);
  } else {
    popoverEl.style.top = "auto";
    popoverEl.style.bottom = `${Math.max(margin, window.innerHeight - rect.top + gap)}px`;
    popoverEl.style.maxHeight = clampMaxHeight(spaceAbove);
  }
  popoverEl.style.left = `${left}px`;
  popoverEl.style.right = "auto";
}

function computeContextUsage(stats: SessionStats | null, postCompactTokens: number | null) {
  const cu = stats?.contextUsage;
  const windowSize = cu?.contextWindow ?? 0;
  const realTokens = cu?.tokens ?? null;
  const isEstimated = realTokens === null && postCompactTokens !== null && windowSize > 0;
  const tokensUsed = realTokens ?? (isEstimated ? postCompactTokens : null);
  const percent = cu?.percent ?? (isEstimated && windowSize > 0 ? (postCompactTokens / windowSize) * 100 : null);
  const approxPrefix = isEstimated ? "~" : "";
  return { windowSize, realTokens, isEstimated, tokensUsed, percent, approxPrefix };
}

function ContextPopover({
  id,
  dialogRef,
  anchorName,
  stats,
  postCompactTokens,
  isBusy,
  onCompact,
  onClose,
}: {
  id: string;
  dialogRef: RefObject<HTMLDialogElement>;
  anchorName: string;
  stats: SessionStats | null;
  postCompactTokens: number | null;
  isBusy: boolean;
  onCompact: () => void;
  onClose: () => void;
}) {
  const { windowSize, realTokens, tokensUsed, percent, approxPrefix } = computeContextUsage(stats, postCompactTokens);
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const tone = getContextTone(percent);
  const remaining =
    tokensUsed !== null && windowSize > 0 ? Math.max(0, windowSize - tokensUsed) : null;
  const isFreshEmpty = tokensUsed === null && (stats?.totalMessages ?? 0) === 0;

  const t = stats?.tokens;
  const totalInput = t ? t.input + t.cacheRead + t.cacheWrite : 0;
  const cacheHitPct =
    t && totalInput > 0 && t.cacheRead > 0 ? Math.round((t.cacheRead / totalInput) * 100) : null;
  const canCompact = !isBusy && realTokens !== null && realTokens > 0;

  return (
    <dialog id={id} ref={dialogRef} class="popover-menu context-popover" aria-label="Context usage" style={{ positionAnchor: anchorName } as Record<string, string>} {...({ popover: "auto" } as Record<string, unknown>)}>
      <div class="agents-header">
        <div class="agents-header-title">
          <span>Context</span>
          <span class={`context-pct context-${tone}`}>
            {percent !== null ? `${approxPrefix}${Math.round(percent)}%` : isFreshEmpty ? "0%" : "?"}
          </span>
        </div>
        <button
          type="button"
          class="agents-close"
          title="Close"
          aria-label="Close"
          onClick={onClose}
        >
          <CloseIcon size={12} />
        </button>
      </div>

      <div class="context-body">
        <progress
          class={`context-progress context-${tone}`}
          value={clamped}
          max={100}
          aria-label="Context usage"
          aria-valuetext={
            percent !== null
              ? `${approxPrefix}${Math.round(percent)}%`
              : isFreshEmpty
                ? "0%"
                : "Unknown"
          }
        />

        <div class="context-window-row">
          <span>
            {tokensUsed !== null
              ? `${approxPrefix}${formatTokens(tokensUsed)} / ${windowSize > 0 ? formatTokens(windowSize) : "?"}`
              : windowSize > 0
                ? `${isFreshEmpty ? "0" : "?"} / ${formatTokens(windowSize)}`
                : "No usage yet"}
          </span>
          {remaining !== null && (
            <span class="context-muted">{approxPrefix}{formatTokens(remaining)} left</span>
          )}
        </div>

        {t && (
          <div class="context-grid">
            <div class="context-kv">
              <span class="context-k">Input</span>
              <span class="context-v">{formatTokens(t.input)}</span>
            </div>
            <div class="context-kv">
              <span class="context-k">Output</span>
              <span class="context-v">{formatTokens(t.output)}</span>
            </div>
            {t.cacheRead > 0 && (
              <div class="context-kv">
                <span class="context-k">Cache read</span>
                <span class="context-v">
                  {formatTokens(t.cacheRead)}
                  {cacheHitPct !== null ? ` (${cacheHitPct}%)` : ""}
                </span>
              </div>
            )}
            {t.cacheWrite > 0 && (
              <div class="context-kv">
                <span class="context-k">Cache write</span>
                <span class="context-v">{formatTokens(t.cacheWrite)}</span>
              </div>
            )}
            <div class="context-kv">
              <span class="context-k">Session total</span>
              <span class="context-v">{formatTokens(t.total)}</span>
            </div>
            <div class="context-kv">
              <span class="context-k">Turns / tools</span>
              <span class="context-v">
                {stats.userMessages} / {stats.toolCalls}
              </span>
            </div>
            {stats.cost > 0 && (
              <div class="context-kv">
                <span class="context-k">Cost</span>
                <span class="context-v">{formatCost(stats.cost)}</span>
              </div>
            )}
          </div>
        )}
      </div>

      <div class="context-footer">
        <button
          type="button"
          class="context-compact-btn"
          disabled={!canCompact}
          onClick={onCompact}
        >
          Compact context
        </button>
      </div>
    </dialog>
  );
}

function AgentsPopover({
  id,
  dialogRef,
  anchorName,
  open,
  agents,
  onClose,
}: {
  id: string;
  dialogRef: RefObject<HTMLDialogElement>;
  anchorName: string;
  open: boolean;
  agents: SubagentItem[];
  onClose: () => void;
}) {
  const viewActive = useViewActive();
  const hasRunning = agents.some((a) => a.status === "running" || a.status === "starting");
  const ticking = open && viewActive && hasRunning;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  const runningCount = agents.filter((a) => a.status === "running" || a.status === "starting").length;
  const idleCount = agents.filter((a) => a.status === "idle").length;
  const stoppedCount = agents.filter((a) => a.status === "stopped").length;

  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(`${runningCount} running`);
  if (idleCount > 0) summaryParts.push(`${idleCount} idle`);
  if (stoppedCount > 0) summaryParts.push(`${stoppedCount} stopped`);

  const statusRank = (s: SubagentItem["status"]) =>
    s === "running" || s === "starting" ? 0 : s === "idle" ? 1 : 2;
  const sortedAgents = agents.toSorted(
    (a, b) => statusRank(a.status) - statusRank(b.status) || a.startedAt - b.startedAt,
  );

  return (
    <dialog id={id} ref={dialogRef} class="popover-menu agents-popover" aria-label="Subagents" style={{ positionAnchor: anchorName } as Record<string, string>} {...({ popover: "auto" } as Record<string, unknown>)}>
      <div class="agents-header">
        <div class="agents-header-title">
          <span>Agents</span>
          <span class="agents-header-sub">{summaryParts.join(", ")}</span>
        </div>
        <button
          type="button"
          class="agents-close"
          title="Close"
          aria-label="Close"
          onClick={onClose}
        >
          <CloseIcon size={12} />
        </button>
      </div>

      <div class="agents-list">
        {sortedAgents.map((a) => {
          const isActive = a.status === "running" || a.status === "starting";
          const isStopped = a.status === "stopped";
          const dotClass = isActive ? "dot-running" : isStopped ? "dot-idle" : "dot-done";
          const elapsedMs =
            (a.activeMs || 0) + (a.runStartedAt ? Math.max(0, now - a.runStartedAt) : 0);
          const metaParts: string[] = [shortModelName(a.model)];
          if (a.tokens > 0) metaParts.push(`${formatTokens(a.tokens)} tok`);
          if (elapsedMs > 0 || isActive) metaParts.push(formatElapsed(elapsedMs));

          return (
            <div class={`agent-row ${isStopped ? "agent-row-stopped" : ""}`} key={a.ref}>
              <span class={`tool-dot ${dotClass}`} />
              <div class="agent-info">
                <div class="agent-top">
                  <span class="agent-name">{a.name}</span>
                  <span class="agent-ref">{a.ref}</span>
                </div>
                <div class="agent-meta">{metaParts.join(" · ")}</div>
              </div>
            </div>
          );
        })}
      </div>
    </dialog>
  );
}

const MCP_STATE_LABELS: Record<McpServerItem["state"], string> = {
  connected: "connected",
  "needs-auth": "needs login",
  failed: "failed",
  starting: "starting",
  disabled: "disabled",
  disconnected: "disconnected",
};

const MCP_STATE_DOTS: Record<McpServerItem["state"], string> = {
  connected: "dot-done",
  "needs-auth": "dot-warning",
  failed: "dot-error",
  starting: "dot-running",
  disabled: "dot-idle",
  disconnected: "dot-idle",
};

function McpPopover({ id, dialogRef, anchorName, servers, summary, busy, onRefresh, onAction, onClose }: {
  id: string;
  dialogRef: RefObject<HTMLDialogElement>;
  anchorName: string;
  servers: McpServerItem[];
  summary: string;
  busy: ReadonlySet<string>;
  onRefresh: () => void;
  onAction: (action: McpAction, serverName: string) => void;
  onClose: () => void;
}) {
  return (
    <dialog id={id} ref={dialogRef} class="popover-menu agents-popover" aria-label="MCP servers" style={{ positionAnchor: anchorName } as Record<string, string>} {...({ popover: "auto" } as Record<string, unknown>)}>
      <div class="agents-header">
        <div class="agents-header-title">
          <span>MCP</span>
          <span class="agents-header-sub">{summary}</span>
        </div>
        <div class="mcp-header-actions">
          <button type="button" class="agents-close" title="Refresh" aria-label="Refresh MCP servers" onClick={onRefresh}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M13.5 2.5v4h-4M13.3 6.5a5.5 5.5 0 1 0 0 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button type="button" class="agents-close" title="Close" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
      </div>
      <div class="agents-list">
        {servers.map(({ name, state, exposure, toolCount, error }) => {
          const action = state === "needs-auth" ? "login" : "reconnect";
          const actionLabel = action === "login" ? "Login" : "Reconnect";
          const isBusy = busy.has(name);
          const meta = [MCP_STATE_LABELS[state]];
          if (state === "connected" && toolCount !== undefined) meta.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
          meta.push(exposure);
          return (
            <div class="agent-row" key={name}>
              <span class={`tool-dot ${MCP_STATE_DOTS[state]}`} aria-hidden="true" />
              <div class="agent-info">
                <span class="agent-name" title={name}>{name}</span>
                <div class="agent-meta">{meta.join(" · ")}</div>
                {state === "failed" && error && <div class="agent-meta mcp-error">{error}</div>}
              </div>
              {state !== "disabled" && (
                <button
                  type="button"
                  class="pill-btn mcp-action"
                  disabled={isBusy}
                  aria-label={`${isBusy ? (action === "login" ? "Signing in to" : "Reconnecting to") : actionLabel} ${name}`}
                  onClick={() => onAction(action, name)}
                >
                  {isBusy ? "..." : actionLabel}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </dialog>
  );
}

export interface ImagePreview {
  src: string;
  trigger: HTMLElement;
}

export type OpenImagePreview = (src: string, trigger: HTMLElement) => void;

export function PreviewableImage({ src, alt, class: className, lazy, onPreview }: {
  src: string;
  alt: string;
  class?: string;
  lazy?: boolean;
  onPreview: OpenImagePreview;
}) {
  return (
    <button
      type="button"
      class="image-preview-btn"
      aria-label={`Preview ${alt}`}
      onClick={(ev) => onPreview(src, ev.currentTarget)}
    >
      <img
        src={src}
        alt={alt}
        class={className}
        loading={lazy ? "lazy" : undefined}
        decoding={lazy ? "async" : undefined}
      />
    </button>
  );
}

function ImageLightbox({ preview, onClose, fallbackFocus }: {
  preview: ImagePreview;
  onClose: () => void;
  fallbackFocus: RefObject<HTMLTextAreaElement>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const detachFallback = attachLightDismissFallback(dialog);
    return () => {
      detachFallback();
      if (dialog.open) dialog.close();
      if (!preview.trigger.isConnected) fallbackFocus.current?.focus();
    };
  }, [preview, fallbackFocus]);

  return (
    <dialog
      ref={dialogRef}
      class="lightbox"
      aria-label="Image preview"
      {...({ closedby: "any" } as Record<string, unknown>)}
      onClose={onClose}
    >
      <div class="lightbox-frame">
        <img src={preview.src} class="lightbox-img" alt="Preview" />
        <button
          type="button"
          class="lightbox-close"
          title="Close (Esc)"
          aria-label="Close preview"
          autoFocus
          onClick={() => dialogRef.current?.close()}
        >
          <CloseIcon size={14} />
        </button>
      </div>
    </dialog>
  );
}

type Menu = "context" | "agents" | "mcp" | "model";

let nextComposerUid = 0;

export function Composer({ state, setDraftText, addFiles, addResolvedFiles, removeImage, removeFile, onSubmit, onMcpAction, previewImage, onPreviewImage, onClosePreview, draftMode = false }: {
  state: WebviewSessionState;
  setDraftText: (text: string) => void;
  addFiles: (files: Iterable<File>) => Promise<void>;
  addResolvedFiles: (pending: Promise<ResolvedHostFiles>) => Promise<void>;
  removeImage: (id: string) => void;
  removeFile: (id: string) => void;
  onSubmit: () => void;
  onMcpAction: (action: McpAction, serverName: string) => void;
  previewImage: ImagePreview | null;
  onPreviewImage: OpenImagePreview;
  onClosePreview: () => void;
  draftMode?: boolean;
}) {
  const host = useHostBridge();
  const {
    loaded, isStreaming, isCompacting, queuedPrompts, models, thinkingLevels, currentModel, thinkingLevel,
    statuses, widgets, subagents, backgroundTasks, mcpServers, mcpBusy, skills, stats, postCompactTokens,
    exited, errorMsg, lifecycle, archiveReason, editorFocusRequest,
    draft: { text: input, images: pendingImages, files: pendingFiles },
  } = state;
  const [isDragOver, setIsDragOver] = useState(false);
  const [openMenu, setOpenMenu] = useState<Menu | null>(null);
  const [composing, setComposing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [uid] = useState(() => `pi-c${++nextComposerUid}`);
  const inputId = `${uid}-input`;
  const suggestionsId = `${uid}-suggestions`;
  const thinkingId = `${uid}-thinking`;
  const archiveTitleId = `${uid}-archive-title`;
  const contextMenuId = `${uid}-context-menu`;
  const modelMenuId = `${uid}-model-menu`;
  const mcpMenuId = `${uid}-mcp-menu`;
  const agentsMenuId = `${uid}-agents-menu`;
  const contextAnchor = `--pi-ctx-${uid}`;
  const modelAnchor = `--pi-model-${uid}`;
  const mcpAnchor = `--pi-mcp-${uid}`;
  const agentsAnchor = `--pi-agents-${uid}`;

  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const cancelArchiveRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const contextPopoverRef = useRef<HTMLDialogElement>(null);
  const modelPopoverRef = useRef<HTMLDialogElement>(null);
  const mcpPopoverRef = useRef<HTMLDialogElement>(null);
  const agentsPopoverRef = useRef<HTMLDialogElement>(null);
  const contextTriggerRef = useRef<HTMLButtonElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const mcpTriggerRef = useRef<HTMLButtonElement>(null);
  const agentsTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setArchiving(false);
    setReopening(false);
  }, [lifecycle, errorMsg, exited]);
  useLayoutEffect(() => {
    if (lifecycle === "archived") setOpenMenu(null);
  }, [lifecycle]);
  const touch = matchMedia("(pointer: coarse)").matches;
  const [compactPlaceholder, setCompactPlaceholder] = useState(() => matchMedia("(max-width: 600px)").matches);
  useEffect(() => {
    const query = matchMedia("(max-width: 600px)");
    const update = () => setCompactPlaceholder(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const autocomplete = useComposerAutocomplete(input, skills, Boolean(openMenu || previewImage || composing || exited || lifecycle === "archived"), suggestionsId);
  const completionCaret = useRef<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pasteFallbackTimer = useRef<number | null>(null);
  const clearPasteFallback = () => {
    if (pasteFallbackTimer.current !== null) {
      window.clearTimeout(pasteFallbackTimer.current);
      pasteFallbackTimer.current = null;
    }
  };
  useEffect(() => clearPasteFallback, []);

  const getMenuElements = (menu: Menu): { popover: HTMLDialogElement | null; trigger: HTMLButtonElement | null } => {
    switch (menu) {
      case "context": return { popover: contextPopoverRef.current, trigger: contextTriggerRef.current };
      case "model": return { popover: modelPopoverRef.current, trigger: modelTriggerRef.current };
      case "mcp": return { popover: mcpPopoverRef.current, trigger: mcpTriggerRef.current };
      case "agents": return { popover: agentsPopoverRef.current, trigger: agentsTriggerRef.current };
    }
  };

  const hidePopoverSafe = (popover: HTMLDialogElement | null) => {
    if (!popover) return;
    if (!supportsPopover()) {
      popover.classList.remove("is-open-fallback");
      clearPopoverFallbackStyles(popover);
      return;
    }
    try {
      if (popover.matches(":popover-open")) popover.hidePopover();
    } catch {
      // Ignore environments without :popover-open support.
    }
  };

  const handleFallbackTriggerClick = (menu: Menu) => {
    if (supportsPopover()) return;
    if (openMenu === menu) {
      closeMenu(true);
      return;
    }
    closeAutocompleteRef.current();
    if (menu === "mcp") refreshMcpRef.current();
    setOpenMenu(menu);
  };

  const closeMenu = (restoreFocus = true) => {
    const current = openMenu;
    setOpenMenu(null);
    const { popover, trigger } = current ? getMenuElements(current) : { popover: null, trigger: null };
    hidePopoverSafe(popover);
    if (!restoreFocus) return;
    if (trigger?.isConnected) trigger.focus();
    else inputRef.current?.focus();
  };

  const refreshMcp = () => host.send({ type: "refresh_mcp" });
  const closeAutocompleteRef = useRef(autocomplete.close);
  closeAutocompleteRef.current = autocomplete.close;
  const refreshMcpRef = useRef(refreshMcp);
  refreshMcpRef.current = refreshMcp;

  const hasContextMenu = !draftMode && lifecycle !== "archived";
  const hasModelMenu = lifecycle !== "archived";
  const hasMcpMenu = mcpServers.length > 0 && lifecycle !== "archived";
  const hasAgentsMenu = subagents.length > 0 && lifecycle !== "archived";

  useEffect(() => {
    if (!supportsPopover()) return;
    const entries: Array<{ menu: Menu; popover: HTMLDialogElement | null; trigger: HTMLButtonElement | null }> = [
      { menu: "context", popover: contextPopoverRef.current, trigger: contextTriggerRef.current },
      { menu: "model", popover: modelPopoverRef.current, trigger: modelTriggerRef.current },
      { menu: "mcp", popover: mcpPopoverRef.current, trigger: mcpTriggerRef.current },
      { menu: "agents", popover: agentsPopoverRef.current, trigger: agentsTriggerRef.current },
    ];
    const cleanups: Array<() => void> = [];
    for (const { menu, popover, trigger } of entries) {
      if (!popover) continue;
      const onBeforeToggle = (ev: Event) => {
        const next = (ev as ToggleEvent).newState;
        if (next === "open") {
          closeAutocompleteRef.current();
          if (menu === "mcp") refreshMcpRef.current();
          setOpenMenu(menu);
        }
      };
      const onToggle = (ev: Event) => {
        const next = (ev as ToggleEvent).newState;
        if (next === "open") {
          setOpenMenu(menu);
          positionPopoverFallback(trigger, popover);
        } else {
          clearPopoverFallbackStyles(popover);
          setOpenMenu((prev) => (prev === menu ? null : prev));
        }
      };
      popover.addEventListener("beforetoggle", onBeforeToggle);
      popover.addEventListener("toggle", onToggle);
      cleanups.push(() => {
        popover.removeEventListener("beforetoggle", onBeforeToggle);
        popover.removeEventListener("toggle", onToggle);
      });
    }
    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  }, [hasContextMenu, hasModelMenu, hasMcpMenu, hasAgentsMenu]);

  useLayoutEffect(() => {
    const nativePopover = supportsPopover();
    if (!nativePopover) {
      const entries: Array<{ menu: Menu; popover: HTMLDialogElement | null }> = [
        { menu: "context", popover: contextPopoverRef.current },
        { menu: "model", popover: modelPopoverRef.current },
        { menu: "mcp", popover: mcpPopoverRef.current },
        { menu: "agents", popover: agentsPopoverRef.current },
      ];
      for (const { menu, popover } of entries) {
        if (!popover) continue;
        const isOpen = openMenu === menu && lifecycle !== "archived";
        popover.classList.toggle("is-open-fallback", isOpen);
        if (!isOpen) clearPopoverFallbackStyles(popover);
      }
    }
    if (!openMenu) return;
    if (
      previewImage
      || lifecycle === "archived"
      || (openMenu === "agents" && subagents.length === 0)
      || (openMenu === "mcp" && mcpServers.length === 0)
    ) {
      closeMenu(!previewImage && lifecycle !== "archived");
      return;
    }
    const { popover, trigger } = getMenuElements(openMenu);
    if (!popover || !trigger) return;
    const needsPositionFallback = !nativePopover || !supportsAnchorPositioning();
    if (needsPositionFallback) positionPopoverFallback(trigger, popover);
    const onResize = needsPositionFallback ? () => positionPopoverFallback(trigger, popover) : null;
    if (onResize) window.addEventListener("resize", onResize, { passive: true });
    if (nativePopover) {
      return () => {
        if (onResize) window.removeEventListener("resize", onResize);
      };
    }
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target;
      if (!(target instanceof Node)) return;
      if (popover.contains(target) || trigger.contains(target)) return;
      closeMenu(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      closeMenu(true);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      if (onResize) window.removeEventListener("resize", onResize);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu, previewImage, lifecycle, subagents.length, mcpServers.length, hasContextMenu, hasModelMenu, hasMcpMenu, hasAgentsMenu]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    if (completionCaret.current !== null) {
      const caret = completionCaret.current;
      completionCaret.current = null;
      el.focus();
      el.setSelectionRange(caret, caret);
    }
  }, [input]);

  useEffect(() => {
    if (editorFocusRequest > 0 && !previewImage && !touch) inputRef.current?.focus();
  }, [editorFocusRequest]);

  const handlePaste = (ev: ClipboardEvent) => {
    clearPasteFallback();
    const dt = ev.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0 && dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files));
    }
    if (files.length > 0) {
      ev.preventDefault();
      void addFiles(files);
      return;
    }
    if (!dt.getData("text/plain") && !dt.getData("text/html")) {
      const resolveClipboardFiles = host.resolveClipboardFiles;
      if (resolveClipboardFiles) {
        ev.preventDefault();
        void addResolvedFiles(resolveClipboardFiles());
      }
    }
  };

  const handleDragOver = (ev: DragEvent) => {
    if (ev.dataTransfer?.types?.includes("Files")) {
      ev.preventDefault();
      setIsDragOver(true);
    }
  };

  const handleDragLeave = (ev: DragEvent) => {
    const current = ev.currentTarget as HTMLElement;
    const related = ev.relatedTarget as Node | null;
    if (!related || !current.contains(related)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (ev: DragEvent) => {
    setIsDragOver(false);
    const files = ev.dataTransfer?.files;
    if (!files || files.length === 0) return;
    ev.preventDefault();
    void addFiles(Array.from(files));
  };

  const handleFileInputChange = (ev: Event) => {
    const el = ev.currentTarget as HTMLInputElement;
    if (el.files && el.files.length > 0) {
      void addFiles(Array.from(el.files));
      el.value = "";
    }
  };

  const updateAutocomplete = (el: HTMLTextAreaElement) => {
    if (openMenu && el.selectionStart === el.selectionEnd &&
        skills.length > 0 && findSkillTrigger(el.value, el.selectionStart)) {
      closeMenu(false);
    }
    autocomplete.updatePosition(el);
  };

  const selectCompletion = (index: number) => {
    const completion = autocomplete.select(index);
    if (!completion) return;
    completionCaret.current = completion.caret;
    setDraftText(completion.text);
  };

  const handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.isComposing || ev.keyCode === 229 || composing || previewImage) return;
    if (autocomplete.open) {
      switch (ev.key) {
        case "ArrowUp":
        case "ArrowDown":
          ev.preventDefault();
          autocomplete.move(ev.key === "ArrowUp" ? -1 : 1);
          return;
        case "Enter":
          if (touch || ev.shiftKey) return;
          // Fall through to accept the active suggestion.
        case "Tab":
          ev.preventDefault();
          selectCompletion(autocomplete.activeIndex);
          return;
        case "Escape":
          ev.preventDefault();
          ev.stopPropagation();
          autocomplete.close();
          return;
      }
    }
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && (ev.code === "KeyV" || ev.key.toLowerCase() === "v")) {
      const resolveClipboardFiles = host.resolveClipboardFiles;
      if (resolveClipboardFiles) {
        clearPasteFallback();
        pasteFallbackTimer.current = window.setTimeout(() => {
          pasteFallbackTimer.current = null;
          void addResolvedFiles(resolveClipboardFiles());
        }, 60);
      }
      return;
    }
    if (ev.key === "Enter" && !ev.shiftKey && !touch) {
      ev.preventDefault();
      if (formRef.current) formRef.current.requestSubmit();
      else onSubmit();
    } else if (ev.key === "Escape" && !ev.repeat && (isStreaming || isCompacting)) {
      ev.preventDefault();
      host.send({ type: "abort" });
    }
  };

  const thinkingIndex = Math.max(0, thinkingLevels.indexOf(thinkingLevel));
  const selectThinking = (level: string | undefined) => {
    if (level !== undefined) host.send({ type: "set_thinking_level", level });
  };

  const mcpCounts = { connected: 0, "needs-auth": 0, failed: 0, starting: 0, disabled: 0, disconnected: 0 };
  for (const server of mcpServers) mcpCounts[server.state]++;
  const mcpSummary = (Object.keys(mcpCounts) as Array<McpServerItem["state"]>)
    .filter((status) => mcpCounts[status] > 0)
    .map((status) => `${mcpCounts[status]} ${MCP_STATE_LABELS[status]}`)
    .join(", ");
  const mcpEnabled = mcpServers.length - mcpCounts.disabled;
  const mcpCount = mcpCounts.connected < mcpEnabled
    ? `${mcpCounts.connected}/${mcpEnabled}`
    : mcpEnabled || mcpServers.length;
  const mcpDot = mcpCounts.failed > 0 ? "dot-error"
    : mcpCounts["needs-auth"] > 0 || mcpCounts.starting > 0 ? "dot-warning"
    : mcpCounts.connected > 0 ? "dot-done" : "dot-idle";

  const shortPlaceholder = compactPlaceholder || touch;
  const placeholder = isStreaming
    ? (shortPlaceholder ? "Steer the current reply…" : "Type to steer (Enter) or Esc to stop...")
    : isCompacting
      ? (shortPlaceholder ? "Queue a message…" : "Compacting... Type to queue (Enter) or Esc to stop...")
      : (shortPlaceholder ? "Message pi…" : "Message pi... (Enter to send, Shift+Enter for newline)");

  const aboveWidgets = widgets.filter((w) => w.placement !== "belowEditor");
  const belowWidgets = widgets.filter((w) => w.placement === "belowEditor");
  const hasActiveWork = isStreaming
    || isCompacting
    || backgroundTasks.length > 0
    || subagents.some((a) => a.status === "starting" || a.status === "running");

  const handleFormSubmit = (ev: Event) => {
    ev.preventDefault();
    if (canSubmit(state)) onSubmit();
  };

  const handleArchiveClick = () => {
    if (archiving || exited || !loaded) return;
    if (hasActiveWork) {
      confirmDialogRef.current?.showModal();
      cancelArchiveRef.current?.focus();
      return;
    }
    setArchiving(true);
    host.send({ type: "archive" });
  };

  const handleReopenClick = () => {
    if (reopening) return;
    setReopening(true);
    host.send({ type: "reopen" });
  };

  if (lifecycle === "archived") {
    return (
      <>
        <div class="composer-wrap">
          <div class="composer-card archived-card" role="status">
            <div class="archived-banner">
              <div class="archived-banner-info">
                <span class="archived-banner-icon"><ArchiveIcon size={15} /></span>
                <div class="archived-banner-text">
                  <span class="archived-banner-title">Session archived</span>
                  {archiveReason && <span class="archived-banner-reason">{archiveReason}</span>}
                </div>
              </div>
              <button
                type="button"
                class="archived-reopen-btn"
                disabled={reopening}
                onClick={handleReopenClick}
              >
                {reopening ? "Reopening…" : "Reopen"}
              </button>
            </div>
          </div>
        </div>
        {previewImage && <ImageLightbox preview={previewImage} onClose={onClosePreview} fallbackFocus={inputRef} />}
      </>
    );
  }

  return (
    <>
      <div class="composer-wrap">
        <div
          class={`composer-card ${isDragOver ? "composer-dragover" : ""}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {autocomplete.open && (
            <AutocompletePopup
              listId={suggestionsId}
              options={autocomplete.options}
              activeIndex={autocomplete.activeIndex}
              onActivate={autocomplete.setActive}
              onSelect={selectCompletion}
            />
          )}
          {aboveWidgets.length > 0 && (
            <div class="composer-top">
              {aboveWidgets.map((w) => (
                <div class="widget-section" key={w.key}>
                  {w.lines.map((line, i) => (
                    <div class="widget-line" key={i}>
                      {line}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}

          {(pendingImages.length > 0 || pendingFiles.length > 0) && (
            <div class="attachments-strip">
              {pendingImages.map((img) => (
                <div class="attachment-thumb" key={img.id}>
                  <PreviewableImage
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt={img.name}
                    onPreview={onPreviewImage}
                  />
                  <button
                    type="button"
                    class="attachment-remove"
                    title="Remove image"
                    aria-label="Remove image"
                    onClick={() => removeImage(img.id)}
                  >
                    <CloseIcon size={10} />
                  </button>
                </div>
              ))}
              {pendingFiles.map((file) => (
                <div class="attachment-file" key={file.id} title={`${file.name} (${formatFileSize(file.size)})`}>
                  <span class="attachment-file-icon">
                    <FileIcon size={14} />
                  </span>
                  <span class="attachment-file-meta">
                    <span class="attachment-file-name">{file.name}</span>
                    <span class="attachment-file-size">{formatFileSize(file.size)}</span>
                  </span>
                  <button
                    type="button"
                    class="attachment-remove"
                    title={`Remove ${file.name}`}
                    aria-label={`Remove ${file.name}`}
                    onClick={() => removeFile(file.id)}
                  >
                    <CloseIcon size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <form ref={formRef} class="composer-form" onSubmit={handleFormSubmit}>
          <div class="composer-input-area">
            <label htmlFor={inputId} class="sr-only">Message pi</label>
            <div
              class="prompt-input-grow"
              data-replicated-value={!supportsFieldSizing ? input : undefined}
            >
              <textarea
                id={inputId}
                ref={inputRef}
                class="prompt-input"
                rows={1}
                placeholder={placeholder}
                enterkeyhint={touch ? "enter" : "send"}
                value={input}
                readOnly={Boolean(exited)}
                aria-autocomplete="list"
                aria-controls={autocomplete.listId}
                aria-activedescendant={autocomplete.activeId}
                onInput={(ev) => {
                  setDraftText(ev.currentTarget.value);
                  if (!ev.isComposing) updateAutocomplete(ev.currentTarget);
                }}
                onSelect={(ev) => autocomplete.updatePosition(ev.currentTarget)}
                onClick={(ev) => autocomplete.updatePosition(ev.currentTarget)}
                onBlur={autocomplete.close}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={(ev) => {
                  setComposing(false);
                  updateAutocomplete(ev.currentTarget);
                }}
                onKeyDown={handleKeyDown}
                onKeyUp={(ev) => {
                  if (!ev.isComposing && ev.keyCode !== 229 && !composing && /^(Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(ev.key)) {
                    autocomplete.updatePosition(ev.currentTarget);
                  }
                }}
                onPaste={handlePaste}
              />
            </div>
          </div>

          <div class="composer-toolbar">
            <div class="toolbar-left">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={handleFileInputChange}
              />
              <button
                type="button"
                class="icon-btn"
                title="Attach image or text file (or paste Ctrl+V / drop)"
                aria-label="Attach file"
                disabled={Boolean(exited)}
                onClick={() => fileInputRef.current?.click()}
              >
                <PlusIcon />
              </button>

              {!draftMode && <div class="picker-anchor">
                {(() => {
                  const { windowSize: win, tokensUsed: effTok, percent: effPct, approxPrefix } = computeContextUsage(stats, postCompactTokens);
                  const title =
                    effTok !== null
                      ? `Context: ${approxPrefix}${formatTokens(effTok)} / ${formatTokens(win)} (${approxPrefix}${Math.round(effPct ?? 0)}%)`
                      : win > 0
                        ? `Context: ${(stats?.totalMessages ?? 0) === 0 ? "0" : "?"} / ${formatTokens(win)}`
                        : "Context usage";
                  const ariaLabel = effPct !== null
                    ? `Context usage: ${approxPrefix}${Math.round(effPct)}%`
                    : "Context usage";
                  return (
                    <button
                      ref={contextTriggerRef}
                      type="button"
                      class={`icon-btn ${openMenu === "context" ? "icon-btn-active" : ""}`}
                      title={title}
                      aria-label={ariaLabel}
                      aria-haspopup="dialog"
                      aria-controls={contextMenuId}
                      aria-expanded={openMenu === "context"}
                      style={{ anchorName: contextAnchor } as Record<string, string>}
                      {...({ popovertarget: contextMenuId } as Record<string, unknown>)}
                      onClick={() => handleFallbackTriggerClick("context")}
                    >
                      <ContextRingIcon percent={effPct} />
                    </button>
                  );
                })()}
                <ContextPopover
                  id={contextMenuId}
                  dialogRef={contextPopoverRef}
                  anchorName={contextAnchor}
                  stats={stats}
                  postCompactTokens={postCompactTokens}
                  isBusy={isStreaming || isCompacting || queuedPrompts.length > 0 || Boolean(exited)}
                  onCompact={() => {
                    closeMenu();
                    host.send({ type: "compact" });
                  }}
                  onClose={() => closeMenu()}
                />
              </div>}

              <div class="picker-anchor">
                <button
                  ref={modelTriggerRef}
                  type="button"
                  class={`pill-btn ${openMenu === "model" ? "pill-active" : ""}`}
                  title={thinkingLevels.length > 0 ? "Model & thinking level" : "Select model"}
                  aria-haspopup="dialog"
                  aria-controls={modelMenuId}
                  aria-expanded={openMenu === "model"}
                  style={{ anchorName: modelAnchor } as Record<string, string>}
                  {...({ popovertarget: modelMenuId } as Record<string, unknown>)}
                  onClick={() => handleFallbackTriggerClick("model")}
                >
                  <span class="pill-main">{currentModel?.name || currentModel?.id || "No model"}</span>
                  {thinkingLevels.length > 0 && (
                    <>
                      <span class="pill-sep" aria-hidden="true">·</span>
                      <span class="pill-sub">{thinkingLevel || "off"}</span>
                    </>
                  )}
                </button>
                <dialog
                  id={modelMenuId}
                  ref={modelPopoverRef}
                  class="popover-menu model-popover"
                  aria-label="Model and thinking level"
                  style={{ positionAnchor: modelAnchor } as Record<string, string>}
                  {...({ popover: "auto" } as Record<string, unknown>)}
                >
                  <div class="agents-header model-popover-header">
                    <span class="agents-header-title">Model</span>
                    <button
                      type="button"
                      class="agents-close"
                      title="Close"
                      aria-label="Close"
                      onClick={() => closeMenu()}
                    >
                      <CloseIcon size={12} />
                    </button>
                  </div>
                  <div class="model-list" role="group" aria-label="Available models">
                    {models.length === 0 && (
                      <div class="popover-item context-muted" role="status">
                        {loaded ? "No models available" : "Loading models..."}
                      </div>
                    )}
                    {models.map((m) => {
                      const selected = currentModel?.provider === m.provider && currentModel?.id === m.id;
                      return (
                        <button
                          type="button"
                          key={`${m.provider}::${m.id}`}
                          class={`popover-item ${selected ? "popover-item-selected" : ""}`}
                          aria-pressed={selected}
                          onClick={() => host.send({ type: "set_model", provider: m.provider, modelId: m.id })}
                        >
                          <span class="popover-check" aria-hidden="true">{selected ? "✓" : ""}</span>
                          <span class="popover-label">{m.name || m.id}</span>
                        </button>
                      );
                    })}
                  </div>
                  {thinkingLevels.length > 0 && (
                    <div class="model-thinking">
                      <div class="thinking-header">
                        <label htmlFor={thinkingId}>Thinking</label>
                        <span>{thinkingLevel || "off"}</span>
                      </div>
                      <input
                        id={thinkingId}
                        class="thinking-slider"
                        type="range"
                        min={0}
                        max={thinkingLevels.length - 1}
                        step={1}
                        value={thinkingIndex}
                        aria-valuetext={thinkingLevels[thinkingIndex]}
                        disabled={thinkingLevels.length === 1}
                        onInput={(ev) => selectThinking(thinkingLevels[ev.currentTarget.valueAsNumber])}
                      />
                      <div class="thinking-steps">
                        {thinkingLevels.map((level, index) => (
                          <button
                            type="button"
                            key={level}
                            aria-pressed={index === thinkingIndex}
                            disabled={thinkingLevels.length === 1}
                            onClick={() => selectThinking(level)}
                          >
                            {level}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </dialog>
              </div>

              {mcpServers.length > 0 && (
                <div class="picker-anchor mcp-anchor">
                  <button
                    ref={mcpTriggerRef}
                    type="button"
                    class={`pill-btn ${openMenu === "mcp" ? "pill-active" : ""}`}
                    title={mcpSummary}
                    aria-label={`MCP servers, ${mcpSummary}`}
                    aria-haspopup="dialog"
                    aria-controls={mcpMenuId}
                    aria-expanded={openMenu === "mcp"}
                    style={{ anchorName: mcpAnchor } as Record<string, string>}
                    {...({ popovertarget: mcpMenuId } as Record<string, unknown>)}
                    onClick={() => handleFallbackTriggerClick("mcp")}
                  >
                    <span class={`pill-dot ${mcpDot}`} aria-hidden="true" />
                    <svg class="pill-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" aria-hidden="true">
                      <path d="M5.5 2.75v3m5-3v3m-7 0h9M4.75 5.75V8a3.25 3.25 0 0 0 6.5 0V5.75M8 11.25v2.5" />
                    </svg>
                    <span>{mcpCount}<span class="mcp-pill-label"> mcp</span></span>
                  </button>
                  <McpPopover
                    id={mcpMenuId}
                    dialogRef={mcpPopoverRef}
                    anchorName={mcpAnchor}
                    servers={mcpServers}
                    summary={mcpSummary}
                    busy={mcpBusy}
                    onRefresh={refreshMcp}
                    onAction={onMcpAction}
                    onClose={() => closeMenu()}
                  />
                </div>
              )}

              {subagents.length > 0 && (
                <div class="picker-anchor agents-anchor">
                  <button
                    ref={agentsTriggerRef}
                    type="button"
                    class={`pill-btn ${openMenu === "agents" ? "pill-active" : ""}`}
                    title="Subagents"
                    aria-label={`Subagents, ${subagents.length}`}
                    aria-haspopup="dialog"
                    aria-controls={agentsMenuId}
                    aria-expanded={openMenu === "agents"}
                    style={{ anchorName: agentsAnchor } as Record<string, string>}
                    {...({ popovertarget: agentsMenuId } as Record<string, unknown>)}
                    onClick={() => handleFallbackTriggerClick("agents")}
                  >
                    <span
                      class={`pill-dot ${
                        subagents.some((a) => a.status === "running" || a.status === "starting")
                          ? "dot-running"
                          : subagents.some((a) => a.status === "idle")
                            ? "dot-done"
                            : "dot-idle"
                      }`}
                      aria-hidden="true"
                    />
                    <svg class="pill-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" aria-hidden="true">
                      <circle cx="6" cy="5" r="2" />
                      <path d="M2.5 12.5v-1a3.5 3.5 0 0 1 7 0v1M10.5 3.2a2 2 0 0 1 0 3.6M11.5 8.5a3 3 0 0 1 2 2.8v1.2" />
                    </svg>
                    <span>{subagents.length}<span class="agents-pill-label"> {subagents.length === 1 ? "agent" : "agents"}</span></span>
                  </button>
                  <AgentsPopover
                    id={agentsMenuId}
                    dialogRef={agentsPopoverRef}
                    anchorName={agentsAnchor}
                    open={openMenu === "agents"}
                    agents={subagents}
                    onClose={() => closeMenu()}
                  />
                </div>
              )}
            </div>

            <div class="toolbar-right">
              {statuses.map((s) => (
                <span class="status-pill" key={s.key}>
                  {s.text}
                </span>
              ))}

              {!draftMode && (
                <button
                  type="button"
                  class="archive-btn"
                  title="Archive session"
                  aria-label="Archive session"
                  disabled={archiving || Boolean(exited) || !loaded}
                  onClick={handleArchiveClick}
                >
                  <ArchiveIcon size={14} />
                </button>
              )}

              {(isStreaming || isCompacting) && !canSubmit(state) ? (
                <button
                  type="button"
                  class="action-btn action-stop"
                  title="Stop (Esc)"
                  aria-label="Stop"
                  onClick={() => host.send({ type: "abort" })}
                >
                  <StopIcon />
                </button>
              ) : (
                <button
                  type="submit"
                  class={`action-btn ${isStreaming || isCompacting ? "action-steer" : "action-send"}`}
                  title={
                    isStreaming
                      ? (touch ? "Steer" : "Steer (Enter)")
                      : isCompacting
                        ? (touch ? "Queue" : "Queue (Enter)")
                        : (touch ? "Send" : "Send (Enter)")
                  }
                  aria-label={isStreaming || isCompacting ? "Send steering message" : "Send"}
                  disabled={!canSubmit(state)}
                >
                  {isStreaming || isCompacting ? <SteerIcon /> : <SendIcon />}
                </button>
              )}
            </div>
          </div>
          </form>

          {belowWidgets.length > 0 && (
            <div class="composer-bottom">
              {belowWidgets.map((w) => (
                <div class="widget-section" key={w.key}>
                  {w.lines.map((line, i) => (
                    <div class="widget-line" key={i}>
                      {line}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {!draftMode && (
        <dialog
          ref={confirmDialogRef}
          class="confirm-dialog"
          aria-labelledby={archiveTitleId}
          {...({ closedby: "closerequest" } as Record<string, unknown>)}
          onClose={(ev) => {
            const dialog = ev.currentTarget as HTMLDialogElement;
            const result = dialog.returnValue;
            dialog.returnValue = "";
            if (result === "confirm") {
              setArchiving(true);
              host.send({ type: "archive", force: true });
            }
          }}
        >
          <form method="dialog" class="confirm-dialog-form">
            <h1 id={archiveTitleId} class="confirm-dialog-title">Archive active session?</h1>
            <p class="confirm-dialog-body">
              This session still has active work running. Archiving will stop the Pi process and any active subagents or background tasks.
            </p>
            <div class="confirm-dialog-actions">
              <button ref={cancelArchiveRef} type="submit" value="cancel" class="confirm-dialog-btn" autoFocus>Cancel</button>
              <button type="submit" value="confirm" class="confirm-dialog-btn confirm-dialog-btn-danger">Archive &amp; stop</button>
            </div>
          </form>
        </dialog>
      )}
      {previewImage && <ImageLightbox preview={previewImage} onClose={onClosePreview} fallbackFocus={inputRef} />}
    </>
  );
}
