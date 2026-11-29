import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const WAIT_BUDGET_MS = 5000;
const POLL_INTERVAL_MS = 100;

type ServerCfg = {
  enabled?: boolean;
  exposure?: string;
  toolExposure?: Record<string, string>;
  command?: unknown;
  url?: unknown;
  type?: unknown;
};

const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);
const MCP_EXPOSURES = new Set(["direct", "hidden", "deferred", "codemode", "codemode-deferred"]);

function isDeferredExposure(exposure: string | undefined): boolean {
  return exposure === "deferred" || exposure === "codemode";
}

function hasDeferredTools(cfg: ServerCfg): boolean {
  if (cfg.enabled === false) return false;
  const exposures = [cfg.exposure ?? "codemode", ...Object.values(cfg.toolExposure ?? {})];
  return exposures.some((exposure) => isDeferredExposure(exposure) || exposure === "codemode-deferred");
}

function isValidProjectOverride(cfg: ServerCfg): boolean {
  const { enabled, exposure, toolExposure } = cfg;
  return (
    Object.keys(cfg).every((key) => OVERRIDE_KEYS.has(key)) &&
    (enabled === undefined || typeof enabled === "boolean") &&
    (exposure === undefined || MCP_EXPOSURES.has(exposure)) &&
    (toolExposure === undefined ||
      (toolExposure !== null &&
        typeof toolExposure === "object" &&
        !Array.isArray(toolExposure) &&
        Object.values(toolExposure).every((value) => MCP_EXPOSURES.has(value))))
  );
}

// Mirrors pi-mcp mcpNamespace() (ToolInfo.namespace.name): only "-" becomes "_"
function normalizeServerPrefix(name: string): string {
  return `mcp__${name.replace(/-/g, "_")}__`;
}

function readServers(filePath: string): Record<string, ServerCfg> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { mcpServers?: Record<string, ServerCfg> };
    return parsed?.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
  } catch {
    return {};
  }
}

function isMcpDisabled(pi: ExtensionAPI): boolean {
  return (
    process.env.PI_NO_MCP === "1" ||
    process.argv.includes("--no-mcp") ||
    !pi.getCommands().some((command) => command.source === "extension" && command.name === "mcp")
  );
}

function collectExpectedPrefixes(
  pi: ExtensionAPI,
  cwd: string,
  projectTrusted: boolean,
  mcpServersSection?: string,
): string[] {
  if (isMcpDisabled(pi)) return [];
  const prefixes = new Set<string>();

  // 1. From mcp_servers section if builtin:mcp already ran
  if (mcpServersSection) {
    for (const line of mcpServersSection.split("\n")) {
      const match = line.match(/^- mcp__([a-zA-Z0-9_-]+)\s*\(/);
      if (match) prefixes.add(normalizeServerPrefix(match[1]));
    }
  }

  // 2. From user and trusted project mcp.json
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const configured = new Map<string, ServerCfg>();
  for (const [name, cfg] of Object.entries(readServers(path.join(agentDir, "mcp.json")))) {
    if (cfg && typeof cfg === "object") configured.set(name, cfg);
  }

  if (projectTrusted) {
    for (const [name, cfg] of Object.entries(readServers(path.join(cwd, ".pi", "mcp.json")))) {
      if (!cfg || typeof cfg !== "object") continue;
      const isOverride = cfg.command === undefined && cfg.url === undefined && cfg.type === undefined;
      if (!isOverride) {
        if (hasDeferredTools(cfg)) prefixes.add(normalizeServerPrefix(name));
        continue;
      }
      const base = configured.get(name);
      if (base && isValidProjectOverride(cfg)) {
        configured.set(name, { ...base, ...cfg });
      }
    }
  }

  for (const [name, cfg] of configured) {
    if (hasDeferredTools(cfg)) prefixes.add(normalizeServerPrefix(name));
  }

  // 3. From extension-registered MCP servers (e.g. dir-scope.ts)
  for (const srv of pi.getMcpServers()) {
    if (hasDeferredTools(srv.config)) {
      prefixes.add(normalizeServerPrefix(srv.name));
    }
  }

  return [...prefixes];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export default function exactToolSearchExtension(pi: ExtensionAPI) {
  let waitedOnce = false;

  pi.on("session_start", () => {
    waitedOnce = false;
  });

  pi.registerTool({
    name: "tool_search",
    label: "tool_search",
    description:
      "Load deferred tools by exact name so their schemas become available on the next turn. Pass one or more exact tool names listed in <deferred_tools>.",
    promptSnippet: "Load deferred tools by exact name from <deferred_tools>",
    parameters: Type.Object({
      names: Type.Array(Type.String(), {
        description: "Exact deferred tool names to load (copied from <deferred_tools>)",
        minItems: 1,
      }),
    }),
    // Loading needs a registered name, not a ready server: wait only for servers matching unresolved names
    reachesTools: (input) => {
      const known = new Set(pi.getAllTools().map((t) => t.name));
      const names = Array.isArray(input.names) ? input.names : [];
      return names
        .filter((n): n is string => typeof n === "string")
        .map((n) => n.trim())
        .filter((n) => n.length > 0 && !known.has(n));
    },
    async execute(_toolCallId, { names }) {
      const allTools = pi.getAllTools();
      const byName = new Map(allTools.map((t) => [t.name, t]));
      const activeSet = new Set(pi.getActiveTools());

      const loaded: string[] = [];
      const alreadyActive: string[] = [];
      const unknown: string[] = [];

      for (const raw of names) {
        const name = raw.trim();
        if (!name) continue;
        const tool = byName.get(name);
        if (!tool || !isDeferredExposure(tool.exposure)) {
          if (tool && activeSet.has(name)) {
            alreadyActive.push(name);
          } else {
            unknown.push(name);
          }
          continue;
        }
        if (activeSet.has(name)) {
          alreadyActive.push(name);
          continue;
        }
        activeSet.add(name);
        loaded.push(name);
      }

      if (loaded.length > 0) {
        pi.setActiveTools([...activeSet]);
      }

      const lines: string[] = [];
      if (loaded.length > 0) {
        lines.push(`Loaded: ${loaded.join(", ")}`);
      }
      if (alreadyActive.length > 0) {
        lines.push(`Already loaded: ${alreadyActive.join(", ")}`);
      }
      if (unknown.length > 0) {
        lines.push(`Unknown or not deferred: ${unknown.join(", ")}`);
      }
      if (lines.length === 0) {
        lines.push("No tool names provided.");
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: {
          loaded,
          alreadyActive,
          unknown,
        },
      };
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const sections = event.systemPromptOptions.sections;
    const activeTools = pi.getActiveTools();
    if (!activeTools.includes("tool_search")) {
      delete sections.deferred_tools;
      if (!activeTools.includes("codemode")) {
        delete sections.mcp_servers;
      }
      return;
    }

    const expectedPrefixes = collectExpectedPrefixes(pi, ctx.cwd, ctx.isProjectTrusted(), sections.mcp_servers);

    // Wait briefly on first turn so async deferred MCP servers finish registering their tool names
    if (!waitedOnce && expectedPrefixes.length > 0) {
      waitedOnce = true;
      const deadline = Date.now() + WAIT_BUDGET_MS;
      while (Date.now() < deadline && !ctx.signal?.aborted) {
        const readyPrefixes = new Set(
          pi.getAllTools().flatMap((tool) =>
            tool.namespace ? [`${tool.namespace.name}__`] : [],
          ),
        );
        if (expectedPrefixes.every((prefix) => readyPrefixes.has(prefix))) break;
        await sleep(POLL_INTERVAL_MS, ctx.signal);
      }
    }

    const deferredNames = pi
      .getAllTools()
      .filter((t) => isDeferredExposure(t.exposure))
      .map((t) => t.name)
      .sort();

    if (deferredNames.length > 0) {
      sections.deferred_tools = [
        "Deferred tools available via `tool_search({ names: [...] })` (schemas are not loaded until requested):",
        ...deferredNames,
      ].join("\n");
    } else {
      delete sections.deferred_tools;
    }
  });
}
