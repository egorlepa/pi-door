import { expect, test } from "bun:test";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerEvent } from "../../shared/protocol";
import {
  PushService,
  PushStorageError,
  createVapidAuthHeader,
  defaultPushSender,
  encryptPushPayload,
  generateVapidKeys,
  validatePushSubscription,
  type PushSendRequest,
} from "../push";
import { startWeb } from "../server";

function decryptPushPayload(encryptedBody: Uint8Array, uaPrivateKey: Buffer, authSecret: Buffer): Buffer {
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

function createTestClientKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    publicKey: ecdh.getPublicKey(),
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth,
    authB64: auth.toString("base64url"),
  };
}

test("encryptPushPayload matches RFC 8291 Appendix A test vector byte-for-byte", () => {
  const plaintext = "When I grow up, I want to be a watermelon";
  const authSecret = "BTBZMqHH6r4Tts7J_aSIgg";
  const salt = Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url");
  const uaPublic = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
  const uaPrivate = Buffer.from("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94", "base64url");
  const asPrivate = Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url");
  const expected =
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

  const encrypted = encryptPushPayload(plaintext, uaPublic, authSecret, {
    salt,
    serverPrivateKey: asPrivate,
  });
  expect(Buffer.from(encrypted).toString("base64url")).toBe(expected);

  const decrypted = decryptPushPayload(encrypted, uaPrivate, Buffer.from(authSecret, "base64url"));
  expect(decrypted.toString("utf8")).toBe(plaintext);
});

test("encryptPushPayload and decryptPushPayload round-trip UTF-8 JSON payloads", () => {
  const client = createTestClientKeys();
  const payload = JSON.stringify({
    title: "Задача готова 🚀",
    body: "Response ready",
    url: "/sessions/abc-123",
  });
  const encrypted = encryptPushPayload(payload, client.p256dh, client.authB64);
  const decrypted = decryptPushPayload(encrypted, client.privateKey, client.auth);
  expect(decrypted.toString("utf8")).toBe(payload);
});

test("createVapidAuthHeader produces verifiable ES256 JWT", () => {
  const keys = generateVapidKeys();
  const rawPub = Buffer.from(keys.publicKey, "base64url");
  expect(rawPub.length).toBe(65);
  expect(rawPub[0]).toBe(0x04);

  const authHeader = createVapidAuthHeader(
    "https://updates.push.services.mozilla.com/wpush/v2/test-token",
    keys,
    1_700_000_000,
  );
  const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(authHeader);
  expect(match).not.toBeNull();
  expect(match![2]).toBe(keys.publicKey);

  const [headerB64, payloadB64, sigB64] = match![1]!.split(".");
  const header = JSON.parse(Buffer.from(headerB64!, "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8"));
  expect(header).toEqual({ typ: "JWT", alg: "ES256" });
  expect(claims).toEqual({
    aud: "https://updates.push.services.mozilla.com",
    exp: 1_700_000_000 + 12 * 3600,
    sub: "https://github.com/egorlepa/pi-door",
  });

  const pubKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: rawPub.subarray(1, 33).toString("base64url"),
      y: rawPub.subarray(33, 65).toString("base64url"),
    },
  });
  const ok = verify(
    "sha256",
    Buffer.from(`${headerB64}.${payloadB64}`),
    { key: pubKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(sigB64!, "base64url"),
  );
  expect(ok).toBe(true);
});

test("validatePushSubscription enforces HTTPS, blocks private hosts, and validates keys", () => {
  const client = createTestClientKeys();
  const valid = validatePushSubscription({
    endpoint: "https://fcm.googleapis.com/fcm/send/token-1",
    keys: { p256dh: client.p256dh, auth: client.authB64 },
  });
  expect(valid.endpoint).toBe("https://fcm.googleapis.com/fcm/send/token-1");

  expect(() => validatePushSubscription({
    endpoint: "http://fcm.googleapis.com/fcm/send/token-1",
    keys: { p256dh: client.p256dh, auth: client.authB64 },
  })).toThrow();

  for (const blocked of [
    "https://127.0.0.1/push",
    "https://localhost/push",
    "https://localhost./p",
    "https://sub.localhost./p",
    "https://192.168.1.33/push",
    "https://10.7.1.33/push",
    "https://169.254.169.254/latest",
    "https://[::1]/push",
    "https://[::ffff:127.0.0.1]/push",
    "https://[::7f00:1]/push",
    "https://8.8.8.8/push",
  ]) {
    expect(() => validatePushSubscription({
      endpoint: blocked,
      keys: { p256dh: client.p256dh, auth: client.authB64 },
    })).toThrow();
  }

  expect(() => validatePushSubscription({
    endpoint: "https://fcm.googleapis.com/fcm/send/token-1",
    keys: { p256dh: Buffer.alloc(65, 1).toString("base64url"), auth: client.authB64 },
  })).toThrow();

  expect(() => validatePushSubscription({
    endpoint: "https://fcm.googleapis.com/fcm/send/token-1",
    keys: { p256dh: client.p256dh, auth: Buffer.alloc(8).toString("base64url") },
  })).toThrow();
});

test("PushService persists keys with 0600 mode and prunes 410 Gone subscriptions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-push-test-"));
  const filePath = join(dir, "push.json");
  const clientA = createTestClientKeys();
  const clientB = createTestClientKeys();
  const sent: PushSendRequest[] = [];

  try {
    const first = new PushService({
      filePath,
      sender: async (req) => {
        sent.push(req);
        return { status: req.endpoint.endsWith("/gone") ? 410 : 201 };
      },
    });
    await first.ready;
    const key = first.publicKey;
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);

    await first.subscribe({
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/active",
      keys: { p256dh: clientA.p256dh, auth: clientA.authB64 },
    });
    await first.subscribe({
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/gone",
      keys: { p256dh: clientB.p256dh, auth: clientB.authB64 },
    });
    expect(first.subscriptionCount()).toBe(2);

    await first.notify({
      title: "Session 1",
      body: "Response ready",
      url: "/sessions/s1",
      tag: "pi-door:s1",
      sessionId: "s1",
      kind: "done",
    });
    expect(sent).toHaveLength(2);
    expect(first.subscriptionCount()).toBe(1);

    const activeDelivery = sent.find((req) => req.endpoint.endsWith("/active"))!;
    expect(activeDelivery.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(activeDelivery.headers.Authorization).toStartWith("vapid t=");
    const decoded = JSON.parse(decryptPushPayload(activeDelivery.body, clientA.privateKey, clientA.auth).toString("utf8"));
    expect(decoded.title).toBe("Session 1");
    expect(decoded.url).toBe("/sessions/s1");

    const reloaded = new PushService({ filePath });
    await reloaded.ready;
    expect(reloaded.publicKey).toBe(key);
    expect(reloaded.subscriptionCount()).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("server serves PWA manifest, service worker, icons, CSP, and push endpoints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-pwa-test-"));
  const client = createTestClientKeys();
  const service = await startWeb({
    stateDir: dir,
    port: 0,
    pushFile: join(dir, "push.json"),
  });

  try {
    // Launching an installed Android PWA or opening a link sends Sec-Fetch-Site: cross-site on top-level document navigation.
    const launcherNav = await fetch(service.url, {
      headers: {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Dest": "document",
      },
    });
    expect(launcherNav.status).toBe(200);

    // Cross-site API and subresource requests stay blocked.
    const crossSiteApi = await fetch(new URL("/api/sessions", service.url), {
      headers: {
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
      },
    });
    expect(crossSiteApi.status).toBe(403);

    const htmlRes = await fetch(service.url);
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toContain("worker-src 'self'");
    const html = await htmlRes.text();
    expect(html).toContain('<link rel="manifest" href="/manifest.json">');
    expect(html).toContain('id="toggle-notifications"');

    const manifestRes = await fetch(new URL("/manifest.json", service.url));
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
    const manifest = (await manifestRes.json()) as { display: string; icons: Array<{ src: string }> };
    expect(manifest.display).toBe("standalone");
    for (const icon of manifest.icons) {
      const iconRes = await fetch(new URL(icon.src, service.url));
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toBe("image/png");
    }

    const svgRes = await fetch(new URL("/icons/icon.svg", service.url));
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");

    const badgeRes = await fetch(new URL("/icons/badge-96.png", service.url));
    expect(badgeRes.status).toBe(200);
    expect(badgeRes.headers.get("content-type")).toBe("image/png");

    const swRes = await fetch(new URL("/sw.js", service.url));
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("content-type")).toContain("text/javascript");
    expect(swRes.headers.get("service-worker-allowed")).toBe("/");
    expect(swRes.headers.get("cache-control")).toBe("no-cache");
    const swText = await swRes.text();
    expect(swText).toContain("/icons/badge-96.png");
    expect(swText).not.toContain("client.navigate(");

    const keyRes = await fetch(new URL("/api/push/vapid-key", service.url));
    expect(keyRes.status).toBe(200);
    const { publicKey } = (await keyRes.json()) as { publicKey: string };
    expect(Buffer.from(publicKey, "base64url").length).toBe(65);

    const badSub = await fetch(new URL("/api/push/subscribe", service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "http://127.0.0.1/bad", keys: { p256dh: client.p256dh, auth: client.authB64 } }),
    });
    expect(badSub.status).toBe(400);

    const goodSub = await fetch(new URL("/api/push/subscribe", service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: "https://fcm.googleapis.com/fcm/send/test-sub",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      }),
    });
    expect(goodSub.status).toBe(200);

    const unsub = await fetch(new URL("/api/push/unsubscribe", service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: "https://fcm.googleapis.com/fcm/send/test-sub" }),
    });
    expect(unsub.status).toBe(200);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("LAN listener supports optional TLS while loopback stays plain HTTP", async () => {
  await expect(startWeb({ port: 0, tlsCert: "/nonexistent.pem" })).rejects.toThrow("must be set together");
  await expect(startWeb({ port: 0, tlsCert: "/a.pem", tlsKey: "/b.pem" })).rejects.toThrow("require PI_DOOR_WEB_LAN_HOST");

  const lanIp = Object.values(networkInterfaces())
    .flat()
    .find((info) => info && info.family === "IPv4" && !info.internal)?.address;
  if (!lanIp) return;

  const dir = await mkdtemp(join(tmpdir(), "pi-door-tls-test-"));
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  const gen = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
    "-subj", `/CN=${lanIp}`, "-addext", `subjectAltName=IP:${lanIp}`,
  ]);
  expect(gen.exitCode).toBe(0);

  const service = await startWeb({
    stateDir: dir,
    port: 0,
    lanHost: lanIp,
    tlsCert: certPath,
    tlsKey: keyPath,
  });

  try {
    expect(service.url.protocol).toBe("http:");
    expect(service.lanUrl?.protocol).toBe("https:");

    const loopbackRes = await fetch(new URL("/api/sessions", service.url));
    expect(loopbackRes.status).toBe(200);

    const lanRes = await fetch(new URL("/manifest.json", service.lanUrl!), {
      headers: { Origin: service.lanUrl!.origin },
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    expect(lanRes.status).toBe(200);

    const wrongSchemeOrigin = await fetch(new URL("/api/sessions", service.lanUrl!), {
      headers: { Origin: `http://${service.lanUrl!.host}` },
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    expect(wrongSchemeOrigin.status).toBe(403);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("session completion and failure dispatch encrypted push notifications", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-push-e2e-"));
  const config = join(dir, "agent");
  const project = join(dir, "project");
  const client = createTestClientKeys();
  const received: Array<{ title: string; body: string; url: string; kind: string }> = [];
  let failNext = false;
  const encoder = new TextEncoder();

  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      await request.json();
      if (failNext) {
        failNext = false;
        return Response.json({ error: { message: "Forced error" } }, { status: 400 });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = (delta: object, finish_reason: string | null = null) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            id: "push-1", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`));
          chunk({ role: "assistant" });
          chunk({ content: "Hello from push test." });
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  await mkdir(config, { recursive: true });
  await mkdir(project, { recursive: true });
  await writeFile(join(config, "settings.json"), JSON.stringify({
    defaultProvider: "fixture",
    defaultModel: "fixture-model",
    defaultThinkingLevel: "off",
    enabledModels: ["fixture/fixture-model"],
    tools: ["read"],
    extensions: [],
  }));
  await writeFile(join(config, "models.json"), JSON.stringify({
    providers: {
      fixture: {
        baseUrl: `${model.url.origin}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "fixture-model", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 512 }],
      },
    },
  }));

  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = config;
  const service = await startWeb({
    stateDir: join(dir, "state"),
    port: 0,
    pushFile: join(dir, "push.json"),
    pushSender: async (req) => {
      const plaintext = decryptPushPayload(req.body, client.privateKey, client.auth).toString("utf8");
      received.push(JSON.parse(plaintext));
      return { status: 201 };
    },
  });

  try {
    const subRes = await fetch(new URL("/api/push/subscribe", service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        endpoint: "https://updates.push.services.mozilla.com/wpush/v2/e2e-test",
        keys: { p256dh: client.p256dh, auth: client.authB64 },
      }),
    });
    expect(subRes.status).toBe(200);

    const created = (await (await fetch(new URL("/api/sessions", service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: project }),
    })).json()) as { id: string };

    const stream = await fetch(new URL(`/api/sessions/${created.id}/events`, service.url));
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const untilSettled = async () => {
      for (;;) {
        const end = buf.indexOf("\n\n");
        if (end >= 0) {
          const frame = buf.slice(0, end);
          buf = buf.slice(end + 2);
          if (!frame.startsWith("data: ")) continue;
          const msg = JSON.parse(frame.slice(6)) as ServerEvent;
          if (msg.type === "rpc_event" && msg.event.type === "agent_settled") {
            return;
          }
          continue;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("Stream ended unexpectedly");
        buf += decoder.decode(value, { stream: true });
      }
    };
    const waitForPushCount = async (expected: number) => {
      const deadline = Date.now() + 5_000;
      while (received.length < expected && Date.now() < deadline) {
        await Bun.sleep(20);
      }
    };

    await fetch(new URL(`/api/sessions/${created.id}/action`, service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "send", message: "Say hi", clientId: "c1" }),
    });
    await untilSettled();
    await waitForPushCount(1);

    expect(received.length).toBe(1);
    expect(received[0]).toMatchObject({
      kind: "done",
      body: "Response ready",
      url: `/sessions/${created.id}`,
    });

    failNext = true;
    await fetch(new URL(`/api/sessions/${created.id}/action`, service.url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "send", message: "Trigger failure", clientId: "c2" }),
    });
    await untilSettled();
    await waitForPushCount(2);

    expect(received.length).toBe(2);
    expect(received[1]).toMatchObject({
      kind: "error",
      body: "Response failed",
      url: `/sessions/${created.id}`,
    });
    await reader.cancel();
  } finally {
    await service.close();
    model.stop(true);
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("defaultPushSender refuses redirects, cancels success streams, and caps error reads to one chunk", async () => {
  let redirectedTargetHits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/redirect") {
        return new Response(null, { status: 307, headers: { Location: "/target" } });
      }
      if (path === "/target") {
        redirectedTargetHits++;
        return new Response("reached", { status: 200 });
      }
      if (path === "/stream-ok") {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("x"));
            // never closes
          },
        }), { status: 201 });
      }
      if (path === "/stream-err") {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("BadJwtToken " + "x".repeat(2048)));
            // never closes
          },
        }), { status: 401 });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await expect(defaultPushSender({
      endpoint: `${server.url.origin}/redirect`,
      headers: {},
      body: new Uint8Array([1, 2, 3]),
    })).rejects.toThrow();
    expect(redirectedTargetHits).toBe(0);

    const okRes = await defaultPushSender({
      endpoint: `${server.url.origin}/stream-ok`,
      headers: {},
      body: new Uint8Array([1]),
    });
    expect(okRes.status).toBe(201);

    const errRes = await defaultPushSender({
      endpoint: `${server.url.origin}/stream-err`,
      headers: {},
      body: new Uint8Array([1]),
    });
    expect(errRes.status).toBe(401);
    expect(errRes.body).toStartWith("BadJwtToken ");
    expect(errRes.body!.length).toBeLessThanOrEqual(512);
  } finally {
    server.stop(true);
  }
});

test("PushService skips disk writes for unchanged re-subscriptions and tightens 0644 files on startup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-push-idem-"));
  const filePath = join(dir, "push.json");
  const client = createTestClientKeys();

  try {
    const first = new PushService({ filePath });
    await first.ready;
    const sub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/idem-1",
      keys: { p256dh: client.p256dh, auth: client.authB64 },
    };
    await first.subscribe(sub);
    const beforeStat = await stat(filePath);
    await Bun.sleep(20);
    await first.subscribe(sub);
    const afterStat = await stat(filePath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);

    // Loosen mode to 0644 and verify startup restores 0600 without losing identity or subscriptions.
    await chmod(filePath, 0o644);
    const reloaded = new PushService({ filePath });
    await reloaded.ready;
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(reloaded.publicKey).toBe(first.publicKey);
    expect(reloaded.subscriptionCount()).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PushService backs up malformed state and disables push with 503 when state cannot be read or secured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-push-corrupt-"));
  const corruptPath = join(dir, "push.json");

  try {
    const badBytes = "{not valid json";
    await writeFile(corruptPath, badBytes, { mode: 0o600 });
    const recovered = new PushService({ filePath: corruptPath });
    await recovered.ready;
    const entries = await readdir(dir);
    const backup = entries.find((name) => name.startsWith("push.json.bad-"));
    expect(backup).toBeDefined();
    expect(await readFile(join(dir, backup!), "utf8")).toBe(badBytes);
    expect((await stat(corruptPath)).mode & 0o777).toBe(0o600);
    expect(Buffer.from(recovered.publicKey, "base64url").length).toBe(65);

    // Malformed push.json in read-only dir: backup fails -> preserve original bytes, return 503 on push routes, keep session routes working.
    const lockedDir = join(dir, "locked");
    await mkdir(lockedDir, { mode: 0o700 });
    const lockedPath = join(lockedDir, "push.json");
    const lockedContent = '{"version":1}';
    await writeFile(lockedPath, lockedContent, { mode: 0o600 });
    await chmod(lockedDir, 0o500);
    const service = await startWeb({ stateDir: dir, port: 0, pushFile: lockedPath });
    try {
      const sessionsRes = await fetch(new URL("/api/sessions", service.url));
      expect(sessionsRes.status).toBe(200);
      const keyRes = await fetch(new URL("/api/push/vapid-key", service.url));
      expect(keyRes.status).toBe(503);
      const client = createTestClientKeys();
      const subRes = await fetch(new URL("/api/push/subscribe", service.url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: "https://fcm.googleapis.com/fcm/send/locked-1",
          keys: { p256dh: client.p256dh, auth: client.authB64 },
        }),
      });
      expect(subRes.status).toBe(503);
    } finally {
      await service.close();
      await chmod(lockedDir, 0o700);
      expect(await readFile(lockedPath, "utf8")).toBe(lockedContent);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PushService keeps committed subscriptions intact when persistence fails and supports retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-push-fail-"));
  const stateSubdir = join(dir, "store");
  const filePath = join(stateSubdir, "push.json");
  const delivered: string[] = [];

  try {
    const push = new PushService({
      filePath,
      sender: async (req) => {
        delivered.push(req.endpoint);
        return { status: 201 };
      },
    });
    await push.ready;
    // Fill to MAX_SUBSCRIPTIONS (32)
    for (let i = 0; i < 32; i++) {
      const c = createTestClientKeys();
      await push.subscribe({
        endpoint: `https://fcm.googleapis.com/fcm/send/dev-${i}`,
        keys: { p256dh: c.p256dh, auth: c.authB64 },
      });
    }
    expect(push.subscriptionCount()).toBe(32);

    // Block writes on the directory; 33rd subscribe must fail with PushStorageError without evicting dev-0.
    await chmod(stateSubdir, 0o500);
    const extra = createTestClientKeys();
    const extraSub = {
      endpoint: "https://fcm.googleapis.com/fcm/send/dev-32",
      keys: { p256dh: extra.p256dh, auth: extra.authB64 },
    };
    await expect(push.subscribe(extraSub)).rejects.toBeInstanceOf(PushStorageError);

    await push.notify({
      title: "Test",
      body: "Body",
      url: "/sessions/s1",
      tag: "pi-door:s1",
      sessionId: "s1",
      kind: "done",
    });
    expect(delivered).toContain("https://fcm.googleapis.com/fcm/send/dev-0");
    expect(delivered).not.toContain("https://fcm.googleapis.com/fcm/send/dev-32");

    // Restore writes and verify retry commits properly and persists across reload.
    await chmod(stateSubdir, 0o700);
    await push.subscribe(extraSub);
    const reloaded = new PushService({ filePath });
    await reloaded.ready;
    expect(reloaded.subscriptionCount()).toBe(32);
  } finally {
    await chmod(stateSubdir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("web server serves optional /notification-sound asset and allows media-src in CSP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-door-sound-test-"));
  const soundPath = join(dir, "complete.oga");
  const sampleBytes = Buffer.from("OggS-test-audio");
  await writeFile(soundPath, sampleBytes);

  let withSound: Awaited<ReturnType<typeof startWeb>> | undefined;
  let withoutSound: Awaited<ReturnType<typeof startWeb>> | undefined;
  let defaultSound: Awaited<ReturnType<typeof startWeb>> | undefined;
  try {
    withSound = await startWeb({ stateDir: join(dir, "with"), port: 0, notificationSound: soundPath });
    withoutSound = await startWeb({ stateDir: join(dir, "without"), port: 0, notificationSound: "off" });
    defaultSound = await startWeb({ stateDir: join(dir, "default"), port: 0 });

    const htmlRes = await fetch(withSound.url);
    expect(htmlRes.headers.get("content-security-policy") ?? "").toContain("media-src 'self' blob:");

    const soundRes = await fetch(new URL("/notification-sound", withSound.url));
    expect(soundRes.status).toBe(200);
    expect(soundRes.headers.get("content-type")).toBe("audio/ogg");
    expect(Buffer.from(await soundRes.arrayBuffer())).toEqual(sampleBytes);

    const disabledRes = await fetch(new URL("/notification-sound", withoutSound.url));
    expect(disabledRes.status).toBe(404);

    const defaultRes = await fetch(new URL("/notification-sound", defaultSound.url));
    expect(defaultRes.status).toBe(404);

    await expect(startWeb({ stateDir: join(dir, "missing"), port: 0, notificationSound: join(dir, "missing.oga") }))
      .rejects.toThrow("PI_DOOR_WEB_NOTIFICATION_SOUND does not exist");
  } finally {
    await Promise.all([withSound?.close(), withoutSound?.close(), defaultSound?.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});

interface MockSwClient {
  url: string;
  visibilityState: "visible" | "hidden";
  focused?: boolean;
  focusedCount?: number;
  messages?: unknown[];
  focus?: () => Promise<void>;
  postMessage: (data: unknown, transfer?: Transferable[]) => void;
}

async function createSwHarness(clients: MockSwClient[]) {
  const swSource = await readFile(new URL("../sw.js", import.meta.url), "utf8");
  const listeners = new Map<string, (event: unknown) => void>();
  const notifications: Array<{ title: string; options: Record<string, unknown> }> = [];
  const openedUrls: string[] = [];
  const scope = {
    location: { origin: "https://pi-door.test" },
    skipWaiting: () => {},
    addEventListener: (name: string, fn: (event: unknown) => void) => { listeners.set(name, fn); },
    clients: {
      claim: async () => {},
      matchAll: async () => clients,
      openWindow: async (url: string) => { openedUrls.push(url); },
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => {
        notifications.push({ title, options });
      },
    },
  };
  new Function("self", swSource)(scope);
  return {
    notifications,
    openedUrls,
    async dispatchPush(payload: Record<string, unknown>) {
      const handler = listeners.get("push");
      expect(handler).toBeDefined();
      let pending: Promise<unknown> | undefined;
      handler!({
        data: { json: () => payload, text: () => JSON.stringify(payload) },
        waitUntil: (promise: Promise<unknown>) => { pending = promise; },
      });
      await pending;
    },
    async dispatchClick(targetUrl: string) {
      const handler = listeners.get("notificationclick");
      expect(handler).toBeDefined();
      let pending: Promise<unknown> | undefined;
      handler!({
        notification: { data: { url: targetUrl }, close: () => {} },
        waitUntil: (promise: Promise<unknown>) => { pending = promise; },
      });
      await pending;
    },
  };
}

test("service worker always shows push notifications and coordinates sound with open tabs", async () => {
  // 1. Focused visible client on the same session still notifies and plays custom sound.
  const playedMessages: unknown[] = [];
  const focusedSw = await createSwHarness([{
    url: "https://pi-door.test/sessions/s1",
    visibilityState: "visible",
    focused: true,
    postMessage: (data, transfer) => {
      playedMessages.push(data);
      (transfer?.[0] as MessagePort | undefined)?.postMessage({ played: true });
    },
  }]);
  await focusedSw.dispatchPush({ title: "Pi", body: "Ready", url: "/sessions/s1", tag: "pi-door:s1" });
  expect(playedMessages).toEqual([{ type: "play_notification_sound", deadline: expect.any(Number) }]);
  expect(focusedSw.notifications).toHaveLength(1);
  expect(focusedSw.notifications[0]?.options.silent).toBe(true);

  // 2. Unfocused visible client on the same session also shows silent notification when tab plays custom sound.
  const unfocusedMessages: unknown[] = [];
  const unfocusedSw = await createSwHarness([{
    url: "https://pi-door.test/sessions/s1",
    visibilityState: "visible",
    focused: false,
    postMessage: (data, transfer) => {
      unfocusedMessages.push(data);
      (transfer?.[0] as MessagePort | undefined)?.postMessage({ played: true });
    },
  }]);
  await unfocusedSw.dispatchPush({ title: "Pi", body: "Ready", url: "/sessions/s1", tag: "pi-door:s1" });
  expect(unfocusedMessages).toEqual([{ type: "play_notification_sound", deadline: expect.any(Number) }]);
  expect(unfocusedSw.notifications).toHaveLength(1);
  expect(unfocusedSw.notifications[0]?.options.silent).toBe(true);

  // 3. When tab cannot play sound (autoplay blocked / missing file), fall back to OS sound (silent: false).
  const blockedSw = await createSwHarness([{
    url: "https://pi-door.test/",
    visibilityState: "hidden",
    focused: false,
    postMessage: (_data, transfer) => {
      (transfer?.[0] as MessagePort | undefined)?.postMessage({ played: false });
    },
  }]);
  await blockedSw.dispatchPush({ title: "Pi", body: "Ready", url: "/sessions/s1", tag: "pi-door:s1" });
  expect(blockedSw.notifications).toHaveLength(1);
  expect(blockedSw.notifications[0]?.options.silent).toBe(false);

  // 4. Slow / unresponsive client times out and falls back to OS sound (silent: false).
  const slowSw = await createSwHarness([{
    url: "https://pi-door.test/",
    visibilityState: "hidden",
    focused: false,
    postMessage: () => {
      // Intentionally never reply on MessagePort to exercise the timeout fallback.
    },
  }]);
  await slowSw.dispatchPush({ title: "Pi", body: "Ready", url: "/sessions/s1", tag: "pi-door:s1" });
  expect(slowSw.notifications).toHaveLength(1);
  expect(slowSw.notifications[0]?.options.silent).toBe(false);

  // 4b. When visible clients exist, hidden clients are skipped and deadline is passed.
  let hiddenCalled = false;
  let visiblePayload: { type?: string; deadline?: number } | undefined;
  const mixedBefore = Date.now();
  const mixedSw = await createSwHarness([
    {
      url: "https://pi-door.test/",
      visibilityState: "hidden",
      focused: false,
      postMessage: (_data, transfer) => {
        hiddenCalled = true;
        (transfer?.[0] as MessagePort | undefined)?.postMessage({ played: true });
      },
    },
    {
      url: "https://pi-door.test/sessions/s1",
      visibilityState: "visible",
      focused: false,
      postMessage: (data, transfer) => {
        visiblePayload = data as { type?: string; deadline?: number };
        (transfer?.[0] as MessagePort | undefined)?.postMessage({ played: false });
      },
    },
  ]);
  await mixedSw.dispatchPush({ title: "Pi", body: "Ready", url: "/sessions/s1", tag: "pi-door:s1" });
  expect(hiddenCalled).toBe(false);
  expect(visiblePayload?.type).toBe("play_notification_sound");
  expect(typeof visiblePayload?.deadline).toBe("number");
  expect(visiblePayload!.deadline!).toBeGreaterThanOrEqual(mixedBefore);
  expect(mixedSw.notifications[0]?.options.silent).toBe(false);

  // 5. With no open tabs, fall back immediately to OS sound (silent: false).
  const noClientSw = await createSwHarness([]);
  await noClientSw.dispatchPush({ title: "Pi", body: "Ready", url: "/sessions/s1", tag: "pi-door:s1" });
  expect(noClientSw.notifications).toHaveLength(1);
  expect(noClientSw.notifications[0]?.options.silent).toBe(false);
});

test("service worker notificationclick navigates existing open tab in-place instead of opening a new window", async () => {
  function makeClient(url: string, visibilityState: "visible" | "hidden"): Required<Pick<MockSwClient, "url" | "visibilityState" | "focusedCount" | "messages" | "focus" | "postMessage">> {
    const client = {
      url,
      visibilityState,
      focusedCount: 0,
      messages: [] as unknown[],
      focus: async () => { client.focusedCount++; },
      postMessage: (data: unknown) => { client.messages.push(data); },
    };
    return client;
  }

  // 1. Open tab on another route gets focused + sent a SPA navigate message; no new window opened.
  const otherTab = makeClient("https://pi-door.test/sessions/s1", "visible");
  const otherSw = await createSwHarness([otherTab]);
  await otherSw.dispatchClick("/sessions/s2");
  expect(otherSw.openedUrls).toEqual([]);
  expect(otherTab.focusedCount).toBe(1);
  expect(otherTab.messages).toEqual([{ type: "navigate", url: "/sessions/s2" }]);

  // 2. Open tab already on the target route is focused directly without extra navigate message.
  const sameTab = makeClient("https://pi-door.test/sessions/s2", "hidden");
  const sameSw = await createSwHarness([sameTab]);
  await sameSw.dispatchClick("/sessions/s2");
  expect(sameSw.openedUrls).toEqual([]);
  expect(sameTab.focusedCount).toBe(1);
  expect(sameTab.messages).toEqual([]);

  // 3. Query-string target URL matches client with the same pathname + search.
  const queryTab = makeClient("https://pi-door.test/sessions/s2?from=push", "hidden");
  const querySw = await createSwHarness([queryTab]);
  await querySw.dispatchClick("/sessions/s2?from=push");
  expect(querySw.openedUrls).toEqual([]);
  expect(queryTab.focusedCount).toBe(1);
  expect(queryTab.messages).toEqual([]);

  // 4. Cross-origin client with matching path is ignored; opens a new same-origin window instead.
  const foreignTab = makeClient("https://evil.example/sessions/s2", "visible");
  const foreignSw = await createSwHarness([foreignTab]);
  await foreignSw.dispatchClick("/sessions/s2");
  expect(foreignTab.focusedCount).toBe(0);
  expect(foreignTab.messages).toEqual([]);
  expect(foreignSw.openedUrls).toEqual(["https://pi-door.test/sessions/s2"]);

  // 5. No open tabs falls back to openWindow.
  const emptySw = await createSwHarness([]);
  await emptySw.dispatchClick("/sessions/s2");
  expect(emptySw.openedUrls).toEqual(["https://pi-door.test/sessions/s2"]);
});
