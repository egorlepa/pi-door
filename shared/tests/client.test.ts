import { afterEach, expect, test } from "bun:test";
import {
  isAllowedExternalUrl, pathBasename, scoreScopeMatch, sessionScopeDisplay,
  shortenPath, sortInboxSessions, webApi, type SessionSummary,
} from "../client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("webApi parses JSON responses, formats error statuses, and preserves AbortError", async () => {
  globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
  expect(await webApi<{ ok: boolean }>("http://localhost/test", { a: 1 })).toEqual({ ok: true });

  const cases: Array<{ respond: () => Promise<Response>; expected: string | Error }> = [
    { respond: async () => Response.json({ error: "Invalid image attachments." }, { status: 400 }), expected: "Invalid image attachments." },
    { respond: async () => new Response("Request Entity Too Large", { status: 413 }), expected: "Message is too large to send." },
    { respond: async () => new Response("Bad Gateway", { status: 502 }), expected: "Request failed (502)." },
    { respond: async () => { throw new TypeError("Failed to fetch"); }, expected: "Could not reach the Pi Door service." },
  ];
  for (const { respond, expected } of cases) {
    globalThis.fetch = respond as unknown as typeof fetch;
    await expect(webApi("http://localhost/test", {})).rejects.toThrow(expected);
  }

  const abortError = new DOMException("Aborted", "AbortError");
  globalThis.fetch = (async () => { throw abortError; }) as unknown as typeof fetch;
  await expect(webApi("http://localhost/test")).rejects.toThrow(abortError);
});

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

test("sessionScopeDisplay formats exact, nested, and unscoped paths cleanly", () => {
  expect(pathBasename("/home/u/projects/pi-door/")).toBe("pi-door");
  expect(sessionScopeDisplay({ cwd: "/home/u/work/", scopeRoot: "/home/u/work", scopeLabel: "work" })).toBe("work");
  expect(sessionScopeDisplay({ cwd: "/home/u/work/work", scopeRoot: "/home/u/work", scopeLabel: "work" })).toBe("work / work");
  expect(sessionScopeDisplay({ cwd: "/home/u/work/api-service", scopeRoot: "/home/u/work", scopeLabel: "work" })).toBe("work / api-service");
  expect(sessionScopeDisplay({ cwd: "/home/u/misc", scopeLabel: "General" })).toBe("General");
  expect(sessionScopeDisplay({ cwd: "/home/u/misc" })).toBe("misc");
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
