import { expect, test } from "bun:test";
import { parseMcpStatusMessage } from "../src/mcp-status";

test("parses the built-in status rows and associates multiline errors with their server", () => {
  const status = [
    "notes: connected, 3 tools (deferred)",
    "calendar: needs sign-in, run /mcp login calendar (codemode)",
    "docs: failed (direct)",
    "    connection refused",
    "    retry was unsuccessful",
    "spare: disabled (hidden)",
    "issues: disconnected, reconnects on next call (deferred)",
    "search: starting (direct)",
    "config error: broken server entry",
    "overridden: a configured server overrides a registration",
  ].join("\r\n");

  expect(parseMcpStatusMessage(status)).toEqual([
    { name: "notes", state: "connected", toolCount: 3, exposure: "deferred" },
    { name: "calendar", state: "needs-auth", exposure: "codemode" },
    { name: "docs", state: "failed", exposure: "direct", error: "connection refused\nretry was unsuccessful" },
    { name: "spare", state: "disabled", exposure: "hidden" },
    { name: "issues", state: "disconnected", exposure: "deferred" },
    { name: "search", state: "starting", exposure: "direct" },
  ]);
});

test("recognizes the empty status and diagnostics-only format", () => {
  expect(parseMcpStatusMessage("No MCP servers configured. Add them to agent/mcp.json or .pi/mcp.json.")).toEqual([]);
  expect(parseMcpStatusMessage("config error: .pi/mcp.json: invalid server configuration")).toEqual([]);
});

test("leaves unrelated or partially matching info notifications alone", () => {
  for (const message of [
    "",
    "Ready for input",
    'Reconnected to MCP server "docs" (connected).',
    "Sign in to MCP server in your browser:\nhttps://example.invalid",
    "build: failed (try again)",
    "queue: connected, 3 tools (direct)\nUnrelated status line",
    "notes: needs sign-in, run /mcp login other (deferred)",
  ]) {
    expect(parseMcpStatusMessage(message)).toBeNull();
  }
});
