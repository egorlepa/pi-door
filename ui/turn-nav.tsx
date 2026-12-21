import type { RefObject } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { parseUserMessage } from "../shared/attached-files";
import type { AgentMessage } from "../shared/protocol";
import { extractImages, extractTextOnly } from "../shared/session-state";

export interface TurnAnchor {
  key: string;
  index: number;
  label: string;
}

export interface TurnSpan {
  top: number;
  bottom: number;
}

const MAX_LABEL_LEN = 140;

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateLabel(text: string): string {
  if (text.length <= MAX_LABEL_LEN) return text;
  return `${text.slice(0, MAX_LABEL_LEN - 1).trimEnd()}…`;
}

export function extractTurnAnchors(messages: readonly AgentMessage[]): TurnAnchor[] {
  const turns: TurnAnchor[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    const rawText = extractTextOnly(msg.content);
    const hasStructured = Boolean(msg.skill) || Boolean(msg.files?.length);
    const parsed = hasStructured
      ? { skill: msg.skill ?? null, files: msg.files ?? [], text: rawText }
      : parseUserMessage(rawText);
    const cleanText = collapseWhitespace(parsed.text);
    const images = extractImages(msg.content);

    let label = "";
    if (parsed.skill && cleanText) label = `/${parsed.skill.name} ${cleanText}`;
    else if (parsed.skill) label = `/${parsed.skill.name}`;
    else if (cleanText) label = cleanText;
    else if (images.length === 1) label = "[Image]";
    else if (images.length > 1) label = `[${images.length} images]`;
    else if (parsed.files.length > 0) label = parsed.files.map((f) => f.name).join(", ");
    else label = `Turn ${turns.length + 1}`;

    turns.push({
      key: `${msg.timestamp}-${i}`,
      index: turns.length,
      label: truncateLabel(label),
    });
  }
  return turns;
}

export function computeVisibleTurnIndices(
  spans: readonly TurnSpan[],
  viewportHeight: number,
): { visible: number[]; current: number } {
  if (spans.length === 0) return { visible: [], current: -1 };
  if (viewportHeight <= 0) return { visible: [spans.length - 1], current: spans.length - 1 };

  const edgeMargin = Math.min(24, viewportHeight * 0.08);
  const visible: number[] = [];
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    if (span.bottom > edgeMargin && span.top < viewportHeight - edgeMargin) {
      visible.push(i);
    }
  }

  if (visible.length === 0) {
    let fallback = 0;
    const mid = viewportHeight * 0.5;
    for (let i = 0; i < spans.length; i++) {
      if (spans[i]!.top <= mid) fallback = i;
      else break;
    }
    return { visible: [fallback], current: fallback };
  }

  const anchorThreshold = viewportHeight * 0.25;
  const current = visible.find((idx) => spans[idx]!.bottom > anchorThreshold) ?? visible[visible.length - 1]!;
  return { visible, current };
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function scrollChildIntoContainer(container: HTMLElement, child: HTMLElement): void {
  const childTop = child.offsetTop;
  const childBottom = childTop + child.offsetHeight;
  if (childTop < container.scrollTop) {
    container.scrollTop = childTop;
  } else if (childBottom > container.scrollTop + container.clientHeight) {
    container.scrollTop = childBottom - container.clientHeight;
  }
}

export function TurnNav({
  turns,
  scrollContainerRef,
  innerRef,
  active,
  onJumpToTurn,
}: {
  turns: readonly TurnAnchor[];
  scrollContainerRef: RefObject<HTMLDivElement>;
  innerRef: RefObject<HTMLDivElement>;
  active: boolean;
  onJumpToTurn: (target: HTMLElement) => void;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const [tracking, setTracking] = useState<{ visible: number[]; current: number }>(() => ({
    visible: turns.length > 0 ? [turns.length - 1] : [],
    current: turns.length - 1,
  }));

  const visibleSet = useMemo(() => new Set(tracking.visible), [tracking.visible]);

  const measure = useCallback(() => {
    const list = scrollContainerRef.current;
    const inner = innerRef.current;
    if (!list || !inner || !list.clientHeight || turns.length < 2) return;

    const elByKey = new Map<string, HTMLElement>();
    for (const el of inner.querySelectorAll<HTMLElement>("[data-turn-key]")) {
      const key = el.dataset.turnKey;
      if (key) elByKey.set(key, el);
    }

    const listRect = list.getBoundingClientRect();
    const innerRect = inner.getBoundingClientRect();
    const rects: (DOMRect | null)[] = turns.map((turn) => elByKey.get(turn.key)?.getBoundingClientRect() ?? null);
    const spans: TurnSpan[] = [];

    for (let i = 0; i < turns.length; i++) {
      const rect = rects[i];
      if (!rect) {
        spans.push({ top: Number.POSITIVE_INFINITY, bottom: Number.NEGATIVE_INFINITY });
        continue;
      }
      let nextTop = Math.max(rect.bottom - listRect.top, innerRect.bottom - listRect.top);
      for (let j = i + 1; j < turns.length; j++) {
        const nextRect = rects[j];
        if (nextRect) {
          nextTop = nextRect.top - listRect.top;
          break;
        }
      }
      spans.push({ top: rect.top - listRect.top, bottom: nextTop });
    }

    const next = computeVisibleTurnIndices(spans, listRect.height);
    setTracking((prev) =>
      prev.current === next.current && sameNumberArray(prev.visible, next.visible) ? prev : next,
    );
  }, [scrollContainerRef, innerRef, turns]);

  useLayoutEffect(() => {
    const list = scrollContainerRef.current;
    const inner = innerRef.current;
    if (!active || !list || !inner || turns.length < 2) return;

    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        measure();
      });
    };

    measure();
    list.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(inner);
    observer.observe(list);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      list.removeEventListener("scroll", schedule);
      observer.disconnect();
    };
  }, [active, turns, scrollContainerRef, innerRef, measure]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail || tracking.current < 0) return;
    const activeTick = rail.children[tracking.current] as HTMLElement | undefined;
    if (activeTick) scrollChildIntoContainer(rail, activeTick);
  }, [tracking.current, turns.length]);

  const handleJump = useCallback((turn: TurnAnchor) => {
    const inner = innerRef.current;
    if (!inner) return;
    const target = inner.querySelector<HTMLElement>(`[data-turn-key="${CSS.escape(turn.key)}"]`);
    if (target) onJumpToTurn(target);
  }, [innerRef, onJumpToTurn]);

  if (turns.length < 2) return null;

  return (
    <nav class="turn-nav" aria-label="Conversation turns">
      <div ref={railRef} class="turn-nav-rail">
        {turns.map((turn) => {
          const isVisible = visibleSet.has(turn.index);
          const isCurrent = tracking.current === turn.index;
          return (
            <button
              key={turn.key}
              type="button"
              class={`turn-nav-tick ${isVisible ? "is-visible" : ""}`}
              aria-label={`Jump to turn ${turn.index + 1}: ${turn.label}`}
              aria-current={isCurrent ? "true" : undefined}
              onClick={() => handleJump(turn)}
            >
              <span class="turn-nav-dot" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </nav>
  );
}
