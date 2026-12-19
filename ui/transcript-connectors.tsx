import type { RefObject } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useViewActive } from "./session-client";

interface Connector {
  id: string;
  start: number;
  end: number;
  ticks: number[];
  lane: number;
}

const anchorSelector = "[data-connector-start], [data-connector-event]";

function measureConnectors(transcript: HTMLDivElement): Connector[] {
  const groups = new Map<string, { start: HTMLElement; events: HTMLElement[] }>();
  for (const anchor of transcript.querySelectorAll<HTMLElement>(anchorSelector)) {
    const { connectorStart, connectorEvent } = anchor.dataset;
    if (connectorStart) groups.set(connectorStart, { start: anchor, events: [] });
    else if (connectorEvent) groups.get(connectorEvent)?.events.push(anchor);
  }
  if (groups.size === 0) return [];

  const connectors: Connector[] = [];
  const origin = transcript.getBoundingClientRect().top;
  const center = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return rect.top + rect.height / 2 - origin;
  };

  for (const [id, { start: anchor, events }] of groups) {
    if (events.length === 0) continue;
    const start = center(anchor);
    const end = center(events[events.length - 1]);
    if (end <= start) continue;
    const ticks = events.slice(0, -1).map((event) => center(event) - start);
    connectors.push({ id, start, end, ticks, lane: 0 });
  }

  const lanes: Connector[][] = [];
  const shortestFirst = connectors.toSorted((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start);
  for (const connector of shortestFirst) {
    for (let lane = lanes.length - 1; lane >= 0; lane--) {
      if (lanes[lane].some((other) => connector.start <= other.end + 1 && other.start <= connector.end + 1)) {
        // Leave every shorter overlapping connector closer to the dots.
        connector.lane = lane + 1;
        break;
      }
    }
    (lanes[connector.lane] ??= []).push(connector);
  }
  return connectors;
}

function nodeHasConnector(node: Node): boolean {
  return node instanceof Element && (node.matches(anchorSelector) || node.querySelector(anchorSelector) !== null);
}

function connectorAtHeader(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return;
  const anchor = target.closest(".card-toggle")?.querySelector<HTMLElement>(anchorSelector);
  return anchor?.dataset.connectorStart ?? anchor?.dataset.connectorEvent;
}

export function TranscriptConnectors({ innerRef }: { innerRef: RefObject<HTMLDivElement> }) {
  const viewActive = useViewActive();
  const overlayRef = useRef<HTMLDivElement>(null);
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [hoveredConnector, setHoveredConnector] = useState<string>();
  const [focusedConnector, setFocusedConnector] = useState<string>();
  const highlightedConnector = hoveredConnector ?? focusedConnector;

  useLayoutEffect(() => {
    if (!viewActive) return;
    const transcript = innerRef.current;
    const overlay = overlayRef.current;
    if (!transcript || !overlay) return;
    let frame: number | undefined;
    let hasConnectors = false;
    const update = () => {
      const measured = measureConnectors(transcript);
      hasConnectors = measured.length > 0;
      setConnectors((previous) => {
        const unchanged = previous.length === measured.length && previous.every((connector, index) => {
          const next = measured[index];
          return connector.id === next.id && connector.start === next.start && connector.end === next.end &&
            connector.lane === next.lane && connector.ticks.length === next.ticks.length &&
            connector.ticks.every((tick, tickIndex) => tick === next.ticks[tickIndex]);
        });
        return unchanged ? previous : measured;
      });
    };
    const scheduleUpdate = () => {
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        update();
      });
    };
    const resize = new ResizeObserver(() => {
      if (hasConnectors) scheduleUpdate();
    });
    resize.observe(transcript);
    const mutations = new MutationObserver((records) => {
      for (const record of records) {
        if (overlay.contains(record.target)) continue;
        if (record.type === "attributes") {
          scheduleUpdate();
          return;
        }
        for (const node of record.addedNodes) {
          if (nodeHasConnector(node)) {
            scheduleUpdate();
            return;
          }
        }
        if (hasConnectors) {
          for (const node of record.removedNodes) {
            if (nodeHasConnector(node)) {
              scheduleUpdate();
              return;
            }
          }
        }
      }
    });
    mutations.observe(transcript, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-connector-start", "data-connector-event"],
    });
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType !== "touch") setHoveredConnector(connectorAtHeader(event.target));
    };
    const onPointerLeave = () => setHoveredConnector(undefined);
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      setFocusedConnector(target instanceof Element && target.matches(":focus-visible")
        ? connectorAtHeader(target)
        : undefined);
    };
    const onFocusOut = () => setFocusedConnector(undefined);
    transcript.addEventListener("pointerover", onPointerOver);
    transcript.addEventListener("pointerleave", onPointerLeave);
    transcript.addEventListener("focusin", onFocusIn);
    transcript.addEventListener("focusout", onFocusOut);
    update();
    return () => {
      transcript.removeEventListener("pointerover", onPointerOver);
      transcript.removeEventListener("pointerleave", onPointerLeave);
      transcript.removeEventListener("focusin", onFocusIn);
      transcript.removeEventListener("focusout", onFocusOut);
      resize.disconnect();
      mutations.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [innerRef, viewActive]);

  const laneCount = connectors.reduce((count, { lane }) => Math.max(count, lane + 1), 1);
  const laneWidthPercent = 100 / laneCount;
  return (
    <div class="transcript-connectors" aria-hidden="true" ref={overlayRef}>
      {connectors.map(({ id, start, end, ticks, lane }) => (
        <div
          class={`transcript-connector${id === highlightedConnector ? " is-highlighted" : ""}`}
          key={id}
          style={{
            top: start,
            height: end - start + 1,
            right: `min(${lane * 7}px, ${lane * laneWidthPercent}%)`,
            width: `min(6px, ${0.8 * laneWidthPercent}%)`,
          }}
        >
          {ticks.map((top) => <span class="transcript-connector-tick" key={top} style={{ top }} />)}
        </div>
      ))}
    </div>
  );
}
