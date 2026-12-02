import * as crypto from "node:crypto";
import type { ImageContent, QueuedPromptItem } from "../shared/protocol";

export type QueueKind = "steering" | "followUp";
export type RpcQueue = Partial<Record<QueueKind, string[]>>;

export interface QueuedPrompt {
  id: string;
  text: string;
  images?: ImageContent[];
  origin: "compaction" | "rpc";
  rpc?: { kind: QueueKind; text: string };
}

export interface ClearedQueuePlan {
  queuedPrompts: QueuedPrompt[];
  held: Map<string, QueuedPrompt>;
  replayOrder: QueuedPrompt[];
}

export interface RestoredDraft {
  text: string;
  images: ImageContent[];
  restoredIds: Set<string>;
}

export function toQueuedPromptItem(item: QueuedPrompt): QueuedPromptItem {
  return {
    id: item.id,
    text: item.text,
    ...(item.images?.length ? { images: item.images } : {}),
  };
}

export function queueCandidates(
  previous: QueuedPrompt[],
  kind: QueueKind,
  texts: string[],
): QueuedPrompt[] {
  const candidates = previous.filter((item) => item.rpc?.kind === kind);
  const consumed = candidates.length - texts.length;
  if (consumed > 0 && texts.every((text, i) => candidates[consumed + i]?.rpc?.text === text)) {
    return candidates.slice(consumed);
  }
  return candidates;
}

function matchClearedRpcItems(
  beforeClear: QueuedPrompt[],
  cleared: RpcQueue | undefined,
  createId: () => string,
): QueuedPrompt[] {
  const items: QueuedPrompt[] = [];
  for (const kind of ["steering", "followUp"] as const) {
    const texts = cleared?.[kind] ?? [];
    const candidates = queueCandidates(beforeClear, kind, texts);
    for (const text of texts) {
      const index = candidates.findIndex((queued) => queued.rpc?.text === text);
      const [queued] = index >= 0 ? candidates.splice(index, 1) : [];
      items.push(queued ?? { id: createId(), text, origin: "rpc", rpc: { kind, text } });
    }
  }
  return items;
}

export function planClearedQueue(
  beforeClear: QueuedPrompt[],
  current: QueuedPrompt[],
  cleared: RpcQueue | undefined,
  options?: {
    excludeId?: string;
    createId?: () => string;
  },
): ClearedQueuePlan {
  const createId = options?.createId ?? (() => crypto.randomUUID());
  const replayOrder = matchClearedRpcItems(beforeClear, cleared, createId)
    .filter((item) => item.id !== options?.excludeId);
  const matched = new Map(replayOrder.map((item) => [item.id, item]));

  const liveItems = new Set(current);
  const held = new Map<string, QueuedPrompt>();
  const ordered = [...new Set([...beforeClear, ...replayOrder, ...current])];
  const queuedPrompts: QueuedPrompt[] = [];
  for (const queued of ordered) {
    if (matched.has(queued.id)) {
      const copy: QueuedPrompt = { ...queued, rpc: undefined };
      held.set(copy.id, copy);
      queuedPrompts.push(copy);
    } else if (liveItems.has(queued) && (!queued.rpc || !beforeClear.includes(queued))) {
      queuedPrompts.push(queued);
    }
  }

  return { queuedPrompts, held, replayOrder };
}

export function collectRestoredDraft(
  beforeClear: QueuedPrompt[],
  cleared: RpcQueue | undefined,
  options?: {
    includeCompaction?: boolean;
    createId?: () => string;
  },
): RestoredDraft {
  const createId = options?.createId ?? (() => crypto.randomUUID());
  const rpcItems = matchClearedRpcItems(beforeClear, cleared, createId);
  const compactionItems = options?.includeCompaction
    ? beforeClear.filter((item) => item.origin === "compaction")
    : [];

  const all = [...rpcItems, ...compactionItems];
  const texts: string[] = [];
  const images: ImageContent[] = [];
  const restoredIds = new Set<string>();
  for (const item of all) {
    restoredIds.add(item.id);
    if (item.text.trim()) texts.push(item.text);
    if (item.images?.length) images.push(...item.images);
  }
  return {
    text: texts.join("\n\n"),
    images,
    restoredIds,
  };
}
