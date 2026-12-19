import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";
import skillToolExtension from "../skill.ts";
import { createMockPi, withTempDir } from "./helpers.ts";

describe("skill extension", () => {
  test("deduplicates duplicate skill names first-wins across section, tool, and /skill:", async () => {
    await withTempDir("pi-skill-dup-", async (dir) => {
      const firstDir = path.join(dir, "first");
      const secondDir = path.join(dir, "second");
      fs.mkdirSync(firstDir);
      fs.mkdirSync(secondDir);
      const firstFile = path.join(firstDir, "SKILL.md");
      const secondFile = path.join(secondDir, "SKILL.md");
      fs.writeFileSync(firstFile, "---\nname: dup\ndescription: First desc\n---\nFIRST BODY\n", "utf8");
      fs.writeFileSync(secondFile, "---\nname: dup\ndescription: Second desc\n---\nSECOND BODY\n", "utf8");

      const mock = createMockPi();
      mock.activeTools = ["skill"];
      mock.skillCommands = [
        { source: "skill", name: "skill:dup", sourceInfo: { path: firstFile } },
        { source: "skill", name: "skill:dup", sourceInfo: { path: secondFile } },
      ];
      skillToolExtension(mock.pi);

      const messages: any[] = [];
      const ctx = {
        sessionManager: {
          buildSessionProjection: () => ({ messages }),
          getLeafId: () => "leaf-1",
        },
      };

      const startEvent = {
        systemPromptOptions: {
          skills: [
            { name: "dup", description: "First desc", filePath: firstFile, baseDir: firstDir, disableModelInvocation: false },
            { name: "dup", description: "Second desc", filePath: secondFile, baseDir: secondDir, disableModelInvocation: false },
          ],
          sections: {} as Record<string, string>,
          hiddenTools: [] as string[],
        },
      };
      await mock.emit("before_agent_start", startEvent, ctx);

      const section = startEvent.systemPromptOptions.sections.skills;
      expect(section.match(/- dup:/g)?.length).toBe(1);
      expect(section).toContain("First desc");
      expect(section).not.toContain("Second desc");

      const tool = mock.tools.get("skill");
      const toolRes = await tool.execute("tc-1", { name: "dup" });
      expect(toolRes.details.filePath).toBe(firstFile);
      expect(toolRes.content[0].text).toContain("FIRST BODY");

      const cmdRes = await mock.emit("input", { source: "interactive", text: "/skill:dup hello" }, ctx);
      expect(cmdRes.action).toBe("transform");
      expect(cmdRes.text).toContain("FIRST BODY");
      expect(cmdRes.text).toContain(`location="${firstFile}"`);

      // Cross-dedup: after /skill:dup enters context, tool_result is deduplicated.
      messages.push({ role: "user", content: cmdRes.text });
      const reused = await mock.emit("tool_result", {
        toolName: "skill",
        toolCallId: "tc-2",
        isError: false,
        content: toolRes.content,
        details: toolRes.details,
      }, ctx);
      expect(reused?.details?.alreadyInContext).toBe(true);
      expect(reused?.content?.[0]?.text).toBe('Skill "dup" is already in the current context.');
    });
  });

  test("escapes XML attributes in <skill> blocks and matches dedup consistently", async () => {
    await withTempDir("pi-skill-xml-", async (dir) => {
      const trickyDir = path.join(dir, 'a&b<c>"d"');
      fs.mkdirSync(trickyDir, { recursive: true });
      const skillFile = path.join(trickyDir, "SKILL.md");
      fs.writeFileSync(skillFile, "BODY TEXT\n", "utf8");
      const trickyName = 'sk&"<>';

      const mock = createMockPi();
      mock.activeTools = ["skill"];
      mock.skillCommands = [
        { source: "skill", name: `skill:${trickyName}`, sourceInfo: { path: skillFile } },
      ];
      skillToolExtension(mock.pi);

      const messages: any[] = [];
      const ctx = {
        sessionManager: {
          buildSessionProjection: () => ({ messages }),
          getLeafId: () => "leaf-1",
        },
      };

      const first = await mock.emit("input", { source: "interactive", text: `/skill:${trickyName}` }, ctx);
      expect(first.action).toBe("transform");
      expect(first.text).toContain('name="sk&amp;&quot;&lt;&gt;"');
      expect(first.text).toContain('location="');
      expect(first.text).toContain("a&amp;b&lt;c&gt;&quot;d&quot;");

      const parsed = parseSkillBlock(first.text);
      expect(parsed).not.toBeNull();
      expect(parsed?.name).toBe("sk&amp;&quot;&lt;&gt;");

      messages.push({ role: "user", content: first.text });
      const second = await mock.emit("input", { source: "interactive", text: `/skill:${trickyName}` }, ctx);
      expect(second.action).toBe("transform");
      expect(second.text).toContain(`Skill "${trickyName}" is already in the current context.`);
    });
  });
});
