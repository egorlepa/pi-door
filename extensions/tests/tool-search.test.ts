import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import exactToolSearchExtension from "../tool-search.ts";
import { createMockPi, withTempAgentDir, withTempDir } from "./helpers.ts";

type ServerMap = Record<string, unknown>;

function writeMcpJson(filePath: string, content: { mcpServers: ServerMap } | string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, typeof content === "string" ? content : JSON.stringify(content), "utf8");
}

async function probeWaited(
  agentDir: string,
  cwd: string,
  trusted: boolean,
  globalServers: ServerMap,
  projectConfig?: { mcpServers: ServerMap } | string,
): Promise<boolean> {
  const prevNoMcp = process.env.PI_NO_MCP;
  delete process.env.PI_NO_MCP;
  try {
    writeMcpJson(path.join(agentDir, "mcp.json"), { mcpServers: globalServers });
    const projectMcp = path.join(cwd, ".pi", "mcp.json");
    if (projectConfig === undefined) fs.rmSync(projectMcp, { force: true });
    else writeMcpJson(projectMcp, projectConfig);

    const mock = createMockPi();
    mock.activeTools = ["tool_search"];
    mock.skillCommands = [{ source: "extension", name: "mcp" }];
    const ac = new AbortController();
    let getAllToolsCalls = 0;
    const origGetAllTools = mock.pi.getAllTools;
    mock.pi.getAllTools = () => {
      getAllToolsCalls += 1;
      ac.abort();
      return origGetAllTools();
    };
    exactToolSearchExtension(mock.pi);

    await mock.emit(
      "before_agent_start",
      { systemPromptOptions: { sections: {} as Record<string, string> } },
      { cwd, isProjectTrusted: () => trusted, signal: ac.signal },
    );
    // expected.length > 0 enters the wait loop (1 readiness check + 1 deferred list read); 0 skips it (1 read).
    return getAllToolsCalls > 1;
  } finally {
    if (prevNoMcp === undefined) delete process.env.PI_NO_MCP;
    else process.env.PI_NO_MCP = prevNoMcp;
  }
}

describe("tool-search extension", () => {
  test("ignores untrusted project .pi/mcp.json servers and overrides", async () => {
    await withTempAgentDir("pi-ts-agent-", async (agentDir) => {
      await withTempDir("pi-ts-cwd-", async (cwd) => {
        expect(
          await probeWaited(agentDir, cwd, false, {}, {
            mcpServers: { "proj-srv": { command: "node", exposure: "deferred" } },
          }),
        ).toBe(false);

        expect(
          await probeWaited(
            agentDir,
            cwd,
            false,
            { "global-def": { command: "node", exposure: "deferred" } },
            { mcpServers: { "global-def": { enabled: false } } },
          ),
        ).toBe(true);

        expect(
          await probeWaited(
            agentDir,
            cwd,
            false,
            { "global-dir": { command: "node", exposure: "direct" } },
            { mcpServers: { "global-dir": { exposure: "deferred" } } },
          ),
        ).toBe(false);
      });
    });
  });

  test("applies valid trusted project overrides and ignores malformed ones", async () => {
    await withTempAgentDir("pi-ts-agent-", async (agentDir) => {
      await withTempDir("pi-ts-cwd-", async (cwd) => {
        expect(
          await probeWaited(agentDir, cwd, true, {}, {
            mcpServers: { "proj-srv": { command: "node", exposure: "deferred" } },
          }),
        ).toBe(true);

        expect(
          await probeWaited(
            agentDir,
            cwd,
            true,
            { "global-dir": { command: "node", exposure: "direct" } },
            { mcpServers: { "global-dir": { exposure: "deferred" } } },
          ),
        ).toBe(true);

        expect(
          await probeWaited(
            agentDir,
            cwd,
            true,
            { "global-dir": { command: "node", exposure: "direct" } },
            { mcpServers: { "global-dir": { toolExposure: { t1: "codemode-deferred" } } } },
          ),
        ).toBe(true);

        expect(
          await probeWaited(
            agentDir,
            cwd,
            true,
            { "global-def": { command: "node", exposure: "deferred" } },
            { mcpServers: { "global-def": { enabled: false } } },
          ),
        ).toBe(false);

        expect(
          await probeWaited(
            agentDir,
            cwd,
            true,
            { "global-def": { command: "node", exposure: "deferred" } },
            { mcpServers: { "global-def": { exposure: "direct" } } },
          ),
        ).toBe(false);

        const invalidOverrides: Array<{ mcpServers: ServerMap } | string> = [
          { mcpServers: { "global-dir": { exposure: "deferred", env: { A: "1" } } } },
          { mcpServers: { "global-dir": { exposure: "bogus" } } },
          { mcpServers: { "global-dir": { enabled: "false" } } },
          { mcpServers: { "global-dir": { toolExposure: ["deferred"] } } },
          { mcpServers: { "global-dir": { toolExposure: { a: "bogus" } } } },
          "{not valid json",
        ];
        for (const bad of invalidOverrides) {
          expect(
            await probeWaited(agentDir, cwd, true, { "global-dir": { command: "node", exposure: "direct" } }, bad),
          ).toBe(false);
        }

        expect(
          await probeWaited(
            agentDir,
            cwd,
            true,
            { "global-def": { command: "node", exposure: "deferred" } },
            { mcpServers: { "global-def": { enabled: false, extra: 1 } } },
          ),
        ).toBe(true);
      });
    });
  });

  test("tool_search activates only exact deferred tools and stays idempotent", async () => {
    const mock = createMockPi();
    mock.allTools = [
      { name: "def_a", exposure: "deferred" },
      { name: "cm_b", exposure: "codemode" },
      { name: "cm_def", exposure: "codemode-deferred" },
      { name: "hid_tool", exposure: "hidden" },
      { name: "dir_tool", exposure: "direct" },
      { name: "plain_tool" },
      { name: "active_dir", exposure: "direct" },
      { name: "active_def", exposure: "deferred" },
    ];
    mock.activeTools = ["tool_search", "active_dir", "active_def"];
    let setActiveCalls = 0;
    const origSetActive = mock.pi.setActiveTools;
    mock.pi.setActiveTools = (names: string[]) => {
      setActiveCalls += 1;
      origSetActive(names);
    };
    exactToolSearchExtension(mock.pi);

    const tool = mock.tools.get("tool_search");
    const res1 = await tool.execute("tc-1", {
      names: [
        " def_a ",
        "cm_b",
        "def_a",
        "active_def",
        "active_dir",
        "hid_tool",
        "dir_tool",
        "cm_def",
        "plain_tool",
        "nonexistent",
        "   ",
      ],
    });
    expect(res1.details).toEqual({
      loaded: ["def_a", "cm_b"],
      alreadyActive: ["def_a", "active_def", "active_dir"],
      unknown: ["hid_tool", "dir_tool", "cm_def", "plain_tool", "nonexistent"],
    });
    expect(res1.content[0].text).toBe(
      [
        "Loaded: def_a, cm_b",
        "Already loaded: def_a, active_def, active_dir",
        "Unknown or not deferred: hid_tool, dir_tool, cm_def, plain_tool, nonexistent",
      ].join("\n"),
    );
    expect(mock.activeTools).toEqual(["tool_search", "active_dir", "active_def", "def_a", "cm_b"]);
    expect(setActiveCalls).toBe(1);

    const res2 = await tool.execute("tc-2", { names: ["def_a", "hid_tool"] });
    expect(res2.details).toEqual({ loaded: [], alreadyActive: ["def_a"], unknown: ["hid_tool"] });
    expect(setActiveCalls).toBe(1);

    const res3 = await tool.execute("tc-3", { names: ["  "] });
    expect(res3.content[0].text).toBe("No tool names provided.");
    expect(setActiveCalls).toBe(1);
  });

  test("before_agent_start formats sorted deferred_tools section and omits it when empty or inactive", async () => {
    const mock = createMockPi();
    mock.activeTools = ["tool_search", "def_active"];
    mock.allTools = [
      { name: "z_def", exposure: "deferred" },
      { name: "a_cm", exposure: "codemode" },
      { name: "def_active", exposure: "deferred" },
      { name: "hid", exposure: "hidden" },
      { name: "dir", exposure: "direct" },
      { name: "cm_def", exposure: "codemode-deferred" },
      { name: "plain" },
    ];
    exactToolSearchExtension(mock.pi);

    const ctx = { cwd: "/tmp", isProjectTrusted: () => false };
    const start1 = { systemPromptOptions: { sections: {} as Record<string, string> } };
    await mock.emit("before_agent_start", start1, ctx);
    // Current contract keeps already-active deferred/codemode tools in the section (prefix stability).
    expect(start1.systemPromptOptions.sections.deferred_tools).toBe(
      [
        "Deferred tools available via `tool_search({ names: [...] })` (schemas are not loaded until requested):",
        "a_cm",
        "def_active",
        "z_def",
      ].join("\n"),
    );

    mock.allTools = [
      { name: "hid", exposure: "hidden" },
      { name: "dir", exposure: "direct" },
      { name: "cm_def", exposure: "codemode-deferred" },
    ];
    const start2 = { systemPromptOptions: { sections: { deferred_tools: "stale" } as Record<string, string> } };
    await mock.emit("before_agent_start", start2, ctx);
    expect(start2.systemPromptOptions.sections.deferred_tools).toBeUndefined();

    mock.activeTools = ["bash"];
    const start3 = {
      systemPromptOptions: { sections: { deferred_tools: "stale", mcp_servers: "servers" } as Record<string, string> },
    };
    await mock.emit("before_agent_start", start3, ctx);
    expect(start3.systemPromptOptions.sections.deferred_tools).toBeUndefined();
    expect(start3.systemPromptOptions.sections.mcp_servers).toBeUndefined();

    mock.activeTools = ["codemode"];
    const start4 = {
      systemPromptOptions: { sections: { deferred_tools: "stale", mcp_servers: "servers" } as Record<string, string> },
    };
    await mock.emit("before_agent_start", start4, ctx);
    expect(start4.systemPromptOptions.sections.deferred_tools).toBeUndefined();
    expect(start4.systemPromptOptions.sections.mcp_servers).toBe("servers");
  });
});
