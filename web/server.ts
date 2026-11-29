import { randomUUID } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent, WebviewToHostMessage } from "../vscode/src/protocol";
import { listSavedSessions } from "./catalog";
import { isSessionId, type FolderEntry, type FolderListing, type SessionRecord, type SessionSummary } from "./client";
import { WebSession } from "./session";

interface Options {
  stateDir: string;
  port?: number;
  piPath?: string;
  lanHost?: string;
}

class RequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const HTML = Bun.file(new URL("./workspace.html", import.meta.url));
const THEME = Bun.file(new URL("./theme.css", import.meta.url));
const SESSION_LIST_CSS = Bun.file(new URL("../vscode/src/webview/session-list.css", import.meta.url));
const CHAT_CSS = Bun.file(new URL("../vscode/src/webview/styles.css", import.meta.url));
const MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function absoluteFolderPath(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new RequestError("Enter a folder path.");
  const path = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path)) throw new RequestError("Enter an absolute path or a path starting with ~/.");
  return path;
}

async function canonicalDirectory(value: unknown): Promise<string> {
  const canonical = await realpath(absoluteFolderPath(value)).catch(() => undefined);
  if (!canonical || !(await stat(canonical).catch(() => undefined))?.isDirectory()) {
    throw new RequestError("That folder does not exist or is inaccessible.");
  }
  return canonical;
}

async function listFolders(input: string, complete: boolean): Promise<FolderListing> {
  const typed = absoluteFolderPath(input);
  const partial = complete && input !== "~" && !input.endsWith(sep) && !input.endsWith("/") && dirname(typed) !== typed;
  const prefix = partial ? basename(typed).toLowerCase() : "";
  const path = await canonicalDirectory(partial ? dirname(typed) : typed);
  const entries = await readdir(path, { withFileTypes: true }).catch(() => {
    throw new RequestError("Could not list that folder.");
  });
  const candidates = entries.filter(({ name }) =>
    name.toLowerCase().startsWith(prefix) && (!name.startsWith(".") || prefix.startsWith(".")))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const directories: FolderEntry[] = [];
  for (const entry of candidates) {
    const child = join(path, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(child).catch(() => undefined))?.isDirectory())) {
      directories.push({ name: entry.name, path: child });
      if (directories.length > 100) break;
    }
  }
  const ancestors: FolderEntry[] = [];
  for (let current = path;; current = dirname(current)) {
    ancestors.unshift({ name: basename(current) || current, path: current });
    if (dirname(current) === current) break;
  }
  return { path, ancestors, directories: directories.slice(0, 100), truncated: directories.length > 100 };
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  const text = await request.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new RequestError("Invalid JSON."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("Expected a JSON object.");
  return body as Record<string, unknown>;
}

function validateAction(body: Record<string, unknown>): WebviewToHostMessage {
  const string = (key: string, max = 1024): string => {
    const value = body[key];
    if (typeof value !== "string" || value.length > max) throw new RequestError(`Invalid ${key}.`);
    return value;
  };
  switch (body.type) {
    case "send": {
      let images: ImageContent[] | undefined;
      if (body.images !== undefined) {
        if (!Array.isArray(body.images) || body.images.length > 8) throw new RequestError("Invalid image attachments.");
        images = body.images.map((image) => {
          if (!image || image.type !== "image" || typeof image.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
              typeof image.mimeType !== "string" || !/^image\/(png|jpeg|gif|webp)$/.test(image.mimeType)) {
            throw new RequestError("Invalid image attachment.");
          }
          return { type: "image", data: image.data, mimeType: image.mimeType };
        });
      }
      return { type: body.type, clientId: string("clientId", 100), message: string("message", 512_000), images };
    }
    case "set_model": return { type: body.type, provider: string("provider"), modelId: string("modelId") };
    case "set_thinking_level": return { type: body.type, level: string("level", 100) };
    case "search_files": return { type: body.type, requestId: string("requestId", 100), query: string("query") };
    case "cancel_steer": return { type: body.type, id: string("id", 100) };
    case "mcp_action": {
      if (body.action !== "login" && body.action !== "reconnect") throw new RequestError("Unknown MCP action.");
      return { type: body.type, action: body.action, serverName: string("serverName", 100) };
    }
    case "respond_dialog": {
      const id = string("id", 200);
      const response = body.response as Record<string, unknown> | undefined;
      if (response?.cancelled === true) return { type: body.type, id, response: { cancelled: true } };
      if (typeof response?.confirmed === "boolean") return { type: body.type, id, response: { confirmed: response.confirmed } };
      if (typeof response?.value === "string" && response.value.length <= 512_000) return { type: body.type, id, response: { value: response.value } };
      throw new RequestError("Invalid dialog response.");
    }
    case "abort": case "compact": case "refresh_mcp": return { type: body.type };
    default: throw new RequestError("Unknown chat action.");
  }
}

export async function startWeb(options: Options) {
  const { lanHost } = options;
  if (lanHost !== undefined && (!isIPv4(lanHost) || lanHost === "0.0.0.0" || lanHost.startsWith("127."))) {
    throw new Error("PI_DOOR_WEB_LAN_HOST must be a specific non-loopback IPv4 address.");
  }
  const prototypeDirectory = resolve(options.stateDir);
  const processes = new Map<string, Promise<WebSession>>();
  const listeners = new Set<() => void>();
  const catalogChanged = () => { for (const listen of listeners) listen(); };

  const bundle = await Bun.build({ entrypoints: [fileURLToPath(new URL("./browser.ts", import.meta.url))], target: "browser" });
  if (!bundle.success || !bundle.outputs[0]) throw new Error(bundle.logs.map(String).join("\n") || "Browser build failed.");
  const javascript = bundle.outputs[0];
  const html = await HTML.text();

  const open = async (record: SessionRecord, resumeStopped = false): Promise<WebSession> => {
    const existing = processes.get(record.id);
    if (existing) {
      const session = await existing;
      if (!resumeStopped || !session.stopped) return session;
      if (processes.get(record.id) !== existing) return open(record, resumeStopped);
      processes.delete(record.id);
      record = session.summary();
    }
    const start = (async () => {
      const cwd = await canonicalDirectory(record.cwd);
      const canResume = record.sessionFile && (await stat(record.sessionFile).catch(() => undefined))?.isFile();
      const sessionArgs = canResume ? ["--session", record.sessionFile!] : ["--session-id", record.id];
      const session = new WebSession({ ...record, cwd }, sessionArgs, options.piPath, catalogChanged);
      try {
        await session.ready;
        return session;
      } catch (error) {
        await session.close();
        throw error;
      }
    })();
    processes.set(record.id, start);
    void start.then(catalogChanged, () => {
      if (processes.get(record.id) === start) processes.delete(record.id);
      catalogChanged();
    });
    return start;
  };

  let listing: Promise<SessionSummary[]> | undefined;
  const listSessions = (): Promise<SessionSummary[]> => listing ??= (async () => {
    const saved = await listSavedSessions(prototypeDirectory);
    const live = await Promise.all([...processes.values()].map((start) => start.catch(() => undefined)));
    for (const session of live) if (session) saved.set(session.record.id, session.summary());
    return [...saved.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  })().finally(() => { listing = undefined; });

  const create = async (request: Request) => {
    const body = await readBody(request);
    const cwd = await canonicalDirectory(body.cwd);
    const session = await open({ id: randomUUID(), cwd, createdAt: Date.now() });
    return session.summary();
  };

  const streams = new Set<() => void>();
  const encoder = new TextEncoder();
  function events(request: Request, subscribe: (push: (data: unknown) => void) => () => void): Response {
    let cleanup: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let unsubscribe: (() => void) | undefined;
        const finish = () => disconnect(true);
        const disconnect = (close: boolean) => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          unsubscribe?.();
          streams.delete(finish);
          request.signal.removeEventListener("abort", finish);
          if (close) controller.close();
        };
        cleanup = () => disconnect(false);
        const push = (data: string) => {
          if (closed) return;
          if ((controller.desiredSize ?? 0) <= 0) {
            finish();
            return;
          }
          controller.enqueue(encoder.encode(data));
        };
        const heartbeat = setInterval(() => push(": keepalive\n\n"), 15_000);
        request.signal.addEventListener("abort", finish, { once: true });
        streams.add(finish);
        if (request.signal.aborted) { finish(); return; }
        push(": connected\n\n");
        unsubscribe = subscribe((message) => push(`data: ${JSON.stringify(message)}\n\n`));
        if (closed) unsubscribe();
      },
      cancel() { cleanup(); },
    }, { highWaterMark: 64 * 1024 * 1024, size: (chunk) => chunk?.byteLength ?? 0 });
    return new Response(stream, { headers: { ...HEADERS, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" } });
  }

  const fetch = async (request: Request, server: Bun.Server<undefined>): Promise<Response> => {
    const host = request.headers.get("host");
    const address = server.hostname === "127.0.0.1" && (host === "localhost" || host === `localhost:${server.port}`)
      ? new URL(`http://localhost:${server.port}`)
      : server.url;
    if (host !== address.host && host !== `${address.hostname}:${server.port}`) {
      return Response.json({ error: "This service only accepts its configured addresses." }, { status: 403, headers: HEADERS });
    }
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    const site = request.headers.get("sec-fetch-site");
    if ((origin && origin !== address.origin) || site === "cross-site" || site === "same-site") {
      return Response.json({ error: "Cross-origin requests are unavailable." }, { status: 403, headers: HEADERS });
    }
    const json = (data: unknown, status = 200) => Response.json(data, { status, headers: HEADERS });
    try {
      const path = url.pathname;
      if (request.method === "GET") {
        if (path === "/" || /^\/sessions\/[A-Za-z0-9_-]{1,128}$/.test(path)) return new Response(html, { headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" } });
        if (path === "/browser.js") return new Response(javascript, { headers: { ...HEADERS, "Content-Type": "text/javascript; charset=utf-8" } });
        if (path === "/theme.css") return new Response(THEME, { headers: HEADERS });
        if (path === "/session-list.css") return new Response(SESSION_LIST_CSS, { headers: HEADERS });
        if (path === "/chat.css") return new Response(CHAT_CSS, { headers: HEADERS });
        if (path === "/api/sessions") return json({ sessions: await listSessions() });
        if (path === "/api/folders") {
          const folder = url.searchParams.get("path") ?? "~";
          if (url.searchParams.get("select") === "1") return json({ path: await canonicalDirectory(folder) });
          return json(await listFolders(folder, url.searchParams.get("complete") === "1"));
        }
      }
      if (request.method === "POST" && path === "/api/sessions") return json(await create(request), 201);
      if (request.method === "GET" && path === "/api/sessions/events") {
        server.timeout(request, 0);
        return events(request, (push) => {
          const listen = () => push({ changed: true });
          listeners.add(listen);
          listen();
          return () => { listeners.delete(listen); };
        });
      }
      const match = /^\/api\/sessions\/([^/]+)\/(events|action)$/.exec(path);
      const id = match?.[1];
      if (!match || !isSessionId(id)) return json({ error: "Session or route not found." }, 404);
      const record = (await processes.get(id)?.catch(() => undefined))?.summary()
        ?? (await listSessions()).find((session) => session.id === id);
      if (!record) return json({ error: "Session or route not found." }, 404);
      if (request.method === "GET" && match[2] === "events") {
        server.timeout(request, 0);
        const session = await open(record, true);
        return events(request, (send) => session.subscribe(send));
      }
      if (request.method === "POST" && match[2] === "action") {
        const action = validateAction(await readBody(request));
        if (action.type === "mcp_action") server.timeout(request, 0);
        return json({ message: await (await open(record)).action(action) });
      }
      return json({ error: "Method not allowed." }, 405);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, error instanceof RequestError ? error.status : 502);
    }
  };
  const settings = { idleTimeout: 120, maxRequestBodySize: MAX_REQUEST_BYTES, fetch };
  const server = Bun.serve({ ...settings, hostname: "127.0.0.1", port: options.port ?? 3737 });
  let lan: Bun.Server<undefined> | undefined;
  try {
    if (lanHost) lan = Bun.serve({ ...settings, hostname: lanHost, port: server.port });
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  return {
    url: server.url,
    lanUrl: lan?.url,
    async close() {
      for (const dispose of streams) dispose();
      const stopped = Promise.all([server.stop(true), lan?.stop(true)]);
      await Promise.allSettled([...processes.values()].map(async (start) => (await start).close()));
      await stopped;
    },
  };
}

if (import.meta.main) {
  const stateDir = process.env.PI_DOOR_WEB_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-door-web");
  const port = Number(process.env.PI_DOOR_WEB_PORT ?? "3737");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PI_DOOR_WEB_PORT.");
  const service = await startWeb({
    stateDir, port, piPath: process.env.PI_DOOR_WEB_PI, lanHost: process.env.PI_DOOR_WEB_LAN_HOST,
  });
  console.log(`Pi Door Web is listening at ${service.url}`);
  if (service.lanUrl) console.log(`Pi Door Web is also listening at ${service.lanUrl}`);
  const stop = async () => { await service.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
