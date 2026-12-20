import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { StringEnum, type TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
type ExtensionMode = ExtensionContext["mode"];
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  attachLineReader,
  clip,
  errMessage,
  extractMessageText,
  isPathInsideDir,
  safeSegment,
  safeUnlink,
  sanitizeDisplayText,
  sanitizeLabel,
  shortRef,
  xmlAttrs,
} from "./lib/utils.ts";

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

interface DormantSubagentPeer { ref: string; title: string; cwd: string; role?: string; status: "stopped"; }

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
}

interface WireMessageRequest {
  type: "message";
  from: { id: string; ref: string; cwd: string; role?: string };
  fromName?: string;
  text: string;
  mode: DeliveryMode;
}

interface WireMessageResponse { ok: boolean; delivered?: "triggered" | "queued"; to?: string; error?: string; }

interface AgentMessageDetails {
  from: string;
  fromName?: string;
  fromCwd: string;
  fromRole?: string;
  mode: DeliveryMode;
  text: string;
  receivedAt: number;
}

function getUserKey(): string {
  try {
    const info = os.userInfo();
    if (typeof info.uid === "number" && info.uid >= 0) return String(info.uid);
    if (info.username) return safeSegment(info.username, "user");
  } catch { /* fallback below */ }
  return safeSegment(process.env.USER || process.env.USERNAME || "user", "user");
}

function getBusDir(): string {
  const override = process.env.PI_AGENT_BUS_DIR?.trim();
  if (override) return path.resolve(override);
  const runtimeDir = process.platform !== "win32" ? process.env.XDG_RUNTIME_DIR?.trim() : "";
  return runtimeDir ? path.join(runtimeDir, "pi-door", "bus") : path.join(os.tmpdir(), `pi-door-bus-${getUserKey()}`);
}

function isPrivateBusDir(dir: string): boolean {
  if (process.platform === "win32") return true;
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory()
      && (typeof process.geteuid !== "function" || stat.uid === process.geteuid())
      && (stat.mode & 0o777) === 0o700;
  } catch { return false; }
}

function ensureBusDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`Agent bus directory is not a regular directory: ${dir}`);
  if (typeof process.geteuid === "function" && stat.uid !== process.geteuid()) {
    throw new Error(`Agent bus directory is not owned by the current user: ${dir}`);
  }
  if ((stat.mode & 0o777) !== 0o700) {
    fs.chmodSync(dir, 0o700);
    if ((fs.lstatSync(dir).mode & 0o777) !== 0o700) {
      throw new Error(`Agent bus directory must have 0700 permissions: ${dir}`);
    }
  }
}

const getEndpoint = (busDir: string, registration: string): string =>
  process.platform === "win32" ? `\\\\.\\pipe\\pi-door-${getUserKey()}-${registration}` : path.join(busDir, registration);

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException)?.code === "EPERM"; }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function unlinkBusFiles(busDir: string | null, metaPath: string | null, endpoint?: string): void {
  if (metaPath) safeUnlink(metaPath);
  if (process.platform !== "win32" && endpoint && busDir && isPathInsideDir(endpoint, busDir)) safeUnlink(endpoint);
}

function readLiveRecords(busDir: string, stopOn?: (record: AgentRecord) => boolean): AgentRecord[] {
  if (!isPrivateBusDir(busDir)) return [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(busDir, { withFileTypes: true }); } catch { return []; }

  const alive: AgentRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const metaPath = path.join(busDir, entry.name);
    let parsed: AgentRecord;
    try { parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as AgentRecord; } catch { continue; }
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.endpoint !== "string") continue;
    if (!isPidAlive(parsed.pid)) { unlinkBusFiles(busDir, metaPath, parsed.endpoint); continue; }
    if (stopOn) {
      if (stopOn(parsed)) return [parsed];
      continue;
    }
    alive.push(parsed);
  }
  return alive;
}

const isVisiblePeer = (peer: AgentRecord, selfId: string, selfParentId?: string): boolean =>
  peer.id !== selfId && (!peer.parentId || peer.parentId === selfId || Boolean(selfParentId && (peer.id === selfParentId || peer.parentId === selfParentId)));

function formatPeerRow(peer: AgentRecord): string {
  const parts = [peer.ref, peer.status, peer.cwd];
  if (peer.role) parts.push(`role=${peer.role}`);
  if (peer.parentId) parts.push(`parent=${shortRef(peer.parentId)}`);
  if (peer.title) parts.push(`title=${JSON.stringify(clip(peer.title, 60))}`);
  return `- ${parts.join(" | ")}`;
}

const formatIncomingContent = (fromRef: string, fromName: string | undefined, fromCwd: string, text: string): string =>
  `<agent_message ${xmlAttrs([["from", fromRef], ["name", fromName], ["cwd", fromCwd]])}>\n${text}\n</agent_message>`;

function checkSocketPathLength(endpoint: string): void {
  if (process.platform === "win32") return;
  const maxBytes = process.platform === "linux" ? 107 : 103;
  if (Buffer.byteLength(endpoint, "utf8") > maxBytes) {
    throw new Error(`Agent bus socket path exceeds ${maxBytes} bytes. Set PI_AGENT_BUS_DIR to a shorter private path shared by the sessions.`);
  }
}

function isValidMessageRequest(req: unknown): req is WireMessageRequest {
  if (!req || typeof req !== "object") return false;
  const r = req as Partial<WireMessageRequest>;
  return r.type === "message" && typeof r.text === "string" && !!r.from
    && typeof r.from.id === "string" && typeof r.from.ref === "string" && typeof r.from.cwd === "string"
    && (r.fromName === undefined || typeof r.fromName === "string")
    && (r.from.role === undefined || typeof r.from.role === "string");
}

function sendOverSocket(endpoint: string, payload: WireMessageRequest): Promise<WireMessageResponse> {
  checkSocketPathLength(endpoint);
  return new Promise((resolve, reject) => {
    const socket = net.connect(endpoint);
    let settled = false;
    const finish = (err: Error | null, res?: WireMessageResponse) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err); else resolve(res as WireMessageResponse);
    };

    attachLineReader(socket, {
      maxBytes: MAX_PACKET_BYTES,
      singleLine: true,
      onOverflow: () => finish(new Error("Peer response exceeded maximum size.")),
      onLine: (line) => {
        try { finish(null, JSON.parse(line.trim()) as WireMessageResponse); }
        catch { finish(new Error("Invalid JSON acknowledgement from peer.")); }
      },
    });
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => finish(new Error("Timed out waiting for peer acknowledgement.")));
    socket.on("error", (err) => finish(err));
    socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("end", () => { if (!settled) finish(new Error("Peer closed connection before acknowledging.")); });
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
  if (!target) throw new Error("Target `to` must be a non-empty session ref or id.");

  const lowered = target.toLowerCase();
  const matches = [...peers, ...owned].filter((e) => e.id === target || (!idOnly && e.ref.toLowerCase() === lowered));
  const matchesSelf = target === selfId || (!idOnly && lowered === selfRef);
  if (matches.length === 0 && !matchesSelf && !idOnly) {
    matches.push(...owned.filter((e) => e.name.toLowerCase() === lowered));
  }

  const ids = [...new Set(matches.map((e) => e.id))];
  if (matchesSelf && matches.length === 0) throw new Error(`Cannot send a message to yourself (${selfRef}).`);
  if (ids.length > 1 || (matchesSelf && ids.length > 0)) {
    throw new Error(`Ambiguous target "${query}". Use a qualified session id: ${ids.map((id) => `id:${id}`).join(", ")}`);
  }
  if (ids.length === 0) {
    throw new Error(`No live or resumable session matches "${query}". Call agent_list to see reachable sessions.`);
  }

  const live = peers.filter((p) => p.id === ids[0]);
  if (live.length > 1) {
    throw new Error(`Multiple live sessions use id "${ids[0]}". Close the duplicate sessions before sending.`);
  }
  // Keep later messages behind the first prompt if this parent is already reviving the child.
  return owned.find((e) => e.id === ids[0] && e.reviving) ?? live[0] ?? matches[0];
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
    try { writeJsonAtomic(metaPath, selfRecord); } catch { /* ignore shutdown write failures */ }
  };

  const detachBusState = () => {
    const state = { activeServer: server, activeMeta: metaPath, activeEndpoint: selfRecord?.endpoint, activeDir: busDir };
    server = metaPath = selfRecord = null;
    if (exitHook) { process.removeListener("exit", exitHook); exitHook = null; }
    return state;
  };

  const destroySockets = () => { for (const socket of activeSockets) socket.destroy(); };

  const cleanupSync = () => {
    const { activeServer, activeMeta, activeEndpoint, activeDir } = detachBusState();
    try { activeServer?.close(); } catch { /* ignore close errors */ }
    destroySockets();
    unlinkBusFiles(activeDir, activeMeta, activeEndpoint);
  };

  const cleanupAsync = async () => {
    const { activeServer, activeMeta, activeEndpoint, activeDir } = detachBusState();
    if (activeServer) {
      await new Promise<void>((resolve) => {
        try { activeServer.close(() => resolve()); } catch { resolve(); }
        destroySockets();
      });
    }
    unlinkBusFiles(activeDir, activeMeta, activeEndpoint);
  };

  const handleSocketConnection = (socket: net.Socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));

    let handled = false;
    const replyAndClose = (res: WireMessageResponse) => {
      if (handled) return;
      handled = true;
      const deadline = setTimeout(() => socket.destroy(), SOCKET_TIMEOUT_MS);
      deadline.unref();
      socket.once("close", () => clearTimeout(deadline));
      try { socket.end(`${JSON.stringify(res)}\n`); } catch { socket.destroy(); }
    };

    attachLineReader(socket, {
      maxBytes: MAX_PACKET_BYTES,
      singleLine: true,
      onOverflow: () => replyAndClose({ ok: false, error: "Message exceeds maximum allowed size." }),
      onLine: (line) => {
        let req: unknown;
        try { req = JSON.parse(line.trim()); }
        catch { replyAndClose({ ok: false, error: "Malformed JSON request." }); return; }
        if (!isValidMessageRequest(req)) { replyAndClose({ ok: false, error: "Invalid message payload." }); return; }

        const rawMode = req.mode as string | undefined;
        const mode: DeliveryMode = rawMode === "followUp" || rawMode === "queue" ? "followUp" : "steer";
        const fromRef = sanitizeLabel(req.from.ref || "unknown");
        const senderTitle = req.fromName
          ?? readLiveRecords(busDir ?? getBusDir(), (p) => p.id === req.from.id && p.ref === req.from.ref)[0]?.title;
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
              details: { from: fromRef, fromName, fromCwd, fromRole, mode, text: req.text, receivedAt: Date.now() },
            },
            { triggerTurn: true, deliverAs: mode },
          );
        } catch (err) {
          replyAndClose({ ok: false, error: errMessage(err) });
          return;
        }
        replyAndClose({ ok: true, delivered: wasIdle ? "triggered" : "queued", to: selfRecord?.ref ?? "session" });
      },
    });

    socket.setTimeout(SOCKET_TIMEOUT_MS, () => replyAndClose({ ok: false, error: "Request timed out." }));
    socket.on("error", () => socket.destroy());
  };

  const shouldRegister = (mode: ExtensionMode): boolean =>
    process.env.PI_AGENT_BUS_FORCE === "1" || mode === "tui" || mode === "rpc";

  const getPeers = (ctx: ExtensionContext, includeAll: boolean): AgentRecord[] => {
    const selfId = selfRecord?.id ?? ctx.sessionManager.getSessionId();
    const selfParentId = selfRecord?.parentId ?? (process.env.PI_AGENT_BUS_PARENT?.trim() || undefined);
    return readLiveRecords(busDir ?? getBusDir())
      .filter((r) => (includeAll ? r.id !== selfId : isVisiblePeer(r, selfId, selfParentId)))
      .sort((a, b) => {
        const diff = (a.parentId === selfId ? 0 : 1) - (b.parentId === selfId ? 0 : 1);
        return diff !== 0 ? diff : a.startedAt - b.startedAt || a.ref.localeCompare(b.ref);
      });
  };

  const getDormantPeers = (limit = MAX_DORMANT_PEERS) => {
    const dormant: DormantSubagentPeer[] = [];
    let olderDormant = 0;
    const publish = (peer: Omit<DormantSubagentPeer, "status">) => {
      if (dormant.length < limit) dormant.push({ ...peer, status: "stopped" });
      else olderDormant++;
    };
    pi.events.emit("pi-door:subagent-list-dormant", { limit, publish, onOverflow: (n: number) => { olderDormant += n; } });
    return { dormant, olderDormant };
  };

  const getOwnedSubagentTargets = (): OwnedSubagentTarget[] => {
    const targets: OwnedSubagentTarget[] = [];
    pi.events.emit("pi-door:subagent-target", (target: OwnedSubagentTarget) => targets.push(target));
    return targets;
  };

  pi.events.on("pi-door:agent-bus-live-id", (data) => {
    const { id, match } = data as { id: string; match: () => void };
    if (readLiveRecords(busDir ?? getBusDir(), (peer) => peer.id === id).length > 0) match();
  });

  const formatDirectoryReport = (
    ctx: ExtensionContext,
    peers: AgentRecord[],
    dormant: DormantSubagentPeer[],
    olderDormant: number,
  ): string => {
    const lines = [
      selfRecord
        ? `This session is ${selfRecord.ref} (${selfRecord.cwd}${selfRecord.role ? ` | role=${selfRecord.role}` : ""}) - excluded from the list below.`
        : `This session is not registered on the bus (mode=${ctx.mode}).`,
    ];
    if (peers.length === 0) lines.push("No other live pi sessions found.");
    else lines.push("", "Reachable sessions:", ...peers.map(formatPeerRow));
    if (dormant.length > 0) {
      lines.push("", "Resumable subagents:", ...dormant.map((c) => `- ${c.ref} | ${c.status} | ${JSON.stringify(c.title)} | ${c.cwd}`));
      if (olderDormant > 0) lines.push(`(+${olderDormant} older dormant)`);
    }
    return lines.join("\n");
  };

  pi.on("session_start", async (_event, ctx) => {
    await cleanupAsync();
    currentCtx = ctx;
    if (!shouldRegister(ctx.mode)) return;

    const dir = getBusDir();
    ensureBusDir(dir);
    busDir = dir;

    const sessionId = ctx.sessionManager.getSessionId();
    const initialTitle = pi.getSessionName()?.trim();
    const registration = randomBytes(8).toString("base64url");
    const endpoint = getEndpoint(dir, registration);

    checkSocketPathLength(endpoint);
    const nextServer = net.createServer(handleSocketConnection);
    await new Promise<void>((resolve, reject) => {
      nextServer.once("error", reject);
      nextServer.once("listening", () => { nextServer.removeListener("error", reject); resolve(); });
      nextServer.listen(endpoint);
    }).catch(() => {
      try { nextServer.close(); } catch { /* ignore */ }
    });
    if (!nextServer.listening) return;
    nextServer.on("error", () => {});
    if (process.platform !== "win32") {
      try { fs.chmodSync(endpoint, 0o600); } catch { /* best-effort */ }
    }

    const parentId = process.env.PI_AGENT_BUS_PARENT?.trim() || undefined;
    const role = process.env.PI_AGENT_BUS_ROLE?.trim() || undefined;
    server = nextServer;
    metaPath = path.join(dir, `${registration}.json`);
    selfRecord = {
      id: sessionId,
      ref: shortRef(sessionId),
      ...(initialTitle ? { title: sanitizeLabel(initialTitle) } : {}),
      cwd: ctx.cwd,
      pid: process.pid,
      mode: ctx.mode,
      status: ctx.isIdle() ? "idle" : "busy",
      endpoint,
      startedAt: Date.now(),
      ...(parentId ? { parentId } : {}),
      ...(role ? { role } : {}),
    };
    persistSelf();
    exitHook = () => cleanupSync();
    process.once("exit", exitHook);
  });

  pi.on("session_info_changed", (event) => {
    if (!selfRecord) return;
    const next = event.name?.trim();
    if (next) selfRecord.title = sanitizeLabel(next); else delete selfRecord.title;
    persistSelf();
  });

  const setStatus = (status: "idle" | "busy", ctx: ExtensionContext) => {
    currentCtx = ctx;
    if (!selfRecord) return;
    selfRecord.status = status;
    persistSelf();
  };
  pi.on("agent_start", (_event, ctx) => setStatus("busy", ctx));
  pi.on("agent_settled", (_event, ctx) => setStatus("idle", ctx));

  pi.on("session_shutdown", async () => { currentCtx = null; await cleanupAsync(); });

  pi.registerMessageRenderer<AgentMessageDetails>(AGENT_MESSAGE_TYPE, (message, _options, theme) => {
    const details = message.details;
    const sender = details?.fromName ? `${details.fromName} (${details.from})` : details?.from;
    const header = details
      ? `${theme.fg("accent", "[agent-message]")} ${theme.fg("muted", `from ${sender}`)}${details.fromCwd ? theme.fg("dim", ` (${details.fromCwd})`) : ""}`
      : theme.fg("accent", "[agent-message]");
    const body = details?.text ?? extractMessageText(message.content);
    const box = new Box(1, 0, (s) => theme.bg("customMessageBg", s));
    box.addChild(new Text(`${header}\n${sanitizeDisplayText(body)}`, 0, 0));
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
              ...peers.map(({ ref, title, status, cwd, role, parentId }) => ({ ref, title, status, cwd, role, parentId })),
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
        "Continue an idle/stopped subagent (by ref or name from agent_spawn) or message another pi session (from agent_list). If busy, uses mode.",
      exposure: "direct",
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
        const mode: DeliveryMode = params.mode === "followUp" ? "followUp" : "steer";
        const owned = getOwnedSubagentTargets();
        const target = resolveTarget(params.to, getPeers(ctx, false), owned, selfId, selfRef);
        if ("send" in target) return target.send(params.message, mode, signal);

        const req: WireMessageRequest = {
          type: "message",
          from: { id: selfId, ref: selfRef, cwd: ctx.cwd, ...(selfRecord?.role ? { role: selfRecord.role } : {}) },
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
            const subagent = owned.find((e) => e.id === target.id);
            if (subagent) return subagent.send(params.message, mode, signal);
            throw new Error(`Target session ${target.ref} is no longer reachable (${code}). Call agent_list to refresh.`);
          }
          throw new Error(`Failed to deliver message to ${target.ref}: ${errMessage(err)}`);
        }
        if (!resp.ok) throw new Error(`Peer ${target.ref} rejected message: ${resp.error || "unknown error"}`);

        const delivered = resp.delivered ?? "queued";
        return {
          content: [{ type: "text", text: `Delivered to ${target.ref} (${delivered}, mode=${mode}).` }],
          details: { to: target.ref, delivered, mode },
        };
      },
    });
  }
}
