import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";

export class PushStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushStorageError";
  }
}

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  sessionId: string;
  kind: "done" | "error" | "dialog";
}

export interface VapidKeys {
  publicKey: string;
  privateKeyPem: string;
}

export interface PushSendRequest {
  endpoint: string;
  headers: Record<string, string>;
  body: Uint8Array<ArrayBuffer>;
}

export type PushSender = (request: PushSendRequest) => Promise<{ status: number; body?: string }>;

export interface PushServiceOptions {
  filePath?: string;
  sender?: PushSender;
}

interface StoredPushState {
  version: 1;
  vapid: VapidKeys;
  subscriptions: PushSubscriptionRecord[];
}

const VAPID_SUBJECT = "https://github.com/egorlepa/pi-door";
const MAX_SUBSCRIPTIONS = 32;
const MAX_PAYLOAD_BYTES = 3900;
const RECORD_SIZE = 4096;
const PUSH_TTL_SECONDS = 300;
const PUSH_TIMEOUT_MS = 10_000;
const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0");

function decodeBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) throw new Error("Invalid base64 encoding.");
  return Buffer.from(normalized, "base64");
}

function encodeBase64Url(data: Buffer | Uint8Array | string): string {
  return Buffer.from(data).toString("base64url");
}

function isBlockedPushHost(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (isIP(hostname)) return true;
  return false;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error("Failed to export VAPID public key.");
  const rawPublic = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return {
    publicKey: rawPublic.toString("base64url"),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

export function createVapidAuthHeader(
  endpoint: string,
  keys: VapidKeys,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const aud = new URL(endpoint).origin;
  const header = encodeBase64Url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = encodeBase64Url(JSON.stringify({ aud, exp: nowSeconds + 12 * 3600, sub: VAPID_SUBJECT }));
  const signingInput = `${header}.${payload}`;
  const privateKey: KeyObject = createPrivateKey(keys.privateKeyPem);
  const signature = sign("sha256", Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${signingInput}.${encodeBase64Url(signature)}, k=${keys.publicKey}`;
}

export function encryptPushPayload(
  plaintext: string | Uint8Array,
  p256dh: string,
  auth: string,
  deterministic?: { salt?: Buffer; serverPrivateKey?: Buffer },
): Uint8Array<ArrayBuffer> {
  const rawPlaintext = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext);
  if (rawPlaintext.length > MAX_PAYLOAD_BYTES) throw new Error("Push payload exceeds maximum allowed size.");
  const uaPublic = decodeBase64Url(p256dh);
  const authSecret = decodeBase64Url(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw new Error("Invalid subscription p256dh key.");
  if (authSecret.length !== 16) throw new Error("Invalid subscription auth secret.");

  const ecdh = createECDH("prime256v1");
  if (deterministic?.serverPrivateKey) ecdh.setPrivateKey(deterministic.serverPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  const salt = deterministic?.salt ?? randomBytes(16);

  const keyInfo = Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));

  const padded = Buffer.concat([rawPlaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  const combined = Buffer.concat([header, encrypted]);
  return new Uint8Array(combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength));
}

export function validatePushEndpoint(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) {
    throw new Error("Invalid push subscription endpoint.");
  }
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error("Invalid push subscription endpoint URL."); }
  if (parsed.protocol !== "https:") throw new Error("Push subscription endpoint must use https.");
  if (isBlockedPushHost(parsed.hostname)) throw new Error("Push subscription endpoint host is not allowed.");
  return parsed.href;
}

export function validatePushSubscription(raw: unknown): PushSubscriptionRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid push subscription.");
  const obj = raw as Record<string, unknown>;
  const endpoint = validatePushEndpoint(obj.endpoint);
  const keys = obj.keys as Record<string, unknown> | undefined;
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) throw new Error("Missing push subscription keys.");
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") throw new Error("Invalid push subscription keys.");
  const p256dhBuf = decodeBase64Url(keys.p256dh);
  const authBuf = decodeBase64Url(keys.auth);
  if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) throw new Error("Invalid push subscription p256dh key.");
  if (authBuf.length !== 16) throw new Error("Invalid push subscription auth key.");
  try {
    const check = createECDH("prime256v1");
    check.generateKeys();
    check.computeSecret(p256dhBuf);
  } catch {
    throw new Error("Invalid P-256 public key point.");
  }
  return {
    endpoint,
    keys: { p256dh: encodeBase64Url(p256dhBuf), auth: encodeBase64Url(authBuf) },
    createdAt: Date.now(),
  };
}

export const defaultPushSender: PushSender = async ({ endpoint, headers, body }) => {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  let text: string | undefined;
  if (response.ok) {
    await response.body?.cancel().catch(() => {});
  } else {
    const reader = response.body?.getReader();
    const chunk = await reader?.read().catch(() => undefined);
    await reader?.cancel().catch(() => {});
    text = chunk?.value ? new TextDecoder().decode(chunk.value.subarray(0, 512)) : "";
  }
  return { status: response.status, body: text };
};

export class PushService {
  private readonly filePath?: string;
  private readonly sender: PushSender;
  private vapid: VapidKeys;
  private subscriptions = new Map<string, PushSubscriptionRecord>();
  private queue: Promise<void> = Promise.resolve();
  private storageError?: PushStorageError;
  readonly ready: Promise<void>;

  constructor(options: PushServiceOptions = {}) {
    this.filePath = options.filePath;
    this.sender = options.sender ?? defaultPushSender;
    this.vapid = generateVapidKeys();
    this.ready = this.load();
  }

  get publicKey(): string {
    if (this.storageError) throw this.storageError;
    return this.vapid.publicKey;
  }

  subscriptionCount(): number {
    return this.subscriptions.size;
  }

  private async write(subscriptions: Map<string, PushSubscriptionRecord>): Promise<void> {
    const filePath = this.filePath;
    if (!filePath) return;
    const snapshot: StoredPushState = {
      version: 1,
      vapid: this.vapid,
      subscriptions: [...subscriptions.values()],
    };
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, filePath);
  }

  private async load(): Promise<void> {
    const filePath = this.filePath;
    if (!filePath) return;
    let raw: string;
    try {
      const info = await stat(filePath);
      if ((info.mode & 0o777) !== 0o600) await chmod(filePath, 0o600);
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        try {
          await this.write(this.subscriptions);
        } catch (writeError) {
          const message = writeError instanceof Error ? writeError.message : String(writeError);
          this.storageError = new PushStorageError(`Push state storage is unavailable: ${message}`);
          console.warn(`Could not initialize push state at ${filePath}:`, writeError);
        }
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.storageError = new PushStorageError(`Push state storage is unavailable: ${message}`);
      console.warn(`Could not read or secure push state at ${filePath}; push disabled:`, error);
      return;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<StoredPushState>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Push state root must be a JSON object.");
      }
      if (!parsed.vapid || typeof parsed.vapid.publicKey !== "string" || typeof parsed.vapid.privateKeyPem !== "string") {
        throw new Error("Push state is missing VAPID keys.");
      }
      createPrivateKey(parsed.vapid.privateKeyPem);
      const rawPub = decodeBase64Url(parsed.vapid.publicKey);
      if (rawPub.length !== 65 || rawPub[0] !== 0x04) throw new Error("Push state has an invalid VAPID public key.");
      this.vapid = { publicKey: parsed.vapid.publicKey, privateKeyPem: parsed.vapid.privateKeyPem };
      const loaded = new Map<string, PushSubscriptionRecord>();
      if (Array.isArray(parsed.subscriptions)) {
        for (const item of parsed.subscriptions) {
          try {
            const valid = validatePushSubscription(item);
            if (typeof item.createdAt === "number") valid.createdAt = item.createdAt;
            loaded.set(valid.endpoint, valid);
          } catch {
            // Skip invalid persisted subscription entries.
          }
        }
      }
      this.subscriptions = loaded;
    } catch (parseError) {
      const backup = `${filePath}.bad-${Date.now()}-${randomBytes(4).toString("hex")}`;
      try {
        await rename(filePath, backup);
      } catch (backupError) {
        const message = backupError instanceof Error ? backupError.message : String(backupError);
        this.storageError = new PushStorageError(`Push state storage is unavailable: ${message}`);
        console.warn(`Invalid push state at ${filePath} could not be backed up; push disabled:`, backupError);
        return;
      }
      console.warn(`Invalid push state at ${filePath} moved to ${backup}; regenerating keys:`, parseError);
      this.vapid = generateVapidKeys();
      this.subscriptions = new Map();
      try {
        await this.write(this.subscriptions);
      } catch (writeError) {
        const message = writeError instanceof Error ? writeError.message : String(writeError);
        this.storageError = new PushStorageError(`Push state storage is unavailable: ${message}`);
        console.warn(`Could not write regenerated push state to ${filePath}; push disabled:`, writeError);
      }
    }
  }

  private mutate(change: (next: Map<string, PushSubscriptionRecord>) => boolean): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.storageError) throw this.storageError;
      const next = new Map(this.subscriptions);
      if (!change(next)) return;
      try {
        await this.write(next);
      } catch (error) {
        throw new PushStorageError(error instanceof Error ? error.message : String(error));
      }
      this.subscriptions = next;
    });
    this.queue = run.catch((error) => {
      console.warn(`Could not persist push state to ${this.filePath ?? "memory"}:`, error);
    });
    return run;
  }

  async subscribe(raw: unknown): Promise<void> {
    await this.ready;
    if (this.storageError) throw this.storageError;
    const record = validatePushSubscription(raw);
    await this.mutate((next) => {
      const prev = next.get(record.endpoint);
      if (prev && prev.keys.p256dh === record.keys.p256dh && prev.keys.auth === record.keys.auth) {
        return false;
      }
      if (!prev && next.size >= MAX_SUBSCRIPTIONS) {
        let oldestKey: string | undefined;
        let oldestTime = Infinity;
        for (const [key, item] of next) {
          if (item.createdAt < oldestTime) {
            oldestTime = item.createdAt;
            oldestKey = key;
          }
        }
        if (oldestKey) next.delete(oldestKey);
      }
      next.set(record.endpoint, record);
      return true;
    });
  }

  async unsubscribe(endpointRaw: unknown): Promise<void> {
    await this.ready;
    if (this.storageError) throw this.storageError;
    const endpoint = validatePushEndpoint(endpointRaw);
    await this.mutate((next) => next.delete(endpoint));
  }

  async notify(payload: PushPayload): Promise<void> {
    await this.ready;
    if (this.storageError || this.subscriptions.size === 0) return;
    const encoded = JSON.stringify({
      title: payload.title.slice(0, 120) || "Pi Door",
      body: payload.body.slice(0, 200),
      url: payload.url,
      tag: payload.tag,
      sessionId: payload.sessionId,
      kind: payload.kind,
    });
    const stale: string[] = [];
    await Promise.allSettled([...this.subscriptions.values()].map(async (sub) => {
      try {
        const body = encryptPushPayload(encoded, sub.keys.p256dh, sub.keys.auth);
        const authorization = createVapidAuthHeader(sub.endpoint, this.vapid);
        const { status, body: responseBody } = await this.sender({
          endpoint: sub.endpoint,
          headers: {
            Authorization: authorization,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: String(PUSH_TTL_SECONDS),
            Urgency: "high",
          },
          body,
        });
        if (status === 404 || status === 410) {
          stale.push(sub.endpoint);
        } else if (status >= 400) {
          const host = new URL(sub.endpoint).hostname;
          const detail = responseBody?.replace(/\s+/g, " ").trim().slice(0, 160);
          console.warn(`Push delivery to ${host} returned HTTP ${status}${detail ? `: ${detail}` : ""}`);
        }
      } catch (error) {
        const host = new URL(sub.endpoint).hostname;
        console.warn(`Push delivery to ${host} failed:`, error instanceof Error ? error.message : String(error));
      }
    }));
    if (stale.length > 0) {
      await this.mutate((next) => {
        let changed = false;
        for (const endpoint of stale) {
          if (next.delete(endpoint)) changed = true;
        }
        return changed;
      }).catch(() => {});
    }
  }
}
