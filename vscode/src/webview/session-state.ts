import { useEffect, useRef, useState } from "preact/hooks";
import type { McpAction } from "../protocol";
import { canSubmit, initialSessionState, reduceHostMessage, type PendingImage, type WebviewSessionState } from "../../../shared/session-state";
import { randomClientId } from "../../../shared/client-id";
import { getHostBridge } from "./host";

const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_LIMIT = "Attachments are limited to 10 images and 25 MB of encoded data.";

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read image"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image"));
    reader.onabort = () => reject(new Error("Image read was interrupted"));
    reader.readAsDataURL(blob);
  });
}

function decodeImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to decode image"));
    img.src = dataUrl;
  });
}

function imagePayload(dataUrl: string, mimeType: string): string {
  const prefix = `data:${mimeType};base64,`;
  if (!dataUrl.startsWith(prefix)) throw new Error("Invalid image data");
  const data = dataUrl.slice(prefix.length);
  if (data.length > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_LIMIT);
  if (data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error("Invalid image data");
  }
  return data;
}

function convertImageToPng(img: HTMLImageElement): string {
  const { naturalWidth: width, naturalHeight: height } = img;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(img, 0, 0);
  return imagePayload(canvas.toDataURL("image/png"), "image/png");
}

async function fileToPendingImage(file: File): Promise<PendingImage> {
  const name = file.name || "Clipboard image";
  try {
    if (file.size > MAX_IMAGE_BYTES) throw new Error("Image too large (max 20 MB)");
    if (Math.ceil(file.size / 3) * 4 > MAX_ATTACHMENT_BYTES) throw new Error(ATTACHMENT_LIMIT);
    const dataUrl = await readBlobAsDataUrl(file);
    const img = await decodeImage(dataUrl);
    const supported = SUPPORTED_IMAGE_MIMES.has(file.type);
    const mimeType = supported ? file.type : "image/png";
    const data = supported ? imagePayload(dataUrl, mimeType) : convertImageToPng(img);
    return { id: randomClientId(), type: "image", data, mimeType, name };
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function useSessionState() {
  const [state, setState] = useState(initialSessionState);
  const current = useRef(state);
  const updateState = (update: (previous: WebviewSessionState) => WebviewSessionState) => {
    const next = update(current.current);
    if (next === current.current) return;
    current.current = next;
    setState(next);
  };

  useEffect(() => {
    const bridge = getHostBridge();
    const unsubscribe = bridge.onMessage((msg) => {
      if (msg.type === "persist_meta") {
        bridge.setState?.({
          sessionFile: msg.sessionFile, cwd: msg.cwd, title: msg.title,
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        });
      } else {
        updateState((previous) => reduceHostMessage(previous, msg));
      }
    });
    bridge.send({ type: "ready" });
    return unsubscribe;
  }, []);

  const runMcpAction = (action: McpAction, serverName: string) => {
    if (current.current.exited || current.current.mcpBusy.has(serverName)) return;
    updateState((previous) => ({ ...previous, mcpBusy: new Set(previous.mcpBusy).add(serverName) }));
    getHostBridge().send({ type: "mcp_action", action, serverName });
  };

  const setDraftText = (text: string) => {
    updateState((previous) => ({ ...previous, draft: { ...previous.draft, text } }));
  };

  const removeImage = (id: string) => {
    updateState((previous) => ({
      ...previous,
      draft: { ...previous.draft, images: previous.draft.images.filter((image) => image.id !== id) },
    }));
  };

  const addImageFiles = async (files: Iterable<File>) => {
    const { draft, pendingSend, exited } = current.current;
    if (exited) return;
    const imageFiles = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    // Reserve room for the submitted images until the host confirms they can be discarded.
    const capacity = MAX_ATTACHMENTS - draft.images.length - draft.decodingCount - (pendingSend?.images.length ?? 0);
    const batch = imageFiles.slice(0, capacity);
    updateState((previous) => ({
      ...previous,
      draft: { ...previous.draft, decodingCount: previous.draft.decodingCount + batch.length },
      errorMsg: batch.length < imageFiles.length ? ATTACHMENT_LIMIT : previous.errorMsg,
    }));
    const results = await Promise.allSettled(batch.map(fileToPendingImage));
    updateState((previous) => {
      if (previous.draft.generation !== draft.generation) return previous;
      const images = [...previous.draft.images];
      let totalBytes = [...images, ...(previous.pendingSend?.images ?? [])]
        .reduce((bytes, image) => bytes + image.data.length, 0);
      const errors = new Set<string>();
      if (batch.length < imageFiles.length) errors.add(ATTACHMENT_LIMIT);
      for (const result of results) {
        if (result.status === "rejected") {
          errors.add(result.reason instanceof Error ? result.reason.message : String(result.reason));
        } else if (totalBytes + result.value.data.length > MAX_ATTACHMENT_BYTES) {
          errors.add(ATTACHMENT_LIMIT);
        } else {
          images.push(result.value);
          totalBytes += result.value.data.length;
        }
      }
      return {
        ...previous,
        draft: { ...previous.draft, images, decodingCount: previous.draft.decodingCount - batch.length },
        errorMsg: errors.size > 0 ? [...errors].join(" ") : previous.errorMsg,
      };
    });
  };

  const submit = (): boolean => {
    const state = current.current;
    if (!canSubmit(state)) return false;
    const { draft } = state;
    const clientId = randomClientId();
    const images = draft.images.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
    updateState((previous) => ({
      ...previous,
      draft: { text: "", images: [], generation: draft.generation + 1, decodingCount: 0 },
      pendingSend: { clientId, text: draft.text, images: draft.images },
      errorMsg: null,
    }));
    try {
      getHostBridge().send({
        type: "send",
        clientId,
        message: draft.text.trim(),
        images: images.length > 0 ? images : undefined,
      });
    } catch (error) {
      updateState((previous) => reduceHostMessage(previous, {
        type: "send_result",
        clientId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
      return false;
    }
    return true;
  };

  return { state, setDraftText, removeImage, addImageFiles, submit, runMcpAction };
}
