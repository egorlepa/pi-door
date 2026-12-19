import {
  createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign,
  type ECDH, type KeyObject,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";

export class PushStorageError extends Error {
  constructor(message: string) { super(message); this.name = "PushStorageError"; }
}
export interface PushSubscriptionRecord { endpoint: string; keys: { p256dh: string; auth: string }; createdAt: number; }
export interface PushPayload { title: string; body: string; url: string; tag: string; sessionId: string; kind: "done" | "error" | "dialog"; }
export interface VapidKeys { publicKey: string; privateKeyPem: string; }
export interface PushSendRequest { endpoint: string; headers: Record<string, string>; body: Uint8Array<ArrayBuffer>; }
export type PushSender = (request: PushSendRequest) => Promise<{ status: number; body?: string }>;
export interface PushServiceOptions { filePath?: string; sender?: PushSender; }
interface StoredPushState { version: 1; vapid: VapidKeys; subscriptions: PushSubscriptionRecord[]; }

const VAPID_SUBJECT = "https://github.com/egorlepa/pi-door";
const MAX_SUBSCRIPTIONS = 32;
const MAX_PAYLOAD_BYTES = 3900;
const RECORD_SIZE = 4096;
const PUSH_TTL_SECONDS = 300;
const PUSH_TIMEOUT_MS = 10_000;
const WEBPUSH_INFO_PREFIX = Buffer.from("WebPush: info\0");
const CEK_INFO = Buffer.from("Content-Encoding: aes128gcm\0");
const NONCE_INFO = Buffer.from("Content-Encoding: nonce\0");

let validationEcdh: ECDH | undefined;
const getValidationEcdh = (): ECDH => {
  if (!validationEcdh) {
    validationEcdh = createECDH("prime256v1");
    validationEcdh.generateKeys();
  }
  return validationEcdh;
};

const encodeB64 = (data: Buffer | Uint8Array | string): string => Buffer.from(data).toString("base64url");
function decodeB64(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) throw new Error("Invalid base64 encoding.");
  return Buffer.from(normalized, "base64");
}
function decodeP256dhKey(value: string, label: string): Buffer {
  const buf = decodeB64(value);
  if (buf.length !== 65 || buf[0] !== 0x04) throw new Error(`Invalid ${label} p256dh key.`);
  return buf;
}
function decodeAuthKey(value: string, label: string): Buffer {
  const buf = decodeB64(value);
  if (buf.length !== 16) throw new Error(`Invalid ${label} auth key.`);
  return buf;
}
function isBlockedPushHost(rawHostname: string): boolean {
  const h = rawHostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return !h || h === "localhost" || h.endsWith(".localhost") || Boolean(isIP(h));
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error("Failed to export VAPID public key.");
  const rawPublic = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { publicKey: rawPublic.toString("base64url"), privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

export function createVapidAuthHeader(
  endpoint: string,
  keys: VapidKeys,
  nowSeconds = Math.floor(Date.now() / 1000),
  privateKey?: KeyObject,
): string {
  const header = encodeB64(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = encodeB64(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub: VAPID_SUBJECT }));
  const signingInput = `${header}.${payload}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: privateKey ?? createPrivateKey(keys.privateKeyPem), dsaEncoding: "ieee-p1363" });
  return `vapid t=${signingInput}.${encodeB64(signature)}, k=${keys.publicKey}`;
}

export function encryptPushPayload(
  plaintext: string | Uint8Array,
  p256dh: string,
  auth: string,
  deterministic?: { salt?: Buffer; serverPrivateKey?: Buffer },
): Uint8Array<ArrayBuffer> {
  const rawPlaintext = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext);
  if (rawPlaintext.length > MAX_PAYLOAD_BYTES) throw new Error("Push payload exceeds maximum allowed size.");
  const uaPublic = decodeP256dhKey(p256dh, "subscription");
  const authSecret = decodeAuthKey(auth, "subscription");
  const ecdh = createECDH("prime256v1");
  if (deterministic?.serverPrivateKey) ecdh.setPrivateKey(deterministic.serverPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = deterministic?.salt ?? randomBytes(16);
  const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(uaPublic), authSecret, Buffer.concat([WEBPUSH_INFO_PREFIX, uaPublic, asPublic]), 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, NONCE_INFO, 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([rawPlaintext, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);
  const headerLen = 21 + asPublic.length;
  const out = new Uint8Array(headerLen + encrypted.length);
  out.set(salt, 0);
  new DataView(out.buffer).setUint32(16, RECORD_SIZE, false);
  out[20] = asPublic.length;
  out.set(asPublic, 21);
  out.set(encrypted, headerLen);
  return out;
}

export function validatePushEndpoint(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) throw new Error("Invalid push subscription endpoint.");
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
  const p256dhBuf = decodeP256dhKey(keys.p256dh, "push subscription");
  const authBuf = decodeAuthKey(keys.auth, "push subscription");
  try { getValidationEcdh().computeSecret(p256dhBuf); } catch { throw new Error("Invalid P-256 public key point."); }
  return { endpoint, keys: { p256dh: encodeB64(p256dhBuf), auth: encodeB64(authBuf) }, createdAt: Date.now() };
}

export const defaultPushSender: PushSender = async ({ endpoint, headers, body }) => {
  const response = await fetch(endpoint, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
  if (response.ok) {
    await response.body?.cancel().catch(() => {});
    return { status: response.status, body: undefined };
  }
  const reader = response.body?.getReader();
  const chunk = await reader?.read().catch(() => undefined);
  await reader?.cancel().catch(() => {});
  return { status: response.status, body: chunk?.value ? new TextDecoder().decode(chunk.value.subarray(0, 512)) : "" };
};

export class PushService {
  private readonly filePath?: string;
  private readonly sender: PushSender;
  private vapid?: VapidKeys;
  private vapidKey?: KeyObject;
  private subscriptions = new Map<string, PushSubscriptionRecord>();
  private queue: Promise<void> = Promise.resolve();
  private storageError?: PushStorageError;
  readonly ready: Promise<void>;

  constructor(options: PushServiceOptions = {}) {
    this.filePath = options.filePath;
    this.sender = options.sender ?? defaultPushSender;
    this.ready = this.load();
  }

  private setVapid(keys: VapidKeys, keyObject?: KeyObject): VapidKeys {
    this.vapid = keys;
    this.vapidKey = keyObject ?? createPrivateKey(keys.privateKeyPem);
    return keys;
  }
  private ensureVapid(): VapidKeys { return this.vapid ?? this.setVapid(generateVapidKeys()); }
  private failStorage(error: unknown, message: string): void {
    this.storageError = new PushStorageError(`Push state storage is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    console.warn(message, error);
  }
  get publicKey(): string {
    if (this.storageError) throw this.storageError;
    return this.ensureVapid().publicKey;
  }
  subscriptionCount(): number { return this.subscriptions.size; }

  private async write(subscriptions: Map<string, PushSubscriptionRecord>): Promise<void> {
    if (!this.filePath) return;
    const snapshot: StoredPushState = { version: 1, vapid: this.ensureVapid(), subscriptions: [...subscriptions.values()] };
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, this.filePath);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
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
        this.ensureVapid();
        try { await this.write(this.subscriptions); }
        catch (writeError) { this.failStorage(writeError, `Could not initialize push state at ${filePath}:`); }
        return;
      }
      this.failStorage(error, `Could not read or secure push state at ${filePath}; push disabled:`);
      return;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredPushState>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Push state root must be a JSON object.");
      if (!parsed.vapid || typeof parsed.vapid.publicKey !== "string" || typeof parsed.vapid.privateKeyPem !== "string") {
        throw new Error("Push state is missing VAPID keys.");
      }
      const keyObject = createPrivateKey(parsed.vapid.privateKeyPem);
      decodeP256dhKey(parsed.vapid.publicKey, "VAPID");
      this.setVapid({ publicKey: parsed.vapid.publicKey, privateKeyPem: parsed.vapid.privateKeyPem }, keyObject);
      const loaded = new Map<string, PushSubscriptionRecord>();
      if (Array.isArray(parsed.subscriptions)) {
        for (const item of parsed.subscriptions) {
          try {
            const valid = validatePushSubscription(item);
            if (typeof item.createdAt === "number") valid.createdAt = item.createdAt;
            loaded.set(valid.endpoint, valid);
          } catch { /* skip invalid persisted entry */ }
        }
      }
      this.subscriptions = loaded;
    } catch (parseError) {
      const backup = `${filePath}.bad-${Date.now()}-${randomBytes(4).toString("hex")}`;
      try { await rename(filePath, backup); }
      catch (backupError) { this.failStorage(backupError, `Invalid push state at ${filePath} could not be backed up; push disabled:`); return; }
      console.warn(`Invalid push state at ${filePath} moved to ${backup}; regenerating keys:`, parseError);
      this.setVapid(generateVapidKeys());
      this.subscriptions = new Map();
      try { await this.write(this.subscriptions); }
      catch (writeError) { this.failStorage(writeError, `Could not write regenerated push state to ${filePath}; push disabled:`); }
    }
  }

  private mutate(change: (next: Map<string, PushSubscriptionRecord>) => boolean): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.storageError) throw this.storageError;
      const next = new Map(this.subscriptions);
      if (!change(next)) return;
      try { await this.write(next); }
      catch (error) { throw new PushStorageError(error instanceof Error ? error.message : String(error)); }
      this.subscriptions = next;
    });
    this.queue = run.catch((error) => console.warn(`Could not persist push state to ${this.filePath ?? "memory"}:`, error));
    return run;
  }

  async subscribe(raw: unknown): Promise<void> {
    await this.ready;
    if (this.storageError) throw this.storageError;
    const record = validatePushSubscription(raw);
    await this.mutate((next) => {
      const prev = next.get(record.endpoint);
      if (prev && prev.keys.p256dh === record.keys.p256dh && prev.keys.auth === record.keys.auth) return false;
      if (!prev && next.size >= MAX_SUBSCRIPTIONS) {
        let oldestKey: string | undefined;
        let oldestTime = Infinity;
        for (const [k, v] of next) if (v.createdAt < oldestTime) { oldestTime = v.createdAt; oldestKey = k; }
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
    const vapid = this.ensureVapid();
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
      const host = new URL(sub.endpoint).hostname;
      try {
        const { status, body: responseBody } = await this.sender({
          endpoint: sub.endpoint,
          headers: {
            Authorization: createVapidAuthHeader(sub.endpoint, vapid, undefined, this.vapidKey),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: String(PUSH_TTL_SECONDS),
            Urgency: "high",
          },
          body: encryptPushPayload(encoded, sub.keys.p256dh, sub.keys.auth),
        });
        if (status === 404 || status === 410) stale.push(sub.endpoint);
        else if (status >= 400) {
          const detail = responseBody?.replace(/\s+/g, " ").trim().slice(0, 160);
          console.warn(`Push delivery to ${host} returned HTTP ${status}${detail ? `: ${detail}` : ""}`);
        }
      } catch (error) {
        console.warn(`Push delivery to ${host} failed:`, error instanceof Error ? error.message : String(error));
      }
    }));
    if (stale.length > 0) {
      await this.mutate((next) => stale.reduce((changed, endpoint) => next.delete(endpoint) || changed, false)).catch(() => {});
    }
  }
}
