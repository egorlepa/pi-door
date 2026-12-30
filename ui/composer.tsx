import type { ComponentChildren, Ref, RefObject } from "preact";
import { memo } from "preact/compat";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { sortSubagents } from "../shared/client";
import type { ComposerAction, ExtensionUiWidget, McpAction, McpServerItem, SessionStats, SubagentItem, SubagentViewMeta } from "../shared/protocol";
import {
  canSubmit, canTriggerComposerAction, computeCacheHit, formatCost, formatElapsed, formatTokens, getContextTone, imageSrc, shortModelName,
  type SessionState,
} from "../shared/session-state";
import { formatFileSize } from "./attachments";
import { findSkillTrigger } from "./autocomplete";
import { AutocompletePopup, useComposerAutocomplete } from "./composer-autocomplete";
import { attachLightDismissFallback } from "./dialog";
import { ArchiveIcon, ChevronRightIcon, CloseIcon, ComposerActionIcon, FileIcon, hasComposerActionIcon, Svg } from "./icons";
import { useSessionClient, useViewActive } from "./session-client";

/* Main action glyphs: a 20px box in an even-sized button, 2px strokes on whole pixels, artwork centred at 10,10. */
const ActionGlyph = ({ d }: { d: string }) => (
  <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path d={d} stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);
const SendIcon = () => <ActionGlyph d="M10 16V4M4.5 9.5L10 4L15.5 9.5" />;
const SteerIcon = () => <ActionGlyph d="M4 17V11A4 4 0 0 1 8 7H16M12 3L16 7L12 11" />;
const StopIcon = () => (
  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="4" width="12" height="12" rx="2.5" fill="currentColor" /></svg>
);
const PlusIcon = () => (
  <Svg size={14}><path d="M8 3.25V12.75M3.25 8H12.75" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" /></Svg>
);

function ContextRingIcon({ percent }: { percent: number | null | undefined }) {
  const r = 6.5;
  const circ = 2 * Math.PI * r;
  const clamped = percent == null ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <circle cx="9" cy="9" r={r} class="context-ring-track" stroke-width="2" />
      {clamped > 0 && (
        <circle
          cx="9" cy="9" r={r} class={`context-ring-fill context-${getContextTone(percent)}`}
          stroke-width="2" stroke-dasharray={circ} stroke-dashoffset={circ * (1 - clamped / 100)}
          stroke-linecap="round" transform="rotate(-90 9 9)"
        />
      )}
    </svg>
  );
}

const supportsFieldSizing =
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
const COARSE_POINTER_QUERY = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : null;
const COMPACT_PLACEHOLDER_QUERY = typeof matchMedia === "function" ? matchMedia("(max-width: 600px)") : null;

function useMediaMatch(query: MediaQueryList | null): boolean {
  const [matches, setMatches] = useState(() => query?.matches ?? false);
  useEffect(() => {
    if (!query) return;
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function computeContextUsage(stats: SessionStats | null, postCompactTokens: number | null) {
  const cu = stats?.contextUsage;
  const windowSize = cu?.contextWindow ?? 0;
  const realTokens = cu?.tokens ?? null;
  const isEstimated = realTokens === null && postCompactTokens !== null && windowSize > 0;
  const tokensUsed = realTokens ?? (isEstimated ? postCompactTokens : null);
  const percent = cu?.percent ?? (isEstimated && windowSize > 0 ? (postCompactTokens / windowSize) * 100 : null);
  return { windowSize, realTokens, isEstimated, tokensUsed, percent, approxPrefix: isEstimated ? "~" : "" };
}

type ContextUsage = ReturnType<typeof computeContextUsage>;

const MENUS = ["context", "model", "mcp", "agents"] as const;
type Menu = (typeof MENUS)[number];
const MENU_ANCHOR_PREFIX: Record<Menu, string> = { context: "ctx", model: "model", mcp: "mcp", agents: "agents" };
interface PopoverDialogBinding { id: string; anchor: string; popoverRef: Ref<HTMLDialogElement>; }

function PopoverHeader({ title, sub, className = "", actions, onClose }: {
  title: string; sub?: ComponentChildren; className?: string; actions?: ComponentChildren; onClose: () => void;
}) {
  const closeBtn = (
    <button type="button" class="icon-btn icon-btn-sm" title="Close" aria-label="Close" onClick={onClose}>
      <CloseIcon size={12} />
    </button>
  );
  return (
    <div class={className ? `agents-header ${className}` : "agents-header"}>
      <div class="agents-header-title"><span>{title}</span>{sub}</div>
      {actions ? <div class="mcp-header-actions">{actions}{closeBtn}</div> : closeBtn}
    </div>
  );
}

const PopoverDialog = ({ binding, className, label, children }: {
  binding: PopoverDialogBinding; className: string; label: string; children: ComponentChildren;
}) => (
  <dialog
    id={binding.id} ref={binding.popoverRef} class={`popover-menu ${className}`} aria-label={label}
    style={{ positionAnchor: binding.anchor } as Record<string, string>}
    {...({ popover: "auto" } as Record<string, unknown>)}
  >
    {children}
  </dialog>
);

const WidgetList = ({ className, widgets }: { className: string; widgets: ExtensionUiWidget[] }) =>
  widgets.length === 0 ? null : (
    <div class={className}>
      {widgets.map((w) => (
        <div class="widget-section" key={w.key}>
          {w.lines.map((line, i) => <div class="widget-line" key={i}>{line}</div>)}
        </div>
      ))}
    </div>
  );

function ContextPopover({ binding, usage, stats, isBusy, onCompact, onClose }: {
  binding: PopoverDialogBinding; usage: ContextUsage; stats: SessionStats | null;
  isBusy: boolean; onCompact: () => void; onClose: () => void;
}) {
  const { windowSize, realTokens, tokensUsed, percent, approxPrefix } = usage;
  const clamped = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  const tone = getContextTone(percent);
  const remaining = tokensUsed !== null && windowSize > 0 ? Math.max(0, windowSize - tokensUsed) : null;
  const isFreshEmpty = tokensUsed === null && (stats?.totalMessages ?? 0) === 0;
  const t = stats?.tokens;
  const sessionCacheHit = computeCacheHit(t, stats?.assistantMessages);
  const lastTurnCacheHit = computeCacheHit(stats?.lastTurnUsage, stats?.assistantMessages);
  const pctLabel = percent !== null ? `${approxPrefix}${Math.round(percent)}%` : isFreshEmpty ? "0%" : "?";
  const kv = (k: string, v: ComponentChildren, valueClass = "") => (
    <div class="context-kv"><span class="context-k">{k}</span><span class={`context-v ${valueClass}`.trim()}>{v}</span></div>
  );

  return (
    <PopoverDialog binding={binding} className="context-popover" label="Context usage">
      <PopoverHeader title="Context" sub={<span class={`context-pct context-${tone}`}>{pctLabel}</span>} onClose={onClose} />
      <div class="context-body">
        <progress class={`context-progress context-${tone}`} value={clamped} max={100} aria-label="Context usage"
          aria-valuetext={percent !== null ? pctLabel : isFreshEmpty ? "0%" : "Unknown"} />
        <div class="context-window-row">
          <span>
            {tokensUsed !== null
              ? `${approxPrefix}${formatTokens(tokensUsed)} / ${windowSize > 0 ? formatTokens(windowSize) : "?"}`
              : windowSize > 0 ? `${isFreshEmpty ? "0" : "?"} / ${formatTokens(windowSize)}` : "No usage yet"}
          </span>
          {remaining !== null && <span class="context-muted">{approxPrefix}{formatTokens(remaining)} left</span>}
        </div>
        {t && (
          <div class="context-grid">
            {lastTurnCacheHit && kv(
              "Last turn cache",
              `${lastTurnCacheHit.percent}% (${formatTokens(lastTurnCacheHit.cacheRead)} / ${formatTokens(lastTurnCacheHit.totalInput)})`,
              `cache-hit-${lastTurnCacheHit.tone}`,
            )}
            {sessionCacheHit && kv(
              "Session cache",
              `${sessionCacheHit.percent}% (${formatTokens(sessionCacheHit.cacheRead)} / ${formatTokens(sessionCacheHit.totalInput)})`,
              `cache-hit-${sessionCacheHit.tone}`,
            )}
            {kv("Input", formatTokens(t.input))}
            {kv("Output", formatTokens(t.output))}
            {t.cacheWrite > 0 && kv("Cache write", formatTokens(t.cacheWrite))}
            {kv("Session total", formatTokens(t.total))}
            {kv("Turns / tools", `${stats.userMessages} / ${stats.toolCalls}`)}
            {stats.cost > 0 && kv("Cost", formatCost(stats.cost))}
          </div>
        )}
      </div>
      <div class="context-footer">
        <button type="button" class="btn btn-block" disabled={isBusy || realTokens === null || realTokens <= 0} onClick={onCompact}>
          Compact context
        </button>
      </div>
    </PopoverDialog>
  );
}

function SubagentReadOnlyBanner({ subagent, onOpenParent }: { subagent: SubagentViewMeta; onOpenParent?: () => void }) {
  const isActive = subagent.status === "running" || subagent.status === "starting";
  // Hooks must run unconditionally: status flips between running and stopped while mounted.
  const viewActive = useViewActive();
  const ticking = isActive && viewActive;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const dotClass = isActive ? "dot-running" : subagent.status === "idle" ? "dot-done" : "dot-idle";
  const statusLabel = subagent.status === "starting" ? "Starting" : subagent.status === "running" ? "Running" : subagent.status === "idle" ? "Idle" : "Stopped";
  const elapsedMs = (subagent.activeMs || 0) + (subagent.runStartedAt ? Math.max(0, now - subagent.runStartedAt) : 0);
  const metaParts: string[] = [];
  if (subagent.type) metaParts.push(subagent.type);
  if (subagent.model) metaParts.push(shortModelName(subagent.model));
  if (subagent.thinking && subagent.thinking !== "off") metaParts.push(subagent.thinking);
  if (subagent.turns > 0) metaParts.push(`${subagent.turns} ${subagent.turns === 1 ? "turn" : "turns"}`);
  if (subagent.tokens > 0) metaParts.push(`${formatTokens(subagent.tokens)} tok`);
  if (elapsedMs > 0 || isActive) metaParts.push(formatElapsed(elapsedMs));
  if (isActive && subagent.currentTool) metaParts.push(subagent.currentTool);
  return (
    <div class="composer-wrap">
      <div class="composer-card archived-card subagent-readonly-card">
        <div class="archived-banner subagent-banner">
          <div class="archived-banner-info">
            <span class={`tool-dot ${dotClass}`} aria-hidden="true" />
            <div class="archived-banner-text">
              <span class="subagent-banner-heading">
                <span class="archived-banner-title" role="status">Subagent · {statusLabel}</span>
                <span class="subagent-banner-badge">Read-only</span>
                <span class="agent-ref">{subagent.ref}</span>
              </span>
              {metaParts.length > 0 && <span class="archived-banner-reason subagent-banner-meta">{metaParts.join(" · ")}</span>}
            </div>
          </div>
          {onOpenParent && (
            <button type="button" class="btn" onClick={onOpenParent} title={subagent.parentTitle ? `Back to ${subagent.parentTitle}` : "Back to parent session"}>
              <ChevronRightIcon size={12} class="subagent-parent-chevron" />
              Parent session
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function AgentsPopover({ binding, open, agents, hasRunning, summary, onOpenSubagent, onClose }: {
  binding: PopoverDialogBinding; open: boolean; agents: SubagentItem[];
  hasRunning: boolean; summary: string; onOpenSubagent?: (subagentId: string) => void; onClose: () => void;
}) {
  const viewActive = useViewActive();
  const ticking = open && viewActive && hasRunning;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  return (
    <PopoverDialog binding={binding} className="agents-popover" label="Subagents">
      <PopoverHeader title="Agents" sub={<span class="agents-header-sub">{summary}</span>} onClose={onClose} />
      <div class="agents-list">
        {agents.map((a) => {
          const isActive = a.status === "running" || a.status === "starting";
          const isStopped = a.status === "stopped";
          const dotClass = isActive ? "dot-running" : isStopped ? "dot-idle" : "dot-done";
          const elapsedMs = (a.activeMs || 0) + (a.runStartedAt ? Math.max(0, now - a.runStartedAt) : 0);
          const meta = [shortModelName(a.model)];
          if (a.tokens > 0) meta.push(`${formatTokens(a.tokens)} tok`);
          if (elapsedMs > 0 || isActive) meta.push(formatElapsed(elapsedMs));
          const inner = (
            <>
              <span class={`tool-dot ${dotClass}`} aria-hidden="true" />
              <div class="agent-info">
                <div class="agent-top"><span class="agent-name">{a.name}</span><span class="agent-ref">{a.ref}</span></div>
                <div class="agent-meta">{meta.join(" · ")}</div>
              </div>
            </>
          );
          return a.id && onOpenSubagent ? (
            <button
              type="button"
              class={`agent-row agent-row-btn ${isStopped ? "agent-row-stopped" : ""}`}
              key={a.id}
              onClick={() => { onClose(); onOpenSubagent(a.id!); }}
            >
              {inner}
            </button>
          ) : (
            <div class={`agent-row ${isStopped ? "agent-row-stopped" : ""}`} key={a.id ?? a.ref}>
              {inner}
            </div>
          );
        })}
      </div>
    </PopoverDialog>
  );
}

const MCP_STATE_LABELS: Record<McpServerItem["state"], string> = {
  connected: "connected", "needs-auth": "needs login", failed: "failed",
  starting: "starting", disabled: "disabled", disconnected: "disconnected",
};
const MCP_STATE_DOTS: Record<McpServerItem["state"], string> = {
  connected: "dot-done", "needs-auth": "dot-warning", failed: "dot-error",
  starting: "dot-running", disabled: "dot-idle", disconnected: "dot-idle",
};

function McpPopover({ binding, servers, summary, busy, onRefresh, onAction, onClose }: {
  binding: PopoverDialogBinding; servers: McpServerItem[]; summary: string; busy: ReadonlySet<string>;
  onRefresh: () => void; onAction: (action: McpAction, serverName: string) => void; onClose: () => void;
}) {
  return (
    <PopoverDialog binding={binding} className="agents-popover mcp-popover" label="MCP servers">
      <PopoverHeader
        title="MCP" sub={<span class="agents-header-sub">{summary}</span>} onClose={onClose}
        actions={
          <button type="button" class="icon-btn icon-btn-sm" title="Refresh" aria-label="Refresh MCP servers" onClick={onRefresh}>
            <Svg size={12}><path d="M13.5 2.5v4h-4M13.3 6.5a5.5 5.5 0 1 0 0 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></Svg>
          </button>
        }
      />
      <div class="agents-list">
        {servers.map(({ name, state, toolCount, error }) => {
          const action: McpAction = state === "needs-auth" ? "login" : "reconnect";
          const actionLabel = action === "login" ? "Login" : "Reconnect";
          const isBusy = busy.has(name);
          const meta = [MCP_STATE_LABELS[state]];
          if (state === "connected" && toolCount !== undefined) meta.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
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
                  type="button" class="pill-btn mcp-action" disabled={isBusy}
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
    </PopoverDialog>
  );
}

export interface ImagePreview { src: string; trigger: HTMLElement; }
export type OpenImagePreview = (src: string, trigger: HTMLElement) => void;

export const PreviewableImage = ({ src, alt, class: className, lazy, onPreview }: {
  src: string; alt: string; class?: string; lazy?: boolean; onPreview: OpenImagePreview;
}) => (
  <button type="button" class="image-preview-btn" aria-label={`Preview ${alt}`} onClick={(ev) => onPreview(src, ev.currentTarget)}>
    <img src={src} alt={alt} class={className} loading={lazy ? "lazy" : undefined} decoding={lazy ? "async" : undefined} />
  </button>
);

function ImageLightbox({ preview, onClose, fallbackFocus }: {
  preview: ImagePreview; onClose: () => void; fallbackFocus: RefObject<HTMLTextAreaElement>;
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
    <dialog ref={dialogRef} class="lightbox" aria-label="Image preview" {...({ closedby: "any" } as Record<string, unknown>)} onClose={onClose}>
      <div class="lightbox-frame">
        <img src={preview.src} class="lightbox-img" alt="Preview" />
        <button type="button" class="lightbox-close icon-btn" title="Close (Esc)" aria-label="Close preview" autoFocus onClick={() => dialogRef.current?.close()}>
          <CloseIcon size={14} />
        </button>
      </div>
    </dialog>
  );
}

export interface ComposerProps {
  state: SessionState;
  setDraftText: (text: string) => void;
  addFiles: (files: Iterable<File>) => Promise<void>;
  removeImage: (id: string) => void;
  removeFile: (id: string) => void;
  onSubmit: () => void;
  /** Draft only: Ctrl+Enter, Ctrl+click or a long press on the send button. */
  onSubmitAndStay?: () => void;
  onMcpAction: (action: McpAction, serverName: string) => void;
  composerActions?: readonly ComposerAction[];
  onTriggerAction?: (action: ComposerAction) => void;
  previewImage: ImagePreview | null;
  onPreviewImage: OpenImagePreview;
  onClosePreview: () => void;
  draftMode?: boolean;
}

const COMPOSER_STATE_KEYS = [
  "loaded", "isStreaming", "isCompacting", "pausedForRestart", "models", "thinkingLevels", "currentModel",
  "thinkingLevel", "statuses", "widgets", "subagents", "backgroundTasks", "mcpServers",
  "mcpBusy", "skills", "stats", "postCompactTokens", "exited", "errorMsg", "lifecycle",
  "archiveReason", "subagentView", "editorFocusRequest", "draft", "pendingSend",
] as const;

function areComposerPropsEqual(prev: ComposerProps, next: ComposerProps): boolean {
  if (
    prev.setDraftText !== next.setDraftText || prev.addFiles !== next.addFiles ||
    prev.removeImage !== next.removeImage || prev.removeFile !== next.removeFile ||
    prev.onSubmit !== next.onSubmit || prev.onSubmitAndStay !== next.onSubmitAndStay || prev.onMcpAction !== next.onMcpAction ||
    prev.composerActions !== next.composerActions || prev.onTriggerAction !== next.onTriggerAction ||
    prev.previewImage !== next.previewImage || prev.onPreviewImage !== next.onPreviewImage ||
    prev.onClosePreview !== next.onClosePreview || prev.draftMode !== next.draftMode
  ) return false;
  if (prev.state === next.state) return true;
  if (prev.state.queuedPrompts.length !== next.state.queuedPrompts.length) return false;
  return COMPOSER_STATE_KEYS.every((k) => prev.state[k] === next.state[k]);
}

let nextComposerUid = 0;

export const Composer = memo(function Composer({
  state, setDraftText, addFiles, removeImage, removeFile, onSubmit, onSubmitAndStay, onMcpAction,
  composerActions = [], onTriggerAction,
  previewImage, onPreviewImage, onClosePreview, draftMode = false,
}: ComposerProps) {
  const client = useSessionClient();
  const {
    loaded, isStreaming, isCompacting, pausedForRestart, queuedPrompts, models, thinkingLevels, currentModel, thinkingLevel,
    statuses, widgets, subagents, backgroundTasks, mcpServers, mcpBusy, skills, stats, postCompactTokens,
    exited, errorMsg, lifecycle, archiveReason, subagentView, editorFocusRequest,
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

  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const cancelArchiveRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const popoverRefs = useRef<Partial<Record<Menu, HTMLDialogElement | null>>>({});
  const triggerRefs = useRef<Partial<Record<Menu, HTMLButtonElement | null>>>({});
  const completionCaret = useRef<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const menuBindings = useMemo(() => {
    const out = {} as Record<Menu, PopoverDialogBinding & { triggerRef: Ref<HTMLButtonElement> }>;
    for (const m of MENUS) {
      out[m] = {
        id: `${uid}-${m}-menu`,
        anchor: `--pi-${MENU_ANCHOR_PREFIX[m]}-${uid}`,
        popoverRef: (el) => { popoverRefs.current[m] = el; },
        triggerRef: (el) => { triggerRefs.current[m] = el; },
      };
    }
    return out;
  }, [uid]);

  useEffect(() => { setArchiving(false); setReopening(false); }, [lifecycle, errorMsg, exited]);
  useLayoutEffect(() => { if (lifecycle === "archived") setOpenMenu(null); }, [lifecycle]);

  const touch = useMediaMatch(COARSE_POINTER_QUERY);
  const compactPlaceholder = useMediaMatch(COMPACT_PLACEHOLDER_QUERY);
  const autocomplete = useComposerAutocomplete(input, skills, Boolean(openMenu || previewImage || composing || exited || lifecycle === "archived"), suggestionsId);

  const closeMenu = (restoreFocus = true) => {
    const current = openMenu;
    setOpenMenu(null);
    const popover = current ? popoverRefs.current[current] : null;
    const trigger = current ? triggerRefs.current[current] : null;
    if (popover) {
      try { if (popover.matches(":popover-open")) popover.hidePopover(); } catch { /* ignore */ }
    }
    if (!restoreFocus) return;
    if (trigger?.isConnected) trigger.focus();
    else inputRef.current?.focus();
  };

  const refreshMcp = () => client.sendAction({ type: "refresh_mcp" });
  const closeAutocompleteRef = useRef(autocomplete.close);
  closeAutocompleteRef.current = autocomplete.close;
  const refreshMcpRef = useRef(refreshMcp);
  refreshMcpRef.current = refreshMcp;

  const popoverTriggerProps = (menu: Menu) => ({
    ref: menuBindings[menu].triggerRef,
    type: "button" as const,
    "aria-haspopup": "dialog" as const,
    "aria-controls": menuBindings[menu].id,
    "aria-expanded": openMenu === menu,
    style: { anchorName: menuBindings[menu].anchor } as Record<string, string>,
    ...({ popovertarget: menuBindings[menu].id } as Record<string, unknown>),
  });

  const hasContextMenu = !draftMode && lifecycle !== "archived";
  const hasModelMenu = lifecycle !== "archived";
  const hasMcpMenu = mcpServers.length > 0 && lifecycle !== "archived";
  const hasAgentsMenu = subagents.length > 0 && lifecycle !== "archived";

  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const menu of MENUS) {
      const popover = popoverRefs.current[menu];
      if (!popover) continue;
      const onBeforeToggle = (ev: Event) => {
        if ((ev as ToggleEvent).newState !== "open") return;
        closeAutocompleteRef.current();
        if (menu === "mcp") refreshMcpRef.current();
        setOpenMenu(menu);
      };
      const onToggle = (ev: Event) => {
        if ((ev as ToggleEvent).newState === "open") setOpenMenu(menu);
        else setOpenMenu((prev) => (prev === menu ? null : prev));
      };
      popover.addEventListener("beforetoggle", onBeforeToggle);
      popover.addEventListener("toggle", onToggle);
      cleanups.push(() => {
        popover.removeEventListener("beforetoggle", onBeforeToggle);
        popover.removeEventListener("toggle", onToggle);
      });
    }
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [hasContextMenu, hasModelMenu, hasMcpMenu, hasAgentsMenu]);

  useLayoutEffect(() => {
    if (!openMenu) return;
    if (previewImage || lifecycle === "archived" || (openMenu === "agents" && subagents.length === 0) || (openMenu === "mcp" && mcpServers.length === 0)) {
      closeMenu(!previewImage && lifecycle !== "archived");
    }
  }, [openMenu, previewImage, lifecycle, subagents.length, mcpServers.length]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || completionCaret.current === null) return;
    const caret = completionCaret.current;
    completionCaret.current = null;
    el.focus();
    el.setSelectionRange(caret, caret);
  }, [input]);

  useEffect(() => {
    if (editorFocusRequest > 0 && !previewImage && !touch) inputRef.current?.focus();
  }, [editorFocusRequest]);

  const handlePaste = (ev: ClipboardEvent) => {
    const dt = ev.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    for (const item of Array.from(dt.items ?? [])) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length === 0 && dt.files?.length) files.push(...Array.from(dt.files));
    if (files.length > 0) {
      ev.preventDefault();
      void addFiles(files);
    }
  };

  const handleDragOver = (ev: DragEvent) => {
    if (ev.dataTransfer?.types?.includes("Files")) {
      ev.preventDefault();
      setIsDragOver(true);
    }
  };
  const handleDragLeave = (ev: DragEvent) => {
    const related = ev.relatedTarget as Node | null;
    if (!related || !(ev.currentTarget as HTMLElement).contains(related)) setIsDragOver(false);
  };
  const handleDrop = (ev: DragEvent) => {
    setIsDragOver(false);
    if (!ev.dataTransfer?.files?.length) return;
    ev.preventDefault();
    void addFiles(Array.from(ev.dataTransfer.files));
  };
  const handleFileInputChange = (ev: Event) => {
    const el = ev.currentTarget as HTMLInputElement;
    if (el.files?.length) {
      void addFiles(Array.from(el.files));
      el.value = "";
    }
  };

  const updateAutocomplete = (el: HTMLTextAreaElement) => {
    if (openMenu && el.selectionStart === el.selectionEnd && skills.length > 0 && findSkillTrigger(el.value, el.selectionStart)) {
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
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        autocomplete.move(ev.key === "ArrowUp" ? -1 : 1);
        return;
      }
      if ((ev.key === "Enter" && !touch && !ev.shiftKey) || ev.key === "Tab") {
        ev.preventDefault();
        selectCompletion(autocomplete.activeIndex);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        autocomplete.close();
        return;
      }
    }
    if (ev.key === "Enter" && !ev.shiftKey && !touch) {
      ev.preventDefault();
      if (onSubmitAndStay && (ev.ctrlKey || ev.metaKey)) { if (!ev.repeat) submitAndStay(); }
      else if (formRef.current) formRef.current.requestSubmit();
      else onSubmit();
    } else if (ev.key === "Escape" && !ev.repeat && (isStreaming || isCompacting || pausedForRestart || queuedPrompts.length > 0)) {
      ev.preventDefault();
      stop();
    }
  };

  /** Stopping also takes the queue back into the composer: nothing the user wrote runs or gets lost. */
  function stop(): void {
    client.sendAction({ type: "abort", takeQueue: true });
  }

  const thinkingIndex = Math.max(0, thinkingLevels.indexOf(thinkingLevel));
  const selectThinking = (level: string | undefined) => {
    if (level !== undefined) client.sendAction({ type: "set_thinking_level", level });
  };

  const mcpInfo = useMemo(() => {
    const counts = { connected: 0, "needs-auth": 0, failed: 0, starting: 0, disabled: 0, disconnected: 0 };
    for (const s of mcpServers) counts[s.state]++;
    const summary = (Object.keys(counts) as Array<McpServerItem["state"]>)
      .filter((k) => counts[k] > 0).map((k) => `${counts[k]} ${MCP_STATE_LABELS[k]}`).join(", ");
    const enabled = mcpServers.length - counts.disabled;
    const count = counts.connected < enabled ? `${counts.connected}/${enabled}` : enabled || mcpServers.length;
    const dot = counts.failed > 0 ? "dot-error"
      : counts["needs-auth"] > 0 || counts.starting > 0 ? "dot-warning"
      : counts.connected > 0 ? "dot-done" : "dot-idle";
    return { summary, count, dot };
  }, [mcpServers]);

  const agentsInfo = useMemo(() => {
    let running = 0, idle = 0, stopped = 0;
    for (const a of subagents) {
      if (a.status === "running" || a.status === "starting") running++;
      else if (a.status === "idle") idle++;
      else stopped++;
    }
    const parts = [running > 0 && `${running} running`, idle > 0 && `${idle} idle`, stopped > 0 && `${stopped} stopped`].filter(Boolean);
    return {
      sorted: sortSubagents(subagents),
      hasRunning: running > 0,
      summary: parts.join(", "),
      dot: running > 0 ? "dot-running" : idle > 0 ? "dot-done" : "dot-idle",
    };
  }, [subagents]);

  const { aboveWidgets, belowWidgets } = useMemo(() => ({
    aboveWidgets: widgets.filter((w) => w.placement !== "belowEditor"),
    belowWidgets: widgets.filter((w) => w.placement === "belowEditor"),
  }), [widgets]);

  const contextUsage = computeContextUsage(stats, postCompactTokens);
  const submitEnabled = canSubmit(state);
  const shortPlaceholder = compactPlaceholder || touch;
  const placeholder = isStreaming
    ? (shortPlaceholder ? "Steer the current reply…" : "Type to steer (Enter) or Esc to stop...")
    : isCompacting
      ? (shortPlaceholder ? "Queue a message…" : "Compacting... Type to queue (Enter) or Esc to stop...")
      : pausedForRestart
        ? (shortPlaceholder ? "Queue a message…" : "Paused for restart... Type to queue (Enter)")
        : (shortPlaceholder ? "Message the agent…" : draftMode ? "Message the agent... (Enter to send, Ctrl+Enter to send and stay here)" : "Message the agent... (Enter to send, Shift+Enter for newline)");
  const hasActiveWork = isStreaming || isCompacting || pausedForRestart || backgroundTasks.length > 0 || agentsInfo.hasRunning;

  const submitAndStay = () => {
    if (!submitEnabled || !onSubmitAndStay) return;
    onSubmitAndStay();
    inputRef.current?.focus();
  };
  const longPress = useRef<{ timer?: ReturnType<typeof setTimeout>; fired: boolean }>({ fired: false });
  const endLongPress = () => clearTimeout(longPress.current.timer);
  useEffect(() => endLongPress, []);
  const stayGesture = onSubmitAndStay ? {
    onPointerDown: (ev: PointerEvent) => {
      endLongPress();
      longPress.current.fired = false;
      if (ev.pointerType === "mouse") return;
      longPress.current.timer = setTimeout(() => {
        longPress.current.fired = true;
        navigator.vibrate?.(12);
        submitAndStayRef.current();
      }, 450);
    },
    onPointerUp: endLongPress, onPointerCancel: endLongPress, onPointerLeave: endLongPress,
    onContextMenu: (ev: Event) => { if (touch) ev.preventDefault(); },
    onClick: (ev: MouseEvent) => {
      if (longPress.current.fired) { longPress.current.fired = false; ev.preventDefault(); }
      else if (ev.ctrlKey || ev.metaKey) { ev.preventDefault(); submitAndStay(); }
    },
  } : {};
  const submitAndStayRef = useRef(submitAndStay);
  submitAndStayRef.current = submitAndStay;
  const sendTitle = onSubmitAndStay
    ? (touch ? "Send (hold to send and stay here)" : "Send (Enter), send and stay here (Ctrl+Enter)")
    : (touch ? "Send" : "Send (Enter)");

  const handleFormSubmit = (ev: Event) => {
    ev.preventDefault();
    if (submitEnabled) onSubmit();
  };
  const handleArchiveClick = () => {
    if (archiving || exited || !loaded) return;
    if (hasActiveWork) {
      confirmDialogRef.current?.showModal();
      cancelArchiveRef.current?.focus();
      return;
    }
    setArchiving(true);
    client.archive?.();
  };

  if (subagentView) {
    return (
      <>
        <SubagentReadOnlyBanner subagent={subagentView} onOpenParent={client.openParent} />
        {previewImage && <ImageLightbox preview={previewImage} onClose={onClosePreview} fallbackFocus={inputRef} />}
      </>
    );
  }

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
              <button type="button" class="btn btn-primary" disabled={reopening} onClick={() => { if (!reopening) { setReopening(true); client.reopen?.(); } }}>
                {reopening ? "Reopening…" : "Reopen"}
              </button>
            </div>
          </div>
        </div>
        {previewImage && <ImageLightbox preview={previewImage} onClose={onClosePreview} fallbackFocus={inputRef} />}
      </>
    );
  }

  const sessionCacheHit = computeCacheHit(stats?.tokens, stats?.assistantMessages);
  const lastTurnCacheHit = computeCacheHit(stats?.lastTurnUsage, stats?.assistantMessages);
  const badgeCacheHit = lastTurnCacheHit ?? sessionCacheHit;
  const cacheSummary = lastTurnCacheHit && sessionCacheHit
    ? ` · Cache hit: ${lastTurnCacheHit.percent}% (session: ${sessionCacheHit.percent}%)`
    : badgeCacheHit ? ` · Cache hit: ${badgeCacheHit.percent}%` : "";
  const contextBaseTitle = contextUsage.tokensUsed !== null
    ? `Context: ${contextUsage.approxPrefix}${formatTokens(contextUsage.tokensUsed)} / ${formatTokens(contextUsage.windowSize)} (${contextUsage.approxPrefix}${Math.round(contextUsage.percent ?? 0)}%)`
    : contextUsage.windowSize > 0 ? `Context: ${(stats?.totalMessages ?? 0) === 0 ? "0" : "?"} / ${formatTokens(contextUsage.windowSize)}` : "Context usage";
  const contextTitle = `${contextBaseTitle}${cacheSummary}`;
  const contextAriaLabel = contextUsage.percent !== null
    ? `Context usage: ${contextUsage.approxPrefix}${Math.round(contextUsage.percent)}%${badgeCacheHit ? `, cache hit ${badgeCacheHit.percent}%` : ""}`
    : badgeCacheHit ? `Context usage, cache hit ${badgeCacheHit.percent}%` : "Context usage";
  const busySend = isStreaming || isCompacting;
  const composerActionEnabled = !draftMode && !archiving && canTriggerComposerAction(state);

  return (
    <>
      <div class="composer-wrap">
        {draftMode && errorMsg && (
          <div class="error-banner composer-error" role="alert">{errorMsg}</div>
        )}
        <div class={`composer-card ${isDragOver ? "composer-dragover" : ""}`} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
          {autocomplete.open && (
            <AutocompletePopup
              listId={suggestionsId} options={autocomplete.options} activeIndex={autocomplete.activeIndex}
              onActivate={autocomplete.setActive} onSelect={selectCompletion}
            />
          )}
          <WidgetList className="composer-top" widgets={aboveWidgets} />

          {(pendingImages.length > 0 || pendingFiles.length > 0) && (
            <div class="attachments-strip">
              {pendingImages.map((img) => (
                <div class="attachment-thumb" key={img.id}>
                  <PreviewableImage src={imageSrc(img)} alt={img.name} onPreview={onPreviewImage} />
                  <button type="button" class="attachment-remove" title="Remove image" aria-label="Remove image" onClick={() => removeImage(img.id)}>
                    <CloseIcon size={10} />
                  </button>
                </div>
              ))}
              {pendingFiles.map((file) => (
                <div class="attachment-file" key={file.id} title={`${file.name} (${formatFileSize(file.size)})`}>
                  <span class="attachment-file-icon"><FileIcon size={14} /></span>
                  <span class="attachment-file-meta">
                    <span class="attachment-file-name">{file.name}</span>
                    <span class="attachment-file-size">{formatFileSize(file.size)}</span>
                  </span>
                  <button type="button" class="attachment-remove" title={`Remove ${file.name}`} aria-label={`Remove ${file.name}`} onClick={() => removeFile(file.id)}>
                    <CloseIcon size={10} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <form ref={formRef} class="composer-form" onSubmit={handleFormSubmit}>
            <div class="composer-input-area">
              <label htmlFor={inputId} class="sr-only">Message the agent</label>
              <div class="prompt-input-grow" data-replicated-value={!supportsFieldSizing ? input : undefined}>
                <textarea
                  id={inputId} ref={inputRef} class="prompt-input" rows={1} placeholder={placeholder}
                  enterkeyhint={touch ? "enter" : "send"} value={input} readOnly={Boolean(exited)}
                  aria-autocomplete="list" aria-controls={autocomplete.listId} aria-activedescendant={autocomplete.activeId}
                  onInput={(ev) => { setDraftText(ev.currentTarget.value); if (!ev.isComposing) updateAutocomplete(ev.currentTarget); }}
                  onSelect={(ev) => autocomplete.updatePosition(ev.currentTarget)}
                  onClick={(ev) => autocomplete.updatePosition(ev.currentTarget)}
                  onBlur={(ev) => {
                    if (ev.relatedTarget instanceof Element && ev.relatedTarget.closest(".composer-autocomplete")) return;
                    autocomplete.close();
                  }}
                  onCompositionStart={() => setComposing(true)}
                  onCompositionEnd={(ev) => { setComposing(false); updateAutocomplete(ev.currentTarget); }}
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
                <input ref={fileInputRef} type="file" multiple style={{ display: "none" }} onChange={handleFileInputChange} />
                <button
                  type="button" class="icon-btn" title="Attach image or text file (or paste Ctrl+V / drop)"
                  aria-label="Attach file" disabled={Boolean(exited)} onClick={() => fileInputRef.current?.click()}
                >
                  <PlusIcon />
                </button>

                {!draftMode && (
                  <div class="picker-anchor">
                    <button
                      {...popoverTriggerProps("context")}
                      class={`icon-btn ${openMenu === "context" ? "is-active" : ""}`}
                      title={contextTitle}
                      aria-label={contextAriaLabel}
                    >
                      <ContextRingIcon percent={contextUsage.percent} />
                    </button>
                    <ContextPopover
                      binding={menuBindings.context} usage={contextUsage} stats={stats}
                      isBusy={busySend || queuedPrompts.length > 0 || Boolean(exited)}
                      onCompact={() => { closeMenu(); client.sendAction({ type: "compact" }); }}
                      onClose={() => closeMenu()}
                    />
                  </div>
                )}

                <div class="picker-anchor">
                  <button
                    {...popoverTriggerProps("model")} class={`pill-btn ${openMenu === "model" ? "pill-active" : ""}`}
                    title={thinkingLevels.length > 0 ? "Model & thinking level" : "Select model"}
                  >
                    <span class="pill-main">{currentModel?.name || currentModel?.id || "No model"}</span>
                    {thinkingLevels.length > 0 && <><span class="pill-sep" aria-hidden="true">·</span><span class="pill-sub">{thinkingLevel || "off"}</span></>}
                  </button>
                  <PopoverDialog binding={menuBindings.model} className="model-popover" label="Model and thinking level">
                    <PopoverHeader title="Model" className="model-popover-header" onClose={() => closeMenu()} />
                    <div class="model-list" role="group" aria-label="Available models">
                      {models.length === 0 && (
                        <div class="popover-item context-muted" role="status">{loaded ? "No models available" : "Loading models..."}</div>
                      )}
                      {models.map((m) => {
                        const selected = currentModel?.provider === m.provider && currentModel?.id === m.id;
                        return (
                          <button
                            type="button" key={`${m.provider}::${m.id}`}
                            class={`popover-item ${selected ? "popover-item-selected" : ""}`} aria-pressed={selected}
                            onClick={() => client.sendAction({ type: "set_model", provider: m.provider, modelId: m.id })}
                          >
                            <span class="popover-check" aria-hidden="true">{selected ? "✓" : ""}</span>
                            <span class="popover-label">{m.name || m.id}</span>
                          </button>
                        );
                      })}
                    </div>
                    {thinkingLevels.length > 0 && (
                      <div class="model-thinking">
                        <div class="thinking-header"><label htmlFor={thinkingId}>Thinking</label><span>{thinkingLevel || "off"}</span></div>
                        <input
                          id={thinkingId} class="thinking-slider" type="range" min={0} max={thinkingLevels.length - 1} step={1}
                          value={thinkingIndex} aria-valuetext={thinkingLevels[thinkingIndex]}
                          style={{ "--fill": `${(thinkingIndex / Math.max(1, thinkingLevels.length - 1)) * 100}%` }} disabled={thinkingLevels.length === 1}
                          onInput={(ev) => selectThinking(thinkingLevels[ev.currentTarget.valueAsNumber])}
                        />
                        <div class="thinking-steps">
                          {thinkingLevels.map((level, index) => (
                            <button type="button" key={level} aria-pressed={index === thinkingIndex} disabled={thinkingLevels.length === 1} onClick={() => selectThinking(level)}>
                              {level}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </PopoverDialog>
                </div>

                {mcpServers.length > 0 && (
                  <div class="picker-anchor mcp-anchor">
                    <button {...popoverTriggerProps("mcp")} class={`pill-btn ${openMenu === "mcp" ? "pill-active" : ""}`} title={mcpInfo.summary} aria-label={`MCP servers, ${mcpInfo.summary}`}>
                      <span class={`pill-dot ${mcpInfo.dot}`} aria-hidden="true" />
                      <svg class="pill-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" aria-hidden="true">
                        <path d="M5.5 2.75v3m5-3v3m-7 0h9M4.75 5.75V8a3.25 3.25 0 0 0 6.5 0V5.75M8 11.25v2.5" />
                      </svg>
                      <span>{mcpInfo.count}<span class="mcp-pill-label"> mcp</span></span>
                    </button>
                    <McpPopover binding={menuBindings.mcp} servers={mcpServers} summary={mcpInfo.summary} busy={mcpBusy} onRefresh={refreshMcp} onAction={onMcpAction} onClose={() => closeMenu()} />
                  </div>
                )}

                {subagents.length > 0 && (
                  <div class="picker-anchor agents-anchor">
                    <button {...popoverTriggerProps("agents")} class={`pill-btn ${openMenu === "agents" ? "pill-active" : ""}`} title="Subagents" aria-label={`Subagents, ${subagents.length}`}>
                      <span class={`pill-dot ${agentsInfo.dot}`} aria-hidden="true" />
                      <svg class="pill-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" aria-hidden="true">
                        <circle cx="6" cy="5" r="2" />
                        <path d="M2.5 12.5v-1a3.5 3.5 0 0 1 7 0v1M10.5 3.2a2 2 0 0 1 0 3.6M11.5 8.5a3 3 0 0 1 2 2.8v1.2" />
                      </svg>
                      <span>{subagents.length}<span class="agents-pill-label"> {subagents.length === 1 ? "agent" : "agents"}</span></span>
                    </button>
                    <AgentsPopover binding={menuBindings.agents} open={openMenu === "agents"} agents={agentsInfo.sorted} hasRunning={agentsInfo.hasRunning} summary={agentsInfo.summary} onOpenSubagent={client.openSubagent} onClose={() => closeMenu()} />
                  </div>
                )}
              </div>

              <div class="toolbar-right">
                {statuses.map((s) => <span class="status-pill" key={s.key}>{s.text}</span>)}
                {!draftMode && onTriggerAction && composerActions.map((action, index) => {
                  const hasIcon = hasComposerActionIcon(action.icon);
                  const tooltip = action.title || `${action.label} (${action.command})`;
                  return (
                    <button
                      type="button"
                      key={`${action.command}-${index}`}
                      class={hasIcon ? "icon-btn composer-action-btn" : "pill-btn composer-action-btn"}
                      title={tooltip}
                      aria-label={action.label}
                      disabled={!composerActionEnabled}
                      onClick={() => onTriggerAction(action)}
                    >
                      {hasIcon ? <ComposerActionIcon name={action.icon!} size={14} /> : action.label}
                    </button>
                  );
                })}
                {!draftMode && (
                  <button type="button" class="icon-btn archive-btn" title="Archive session" aria-label="Archive session" disabled={archiving || Boolean(exited) || !loaded} onClick={handleArchiveClick}>
                    <ArchiveIcon size={14} />
                  </button>
                )}
                {(busySend || pausedForRestart) && !submitEnabled ? (
                  <button type="button" class="action-btn action-stop" title="Stop (Esc)" aria-label="Stop" onClick={stop}>
                    <StopIcon />
                  </button>
                ) : (
                  <button
                    type="submit" class={`action-btn ${busySend ? "action-steer" : "action-send"}`}
                    title={isStreaming ? (touch ? "Steer" : "Steer (Enter)") : (isCompacting || pausedForRestart) ? (touch ? "Queue" : "Queue (Enter)") : sendTitle}
                    aria-label={busySend ? "Send steering message" : "Send"} disabled={!submitEnabled} {...stayGesture}
                  >
                    {busySend ? <SteerIcon /> : <SendIcon />}
                  </button>
                )}
              </div>
            </div>
          </form>

          <WidgetList className="composer-bottom" widgets={belowWidgets} />
        </div>
      </div>

      {!draftMode && (
        <dialog
          ref={confirmDialogRef} class="confirm-dialog" aria-labelledby={archiveTitleId}
          {...({ closedby: "closerequest" } as Record<string, unknown>)}
          onClose={(ev) => {
            const dialog = ev.currentTarget as HTMLDialogElement;
            const result = dialog.returnValue;
            dialog.returnValue = "";
            if (result === "confirm") { setArchiving(true); client.archive?.({ force: true }); }
          }}
        >
          <form method="dialog" class="confirm-dialog-form">
            <h1 id={archiveTitleId} class="confirm-dialog-title">Archive active session?</h1>
            <p class="confirm-dialog-body">
              This session still has active work running. Archiving will stop the running session and any active subagents or background tasks.
            </p>
            <div class="confirm-dialog-actions">
              <button ref={cancelArchiveRef} type="submit" value="cancel" class="btn" autoFocus>Cancel</button>
              <button type="submit" value="confirm" class="btn btn-danger">Archive &amp; stop</button>
            </div>
          </form>
        </dialog>
      )}
      {previewImage && <ImageLightbox preview={previewImage} onClose={onClosePreview} fallbackFocus={inputRef} />}
    </>
  );
}, areComposerPropsEqual);
