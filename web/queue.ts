import * as crypto from "node:crypto";
import type { ImageContent, QueuedPromptItem } from "../shared/protocol";

export type QueueKind = "steering" | "followUp";
export type RpcQueue = Partial<Record<QueueKind, string[]>>;

export interface QueuedPrompt {
  id: string;
  text: string;
  images?: ImageContent[];
  previewImages?: ImageContent[];
  origin: "compaction" | "rpc";
  rpc?: { kind: QueueKind; text: string };
}

export interface ClearedQueuePlan {
  queuedPrompts: QueuedPrompt[];
  replayOrder: QueuedPrompt[];
}

export interface RestoredDraft {
  text: string;
  images: ImageContent[];
  restoredIds: Set<string>;
}

const QUEUE_KINDS = ["steering", "followUp"] as const;

export function toQueuedPromptItem(item: QueuedPrompt): QueuedPromptItem {
  const images = item.previewImages ?? item.images;
  return { id: item.id, text: item.text, ...(images?.length ? { images } : {}) };
}

export function queueCandidates(previous: QueuedPrompt[], kind: QueueKind, texts: string[]): QueuedPrompt[] {
  const candidates = previous.filter((item) => item.rpc?.kind === kind);
  const consumed = candidates.length - texts.length;
  return consumed > 0 && texts.every((text, i) => candidates[consumed + i]?.rpc?.text === text)
    ? candidates.slice(consumed)
    : candidates;
}

export function takeMatchingRpcCandidate(candidates: QueuedPrompt[], text: string): QueuedPrompt | undefined {
  const index = candidates.findIndex((item) => item.rpc?.text === text);
  return index >= 0 ? candidates.splice(index, 1)[0] : undefined;
}

function matchClearedRpcItems(beforeClear: QueuedPrompt[], cleared: RpcQueue | undefined, createId: () => string): QueuedPrompt[] {
  const items: QueuedPrompt[] = [];
  for (const kind of QUEUE_KINDS) {
    const texts = cleared?.[kind] ?? [];
    const candidates = queueCandidates(beforeClear, kind, texts);
    for (const text of texts) {
      items.push(takeMatchingRpcCandidate(candidates, text) ?? { id: createId(), text, origin: "rpc", rpc: { kind, text } });
    }
  }
  return items;
}

export function planClearedQueue(
  beforeClear: QueuedPrompt[],
  current: QueuedPrompt[],
  cleared: RpcQueue | undefined,
  options?: { excludeId?: string; createId?: () => string },
): ClearedQueuePlan {
  const replayOrder = matchClearedRpcItems(beforeClear, cleared, options?.createId ?? crypto.randomUUID)
    .filter((item) => item.id !== options?.excludeId);
  const matched = new Set(replayOrder.map((item) => item.id));
  const beforeSet = new Set(beforeClear);
  const liveItems = new Set(current);
  const queuedPrompts: QueuedPrompt[] = [];
  for (const queued of new Set([...beforeClear, ...replayOrder, ...current])) {
    if (matched.has(queued.id)) queuedPrompts.push({ ...queued, rpc: undefined });
    else if (liveItems.has(queued) && (!queued.rpc || !beforeSet.has(queued))) queuedPrompts.push(queued);
  }
  return { queuedPrompts, replayOrder };
}

export function collectRestoredDraft(
  beforeClear: QueuedPrompt[],
  cleared: RpcQueue | undefined,
  options?: { includeCompaction?: boolean; createId?: () => string },
): RestoredDraft {
  const items = [
    ...matchClearedRpcItems(beforeClear, cleared, options?.createId ?? crypto.randomUUID),
    ...(options?.includeCompaction ? beforeClear.filter((item) => item.origin === "compaction") : []),
  ];
  const texts: string[] = [];
  const images: ImageContent[] = [];
  const restoredIds = new Set<string>();
  for (const item of items) {
    restoredIds.add(item.id);
    if (item.text.trim()) texts.push(item.text);
    if (item.images?.length) images.push(...item.images);
  }
  return { text: texts.join("\n\n"), images, restoredIds };
}
