import { expect, test } from "bun:test";
import { collectRestoredDraft, planClearedQueue, queueCandidates, toQueuedPromptItem, type QueuedPrompt } from "../queue";

test("restores steering, follow-up, and compaction prompts in clear order with original text and images", () => {
  const img1 = { type: "image" as const, data: "abc", mimeType: "image/png" };
  const img2 = { type: "image" as const, data: "def", mimeType: "image/jpeg" };
  const followUp: QueuedPrompt = {
    id: "fu-1",
    text: "follow up",
    origin: "rpc",
    rpc: { kind: "followUp", text: "follow up" },
  };
  const steerWithSkill: QueuedPrompt = {
    id: "st-1",
    text: "/skill:grilling check",
    images: [img1],
    origin: "rpc",
    rpc: { kind: "steering", text: "<skill>expanded</skill>\n\ncheck" },
  };
  const imageOnlySteer: QueuedPrompt = {
    id: "st-2",
    text: "",
    images: [img2],
    origin: "rpc",
    rpc: { kind: "steering", text: "" },
  };
  const compaction: QueuedPrompt = {
    id: "cmp-1",
    text: "during compaction",
    origin: "compaction",
  };

  let seq = 0;
  const restored = collectRestoredDraft(
    [followUp, steerWithSkill, imageOnlySteer, compaction],
    {
      steering: ["external steer", "<skill>expanded</skill>\n\ncheck", ""],
      followUp: ["follow up"],
    },
    { includeCompaction: true, createId: () => `ext-${++seq}` },
  );

  expect(restored.text).toBe("external steer\n\n/skill:grilling check\n\nfollow up\n\nduring compaction");
  expect(restored.images).toEqual([img1, img2]);
  expect([...restored.restoredIds]).toEqual(["ext-1", "st-1", "st-2", "fu-1", "cmp-1"]);
});

test("restores compaction prompts even when clear_queue failed", () => {
  const img = { type: "image" as const, data: "xyz", mimeType: "image/png" };
  const compaction: QueuedPrompt = { id: "cmp-1", text: "queued during compact", images: [img], origin: "compaction" };
  const restored = collectRestoredDraft([compaction], undefined, { includeCompaction: true });

  expect(restored.text).toBe("queued during compact");
  expect(restored.images).toEqual([img]);
  expect(restored.restoredIds.has("cmp-1")).toBe(true);
});

test("preserves clear_queue order for replay when external items precede known items", () => {
  const known: QueuedPrompt = {
    id: "k-1",
    text: "known",
    origin: "rpc",
    rpc: { kind: "steering", text: "known" },
  };

  let seq = 0;
  const plan = planClearedQueue(
    [known],
    [],
    { steering: ["external", "known"] },
    { createId: () => `ext-${++seq}` },
  );

  expect(plan.replayOrder.map((item) => item.id)).toEqual(["ext-1", "k-1"]);
});

test("excludes the cancelled prompt while keeping duplicate texts and external items", () => {
  const first: QueuedPrompt = {
    id: "dup-1",
    text: "same",
    origin: "rpc",
    rpc: { kind: "steering", text: "same" },
  };
  const second: QueuedPrompt = {
    id: "dup-2",
    text: "same",
    origin: "rpc",
    rpc: { kind: "steering", text: "same" },
  };

  let seq = 0;
  const plan = planClearedQueue(
    [first, second],
    [],
    { steering: ["same", "same", "from-extension"] },
    { excludeId: "dup-1", createId: () => `ext-${++seq}` },
  );

  expect(plan.replayOrder.map((item) => item.id)).toEqual(["dup-2", "ext-1"]);
  expect(plan.queuedPrompts.map((item) => item.id)).toEqual(["dup-2", "ext-1"]);
  expect(plan.held.has("dup-1")).toBe(false);
});

test("toQueuedPromptItem preserves attached images for webview queue preview", () => {
  const img = { type: "image" as const, data: "abc", mimeType: "image/png" };
  expect(toQueuedPromptItem({ id: "q-1", text: "with image", images: [img], origin: "rpc" })).toEqual({
    id: "q-1",
    text: "with image",
    images: [img],
  });
  expect(toQueuedPromptItem({ id: "q-2", text: "text only", images: [], origin: "rpc" })).toEqual({
    id: "q-2",
    text: "text only",
  });
});

test("FIFO prefix consumption preserves surviving image attachments for duplicate or empty captions", () => {
  const imgA = { type: "image" as const, data: "img-a", mimeType: "image/png" };
  const imgB = { type: "image" as const, data: "img-b", mimeType: "image/png" };
  const first: QueuedPrompt = { id: "q-a", text: "", images: [imgA], origin: "rpc", rpc: { kind: "steering", text: "" } };
  const second: QueuedPrompt = { id: "q-b", text: "", images: [imgB], origin: "rpc", rpc: { kind: "steering", text: "" } };

  expect(queueCandidates([first, second], "steering", [""]).map((item) => item.id)).toEqual(["q-b"]);
  expect(queueCandidates([first, second], "steering", ["", ""]).map((item) => item.id)).toEqual(["q-a", "q-b"]);

  const restoredOne = collectRestoredDraft([first, second], { steering: [""] });
  expect(restoredOne.images).toEqual([imgB]);
  expect([...restoredOne.restoredIds]).toEqual(["q-b"]);

  const restoredBoth = collectRestoredDraft([first, second], { steering: ["", ""] });
  expect(restoredBoth.images).toEqual([imgA, imgB]);
});
