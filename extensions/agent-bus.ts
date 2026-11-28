import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { StringEnum, type TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionMode } from "@earendil-works/pi-coding-agent";
import { Box, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const AGENT_MESSAGE_TYPE = "agent-message";
const MAX_PACKET_BYTES = 512 * 1024;
const SOCKET_TIMEOUT_MS = 3000;
const MAX_DORMANT_PEERS = 20;

type DeliveryMode = "steer" | "followUp";

interface OwnedSubagentTarget {
  id: string;
  ref: string;
  name: string;
  reviving: boolean;
  send: (message: string, mode: DeliveryMode, signal?: AbortSignal) => Promise<{
    content: TextContent[];
    details: { to: string; delivered: string; mode: DeliveryMode; revived?: boolean };
  }>;
}

interface DormantSubagentPeer {
  ref: string;
  title: string;
  cwd: string;
  role?: string;
  status: "stopped";
}

interface AgentRecord {
  id: string;
  ref: string;
  title?: string;
  cwd: string;
  pid: number;
  mode: ExtensionMode;
  status: "idle" | "busy";
  endpoint: string;
  startedAt: number;
  parentId?: string;
  role?: string;
  sessionFile?: string;
}

interface WireMessageRequest {
  type: "message";
  from: {
    id: string;
    ref: string;
    cwd: string;
    role?: string;
  };
  fromName?: string;
  text: string;
  mode: DeliveryMode;
}

interface WireMessageResponse {
  ok: boolean;
  delivered?: "triggered" | "queued";
  to?: string;
  error?: string;
}

interface AgentMessageDetails {
  from: string;
  fromName?: string;
  fromCwd: string;
  fromRole?: string;
  mode: DeliveryMode;
  text: string;
  receivedAt: number;
}

function safeSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeLabel(value: string): string {
  return value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim();
}

function getUserKey(): string {
  try {
    const info = os.userInfo();
    if (typeof info.uid === "number" && info.uid >= 0) return String(info.uid);
    if (info.username) return safeSegment(info.username, "user");
  } catch {
    // Fallback below
  }
  return safeSegment(process.env.USER || process.env.USERNAME || "user", "user");
}

function getBusDir(): string {
  if (process.env.PI_AGENT_BUS_DIR?.trim()) {
    return path.resolve(process.env.PI_AGENT_BUS_DIR.trim());
  }
  if (process.platform !== "win32" && process.env.XDG_RUNTIME_DIR?.trim()) {
    return path.join(process.env.XDG_RUNTIME_DIR.trim(), "pi-door", "bus");
  }
  return path.join(os.tmpdir(), `pi-door-bus-${getUserKey()}`);
}

function isPrivateBusDir(dir: string): boolean {
  if (process.platform === "win32") return true;
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) return false;
    if (typeof process.geteuid === "function" && stat.uid !== process.geteuid()) return false;
    return (stat.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

function ensureBusDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) {
      throw new Error(`Agent bus directory is not a regular directory: ${dir}`);
    }
    if (typeof process.geteuid === "function" && stat.uid !== process.geteuid()) {
      throw new Error(`Agent bus directory is not owned by the current user: ${dir}`);
    }
    fs.chmodSync(dir, 0o700);
    if (!isPrivateBusDir(dir)) {
      throw new Error(`Agent bus directory must have 0700 permissions: ${dir}`);
    }
  }
}

function shortRef(sessionId: string): string {
  const alnum = sessionId.replace(/[^a-zA-Z0-9]/g, "");
  if (alnum.length >= 6) return alnum.slice(-6).toLowerCase();
  return safeSegment(sessionId, "000000").slice(-6).toLowerCase();
}

function getEndpoint(busDir: string, registration: string): string {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\pi-door-${getUserKey()}-${registration}`;
  }
  return path.join(busDir, registration);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore missing or busy files
  }
}

function isPathInsideDir(targetPath: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function cleanupStaleRecord(busDir: string, metaPath: string, record?: AgentRecord): void {
  safeUnlink(metaPath);
  if (
    process.platform !== "win32" &&
    record?.endpoint &&
    isPathInsideDir(record.endpoint, busDir)
  ) {
    safeUnlink(record.endpoint);
  }
}

function readLiveRecords(busDir: string): AgentRecord[] {
  if (!isPrivateBusDir(busDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(busDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const alive: AgentRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const metaPath = path.join(busDir, entry.name);
    let parsed: AgentRecord;
    try {
      parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as AgentRecord;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.endpoint !== "string") {
      continue;
    }
    if (!isPidAlive(parsed.pid)) {
      cleanupStaleRecord(busDir, metaPath, parsed);
      continue;
    }
    alive.push(parsed);
  }
  return alive;
}

function isVisiblePeer(peer: AgentRecord, selfId: string, selfParentId?: string): boolean {
  if (peer.id === selfId) return false;
  if (!peer.parentId) return true;
  if (peer.parentId === selfId) return true;
  if (selfParentId && (peer.id === selfParentId || peer.parentId === selfParentId)) return true;
  return false;
}

function formatPeerRow(peer: AgentRecord): string {
  const parts = [peer.ref, peer.status, peer.cwd];
  if (peer.role) parts.push(`role=${peer.role}`);
  if (peer.parentId) parts.push(`parent=${shortRef(peer.parentId)}`);
  if (peer.title) {
    const shortTitle = peer.title.length > 60 ? `${peer.title.slice(0, 57)}...` : peer.title;
    parts.push(`title=${JSON.stringify(shortTitle)}`);
  }
  return `- ${parts.join(" | ")}`;
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatIncomingContent(fromRef: string, fromName: string | undefined, fromCwd: string, text: string): string {
  const nameAttr = fromName ? ` name="${escapeXmlAttr(fromName)}"` : "";
  return [
    `<agent_message from="${escapeXmlAttr(fromRef)}"${nameAttr} cwd="${escapeXmlAttr(fromCwd)}">`,
    text,
    "</agent_message>",
  ].join("\n");
}

function checkSocketPathLength(endpoint: string): void {
  if (process.platform === "win32") return;
  const maxSocketPathBytes = process.platform === "linux" ? 107 : 103;
  if (Buffer.byteLength(endpoint, "utf8") > maxSocketPathBytes) {
    throw new Error(
      `Agent bus socket path exceeds ${maxSocketPathBytes} bytes. Set PI_AGENT_BUS_DIR to a shorter private path shared by the sessions.`,
    );
  }
}

function sendOverSocket(endpoint: string, payload: WireMessageRequest): Promise<WireMessageResponse> {
  checkSocketPathLength(endpoint);
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let settled = false;
    const decoder = new StringDecoder("utf8");
    let receivedBytes = 0;
    let buffer = "";

    const finish = (err: Error | null, res?: WireMessageResponse) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(res as WireMessageResponse);
    };

    socket.setTimeout(SOCKET_TIMEOUT_MS, () => {
      finish(new Error("Timed out waiting for peer acknowledgement."));
    });

    socket.on("error", (err) => {
      finish(err);
    });

    socket.on("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });

    socket.on("data", (chunk) => {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_PACKET_BYTES) {
        finish(new Error("Peer response exceeded maximum size."));
        return;
      }
      buffer += decoder.write(chunk);
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      try {
        const parsed = JSON.parse(line) as WireMessageResponse;
        finish(null, parsed);
      } catch {
        finish(new Error("Invalid JSON acknowledgement from peer."));
      }
    });

    socket.on("end", () => {
      if (!settled) {
        finish(new Error("Peer closed connection before acknowledging."));
      }
    });
  });
}

function resolveTarget(
  toRaw: string,
  peers: AgentRecord[],
  owned: OwnedSubagentTarget[],
  selfId: string,
  selfRef: string,
): AgentRecord | OwnedSubagentTarget {
  const query = toRaw.trim().replace(/^\[([a-zA-Z0-9-]+)\]$/, "$1");
  const idOnly = query.startsWith("id:");
  const target = idOnly ? query.slice(3) : query;
  if (!target) {
    throw new Error("Target `to` must be a non-empty session ref or id.");
  }

  const lowered = target.toLowerCase();
  const matches = [...peers, ...owned].filter((entry) =>
    entry.id === target || (!idOnly && entry.ref.toLowerCase() === lowered)
  );
  const matchesSelf = target === selfId || (!idOnly && lowered === selfRef);
  if (matches.length === 0 && !matchesSelf && !idOnly) {
    matches.push(...owned.filter((entry) => entry.name.toLowerCase() === lowered));
  }

  const ids = [...new Set(matches.map((entry) => entry.id))];
  if (matchesSelf && matches.length === 0) {
    throw new Error(`Cannot send a message to yourself (${selfRef}).`);
  }
  if (ids.length > 1 || (matchesSelf && ids.length > 0)) {
    const choices = ids.map((id) => `id:${id}`).join(", ");
    throw new Error(`Ambiguous target "${query}". Use a qualified session id: ${choices}`);
  }
  if (ids.length === 0) {
    throw new Error(`No live or resumable session matches "${query}". Call agent_list to see reachable sessions.`);
  }

  const live = peers.filter((peer) => peer.id === ids[0]);
  if (live.length > 1) {
    throw new Error(`Multiple live sessions use id "${ids[0]}". Close the duplicate sessions before sending.`);
  }
  // Keep later messages behind the first prompt if this parent is already reviving the child.
  const reviving = owned.find((entry) => entry.id === ids[0] && entry.reviving);
  return reviving ?? live[0] ?? matches[0];
}

export default function agentBusExtension(pi: ExtensionAPI) {
  let busDir: string | null = null;
  let server: net.Server | null = null;
  let metaPath: string | null = null;
  let selfRecord: AgentRecord | null = null;
  let currentCtx: ExtensionContext | null = null;
  let exitHook: (() => void) | null = null;
  const activeSockets = new Set<net.Socket>();

  const persistSelf = () => {
    if (!metaPath || !selfRecord) return;
    try {
      writeJsonAtomic(metaPath, selfRecord);
    } catch {
      // Ignore write failures during shutdown
    }
  };

  const cleanupSync = () => {
    const activeServer = server;
    const activeMeta = metaPath;
    const activeEndpoint = selfRecord?.endpoint;
    const activeDir = busDir;

    server = null;
    metaPath = null;
    selfRecord = null;

    if (exitHook) {
      process.removeListener("exit", exitHook);
      exitHook = null;
    }

    if (activeServer) {
      try {
        activeServer.close();
      } catch {
        // Ignore close errors
      }
    }
    for (const socket of activeSockets) socket.destroy();
    if (activeMeta) safeUnlink(activeMeta);
    if (
      process.platform !== "win32" &&
      activeEndpoint &&
      activeDir &&
      isPathInsideDir(activeEndpoint, activeDir)
    ) {
      safeUnlink(activeEndpoint);
    }
  };

  const cleanupAsync = async () => {
    const activeServer = server;
    const activeMeta = metaPath;
    const activeEndpoint = selfRecord?.endpoint;
    const activeDir = busDir;

    server = null;
    metaPath = null;
    selfRecord = null;

    if (exitHook) {
      process.removeListener("exit", exitHook);
      exitHook = null;
    }

    if (activeServer) {
      await new Promise<void>((resolve) => {
        try {
          activeServer.close(() => resolve());
        } catch {
          resolve();
        }
        for (const socket of activeSockets) socket.destroy();
      });
    }
    if (activeMeta) safeUnlink(activeMeta);
    if (
      process.platform !== "win32" &&
      activeEndpoint &&
      activeDir &&
      isPathInsideDir(activeEndpoint, activeDir)
    ) {
      safeUnlink(activeEndpoint);
    }
  };

  const handleSocketConnection = (socket: net.Socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));

    const decoder = new StringDecoder("utf8");
    let receivedBytes = 0;
    let buffer = "";
    let handled = false;

    const replyAndClose = (res: WireMessageResponse) => {
      if (handled) return;
      handled = true;
      const closeDeadline = setTimeout(() => socket.destroy(), SOCKET_TIMEOUT_MS);
      closeDeadline.unref();
      socket.once("close", () => clearTimeout(closeDeadline));
      try {
        socket.end(`${JSON.stringify(res)}\n`);
      } catch {
        socket.destroy();
      }
    };

    socket.setTimeout(SOCKET_TIMEOUT_MS, () => {
      replyAndClose({ ok: false, error: "Request timed out." });
    });

    socket.on("error", () => {
      socket.destroy();
    });

    socket.on("data", (chunk) => {
      if (handled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_PACKET_BYTES) {
        replyAndClose({ ok: false, error: "Message exceeds maximum allowed size." });
        return;
      }
      buffer += decoder.write(chunk);
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;

      const line = buffer.slice(0, nl).trim();
      let req: WireMessageRequest;
      try {
        req = JSON.parse(line) as WireMessageRequest;
      } catch {
        replyAndClose({ ok: false, error: "Malformed JSON request." });
        return;
      }

      if (
        !req ||
        req.type !== "message" ||
        typeof req.text !== "string" ||
        !req.from ||
        typeof req.from.id !== "string" ||
        typeof req.from.ref !== "string" ||
        typeof req.from.cwd !== "string" ||
        (req.fromName !== undefined && typeof req.fromName !== "string") ||
        (req.from.role !== undefined && typeof req.from.role !== "string")
      ) {
        replyAndClose({ ok: false, error: "Invalid message payload." });
        return;
      }

      const rawMode = req.mode as string | undefined;
      const mode: DeliveryMode = rawMode === "followUp" || rawMode === "queue" ? "followUp" : "steer";
      const deliverAs = mode;
      const fromRef = sanitizeLabel(req.from.ref || "unknown");
      const senderTitle = req.fromName ?? readLiveRecords(busDir ?? getBusDir())
        .find((peer) => peer.id === req.from.id && peer.ref === req.from.ref)?.title;
      const fromName = senderTitle ? sanitizeLabel(senderTitle) || undefined : undefined;
      const fromCwd = sanitizeLabel(req.from.cwd);
      const fromRole = req.from.role ? sanitizeLabel(req.from.role) : undefined;

      const wasIdle = currentCtx ? currentCtx.isIdle() : selfRecord?.status !== "busy";

      try {
        pi.sendMessage<AgentMessageDetails>(
          {
            customType: AGENT_MESSAGE_TYPE,
            content: formatIncomingContent(fromRef, fromName, fromCwd, req.text),
            display: true,
            details: {
              from: fromRef,
              fromName,
              fromCwd,
              fromRole,
              mode,
              text: req.text,
              receivedAt: Date.now(),
            },
          },
          {
            triggerTurn: true,
            deliverAs,
          },
        );
      } catch (err) {
        replyAndClose({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      replyAndClose({
        ok: true,
        delivered: wasIdle ? "triggered" : "queued",
        to: selfRecord?.ref ?? "session",
      });
    });
  };

  const shouldRegister = (mode: ExtensionMode): boolean => {
    if (process.env.PI_AGENT_BUS_FORCE === "1") return true;
    return mode === "tui" || mode === "rpc";
  };

  const getPeers = (ctx: ExtensionContext, includeAll: boolean): AgentRecord[] => {
    const dir = busDir ?? getBusDir();
    const allLive = readLiveRecords(dir);
    const selfId = selfRecord?.id ?? ctx.sessionManager.getSessionId();
    const selfParentId = selfRecord?.parentId ?? (process.env.PI_AGENT_BUS_PARENT?.trim() || undefined);

    return allLive
      .filter((r) => (includeAll ? r.id !== selfId : isVisiblePeer(r, selfId, selfParentId)))
      .sort((a, b) => {
        const aChild = a.parentId === selfId ? 0 : 1;
        const bChild = b.parentId === selfId ? 0 : 1;
        if (aChild !== bChild) return aChild - bChild;
        return a.startedAt - b.startedAt || a.ref.localeCompare(b.ref);
      });
  };

  const getDormantPeers = (limit = MAX_DORMANT_PEERS) => {
    const dormant: DormantSubagentPeer[] = [];
    let olderDormant = 0;
    pi.events.emit("pi-door:subagent-list-dormant", (peer: Omit<DormantSubagentPeer, "status">) => {
      if (dormant.length < limit) dormant.push({ ...peer, status: "stopped" });
      else olderDormant++;
    });
    return { dormant, olderDormant };
  };

  const getOwnedSubagentTargets = (): OwnedSubagentTarget[] => {
    const targets: OwnedSubagentTarget[] = [];
    pi.events.emit("pi-door:subagent-target", (target: OwnedSubagentTarget) => targets.push(target));
    return targets;
  };

  pi.events.on("pi-door:agent-bus-live-id", (data) => {
    const { id, match } = data as { id: string; match: () => void };
    if (readLiveRecords(busDir ?? getBusDir()).some((peer) => peer.id === id)) match();
  });

  const formatDirectoryReport = (
    ctx: ExtensionContext,
    peers: AgentRecord[],
    dormant: DormantSubagentPeer[],
    olderDormant: number,
  ): string => {
    const lines: string[] = [];

    if (selfRecord) {
      const rolePart = selfRecord.role ? ` | role=${selfRecord.role}` : "";
      lines.push(
        `This session is ${selfRecord.ref} (${selfRecord.cwd}${rolePart}) - excluded from the list below.`,
      );
    } else {
      lines.push(`This session is not registered on the bus (mode=${ctx.mode}).`);
    }

    if (peers.length === 0) {
      lines.push("No other live pi sessions found.");
    } else {
      lines.push("");
      lines.push("Reachable sessions:");
      for (const peer of peers) {
        lines.push(formatPeerRow(peer));
      }
    }
    if (dormant.length > 0) {
      lines.push("", "Resumable subagents:");
      for (const child of dormant) {
        lines.push(`- ${child.ref} | ${child.status} | ${JSON.stringify(child.title)} | ${child.cwd}`);
      }
      if (olderDormant > 0) lines.push(`(+${olderDormant} older dormant)`);
    }
    return lines.join("\n");
  };

  pi.on("session_start", async (_event, ctx) => {
    await cleanupAsync();
    currentCtx = ctx;

    if (!shouldRegister(ctx.mode)) {
      return;
    }

    const dir = getBusDir();
    ensureBusDir(dir);
    busDir = dir;

    const sessionId = ctx.sessionManager.getSessionId();
    const ref = shortRef(sessionId);
    const initialTitle = pi.getSessionName()?.trim();
    const title = initialTitle ? sanitizeLabel(initialTitle) : undefined;

    const registration = randomBytes(8).toString("base64url");
    const endpoint = getEndpoint(dir, registration);

    checkSocketPathLength(endpoint);
    const nextServer = net.createServer(handleSocketConnection);
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        nextServer.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        nextServer.removeListener("error", onError);
        resolve();
      };
      nextServer.once("error", onError);
      nextServer.once("listening", onListening);
      nextServer.listen(endpoint);
    }).catch(() => {
      try {
        nextServer.close();
      } catch {
        // Ignore
      }
      return;
    });

    if (!nextServer.listening) {
      return;
    }

    nextServer.on("error", () => {
      // Prevent unhandled server errors from crashing the host pi process
    });

    if (process.platform !== "win32") {
      try {
        fs.chmodSync(endpoint, 0o600);
      } catch {
        // Best-effort permission hardening
      }
    }

    const parentId = process.env.PI_AGENT_BUS_PARENT?.trim() || undefined;
    const role = process.env.PI_AGENT_BUS_ROLE?.trim() || undefined;
    const sessionFile = ctx.sessionManager.getSessionFile() || undefined;

    server = nextServer;
    metaPath = path.join(dir, `${registration}.json`);
    selfRecord = {
      id: sessionId,
      ref,
      ...(title ? { title } : {}),
      cwd: ctx.cwd,
      pid: process.pid,
      mode: ctx.mode,
      status: ctx.isIdle() ? "idle" : "busy",
      endpoint,
      startedAt: Date.now(),
      ...(parentId ? { parentId } : {}),
      ...(role ? { role } : {}),
      ...(sessionFile ? { sessionFile } : {}),
    };
    persistSelf();

    exitHook = () => cleanupSync();
    process.once("exit", exitHook);
  });

  pi.on("session_info_changed", (event) => {
    if (!selfRecord) return;
    const next = event.name?.trim();
    if (next) {
      selfRecord.title = sanitizeLabel(next);
    } else {
      delete selfRecord.title;
    }
    persistSelf();
  });

  pi.on("agent_start", (_event, ctx) => {
    currentCtx = ctx;
    if (!selfRecord) return;
    selfRecord.status = "busy";
    persistSelf();
  });

  pi.on("agent_settled", (_event, ctx) => {
    currentCtx = ctx;
    if (!selfRecord) return;
    selfRecord.status = "idle";
    persistSelf();
  });

  pi.on("session_shutdown", async () => {
    currentCtx = null;
    await cleanupAsync();
  });

  pi.registerMessageRenderer<AgentMessageDetails>(AGENT_MESSAGE_TYPE, (message, _options, theme) => {
    const details = message.details;
    const sender = details?.fromName ? `${details.fromName} (${details.from})` : details?.from;
    const header = details
      ? `${theme.fg("accent", "[agent-message]")} ${theme.fg("muted", `from ${sender}`)}${details.fromCwd ? theme.fg("dim", ` (${details.fromCwd})`) : ""}`
      : theme.fg("accent", "[agent-message]");
    const body =
      details?.text ??
      (typeof message.content === "string"
        ? message.content
        : message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));

    const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));
    const displayBody = stripTerminalSequences(body).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
    box.addChild(new Text(`${header}\n${displayBody}`, 0, 0));
    return box;
  });

  pi.registerCommand("agents", {
    description: "List live local pi sessions and resumable subagents",
    handler: async (_args, ctx) => {
      const { dormant } = getDormantPeers(Infinity);
      ctx.ui.notify(formatDirectoryReport(ctx, getPeers(ctx, true), dormant.reverse(), 0), "info");
    },
  });

  if (!process.env.PI_AGENT_BUS_PARENT?.trim()) {
    pi.registerTool({
      name: "agent_list",
      label: "agent_list",
      description:
        "List live pi sessions and resumable subagents. Pass a session's ref as `to` in agent_send.",
      exposure: "deferred",
      executionMode: "parallel",
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
        const peers = getPeers(ctx, false);
        const { dormant, olderDormant } = getDormantPeers();

        return {
          content: [{ type: "text", text: formatDirectoryReport(ctx, peers, dormant, olderDormant) }],
          details: {
            self: selfRecord ? { ref: selfRecord.ref, cwd: selfRecord.cwd } : null,
            count: peers.length + dormant.length,
            ...(olderDormant > 0 ? { olderDormant } : {}),
            peers: [
              ...peers.map((p) => ({
                ref: p.ref,
                title: p.title,
                status: p.status,
                cwd: p.cwd,
                role: p.role,
                parentId: p.parentId,
              })),
              ...dormant,
            ],
          },
        };
      },
    });

    pi.registerTool({
      name: "agent_send",
      label: "agent_send",
      description:
        "Send an async message to a pi session from agent_list. Revives stopped subagents; if busy, uses mode.",
      exposure: "deferred",
      executionMode: "parallel",
      parameters: Type.Object({
        to: Type.String({
          description: "Session ref, full id, or unique subagent name. Use id:<full id> to disambiguate.",
        }),
        message: Type.String({
          description: "Plain text message to deliver",
        }),
        mode: Type.Optional(
          StringEnum(["steer", "followUp"] as const, {
            description: "When target is busy: 'steer' (default, next tool round) or 'followUp' (after current turn)",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const selfId = selfRecord?.id ?? ctx.sessionManager.getSessionId();
        const selfRef = selfRecord?.ref ?? shortRef(selfId);
        const peers = getPeers(ctx, false);

        const mode: DeliveryMode = params.mode === "followUp" ? "followUp" : "steer";
        const owned = getOwnedSubagentTargets();
        const target = resolveTarget(params.to, peers, owned, selfId, selfRef);
        if ("send" in target) return target.send(params.message, mode, signal);
        const req: WireMessageRequest = {
          type: "message",
          from: {
            id: selfId,
            ref: selfRef,
            cwd: ctx.cwd,
            ...(selfRecord?.role ? { role: selfRecord.role } : {}),
          },
          fromName: pi.getSessionName()?.trim() || selfRecord?.title,
          text: params.message,
          mode,
        };

        let resp: WireMessageResponse;
        try {
          resp = await sendOverSocket(target.endpoint, req);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ECONNREFUSED" || code === "ENOENT") {
            const subagent = getOwnedSubagentTargets().find((entry) => entry.id === target.id);
            if (subagent) return subagent.send(params.message, mode, signal);
            throw new Error(
              `Target session ${target.ref} is no longer reachable (${code}). Call agent_list to refresh.`,
            );
          }
          throw new Error(
            `Failed to deliver message to ${target.ref}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        if (!resp.ok) {
          throw new Error(`Peer ${target.ref} rejected message: ${resp.error || "unknown error"}`);
        }

        const delivered = resp.delivered ?? "queued";
        return {
          content: [
            {
              type: "text",
              text: `Delivered to ${target.ref} (${delivered}, mode=${mode}).`,
            },
          ],
          details: {
            to: target.ref,
            delivered,
            mode,
          },
        };
      },
    });
  }
}
