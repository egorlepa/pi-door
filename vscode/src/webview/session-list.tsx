import { render } from "preact";
import type { SessionSummary } from "../../../web/client";

export interface SessionListData {
  items: SessionSummary[];
  emptyText?: string;
}

type SessionListProps = SessionListData & {
  selectedId?: string;
} & (
  { href: (item: SessionSummary) => string; open?: never }
  | { open: (id: string) => void; href?: never }
);

function formatRelativeTime(mtimeMs: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - mtimeMs) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days}d` : new Date(mtimeMs).toLocaleDateString();
}

function SessionList({ items, emptyText, selectedId, href, open }: SessionListProps) {
  return (
    <>
      {emptyText && <p class="session-list-message" role="status">{emptyText}</p>}
      {items.length > 0 && (
        <ul class="session-list" aria-label="Sessions">
          {items.map((item) => {
            const status = item.status === "idle" ? "open" : item.status;
            const title = `${item.title}\n${item.cwd}`;
            const content = (
              <>
                <span class={`session-list-dot session-list-dot-${status}`} aria-hidden="true" />
                <span class="session-list-title">{item.title}</span>
                <span class="session-list-meta">{status === "running" ? "running" : formatRelativeTime(item.updatedAt)}</span>
              </>
            );
            return (
              <li key={item.id} class={`session-list-item-${status}`}>
                {href ? (
                  <a class="session-list-row" href={href(item)} title={title} aria-current={selectedId === item.id ? "page" : undefined}>{content}</a>
                ) : (
                  <button type="button" class="session-list-row" title={title} onClick={() => open(item.id)}>{content}</button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

export function mountSessionList(root: HTMLElement, props: SessionListProps): void {
  render(<SessionList {...props} />, root);
}
