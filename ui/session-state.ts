import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import { randomClientId } from "../shared/client-id";
import {
  IMAGE_LOSSY_QUALITY, MAX_ATTACHMENTS, MAX_IMAGE_ENCODED_BYTES, MAX_IMAGE_INPUT_BYTES,
  MAX_IMAGES_PER_MESSAGE, MAX_TOTAL_IMAGE_ENCODED_BYTES, type McpAction, type SessionUiMessage,
} from "../shared/protocol";
import {
  canSubmit, canTriggerComposerAction, composeActionMessage, initialSessionState, reduceSessionMessage,
  type PendingFile, type PendingImage, type SessionState,
} from "../shared/session-state";
import {
  clampImageDimensions, fileToPendingFile, isImageFile, MAX_TEXT_TOTAL_BYTES,
  parseImageDataUrl, SUPPORTED_IMAGE_MIMES, targetCanvasMime,
} from "./attachments";
import { useSessionClient } from "./session-client";

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
const ATTACHMENT_COUNT_LIMIT = `Attachments are limited to ${MAX_ATTACHMENTS} files.`;
const IMAGE_COUNT_LIMIT = `At most ${MAX_IMAGES_PER_MESSAGE} images can be attached per message.`;
const IMAGE_TOTAL_LIMIT = `Attached images are limited to ${mb(MAX_TOTAL_IMAGE_ENCODED_BYTES)} MB of encoded data.`;
const IMAGE_SINGLE_LIMIT = `Image exceeds ${mb(MAX_IMAGE_ENCODED_BYTES)} MB encoded limit.`;
const IMAGE_INPUT_LIMIT = `Image too large (max ${mb(MAX_IMAGE_INPUT_BYTES)} MB)`;
const TEXT_TOTAL_LIMIT = `Attached text files are limited to ${Math.round(MAX_TEXT_TOTAL_BYTES / 1024)} KB total.`;

const readBlobAsDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Failed to read image"));
  reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
  reader.onabort = () => reject(new Error("Image read was interrupted"));
  reader.readAsDataURL(blob);
});

async function decodeImage(dataUrl: string): Promise<HTMLImageElement> {
  const img = new Image();
  try {
    img.src = dataUrl;
    await img.decode();
    return img;
  } catch (error) {
    throw new Error("Failed to decode image", { cause: error });
  }
}

function encodeOnCanvas(
  img: HTMLImageElement, width: number, height: number,
  mimeType: "image/jpeg" | "image/webp" | "image/png", opaqueBackground = false,
): { mimeType: string; data: string } {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  if (opaqueBackground) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(img, 0, 0, width, height);
  return parseImageDataUrl(canvas.toDataURL(mimeType, IMAGE_LOSSY_QUALITY));
}

async function fileToPendingImage(file: File): Promise<PendingImage> {
  const name = file.name || "Clipboard image";
  try {
    if (file.size > MAX_IMAGE_INPUT_BYTES) throw new Error(IMAGE_INPUT_LIMIT);
    const dataUrl = await readBlobAsDataUrl(file);
    const img = await decodeImage(dataUrl);
    const clamped = clampImageDimensions(img.naturalWidth, img.naturalHeight);
    if (SUPPORTED_IMAGE_MIMES.has(file.type) && !clamped.resized) {
      const original = parseImageDataUrl(dataUrl);
      if (original.data.length <= MAX_IMAGE_ENCODED_BYTES) {
        return { id: randomClientId(), type: "image", data: original.data, mimeType: original.mimeType, name };
      }
    }
    const targetMime = targetCanvasMime(file.type);
    let encoded = encodeOnCanvas(img, clamped.width, clamped.height, targetMime, targetMime === "image/jpeg");
    if (encoded.data.length > MAX_IMAGE_ENCODED_BYTES && encoded.mimeType !== "image/jpeg") {
      encoded = encodeOnCanvas(img, clamped.width, clamped.height, "image/jpeg", true);
    }
    if (encoded.data.length > MAX_IMAGE_ENCODED_BYTES) throw new Error(IMAGE_SINGLE_LIMIT);
    return { id: randomClientId(), type: "image", data: encoded.data, mimeType: encoded.mimeType, name };
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

type DecodedAttachment = { kind: "image"; value: PendingImage } | { kind: "file"; value: PendingFile };

export function useSessionState(initialMessages?: readonly SessionUiMessage[]) {
  const client = useSessionClient();
  const [state, setState] = useState(() => (initialMessages ?? []).reduce(reduceSessionMessage, initialSessionState));
  const current = useRef(state);
  const frameRef = useRef<number | null>(null);

  const flushPending = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  const updateState = useCallback((update: (previous: SessionState) => SessionState) => {
    const next = update(current.current);
    if (next === current.current) return;
    current.current = next;
    flushPending();
    setState(next);
  }, [flushPending]);

  useLayoutEffect(() => {
    const unsubscribe = client.onMessage((msg) => {
      const next = reduceSessionMessage(current.current, msg);
      if (next === current.current) return;
      current.current = next;
      if (msg.type === "wire_event" && msg.event.payload.type === "content_delta" && typeof requestAnimationFrame === "function") {
        frameRef.current ??= requestAnimationFrame(() => {
          frameRef.current = null;
          setState(current.current);
        });
        return;
      }
      flushPending();
      setState(next);
    });
    return () => {
      unsubscribe();
      flushPending();
    };
  }, [client, flushPending]);

  const runMcpAction = useCallback((action: McpAction, serverName: string) => {
    if (current.current.exited || current.current.mcpBusy.has(serverName)) return;
    updateState((prev) => ({ ...prev, mcpBusy: new Set(prev.mcpBusy).add(serverName) }));
    client.sendAction({ type: "mcp_action", action, serverName });
  }, [client, updateState]);

  const setDraftText = useCallback((text: string) => {
    updateState((prev) => ({ ...prev, draft: { ...prev.draft, text } }));
  }, [updateState]);

  const removeImage = useCallback((id: string) => {
    updateState((prev) => ({ ...prev, draft: { ...prev.draft, images: prev.draft.images.filter((i) => i.id !== id) } }));
  }, [updateState]);

  const removeFile = useCallback((id: string) => {
    updateState((prev) => ({ ...prev, draft: { ...prev.draft, files: prev.draft.files.filter((f) => f.id !== id) } }));
  }, [updateState]);

  const addFiles = useCallback(async (incoming: Iterable<File>) => {
    const { draft, pendingSend, exited } = current.current;
    const allFiles = Array.from(incoming);
    if (exited || allFiles.length === 0) return;
    const usedSlots = draft.images.length + draft.files.length +
      (pendingSend?.images.length ?? 0) + (pendingSend?.files.length ?? 0) + draft.decodingCount;
    const batch = allFiles.slice(0, Math.max(0, MAX_ATTACHMENTS - usedSlots));
    if (batch.length === 0) {
      updateState((prev) => ({ ...prev, errorMsg: ATTACHMENT_COUNT_LIMIT }));
      return;
    }

    updateState((prev) => ({
      ...prev,
      draft: { ...prev.draft, decodingCount: prev.draft.decodingCount + batch.length },
      errorMsg: null,
    }));

    const results = await Promise.allSettled<DecodedAttachment>(
      batch.map(async (file) => isImageFile(file)
        ? { kind: "image", value: await fileToPendingImage(file) }
        : { kind: "file", value: await fileToPendingFile(file) }),
    );

    updateState((prev) => {
      if (prev.draft.generation !== draft.generation) return prev;
      const images = [...prev.draft.images];
      const files = [...prev.draft.files];
      let totalImageBytes = [...images, ...(prev.pendingSend?.images ?? [])].reduce((n, i) => n + i.data.length, 0);
      let totalTextBytes = [...files, ...(prev.pendingSend?.files ?? [])].reduce((n, f) => n + f.size, 0);
      let totalImages = images.length + (prev.pendingSend?.images.length ?? 0);
      const errors = new Set<string>();
      if (batch.length < allFiles.length) errors.add(ATTACHMENT_COUNT_LIMIT);

      for (const result of results) {
        if (result.status === "rejected") {
          errors.add(result.reason instanceof Error ? result.reason.message : String(result.reason));
          continue;
        }
        const item = result.value;
        if (item.kind === "image") {
          if (totalImages >= MAX_IMAGES_PER_MESSAGE) { errors.add(IMAGE_COUNT_LIMIT); continue; }
          if (totalImageBytes + item.value.data.length > MAX_TOTAL_IMAGE_ENCODED_BYTES) { errors.add(IMAGE_TOTAL_LIMIT); continue; }
          images.push(item.value);
          totalImages++;
          totalImageBytes += item.value.data.length;
        } else {
          if (totalTextBytes + item.value.size > MAX_TEXT_TOTAL_BYTES) { errors.add(TEXT_TOTAL_LIMIT); continue; }
          files.push(item.value);
          totalTextBytes += item.value.size;
        }
      }
      return {
        ...prev,
        draft: { ...prev.draft, images, files, decodingCount: prev.draft.decodingCount - batch.length },
        errorMsg: errors.size > 0 ? [...errors].join(" ") : prev.errorMsg,
      };
    });
  }, [updateState]);

  const submit = useCallback((options?: { stay?: boolean }): boolean => {
    const state = current.current;
    if (!canSubmit(state)) return false;
    const { draft } = state;
    const clientId = randomClientId();
    const images = draft.images.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
    const files = draft.files.map(({ name, content }) => ({ name, content }));
    const message = draft.text;
    updateState((prev) => ({
      ...prev,
      draft: { text: "", images: [], files: [], generation: draft.generation + 1, decodingCount: 0 },
      pendingSend: { clientId, text: draft.text, images: draft.images, files: draft.files },
      errorMsg: null,
    }));
    try {
      client.sendAction({
        type: "send",
        clientId,
        message,
        images: images.length > 0 ? images : undefined,
        files: files.length > 0 ? files : undefined,
        ...(state.isStreaming && !state.isCompacting ? { mode: "steer" } : {}),
        ...(options?.stay ? { stay: true } : {}),
      });
    } catch (error) {
      updateState((prev) => reduceSessionMessage(prev, {
        type: "send_result", clientId, ok: false, error: error instanceof Error ? error.message : String(error),
      }));
      return false;
    }
    return true;
  }, [client, updateState]);

  const submitCommand = useCallback((command: string): boolean => {
    const state = current.current;
    const cmd = command.trim();
    if (!cmd || !canTriggerComposerAction(state)) return false;
    const { draft } = state;
    const clientId = randomClientId();
    const files = draft.files.map(({ name, content }) => ({ name, content }));
    const message = composeActionMessage(cmd, draft.text);
    updateState((prev) => ({
      ...prev,
      draft: { text: "", images: [], files: [], generation: draft.generation + 1, decodingCount: 0 },
      pendingSend: { clientId, text: draft.text, images: draft.images, files: draft.files },
      errorMsg: null,
    }));
    try {
      client.sendAction({
        type: "send",
        clientId,
        message,
        files: files.length > 0 ? files : undefined,
      });
    } catch (error) {
      updateState((prev) => reduceSessionMessage(prev, {
        type: "send_result", clientId, ok: false, error: error instanceof Error ? error.message : String(error),
      }));
      return false;
    }
    return true;
  }, [client, updateState]);

  const dismissWarning = useCallback((index: number) => {
    updateState((prev) => ({
      ...prev,
      warnings: prev.warnings.filter((_, i) => i !== index),
    }));
  }, [updateState]);

  return { state, setDraftText, removeImage, removeFile, addFiles, submit, submitCommand, runMcpAction, dismissWarning };
}
