import { afterEach, expect, test } from "bun:test";
import {
  dateGroup, hasRunningSubagents, isAllowedExternalUrl, pathBasename, scoreScopeMatch, sessionAttention, sessionDisplayTitle, sessionScopeDisplay,
  mergeAnswered, shortenPath, shouldCloseOnArchiveTransition, sortInboxSessions,
  sortSubagents, subagentTreeView, webApi, type SessionSummary,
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
    { respond: async () => { throw new TypeError("Failed to fetch"); }, expected: "Could not reach the Door service." },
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

test("sortSubagents keeps live subagents in launch order and lists stopped newest first", () => {
  const ordered = sortSubagents([
    { ref: "s2", status: "stopped", startedAt: 200 },
    { ref: "i1", status: "idle", startedAt: 150 },
    { ref: "r2", status: "running", startedAt: 300 },
    { ref: "s1", status: "stopped", startedAt: 100 },
    { ref: "r1", status: "starting", startedAt: 250 },
    { ref: "i2", status: "idle", startedAt: 150 },
  ]);
  // idle and running share one group so rows never jump when a live subagent finishes a turn.
  expect(ordered.map((x) => x.ref)).toEqual(["i1", "i2", "r1", "r2", "s2", "s1"]);
});

test("subagentTreeView folds old stopped batches so 20 subagents never flood the Inbox", () => {
  type Sub = { id: string; ref: string; status: "running" | "idle" | "stopped"; startedAt: number };
  const batch = (status: Sub["status"], from: number, count: number): Sub[] =>
    Array.from({ length: count }, (_, i) => ({ id: `s${from + i}`, ref: `r${from + i}`, status, startedAt: from + i }));
  const ids = (items: readonly Sub[]) => items.map((s) => s.id);

  // 5 live + 15 stopped: live only, stopped tail folded behind one control.
  const mixed = sortSubagents([...batch("stopped", 0, 15), ...batch("running", 15, 3), ...batch("idle", 18, 2)]);
  const mixedView = subagentTreeView(mixed);
  expect(ids(mixedView.visible)).toEqual(["s15", "s16", "s17", "s18", "s19"]);
  expect(mixedView.fold).toEqual({ kind: "stopped", count: 15, open: false });
  const mixedOpen = subagentTreeView(mixed, { showAll: true });
  expect(mixedOpen.visible).toHaveLength(20);
  expect(ids(mixedOpen.visible).slice(5, 7)).toEqual(["s14", "s13"]);
  expect(mixedOpen.fold).toEqual({ kind: "stopped", count: 15, open: true });

  // 20 stopped: newest preview, older folded.
  const stopped = sortSubagents(batch("stopped", 0, 20));
  const stoppedView = subagentTreeView(stopped);
  expect(ids(stoppedView.visible)).toEqual(["s19", "s18", "s17", "s16", "s15"]);
  expect(stoppedView.fold).toEqual({ kind: "older", count: 15, open: false });

  // Selecting an old subagent (direct link) forces the tail open without a fold control.
  const selected = subagentTreeView(stopped, { selectedId: "s2" });
  expect(selected.visible).toHaveLength(20);
  expect(selected.fold).toBeUndefined();
  expect(subagentTreeView(stopped, { selectedId: "s17" }).fold?.open).toBe(false);

  // A fold never replaces a single row.
  expect(subagentTreeView(sortSubagents(batch("stopped", 0, 6))).visible).toHaveLength(6);
  expect(subagentTreeView(sortSubagents([...batch("stopped", 0, 1), ...batch("running", 1, 2)])).fold).toBeUndefined();
  expect(subagentTreeView(sortSubagents(batch("stopped", 0, 3))).fold).toBeUndefined();
});

test("sessionDisplayTitle falls back cleanly for empty or whitespace-only titles", () => {
  expect(sessionDisplayTitle("")).toBe("New session");
  expect(sessionDisplayTitle("   ")).toBe("New session");
  expect(sessionDisplayTitle(undefined)).toBe("New session");
  expect(sessionDisplayTitle("", "Subagent")).toBe("Subagent");
  expect(sessionDisplayTitle("  Fix auth  ")).toBe("Fix auth");
});

test("mergeAnswered lets the newer side decide: old lists cannot undo an archive, a reopen shows at once", () => {
  const list = (updatedAt: number, lifecycle: "active" | "archived") => [makeSession({ id: "s", updatedAt, lifecycle })];
  const answered = new Map([["s", makeSession({ id: "s", updatedAt: 20, lifecycle: "archived" })]]);
  const show = (items: SessionSummary[]) => mergeAnswered(items, answered, new Set()).map((item) => item.lifecycle);
  expect(show(list(10, "active"))).toEqual(["archived"]);
  expect(show(list(20, "archived"))).toEqual(["archived"]);
  expect(show(list(10, "active"))).toEqual(["archived"]);
  expect(show(list(30, "active"))).toEqual(["active"]); // Reopened, here or on another device.
  expect(show([])).toEqual([]);
  answered.set("s", makeSession({ id: "s", updatedAt: 30, lifecycle: "active" }));
  expect(show(list(20, "archived"))).toEqual(["active"]);
});

test("mergeAnswered keeps a created session until a list has it", () => {
  const answered = new Map([["new", makeSession({ id: "new" })]]);
  const created = new Set(["new"]);
  const ids = (items: SessionSummary[]) => mergeAnswered(items, answered, created).map((item) => item.id);
  expect(ids([makeSession({ id: "a" })])).toEqual(["new", "a"]);
  expect(ids([makeSession({ id: "a" }), makeSession({ id: "new" })])).toEqual(["a", "new"]);
  expect(ids([makeSession({ id: "a" })])).toEqual(["a"]);
});

test("sortInboxSessions keeps working and waiting sessions in place while their updatedAt moves", () => {
  const ids = (updated: number[]) => sortInboxSessions([
    makeSession({ id: "work-old", createdAt: 10, updatedAt: updated[0], status: "running" }),
    makeSession({ id: "work-new", createdAt: 20, updatedAt: updated[1], status: "running" }),
    makeSession({ id: "done-old", createdAt: 30, updatedAt: updated[2], attention: "done", attentionAt: 100 }),
    makeSession({ id: "done-new", createdAt: 5, updatedAt: updated[3], attention: "done", attentionAt: 200 }),
  ]).map((item) => item.id);
  const order = ["done-new", "done-old", "work-new", "work-old"];
  expect(ids([300, 301, 302, 303])).toEqual(order);
  expect(ids([999, 301, 998, 303])).toEqual(order);
});

test("sortInboxSessions ranks pausedForRestart sessions alongside active work above idle", () => {
  const items: SessionSummary[] = [
    makeSession({ id: "idle-new", updatedAt: 9000, status: "idle" }),
    makeSession({ id: "paused", updatedAt: 4000, status: "idle", pausedForRestart: true }),
    makeSession({ id: "done", updatedAt: 1000, status: "idle", attention: "done", attentionAt: 1500 }),
  ];
  expect(sortInboxSessions(items).map((s) => s.id)).toEqual(["done", "paused", "idle-new"]);
});


test("sessionAttention and sortInboxSessions suppress done while a subagent is running, not for idle subagents or bg work", () => {
  const runningSub = {
    id: "sub-1",
    ref: "a1",
    name: "worker",
    status: "running" as const,
    turns: 1,
    tokens: 0,
    startedAt: 100,
    activeMs: 0,
  };
  const idleSub = { ...runningSub, status: "idle" as const };

  const doneWithRunningSub = makeSession({
    id: "done-sub-running",
    updatedAt: 5000,
    status: "idle",
    attention: "done",
    attentionAt: 5000,
    activeWork: true,
    subagents: [runningSub],
  });
  const errorWithRunningSub = makeSession({
    id: "error-sub-running",
    updatedAt: 1000,
    status: "idle",
    attention: "error",
    attentionAt: 1000,
    activeWork: true,
    subagents: [runningSub],
  });
  const doneWithIdleSub = makeSession({
    id: "done-sub-idle",
    updatedAt: 2000,
    status: "idle",
    attention: "done",
    attentionAt: 2000,
    subagents: [idleSub],
  });
  const doneWithBgBash = makeSession({
    id: "done-bg-bash",
    updatedAt: 3000,
    status: "idle",
    attention: "done",
    attentionAt: 3000,
    activeWork: true,
    subagents: [],
  });

  expect(hasRunningSubagents(doneWithRunningSub)).toBe(true);
  expect(sessionAttention(doneWithRunningSub)).toBeUndefined();
  expect(sessionAttention(errorWithRunningSub)).toBe("error");
  expect(sessionAttention(doneWithIdleSub)).toBe("done");
  expect(sessionAttention(doneWithBgBash)).toBe("done");

  expect(
    sortInboxSessions([doneWithRunningSub, doneWithIdleSub, doneWithBgBash, errorWithRunningSub]).map((s) => s.id),
  ).toEqual([
    "error-sub-running",
    "done-bg-bash",
    "done-sub-idle",
    "done-sub-running",
  ]);
});

test("dateGroup buckets timestamps by local calendar day", () => {
  const now = new Date(2026, 4, 20, 12).getTime();
  const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month, day, hour).getTime();
  expect(dateGroup(at(2026, 4, 20, 0), now)).toBe("Today");
  expect(dateGroup(at(2026, 4, 19, 23), now)).toBe("Yesterday");
  expect(dateGroup(at(2026, 4, 14, 0), now)).toBe("This week");
  expect(dateGroup(at(2026, 4, 13), now)).toBe("This month");
  expect(dateGroup(at(2026, 3, 30), now)).toBe("April 2026");
  expect(dateGroup(Number.NaN, now)).toBe("Earlier");
});

test("shouldCloseOnArchiveTransition keeps archived sessions open when opened from stale catalog or cache", () => {
  // Opening from a stale active catalog row (first snapshot is archived) must NOT kick back to inbox.
  expect(shouldCloseOnArchiveTransition({
    prevLifecycle: "active",
    nextLifecycle: "archived",
    fromInit: true,
    hadLoadedData: false,
    wasOpeningFromCache: false,
  })).toBe(false);

  // Re-activating a warm cached view whose session was archived while away must NOT kick back to inbox.
  expect(shouldCloseOnArchiveTransition({
    prevLifecycle: "active",
    nextLifecycle: "archived",
    fromInit: true,
    hadLoadedData: true,
    wasOpeningFromCache: true,
  })).toBe(false);

  // Live archive event while viewing an active session closes back to inbox.
  expect(shouldCloseOnArchiveTransition({
    prevLifecycle: "active",
    nextLifecycle: "archived",
    fromInit: false,
    hadLoadedData: true,
    wasOpeningFromCache: false,
  })).toBe(true);

  // SSE reconnect snapshot discovering archival of a currently viewed active session closes back to inbox.
  expect(shouldCloseOnArchiveTransition({
    prevLifecycle: "active",
    nextLifecycle: "archived",
    fromInit: true,
    hadLoadedData: true,
    wasOpeningFromCache: false,
  })).toBe(true);

  // Opening an archived session or reopening one never closes.
  expect(shouldCloseOnArchiveTransition({
    prevLifecycle: "archived",
    nextLifecycle: "archived",
    fromInit: true,
    hadLoadedData: false,
    wasOpeningFromCache: false,
  })).toBe(false);
  expect(shouldCloseOnArchiveTransition({
    prevLifecycle: "archived",
    nextLifecycle: "active",
    fromInit: true,
    hadLoadedData: true,
    wasOpeningFromCache: false,
  })).toBe(false);
});
