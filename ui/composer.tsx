import { getHostBridge, type ResolvedHostFiles } from "./host";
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

function ContextPopover({
  stats,
  postCompactTokens,
  isBusy,
  onCompact,
  onClose,
}: {
  stats: SessionStats | null;
  postCompactTokens: number | null;
  isBusy: boolean;
  onCompact: () => void;
  onClose: () => void;
}) {
  const cu = stats?.contextUsage;
  const windowSize = cu?.contextWindow ?? 0;
  const realTokens = cu?.tokens ?? null;
  const isEstimated = realTokens === null && postCompactTokens !== null && windowSize > 0;
  const tokensUsed = realTokens ?? (isEstimated ? postCompactTokens : null);
  const percent =
    cu?.percent ?? (isEstimated && windowSize > 0 ? (postCompactTokens / windowSize) * 100 : null);
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const tone = getContextTone(percent);
  const remaining =
    tokensUsed !== null && windowSize > 0 ? Math.max(0, windowSize - tokensUsed) : null;
  const isFreshEmpty = tokensUsed === null && (stats?.totalMessages ?? 0) === 0;
  const approxPrefix = isEstimated ? "~" : "";

  const t = stats?.tokens;
  const totalInput = t ? t.input + t.cacheRead + t.cacheWrite : 0;
  const cacheHitPct =
    t && totalInput > 0 && t.cacheRead > 0 ? Math.round((t.cacheRead / totalInput) * 100) : null;
  const canCompact = !isBusy && realTokens !== null && realTokens > 0;

  return (
    <div class="popover-menu context-popover" role="dialog" aria-label="Context usage">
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
        <div class="context-bar-track">
          <div
            class={`context-bar-fill context-${tone}`}
            style={{ width: `${clamped}%` }}
          />
        </div>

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
    </div>
  );
}

function AgentsPopover({
  agents,
  onClose,
}: {
  agents: SubagentItem[];
  onClose: () => void;
}) {
  const hasRunning = agents.some((a) => a.status === "running" || a.status === "starting");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!hasRunning) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasRunning]);

  const runningCount = agents.filter((a) => a.status === "running" || a.status === "starting").length;
  const idleCount = agents.filter((a) => a.status === "idle").length;
  const stoppedCount = agents.filter((a) => a.status === "stopped").length;

  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(`${runningCount} running`);
  if (idleCount > 0) summaryParts.push(`${idleCount} idle`);
  if (stoppedCount > 0) summaryParts.push(`${stoppedCount} stopped`);

  const statusRank = (s: SubagentItem["status"]) =>
    s === "running" || s === "starting" ? 0 : s === "idle" ? 1 : 2;
  const sortedAgents = [...agents].sort(
    (a, b) => statusRank(a.status) - statusRank(b.status) || a.startedAt - b.startedAt,
  );

  return (
    <div class="popover-menu agents-popover" role="dialog" aria-label="Subagents">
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
    </div>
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

function McpPopover({ servers, summary, busy, onRefresh, onAction, onClose }: {
  servers: McpServerItem[];
  summary: string;
  busy: ReadonlySet<string>;
  onRefresh: () => void;
  onAction: (action: McpAction, serverName: string) => void;
  onClose: () => void;
}) {
  return (
    <div class="popover-menu agents-popover" role="dialog" aria-label="MCP servers">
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
    </div>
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
    <img
      src={src}
      alt={alt}
      class={className}
      loading={lazy ? "lazy" : undefined}
      decoding={lazy ? "async" : undefined}
      role="button"
      tabIndex={0}
      onClick={(ev) => onPreview(src, ev.currentTarget)}
      onKeyDown={(ev) => {
        if (ev.isComposing || ev.keyCode === 229 || (ev.key !== "Enter" && ev.key !== " ")) return;
        ev.preventDefault();
        onPreview(src, ev.currentTarget);
      }}
    />
  );
}

function ImageLightbox({ preview, onClose, fallbackFocus }: {
  preview: ImagePreview;
  onClose: () => void;
  fallbackFocus: RefObject<HTMLTextAreaElement>;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    closeRef.current?.focus();
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229 || (ev.key !== "Escape" && ev.key !== "Tab")) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.key === "Escape") onClose();
      else closeRef.current?.focus();
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      const target = preview.trigger.isConnected ? preview.trigger : fallbackFocus.current;
      target?.focus();
    };
  }, [preview, onClose, fallbackFocus]);

  return (
    <div class="lightbox" onClick={onClose}>
      <div class="lightbox-frame" role="dialog" aria-modal="true" aria-label="Image preview" onClick={(ev) => ev.stopPropagation()}>
        <img src={preview.src} class="lightbox-img" alt="Preview" />
        <button
          ref={closeRef}
          type="button"
          class="lightbox-close"
          title="Close (Esc)"
          aria-label="Close preview"
          onClick={onClose}
        >
          <CloseIcon size={14} />
        </button>
      </div>
    </div>
  );
}

type Menu = "context" | "agents" | "mcp" | "model";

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
  const confirmDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setArchiving(false);
    setReopening(false);
  }, [lifecycle, errorMsg, exited]);
  const touch = matchMedia("(pointer: coarse)").matches;
  const [compactPlaceholder, setCompactPlaceholder] = useState(() => matchMedia("(max-width: 600px)").matches);
  useEffect(() => {
    const query = matchMedia("(max-width: 600px)");
    const update = () => setCompactPlaceholder(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  const autocomplete = useComposerAutocomplete(input, skills, Boolean(openMenu || previewImage || composing || exited));
  const completionCaret = useRef<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement | null>(null);
  const pasteFallbackTimer = useRef<number | null>(null);
  const clearPasteFallback = () => {
    if (pasteFallbackTimer.current !== null) {
      window.clearTimeout(pasteFallbackTimer.current);
      pasteFallbackTimer.current = null;
    }
  };
  useEffect(() => clearPasteFallback, []);

  const closeMenu = (restoreFocus = true) => {
    setOpenMenu(null);
    const trigger = menuTrigger.current;
    menuTrigger.current = null;
    if (!restoreFocus) return;
    if (trigger?.isConnected) trigger.focus();
    else inputRef.current?.focus();
  };

  const refreshMcp = () => getHostBridge().send({ type: "refresh_mcp" });

  const toggleMenu = (menu: Menu, trigger: HTMLButtonElement) => {
    if (openMenu === menu) {
      closeMenu();
    } else {
      autocomplete.close();
      menuTrigger.current = trigger;
      setOpenMenu(menu);
      if (menu === "mcp") refreshMcp();
    }
  };

  useLayoutEffect(() => {
    if (!openMenu) return;
    if ((openMenu === "agents" && subagents.length === 0) || (openMenu === "mcp" && mcpServers.length === 0)) {
      closeMenu(!previewImage);
      return;
    }
    if (previewImage) return;
    const onDocMouseDown = (ev: MouseEvent) => {
      if (ev.target instanceof Node && !menuWrapRef.current?.contains(ev.target)) closeMenu();
    };
    const onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229 || ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      closeMenu();
    };
    document.addEventListener("mousedown", onDocMouseDown);
    document.addEventListener("keydown", onDocKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onDocMouseDown);
      document.removeEventListener("keydown", onDocKeyDown, true);
    };
  }, [openMenu, previewImage, subagents.length, mcpServers.length]);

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
      const resolveClipboardFiles = getHostBridge().resolveClipboardFiles;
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
      const resolveClipboardFiles = getHostBridge().resolveClipboardFiles;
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
      onSubmit();
    } else if (ev.key === "Escape" && !ev.repeat && (isStreaming || isCompacting)) {
      ev.preventDefault();
      getHostBridge().send({ type: "abort" });
    }
  };

  const thinkingIndex = Math.max(0, thinkingLevels.indexOf(thinkingLevel));
  const selectThinking = (level: string | undefined) => {
    if (level !== undefined) getHostBridge().send({ type: "set_thinking_level", level });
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

  const handleArchiveClick = () => {
    if (archiving || exited || !loaded) return;
    if (hasActiveWork) {
      confirmDialogRef.current?.showModal();
      return;
    }
    setArchiving(true);
    getHostBridge().send({ type: "archive" });
  };

  const handleReopenClick = () => {
    if (reopening) return;
    setReopening(true);
    getHostBridge().send({ type: "reopen" });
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

          <div class="composer-input-area">
            <textarea
              ref={inputRef}
              class="prompt-input"
              rows={1}
              placeholder={placeholder}
              enterkeyhint={touch ? "enter" : "send"}
              value={input}
              readOnly={Boolean(exited)}
              aria-label="Message pi"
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
                if (!ev.isComposing && !composing && /^(Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(ev.key)) {
                  autocomplete.updatePosition(ev.currentTarget);
                }
              }}
              onPaste={handlePaste}
            />
          </div>

          <div class="composer-toolbar">
            <div class="toolbar-left" ref={menuWrapRef}>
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
                  const cu = stats?.contextUsage;
                  const win = cu?.contextWindow ?? 0;
                  const realTok = cu?.tokens ?? null;
                  const est = realTok === null && postCompactTokens !== null && win > 0;
                  const effTok = realTok ?? (est ? postCompactTokens : null);
                  const effPct =
                    cu?.percent ?? (est && win > 0 ? (postCompactTokens / win) * 100 : null);
                  const title =
                    effTok !== null
                      ? `Context: ${est ? "~" : ""}${formatTokens(effTok)} / ${formatTokens(win)} (${est ? "~" : ""}${Math.round(effPct ?? 0)}%)`
                      : win > 0
                        ? `Context: ${(stats?.totalMessages ?? 0) === 0 ? "0" : "?"} / ${formatTokens(win)}`
                        : "Context usage";
                  return (
                    <button
                      type="button"
                      class={`icon-btn ${openMenu === "context" ? "icon-btn-active" : ""}`}
                      title={title}
                      aria-label="Context usage"
                      aria-expanded={openMenu === "context"}
                      onClick={(ev) => toggleMenu("context", ev.currentTarget)}
                    >
                      <ContextRingIcon percent={effPct} />
                    </button>
                  );
                })()}
                {openMenu === "context" && (
                  <ContextPopover
                    stats={stats}
                    postCompactTokens={postCompactTokens}
                    isBusy={isStreaming || isCompacting || queuedPrompts.length > 0 || Boolean(exited)}
                    onCompact={() => {
                      closeMenu();
                      getHostBridge().send({ type: "compact" });
                    }}
                    onClose={closeMenu}
                  />
                )}
              </div>}

              <div class="picker-anchor">
                <button
                  type="button"
                  class={`pill-btn ${openMenu === "model" ? "pill-active" : ""}`}
                  title={thinkingLevels.length > 0 ? "Model & thinking level" : "Select model"}
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "model"}
                  onClick={(ev) => toggleMenu("model", ev.currentTarget)}
                >
                  <span class="pill-main">{currentModel?.name || currentModel?.id || "No model"}</span>
                  {thinkingLevels.length > 0 && (
                    <>
                      <span class="pill-sep" aria-hidden="true">·</span>
                      <span class="pill-sub">{thinkingLevel || "off"}</span>
                    </>
                  )}
                </button>
                {openMenu === "model" && (
                  <div class="popover-menu model-popover" role="dialog" aria-label="Model and thinking level">
                    <div class="model-list" role="group" aria-label="Available models">
                      {models.map((m) => {
                        const selected = currentModel?.provider === m.provider && currentModel?.id === m.id;
                        return (
                          <button
                            type="button"
                            key={`${m.provider}::${m.id}`}
                            class={`popover-item ${selected ? "popover-item-selected" : ""}`}
                            aria-pressed={selected}
                            onClick={() => getHostBridge().send({ type: "set_model", provider: m.provider, modelId: m.id })}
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
                          <label for="thinking-level">Thinking</label>
                          <span>{thinkingLevel || "off"}</span>
                        </div>
                        <input
                          id="thinking-level"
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
                  </div>
                )}
              </div>

              {mcpServers.length > 0 && (
                <div class="picker-anchor mcp-anchor">
                  <button
                    type="button"
                    class={`pill-btn ${openMenu === "mcp" ? "pill-active" : ""}`}
                    title={mcpSummary}
                    aria-label={`MCP servers, ${mcpSummary}`}
                    aria-expanded={openMenu === "mcp"}
                    onClick={(ev) => toggleMenu("mcp", ev.currentTarget)}
                  >
                    <span class={`pill-dot ${mcpDot}`} aria-hidden="true" />
                    <svg class="pill-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" aria-hidden="true">
                      <path d="M5.5 2.75v3m5-3v3m-7 0h9M4.75 5.75V8a3.25 3.25 0 0 0 6.5 0V5.75M8 11.25v2.5" />
                    </svg>
                    <span>{mcpCount}<span class="mcp-pill-label"> mcp</span></span>
                  </button>
                  {openMenu === "mcp" && (
                    <McpPopover
                      servers={mcpServers}
                      summary={mcpSummary}
                      busy={mcpBusy}
                      onRefresh={refreshMcp}
                      onAction={onMcpAction}
                      onClose={closeMenu}
                    />
                  )}
                </div>
              )}

              {subagents.length > 0 && (
                <div class="picker-anchor agents-anchor">
                  <button
                    type="button"
                    class={`pill-btn ${openMenu === "agents" ? "pill-active" : ""}`}
                    title="Subagents"
                    aria-label={`Subagents, ${subagents.length}`}
                    aria-expanded={openMenu === "agents"}
                    onClick={(ev) => toggleMenu("agents", ev.currentTarget)}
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
                  {openMenu === "agents" && (
                    <AgentsPopover
                      agents={subagents}
                      onClose={closeMenu}
                    />
                  )}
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
                  onClick={() => getHostBridge().send({ type: "abort" })}
                >
                  <StopIcon />
                </button>
              ) : (
                <button
                  type="button"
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
                  onClick={onSubmit}
                >
                  {isStreaming || isCompacting ? <SteerIcon /> : <SendIcon />}
                </button>
              )}
            </div>
          </div>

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

      <dialog
        ref={confirmDialogRef}
        class="confirm-dialog"
        aria-labelledby="archive-confirm-title"
        onClose={(ev) => {
          const dialog = ev.currentTarget as HTMLDialogElement;
          const result = dialog.returnValue;
          dialog.returnValue = "";
          if (result === "confirm") {
            setArchiving(true);
            getHostBridge().send({ type: "archive", force: true });
          }
        }}
      >
        <form method="dialog" class="confirm-dialog-form">
          <h2 id="archive-confirm-title" class="confirm-dialog-title">Archive active session?</h2>
          <p class="confirm-dialog-body">
            This session still has active work running. Archiving will stop the Pi process and any active subagents or background tasks.
          </p>
          <div class="confirm-dialog-actions">
            <button type="submit" value="cancel" class="confirm-dialog-btn" autoFocus>Cancel</button>
            <button type="submit" value="confirm" class="confirm-dialog-btn confirm-dialog-btn-danger">Archive &amp; stop</button>
          </div>
        </form>
      </dialog>
      {previewImage && <ImageLightbox preview={previewImage} onClose={onClosePreview} fallbackFocus={inputRef} />}
    </>
  );
}
