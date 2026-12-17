import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const LIFECYCLE_ENTRY_TYPE = "pi-door:lifecycle";
const LIFECYCLE_STATUS_KEY = "lifecycle_data";
const MAX_REASON_CHARS = 240;

type LifecycleState = "active" | "archived";
type LifecycleActor = "system" | "user" | "agent";

interface LifecycleEntryData {
  state: LifecycleState;
  by: LifecycleActor;
  reason?: string;
  at: number;
}

interface ActiveWorkItem {
  kind: "subagent" | "background";
  label: string;
}

function isSubagentProcess(): boolean {
  const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
  return Number.isFinite(depth) && depth > 0;
}

function normalizeReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length <= MAX_REASON_CHARS ? cleaned : `${cleaned.slice(0, MAX_REASON_CHARS - 3)}...`;
}

function readLatestLifecycleState(ctx: ExtensionContext): LifecycleState | undefined {
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "custom" && entry.customType === LIFECYCLE_ENTRY_TYPE) {
      const state = (entry.data as { state?: unknown } | undefined)?.state;
      if (state === "active" || state === "archived") return state;
    }
  }
  return undefined;
}

export default function sessionLifecycleExtension(pi: ExtensionAPI) {
  if (isSubagentProcess()) return;

  let archived = false;

  const emitStatus = (ctx: ExtensionContext, state: LifecycleState, by?: LifecycleActor, reason?: string) => {
    if (!ctx.hasUI) return;
    const payload: Record<string, unknown> = { state };
    if (by) payload.by = by;
    if (reason) payload.reason = reason;
    ctx.ui.setStatus(LIFECYCLE_STATUS_KEY, JSON.stringify(payload));
  };

  const collectActiveWork = (): ActiveWorkItem[] => {
    const items: ActiveWorkItem[] = [];
    pi.events.emit("pi-door:list-active-work", (item: ActiveWorkItem) => {
      if (item && typeof item.label === "string" && item.label) items.push(item);
    });
    return items;
  };

  const markArchived = (ctx: ExtensionContext, by: LifecycleActor, rawReason?: unknown): string | undefined => {
    const reason = normalizeReason(rawReason);
    if (!archived) {
      archived = true;
      pi.appendEntry<LifecycleEntryData>(LIFECYCLE_ENTRY_TYPE, {
        state: "archived",
        by,
        ...(reason ? { reason } : {}),
        at: Date.now(),
      });
    }
    emitStatus(ctx, "archived", by, reason);
    ctx.shutdown();
    return reason;
  };

  pi.on("session_start", (_event, ctx) => {
    archived = false;
    const latest = readLatestLifecycleState(ctx);
    if (latest !== "active") {
      pi.appendEntry<LifecycleEntryData>(LIFECYCLE_ENTRY_TYPE, {
        state: "active",
        by: "system",
        at: Date.now(),
      });
    }
    emitStatus(ctx, "active");
  });

  pi.registerTool({
    name: "session_archive",
    label: "session_archive",
    description:
      "Archive this session and shut down the pi process once the current turn finishes. Use only when the user or an active skill explicitly asks to close/archive the session and no further user input is needed. Refuses if live subagents or background tasks are running unless force is true.",
    exposure: "deferred",
    parameters: Type.Object({
      reason: Type.Optional(
        Type.String({
          description: "Short summary or reason for archiving (shown in archive banner and notification)",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description: "Archive and terminate even if subagents or background tasks are still running",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (archived) {
        ctx.shutdown();
        return {
          content: [{ type: "text", text: "Session is already marked for archive and will shut down after this turn." }],
          details: { state: "archived" },
        };
      }

      if (params.force !== true) {
        const active = collectActiveWork();
        if (active.length > 0) {
          const lines = active.map((item) => `- [${item.kind}] ${item.label}`);
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Cannot archive while active work is running:\n${lines.join("\n")}\nWait for or stop them first, or call session_archive with force: true.`,
              },
            ],
            details: { activeWork: active },
          };
        }
      }

      const reason = markArchived(ctx, "agent", params.reason);
      return {
        content: [
          {
            type: "text",
            text: "Session marked for archive. Finish your final response to the user; pi will shut down cleanly once this turn completes.",
          },
        ],
        details: { state: "archived", ...(reason ? { reason } : {}) },
      };
    },
  });

  pi.registerCommand("archive", {
    description: "Archive this session and stop its pi process",
    async handler(args, ctx) {
      markArchived(ctx, "user", args);
    },
  });
}
