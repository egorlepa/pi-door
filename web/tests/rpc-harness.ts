import { expect } from "bun:test";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerEvent } from "../../shared/protocol";

export const REPO_ROOT = join(import.meta.dir, "..", "..");

export function post(url: URL, path: string, body: object) {
  return fetch(new URL(path, url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function connect(url: URL, id: string, headers?: Record<string, string>) {
  const response = await fetch(new URL(`api/sessions/${id}/events`, url), headers ? { headers } : undefined);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    response,
    async until(match: (message: ServerEvent) => boolean, timeoutMs = 9_000): Promise<ServerEvent> {
      const timeout = setTimeout(() => void reader.cancel(), timeoutMs);
      try {
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end >= 0) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!frame.startsWith("data: ")) continue;
            const message = JSON.parse(frame.slice(6)) as ServerEvent;
            if (match(message)) return message;
            continue;
          }
          const next = await reader.read();
          if (next.done) throw new Error("SSE stream ended before the expected event arrived.");
          buffer += decoder.decode(next.value, { stream: true });
        }
      } finally {
        clearTimeout(timeout);
      }
    },
    close: () => reader.cancel(),
  };
}

export const rpcEvent = (message: ServerEvent, type: string) =>
  message.type === "rpc_event" && message.event.type === type;

export async function withAgentEnv<T>(agentDir: string, fn: () => Promise<T>): Promise<T> {
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevDepth = process.env.PI_SUBAGENT_DEPTH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SUBAGENT_DEPTH;
  try {
    return await fn();
  } finally {
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
    else process.env.PI_SUBAGENT_DEPTH = prevDepth;
  }
}

export interface AgentDirOptions {
  baseUrl: string;
  models?: Array<Record<string, unknown>>;
  settings?: Record<string, unknown>;
}

export async function writeAgentConfig(configDir: string, options: AgentDirOptions): Promise<void> {
  await mkdir(join(configDir, "extensions"), { recursive: true });
  await writeFile(join(configDir, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: options.baseUrl,
        api: "openai-completions",
        apiKey: "fixture-token",
        models: options.models ?? [
          {
            id: "fixture",
            name: "Fixture",
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 512,
          },
        ],
      },
    },
  }));
  await writeFile(join(configDir, "settings.json"), JSON.stringify({
    defaultProvider: "fixture",
    defaultModel: "fixture",
    defaultThinkingLevel: "off",
    ...options.settings,
  }));
}

export interface ScriptedTurn {
  hold?: boolean;
  holdText?: string;
  text?: string;
  chunks?: string[];
  toolCall?: { id: string; name: string; args: Record<string, unknown> };
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  failStatus?: number;
}

export function createMockModelServer(options?: {
  turns?: ScriptedTurn[];
  defaultReply?: (reqNum: number, body: Record<string, unknown>) => ScriptedTurn;
}) {
  let requests = 0;
  let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let failNextStatus: number | undefined;
  const bodies: Array<Record<string, unknown>> = [];
  const encoder = new TextEncoder();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) {
        return new Response(null, { status: 404 });
      }
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      const num = ++requests;
      const turn: ScriptedTurn = options?.turns
        ? (options.turns[Math.min(num - 1, options.turns.length - 1)] ?? { text: "Done." })
        : (options?.defaultReply?.(num, body) ?? { chunks: [`Reply ${num}.`, " Done."] });
      const failStatus = failNextStatus ?? turn.failStatus;
      failNextStatus = undefined;
      if (failStatus) {
        if (hold) await hold.promise;
        return Response.json({ error: { message: `Forced failure ${failStatus}` } }, { status: failStatus });
      }
      if (turn.hold && !hold) hold = Promise.withResolvers<void>();
      const gate = hold;
      const model = typeof body.model === "string" ? body.model : "fixture";
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit = (delta: object, finish_reason: string | null = null, usage?: ScriptedTurn["usage"]) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              id: `mock-${num}`,
              object: "chat.completion.chunk",
              created: 1,
              model,
              choices: [{ index: 0, delta, finish_reason }],
              ...(usage ? { usage } : {}),
            })}\n\n`));
          emit({ role: "assistant" });
          if (turn.chunks && turn.chunks.length > 1) {
            emit({ content: turn.chunks[0] });
            if (gate) await gate.promise;
            for (const part of turn.chunks.slice(1)) emit({ content: part });
            emit({}, "stop", turn.usage);
          } else {
            if (gate) {
              emit({ content: turn.holdText ?? "Working..." });
              await gate.promise;
            }
            if (turn.toolCall) {
              emit({
                tool_calls: [{
                  index: 0,
                  id: turn.toolCall.id,
                  type: "function",
                  function: { name: turn.toolCall.name, arguments: JSON.stringify(turn.toolCall.args) },
                }],
              });
              emit({}, "tool_calls", turn.usage);
            } else {
              emit({ content: turn.chunks?.[0] ?? turn.text ?? `Reply ${num}.` });
              emit({}, "stop", turn.usage);
            }
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  return {
    server,
    get requests() { return requests; },
    bodies,
    holdNext() { hold = Promise.withResolvers<void>(); },
    release() { hold?.resolve(); hold = undefined; },
    failNext(status = 400) { failNextStatus = status; },
  };
}

export function decryptPushPayload(encryptedBody: Uint8Array, uaPrivateKey: Buffer, authSecret: Buffer): Buffer {
  const body = Buffer.from(encryptedBody);
  const salt = body.subarray(0, 16);
  const idLen = body.readUInt8(20);
  const headerEnd = 21 + idLen;
  const asPublic = body.subarray(21, headerEnd);
  const ciphertext = body.subarray(headerEnd, body.length - 16);
  const authTag = body.subarray(body.length - 16);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivateKey);
  const uaPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));

  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end);
}

export function createTestClientKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    publicKeyB64: ecdh.getPublicKey().toString("base64url"),
    auth,
    authB64: auth.toString("base64url"),
  };
}
