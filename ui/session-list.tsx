import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { sessionScopeDisplay, sortInboxSessions, type SessionSummary } from "../shared/client";

export interface SessionListData {
  items: SessionSummary[];
  emptyText?: string;
  showScope?: boolean;
  sortByAttention?: boolean;
  showAttention?: boolean;
}

type SessionListProps = SessionListData & {
  selectedId?: string;
  archive?: (item: SessionSummary) => void;
} & (
  { href: (item: SessionSummary) => string; open?: never }
  | { open: (id: string) => void; href?: never }
);

function ArchiveBoxIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="3" rx="0.75" stroke="currentColor" stroke-width="1.3" />
      <path d="M3 5.5v7.25a.75.75 0 0 0 .75.75h8.5a.75.75 0 0 0 .75-.75V5.5" stroke="currentColor" stroke-width="1.3" />
      <path d="M6.25 8.5h3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

const absoluteTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatAbsoluteTime(mtimeMs: number): string {
  return absoluteTimeFormatter.format(mtimeMs);
}

function formatRelativeTime(mtimeMs: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - mtimeMs) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days}d` : new Date(mtimeMs).toLocaleDateString();
}

function visibleAttention(item: SessionSummary, showAttention: boolean): SessionSummary["attention"] {
  if (item.attention === "dialog") return "dialog";
  return showAttention ? item.attention : undefined;
}

function activeDotClass(item: SessionSummary, showAttention: boolean): string {
  const attention = visibleAttention(item, showAttention);
  if (attention === "dialog") return "session-list-dot-dialog";
  if (attention === "error") return "session-list-dot-error";
  if (attention === "done") return "session-list-dot-unread";
  if (item.status === "running" || item.activeWork) return "session-list-dot-running";
  if (item.status === "idle") return "session-list-dot-open";
  return "session-list-dot-unloaded";
}

function formatMeta(item: SessionSummary, archived: boolean, showAttention: boolean): { text: string; tone?: string } {
  if (archived) return { text: formatRelativeTime(item.updatedAt) };
  const attention = visibleAttention(item, showAttention);
  if (attention === "dialog") return { text: "action", tone: "dialog" };
  if (attention === "error") return { text: "error", tone: "error" };
  if (item.status === "running" || item.activeWork) return { text: "running", tone: "running" };
  if (attention === "done") return { text: "ready", tone: "done" };
  return { text: formatRelativeTime(item.updatedAt) };
}

function renderRow(
  item: SessionSummary,
  archived: boolean,
  selectedId: string | undefined,
  showScope: boolean,
  showAttention: boolean,
  href: ((item: SessionSummary) => string) | undefined,
  open: ((id: string) => void) | undefined,
  archive: ((item: SessionSummary) => void) | undefined,
) {
  const status = archived ? "archived" : (item.status === "idle" ? "open" : item.status);
  const attention = archived ? undefined : visibleAttention(item, showAttention);
  const attentionClass = attention ? ` session-list-item-attention-${attention}` : "";
  const titleParts = [item.title, item.cwd];
  if (archived && item.archiveReason) titleParts.push(`Archived: ${item.archiveReason}`);
  const title = titleParts.join("\n");
  const meta = formatMeta(item, archived, showAttention);
  const scopeText = showScope ? sessionScopeDisplay(item) : undefined;
  const metaNode = meta.tone ? (
    <span class={`session-list-meta session-list-meta-${meta.tone}`}>{meta.text}</span>
  ) : (
    <time
      class="session-list-meta"
      dateTime={new Date(item.updatedAt).toISOString()}
      title={formatAbsoluteTime(item.updatedAt)}
    >
      {meta.text}
    </time>
  );

  const content = showScope ? (
    <>
      {!archived && <span class={`session-list-dot ${activeDotClass(item, showAttention)}`} aria-hidden="true" />}
      <span class="session-list-body">
        <span class="session-list-primary">
          <span class="session-list-title">{item.title}</span>
          {metaNode}
        </span>
        <span class="session-list-scope">{scopeText}</span>
      </span>
    </>
  ) : (
    <>
      {!archived && <span class={`session-list-dot ${activeDotClass(item, showAttention)}`} aria-hidden="true" />}
      <span class="session-list-title">{item.title}</span>
      {metaNode}
    </>
  );

  return (
    <li key={item.id} class={`session-list-item session-list-item-${status}${attentionClass}${showScope ? " session-list-item-scoped" : ""}`}>
      {href ? (
        <a class="session-list-row" href={href(item)} title={title} aria-current={selectedId === item.id ? "page" : undefined}>{content}</a>
      ) : (
        <button type="button" class="session-list-row" title={title} aria-current={selectedId === item.id ? "page" : undefined} onClick={() => open!(item.id)}>{content}</button>
      )}
      {!archived && archive && (
        <button
          type="button"
          class="session-list-archive-btn"
          title="Archive session"
          aria-label={`Archive ${item.title}`}
          onClick={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            archive(item);
          }}
        >
          <ArchiveBoxIcon />
        </button>
      )}
    </li>
  );
}

function SessionList({ items, emptyText, selectedId, showScope = false, sortByAttention = false, showAttention = sortByAttention || showScope, href, open, archive }: SessionListProps) {
  const ordered = sortByAttention ? sortInboxSessions(items) : items;
  const activeItems: SessionSummary[] = [];
  const archivedItems: SessionSummary[] = [];
  for (const item of ordered) {
    if (item.lifecycle === "archived") archivedItems.push(item);
    else activeItems.push(item);
  }
  const selectedInArchive = Boolean(selectedId && archivedItems.some((item) => item.id === selectedId));
  const [archiveOpen, setArchiveOpen] = useState(selectedInArchive);

  useEffect(() => {
    if (selectedInArchive) setArchiveOpen(true);
  }, [selectedInArchive]);

  return (
    <>
      {emptyText && <p class="session-list-message" role="status">{emptyText}</p>}
      {activeItems.length > 0 && (
        <ul class="session-list" aria-label="Active sessions">
          {activeItems.map((item) => renderRow(item, false, selectedId, showScope, showAttention, href, open, archive))}
        </ul>
      )}
      {archivedItems.length > 0 && (
        <details
          class="session-archive-fold"
          open={archiveOpen}
          onToggle={(ev) => setArchiveOpen((ev.currentTarget as HTMLDetailsElement).open)}
        >
          <summary class="session-archive-summary">
            <svg class="session-archive-chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <span>Archive</span>
            <span class="session-archive-count">{archivedItems.length}</span>
          </summary>
          <ul class="session-list session-list-archived" aria-label="Archived sessions">
            {archivedItems.map((item) => renderRow(item, true, selectedId, showScope, showAttention, href, open, undefined))}
          </ul>
        </details>
      )}
    </>
  );
}

export function mountSessionList(root: HTMLElement, props: SessionListProps): void {
  render(<SessionList {...props} />, root);
}
