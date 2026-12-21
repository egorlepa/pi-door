import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");

function stripCommentsAndForcedColors(css: string): string {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let out = "";
  let i = 0;
  while (i < noComments.length) {
    const match = noComments.slice(i).match(/^@media\s*\(\s*forced-colors\s*:\s*active\s*\)\s*\{/);
    if (match) {
      i += match[0].length;
      let depth = 1;
      while (i < noComments.length && depth > 0) {
        if (noComments[i] === "{") depth += 1;
        else if (noComments[i] === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    out += noComments[i];
    i += 1;
  }
  return out;
}

describe("UI focus policy", () => {
  const rawCss = readFileSync(resolve(repoRoot, "core/ui-v2/app.css"), "utf8");
  const normalCss = stripCommentsAndForcedColors(rawCss);

  test("globally suppresses focus outlines on :focus and :focus-visible", () => {
    expect(normalCss).toMatch(/:focus\s*,\s*:focus-visible\s*\{\s*outline\s*:\s*(?:none|0)\s*;?\s*\}/);
  });

  test("contains no non-none outline declarations outside forced-colors mode", () => {
    const violations: string[] = [];
    const declRe = /\b(outline(?:-(?:width|style|color))?)\s*:\s*([^;{}]+)/gi;
    for (const match of normalCss.matchAll(declRe)) {
      const prop = match[1]!;
      const value = match[2]!.trim().toLowerCase();
      if (value !== "none" && value !== "0") {
        violations.push(`${prop}: ${value}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("does not draw focus-visible border frames or shadows outside forced-colors mode", () => {
    const violations: string[] = [];
    const focusVisibleBlockRe = /[^{};]*:focus-visible[^{};]*\{([^{}]*)\}/gi;
    for (const match of normalCss.matchAll(focusVisibleBlockRe)) {
      const body = match[1]!;
      if (/\b(?:border(?:-color)?|box-shadow)\s*:/i.test(body)) {
        violations.push(match[0].trim());
      }
    }
    expect(violations).toEqual([]);
  });

  test("non-interactive code and scroll containers do not take tabindex=0", () => {
    const transcript = readFileSync(resolve(repoRoot, "ui/transcript.tsx"), "utf8");
    const fileViewer = readFileSync(resolve(repoRoot, "ui/file-viewer.tsx"), "utf8");
    const index = readFileSync(resolve(repoRoot, "ui/index.tsx"), "utf8");

    expect(transcript).not.toMatch(/<pre\b[^>]*tabindex\s*=\s*["']0["']/i);
    expect(transcript).not.toMatch(/tool-value-body[^>]*tabIndex\s*=\s*\{?\s*0\s*\}?/);
    expect(fileViewer).not.toMatch(/fv-(?:code|diff|markdown)-scroll[\s\S]{0,240}tabIndex\s*=\s*\{?\s*0\s*\}?/);
    expect(index).not.toMatch(/class="messages"[^>]*tabIndex\s*=\s*\{?\s*0\s*\}?/);
  });
});
