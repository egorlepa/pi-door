import { render } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  dateGroup, sessionAttention, sessionDisplayTitle, sessionScopeDisplay, sortInboxSessions, sortSubagents, subagentTreeView, type SessionSummary, type SubagentFold,
} from "../shared/client";
import type { SubagentItem } from "../shared/protocol";
import { formatTokens, shortModelName } from "../shared/session-state";
import { ArchiveIcon } from "./icons";
import { createListMotion } from "./motion";

interface SessionListData {
  items: SessionSummary[];
  emptyText?: string;
  showNodeBadges?: boolean;
  localNodeId?: string;
  nodeLabels?: Readonly<Record<string, string>>;
}

type SessionListProps = SessionListData & {
  selectedId?: string;
  selectedSubagentId?: string;
  /** What the list shows (a node filter): rows of another view replace each other without motion. */
  view?: string;
  open: (id: string) => void;
  openSubagent?: (parentId: string, subagentId: string) => void;
  archive: (item: SessionSummary) => void;
};

const absoluteTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatAbsoluteTime(mtimeMs: number): string {
  return Number.isFinite(mtimeMs) ? absoluteTimeFormatter.format(mtimeMs) : "";
}

function formatRelativeTime(mtimeMs: number): string {
  if (!Number.isFinite(mtimeMs)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - mtimeMs) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days}d` : new Date(mtimeMs).toLocaleDateString();
}

export function describeRowState(
  item: SessionSummary,
  archived: boolean,
): { dotClass: string; text: string; tone?: string } {
  if (archived) return { dotClass: "session-list-dot-unloaded", text: formatRelativeTime(item.updatedAt) };
  if (item.nodeOffline) return { dotClass: "session-list-dot-offline", text: "offline", tone: "offline" };
  const attention = sessionAttention(item);
  if (attention === "dialog") return { dotClass: "session-list-dot-dialog", text: "action", tone: "dialog" };
  if (attention === "error") return { dotClass: "session-list-dot-error", text: "error", tone: "error" };
  if (attention === "done") return { dotClass: "session-list-dot-unread", text: "ready", tone: "done" };
  if (item.pausedForRestart) return { dotClass: "session-list-dot-paused", text: "paused", tone: "paused" };
  if (item.status === "running" || item.activeWork) return { dotClass: "session-list-dot-running", text: "running", tone: "running" };
  const dotClass = item.status === "idle" ? "session-list-dot-open" : "session-list-dot-unloaded";
  return { dotClass, text: formatRelativeTime(item.updatedAt) };
}

function describeSubagentState(sub: SubagentItem): { dotClass: string; text: string; tone?: string } {
  if (sub.status === "starting" || sub.status === "running") {
    return { dotClass: "session-list-dot-running", text: sub.status, tone: "running" };
  }
  if (sub.status === "idle") {
    return { dotClass: "session-list-dot-open", text: "idle" };
  }
  return {
    dotClass: "session-list-dot-unloaded",
    text: formatRelativeTime(sub.startedAt),
  };
}

function subagentTooltip(sub: SubagentItem): string {
  const details = [
    sub.type,
    sub.model ? shortModelName(sub.model) : undefined,
    sub.turns > 0 ? `${sub.turns} turns` : undefined,
    sub.tokens > 0 ? `${formatTokens(sub.tokens)} tok` : undefined,
    sub.currentTool,
  ].filter(Boolean);
  const lines = [`${sub.name} (${sub.ref}) - ${sub.status}`];
  if (details.length > 0) lines.push(details.join(" · "));
  if (sub.cwd) lines.push(sub.cwd);
  return lines.join("\n");
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

function foldLabel(fold: SubagentFold): string {
  return `${fold.open ? "Hide" : "Show"} ${fold.count} ${fold.kind}`;
}

const Chevron = ({ class: className, size }: { class: string; size: number }) => (
  <svg class={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

interface TreeState {
  expanded: Readonly<Record<string, boolean>>;
  showAll: Readonly<Record<string, boolean>>;
  toggleExpanded: (id: string, next: boolean, defaultExpanded: boolean) => void;
  toggleShowAll: (id: string) => void;
  sublistBaseId: string;
}

interface RowContext extends TreeState {
  selectedId?: string;
  selectedSubagentId?: string;
  showNodeBadges?: boolean;
  localNodeId?: string;
  nodeLabels?: Readonly<Record<string, string>>;
  open: (id: string) => void;
  openSubagent?: (parentId: string, subagentId: string) => void;
  archive: (item: SessionSummary) => void;
}

function renderRow(item: SessionSummary, archived: boolean, ctx: RowContext) {
  const { selectedId, selectedSubagentId, open, openSubagent, archive } = ctx;
  const status = archived ? "archived" : (item.status === "idle" ? "open" : item.status);
  const attention = archived ? undefined : sessionAttention(item);
  const isUntitled = !item.title.trim();
  const displayTitle = sessionDisplayTitle(item.title);
  const titleParts = [displayTitle, item.cwd];
  if (archived && item.archiveReason) titleParts.push(`Archived: ${item.archiveReason}`);
  const title = titleParts.join("\n");
  const meta = describeRowState(item, archived);
  const scopeText = sessionScopeDisplay(item);
  const hasValidTime = Number.isFinite(item.updatedAt);
  const subagents = item.subagents?.length ? sortSubagents(item.subagents) : [];
  const hasSubagents = subagents.length > 0;
  const liveCount = archived ? 0 : subagents.filter((s) => s.status !== "stopped").length;
  const hasLiveChild = liveCount > 0;
  const selectedChildId = selectedId === item.id ? selectedSubagentId : undefined;
  const hasSelectedChild = Boolean(selectedChildId && subagents.some((s) => s.id === selectedChildId));
  const expanded = hasSubagents && (hasSelectedChild || (ctx.expanded[item.id] ?? hasLiveChild));
  const tree = expanded ? subagentTreeView(subagents, { showAll: ctx.showAll[item.id], selectedId: selectedChildId }) : undefined;
  const sublistId = `${ctx.sublistBaseId}-${item.id}`;
  const isParentSelected = selectedId === item.id && !selectedSubagentId;
  const countTitle = hasLiveChild
    ? `${liveCount} live, ${subagents.length - liveCount} stopped`
    : plural(subagents.length, "subagent");

  const metaNode = meta.tone ? (
    <span class={`session-list-meta session-list-meta-${meta.tone}`}>{meta.text}</span>
  ) : hasValidTime ? (
    <time
      class="session-list-meta"
      dateTime={new Date(item.updatedAt).toISOString()}
      title={formatAbsoluteTime(item.updatedAt)}
    >
      {meta.text}
    </time>
  ) : (
    <span class="session-list-meta">{meta.text}</span>
  );

  const nodeLabel = item.nodeId ? (ctx.nodeLabels?.[item.nodeId] ?? item.nodeId) : undefined;
  const showNodeBadge = Boolean(ctx.showNodeBadges && item.nodeId);
  const itemClass = [
    "session-list-item",
    `session-list-item-${status}`,
    attention ? `session-list-item-attention-${attention}` : "",
    item.nodeOffline && !archived ? "session-list-item-offline" : "",
    hasSubagents ? "session-list-item-has-children" : "",
    expanded ? "is-tree-open" : "",
  ].filter(Boolean).join(" ");

  return (
    <li key={item.id} class={itemClass} data-motion={archived ? undefined : item.id}>
      <div class="session-list-head">
        <button
          type="button"
          class="session-list-row"
          data-session-id={item.id}
          title={title}
          aria-current={isParentSelected ? "page" : undefined}
          onClick={() => open(item.id)}
        >
          <span class={`session-list-dot ${meta.dotClass}`} aria-hidden="true" />
          <span class="session-list-body">
            <span class="session-list-primary">
              <span class={isUntitled ? "session-list-title session-list-title-untitled" : "session-list-title"}>{displayTitle}</span>
              {metaNode}
            </span>
            <span class="session-list-secondary">
              {showNodeBadge && <span class="session-list-node" title={`Node: ${item.nodeId}`}>{nodeLabel}</span>}
              <span class="session-list-scope">{scopeText}</span>
              {hasSubagents && !expanded && (
                <span class="session-list-agents" title={countTitle}>
                  {hasLiveChild
                    ? <><span class="session-list-agents-live">{liveCount} live</span> / {subagents.length}</>
                    : plural(subagents.length, "agent")}
                </span>
              )}
            </span>
          </span>
        </button>
        {hasSubagents && (
          <button
            type="button"
            class="session-list-expand-btn"
            aria-expanded={expanded}
            aria-controls={sublistId}
            aria-label={`${plural(subagents.length, "subagent")} of ${displayTitle}`}
            title={expanded ? "Hide subagents" : "Show subagents"}
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              ctx.toggleExpanded(item.id, !expanded, hasLiveChild);
            }}
          >
            <Chevron class="session-list-expand-chevron" size={12} />
          </button>
        )}
        {!archived && (
          <button
            type="button"
            class="session-list-archive-btn"
            title="Archive session"
            aria-label={`Archive ${displayTitle}`}
            onClick={(ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              archive(item);
            }}
          >
            <ArchiveIcon size={14} strokeWidth={1.3} />
          </button>
        )}
      </div>
      {tree && (
        <ul id={sublistId} class="session-subagent-list" aria-label={`Subagents of ${displayTitle}`}>
          {tree.visible.map((sub) => {
            const subState = describeSubagentState(sub);
            const isSelected = Boolean(sub.id && selectedChildId === sub.id);
            const canOpen = Boolean(sub.id && openSubagent);
            return (
              <li key={sub.id ?? sub.ref} class={`session-subagent-item session-subagent-item-${sub.status}`}>
                <button
                  type="button"
                  class="session-subagent-row"
                  data-parent-session-id={item.id}
                  data-subagent-id={sub.id}
                  title={subagentTooltip(sub)}
                  disabled={!canOpen}
                  aria-current={isSelected ? "page" : undefined}
                  onClick={() => { if (sub.id && openSubagent) openSubagent(item.id, sub.id); }}
                >
                  <span class={`session-list-dot session-subagent-dot ${subState.dotClass}`} aria-hidden="true" />
                  <span class="session-subagent-name">{sub.name}</span>
                  {sub.nodeId && item.nodeId && sub.nodeId !== item.nodeId && (
                    <span class="session-subagent-node" title={`Running on ${sub.nodeId}`}>
                      @{ctx.nodeLabels?.[sub.nodeId] ?? sub.nodeId}
                    </span>
                  )}
                  <span class={`session-list-meta${subState.tone ? ` session-list-meta-${subState.tone}` : ""}`}>{subState.text}</span>
                </button>
              </li>
            );
          })}
          {tree.fold && (
            <li class="session-subagent-item session-subagent-fold-item">
              <button
                type="button"
                class={`session-subagent-fold${tree.fold.open ? " is-open" : ""}`}
                data-fold-kind={tree.fold.kind}
                onClick={() => ctx.toggleShowAll(item.id)}
              >
                <Chevron class="session-subagent-fold-chevron" size={10} />
                <span>{foldLabel(tree.fold)}</span>
              </button>
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

const withoutKey = <T,>(record: Readonly<Record<string, T>>, ids: readonly string[]): Readonly<Record<string, T>> => {
  if (!ids.some((id) => id in record)) return record;
  const copy = { ...record };
  for (const id of ids) delete copy[id];
  return copy;
};

function SessionList({ items, emptyText, selectedId, selectedSubagentId, view, showNodeBadges, localNodeId, nodeLabels, open, openSubagent, archive, root }: SessionListProps & { root: HTMLElement }) {
  const motion = useRef(createListMotion());
  useLayoutEffect(() => { motion.current(root, view); });
  const ordered = sortInboxSessions(items);
  const activeItems: SessionSummary[] = [];
  const archivedItems: SessionSummary[] = [];
  for (const item of ordered) {
    if (item.lifecycle === "archived") archivedItems.push(item);
    else activeItems.push(item);
  }
  // The inbox order puts attention first; the archive is a plain timeline.
  archivedItems.sort((a, b) => b.updatedAt - a.updatedAt);
  const archiveGroups: { label: string; items: SessionSummary[] }[] = [];
  const now = Date.now();
  for (const item of archivedItems) {
    const label = dateGroup(item.updatedAt, now);
    const group = archiveGroups.find((entry) => entry.label === label);
    if (group) group.items.push(item);
    else archiveGroups.push({ label, items: [item] });
  }
  const selectedInArchive = Boolean(selectedId && archivedItems.some((item) => item.id === selectedId));
  const [archiveOpen, setArchiveOpen] = useState(selectedInArchive);
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({});
  const [showAll, setShowAll] = useState<Readonly<Record<string, boolean>>>({});
  const prevLiveMapRef = useRef<Map<string, boolean>>(new Map());
  const sublistBaseId = useId();

  useEffect(() => {
    if (selectedInArchive) setArchiveOpen(true);
  }, [selectedInArchive]);

  // Once the last live subagent stops, drop manual overrides so the tree settles back to collapsed.
  useEffect(() => {
    const prevLive = prevLiveMapRef.current;
    const nextLive = new Map<string, boolean>();
    const settledIds: string[] = [];
    for (const item of items) {
      const hasLive = item.lifecycle !== "archived" && Boolean(item.subagents?.some((s) => s.status !== "stopped"));
      nextLive.set(item.id, hasLive);
      if (prevLive.get(item.id) === true && !hasLive) settledIds.push(item.id);
    }
    prevLiveMapRef.current = nextLive;
    if (settledIds.length > 0) {
      setExpanded((prev) => withoutKey(prev, settledIds));
      setShowAll((prev) => withoutKey(prev, settledIds));
    }
  }, [items]);

  const ctx: RowContext = {
    selectedId, selectedSubagentId, showNodeBadges, localNodeId, nodeLabels, open, openSubagent, archive, sublistBaseId, expanded, showAll,
    toggleExpanded: (id, next, defaultExpanded) => {
      setExpanded((prev) => next === defaultExpanded ? withoutKey(prev, [id]) : { ...prev, [id]: next });
      if (!next) setShowAll((prev) => withoutKey(prev, [id]));
    },
    toggleShowAll: (id) => setShowAll((prev) => prev[id] ? withoutKey(prev, [id]) : { ...prev, [id]: true }),
  };

  return (
    <>
      {emptyText && <p class="session-list-message" role="status">{emptyText}</p>}
      {activeItems.length > 0 && (
        <ul class="session-list" aria-label="Active sessions">
          {activeItems.map((item) => renderRow(item, false, ctx))}
        </ul>
      )}
      {archivedItems.length > 0 && (
        <details
          class="session-archive-fold"
          data-motion="archive"
          open={archiveOpen}
          onToggle={(ev) => setArchiveOpen((ev.currentTarget as HTMLDetailsElement).open)}
        >
          <summary class="session-archive-summary">
            <Chevron class="session-archive-chevron" size={12} />
            <span>Archive</span>
            <span class="session-archive-count">{archivedItems.length}</span>
          </summary>
          {archiveGroups.map((group) => (
            <section key={group.label} class="session-archive-group">
              <h3 class="session-archive-date">{group.label}</h3>
              <ul class="session-list session-list-archived" aria-label={`Archived sessions, ${group.label}`}>
                {group.items.map((item) => renderRow(item, true, ctx))}
              </ul>
            </section>
          ))}
        </details>
      )}
    </>
  );
}

export function mountSessionList(root: HTMLElement, props: SessionListProps): void {
  render(<SessionList {...props} root={root} />, root);
}
