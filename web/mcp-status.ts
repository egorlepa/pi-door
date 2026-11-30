import type { McpServerItem } from "../shared/protocol";

const SERVER_LINE = /^(.+?): (.+) \((codemode|deferred|direct|hidden)\)$/;
const CONNECTED = /^connected, (\d+) tools$/;
const OTHER_STATES = ["connected", "disabled", "starting", "failed"] as const;
const EMPTY_STATUS = /^No MCP servers configured\. Add them to .+ or \.pi\/mcp\.json\.$/s;

export function parseMcpStatusMessage(message: string): McpServerItem[] | null {
  if (EMPTY_STATUS.test(message)) return [];

  const servers: McpServerItem[] = [];
  let previous: McpServerItem | undefined;
  let diagnostics = false;
  for (const line of message.replace(/(?:\r?\n)+$/, "").split(/\r?\n/)) {
    if (line.startsWith("    ") && previous) {
      const detail = line.slice(4);
      previous.error = previous.error === undefined ? detail : `${previous.error}\n${detail}`;
      continue;
    }
    if (line.startsWith("config error: ") || line.startsWith("overridden: ")) {
      diagnostics = true;
      previous = undefined;
      continue;
    }
    const match = SERVER_LINE.exec(line);
    if (!match || diagnostics) return null;
    const [, name, description, exposure] = match;
    const tools = CONNECTED.exec(description);
    let state: McpServerItem["state"];
    if (description === `needs sign-in, run /mcp login ${name}`) state = "needs-auth";
    else if (description === "disconnected, reconnects on next call" || description === "disconnected") state = "disconnected";
    else if (tools) state = "connected";
    else {
      const known = OTHER_STATES.find((value) => value === description);
      if (!known) return null;
      state = known;
    }
    previous = { name, state, exposure: exposure as McpServerItem["exposure"] };
    if (tools) previous.toolCount = Number(tools[1]);
    servers.push(previous);
  }
  return servers;
}
