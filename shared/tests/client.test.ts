import { afterEach, expect, test } from "bun:test";
import { webApi } from "../client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("webApi parses JSON success and JSON error payloads", async () => {
  globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
  expect(await webApi<{ ok: boolean }>("http://localhost/test", { a: 1 })).toEqual({ ok: true });

  globalThis.fetch = (async () => Response.json({ error: "Invalid image attachments." }, { status: 400 })) as unknown as typeof fetch;
  await expect(webApi("http://localhost/test", {})).rejects.toThrow("Invalid image attachments.");
});

test("webApi reports clear errors for 413 plain text, non-JSON errors, and network failures", async () => {
  globalThis.fetch = (async () => new Response("Request Entity Too Large", { status: 413 })) as unknown as typeof fetch;
  await expect(webApi("http://localhost/test", {})).rejects.toThrow("Message is too large to send.");

  globalThis.fetch = (async () => new Response("Bad Gateway", { status: 502 })) as unknown as typeof fetch;
  await expect(webApi("http://localhost/test", {})).rejects.toThrow("Request failed (502).");

  globalThis.fetch = (async () => {
    throw new TypeError("Failed to fetch");
  }) as unknown as typeof fetch;
  await expect(webApi("http://localhost/test", {})).rejects.toThrow("Could not reach the Pi Door service.");
});

test("webApi preserves AbortError without rewriting it", async () => {
  const abortError = new DOMException("Aborted", "AbortError");
  globalThis.fetch = (async () => {
    throw abortError;
  }) as unknown as typeof fetch;
  await expect(webApi("http://localhost/test")).rejects.toThrow(abortError);
});

import { isAbsoluteFolderInput, isAllowedExternalUrl, pathBasename, scoreScopeMatch, sessionScopeDisplay, shortenPath, sortInboxSessions, type SessionSummary } from "../client";

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    cwd: "/tmp/project",
    createdAt: 1000,
    updatedAt: 1000,
    title: overrides.id,
    status: "idle",
    lifecycle: "active",
    ...overrides,
  };
}

test("sortInboxSessions prioritizes dialog > error > done > running/activeWork > idle, keeping archived last", () => {
  const items: SessionSummary[] = [
    makeSession({ id: "idle-new", updatedAt: 9000, status: "idle" }),
    makeSession({ id: "archived", updatedAt: 9999, lifecycle: "archived", attention: "dialog" }),
    makeSession({ id: "done-old", updatedAt: 2000, attention: "done", attentionAt: 2000 }),
    makeSession({ id: "running", updatedAt: 5000, status: "running" }),
    makeSession({ id: "bg-work", updatedAt: 6000, status: "idle", activeWork: true }),
    makeSession({ id: "error", updatedAt: 1500, attention: "error", attentionAt: 1500 }),
    makeSession({ id: "dialog", updatedAt: 1000, attention: "dialog", attentionAt: 1000 }),
    makeSession({ id: "done-new", updatedAt: 3000, attention: "done", attentionAt: 4000 }),
  ];

  expect(sortInboxSessions(items).map((item) => item.id)).toEqual([
    "dialog",
    "error",
    "done-new",
    "done-old",
    "bg-work",
    "running",
    "idle-new",
    "archived",
  ]);
});

test("sessionScopeDisplay formats general, exact scope, nested repo, and unscoped paths cleanly", () => {
  expect(pathBasename("/home/u/projects/pi-door/")).toBe("pi-door");
  expect(sessionScopeDisplay({ cwd: "/home/u", scopeRoot: "/home/u", scopeLabel: "General" })).toBe("General");
  expect(sessionScopeDisplay({ cwd: "/home/u/work", scopeRoot: "/home/u/work", scopeLabel: "work" })).toBe("work");
  expect(sessionScopeDisplay({ cwd: "/home/u/work/api-service", scopeRoot: "/home/u/work", scopeLabel: "work" })).toBe("work / api-service");
  expect(sessionScopeDisplay({ cwd: "/home/u/work/work", scopeRoot: "/home/u/work", scopeLabel: "work" })).toBe("work / work");
  expect(sessionScopeDisplay({ cwd: "/home/u/my_projects/pi-door", scopeRoot: "/home/u/my_projects/pi-door", scopeLabel: "pi-door" })).toBe("pi-door");
  expect(sessionScopeDisplay({ cwd: "/home/u/misc" })).toBe("misc");
  expect(sessionScopeDisplay({ cwd: "/home/u/misc", scopeLabel: "General" })).toBe("General");
  expect(sessionScopeDisplay({ cwd: "/home/u/proj/", scopeRoot: "/home/u/proj", scopeLabel: "Proj" })).toBe("Proj");
});

test("shortenPath replaces exact home directory prefixes without matching sibling names", () => {
  expect(shortenPath("/home/u", "/home/u")).toBe("~");
  expect(shortenPath("/home/u/", "/home/u")).toBe("~");
  expect(shortenPath("/home/u/projects/pi-door", "/home/u")).toBe("~/projects/pi-door");
  expect(shortenPath("/home/u/projects/pi-door", "/home/u/")).toBe("~/projects/pi-door");
  expect(shortenPath("/home/user/projects", "/home/u")).toBe("/home/user/projects");
  expect(shortenPath("/tmp/project", "/home/u")).toBe("/tmp/project");
  expect(shortenPath("/tmp/project", "/")).toBe("/tmp/project");
  expect(shortenPath("/tmp/project")).toBe("/tmp/project");
  expect(shortenPath("C:\\Users\\u\\repo", "C:\\Users\\u\\")).toBe("~\\repo");
});

test("isAllowedExternalUrl allows only http, https, and mailto URLs", () => {
  expect(isAllowedExternalUrl("https://example.com/path?a=1")).toBe(true);
  expect(isAllowedExternalUrl("http://localhost:3000")).toBe(true);
  expect(isAllowedExternalUrl("  mailto:test@example.com  ")).toBe(true);
  expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
  expect(isAllowedExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
  expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
  expect(isAllowedExternalUrl("#section")).toBe(false);
  expect(isAllowedExternalUrl("not a url")).toBe(false);
});

test("isAbsoluteFolderInput distinguishes paths from plain filter text", () => {
  expect(isAbsoluteFolderInput("~")).toBe(true);
  expect(isAbsoluteFolderInput("~/projects")).toBe(true);
  expect(isAbsoluteFolderInput("/tmp/work")).toBe(true);
  expect(isAbsoluteFolderInput("C:\\work")).toBe(true);
  expect(isAbsoluteFolderInput("pi-door")).toBe(false);
  expect(isAbsoluteFolderInput("work/api")).toBe(false);
  expect(isAbsoluteFolderInput("")).toBe(false);
});

test("scoreScopeMatch ranks exact, prefix, word boundary, substring, multi-token path, and fuzzy matches", () => {
  const exact = scoreScopeMatch("pi-door", "pi-door", "/home/u/projects/pi-door", "~/projects/pi-door");
  const prefix = scoreScopeMatch("pi", "pi-door", "/home/u/projects/pi-door", "~/projects/pi-door");
  const boundary = scoreScopeMatch("door", "pi-door", "/home/u/projects/pi-door", "~/projects/pi-door");
  const substring = scoreScopeMatch("doo", "mydoor", "/home/u/mydoor", "~/mydoor");
  const multiToken = scoreScopeMatch("work api", "api-svc", "/home/u/work_projects/api-svc", "~/work_projects/api-svc");
  const fuzzy = scoreScopeMatch("pdr", "pi-door", "/home/u/projects/pi-door", "~/projects/pi-door");
  const miss = scoreScopeMatch("zzz", "pi-door", "/home/u/projects/pi-door", "~/projects/pi-door");

  expect(exact).toBe(0);
  expect(prefix).not.toBeNull();
  expect(boundary).not.toBeNull();
  expect(substring).not.toBeNull();
  expect(multiToken).not.toBeNull();
  expect(fuzzy).not.toBeNull();
  expect(miss).toBeNull();

  expect(exact!).toBeLessThan(prefix!);
  expect(prefix!).toBeLessThan(boundary!);
  expect(boundary!).toBeLessThan(substring!);
  expect(substring!).toBeLessThan(multiToken!);
  expect(multiToken!).toBeLessThan(fuzzy!);
});
