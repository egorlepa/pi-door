import { afterEach, expect, test } from "bun:test";
import type { GitStatusResponse } from "../../shared/git";
import { mountFileWorkspace } from "../file-workspace";

const originalGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  sessionStorage: globalThis.sessionStorage,
  fetch: globalThis.fetch,
};

afterEach(() => {
  Object.assign(globalThis, originalGlobals);
});

class FakeElement {
  hidden = false;
  textContent = "";
  title = "";
  childNodes: unknown[] = [];
  private attrs = new Map<string, string>();
  private classes = new Set<string>();
  style = {
    props: new Map<string, string>(),
    setProperty(k: string, v: string) { this.props.set(k, v); },
    removeProperty(k: string) { this.props.delete(k); },
  };
  classList = {
    toggle: (cls: string, force?: boolean) => {
      if (force === undefined) {
        if (this.classes.has(cls)) this.classes.delete(cls);
        else this.classes.add(cls);
      } else if (force) {
        this.classes.add(cls);
      } else {
        this.classes.delete(cls);
      }
      return this.classes.has(cls);
    },
    contains: (cls: string) => this.classes.has(cls),
  };
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  getBoundingClientRect() { return { width: 800, height: 600 }; }
  contains() { return false; }
  removeChild(child: unknown) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    return child;
  }
}

function setupBrowser(gitByKey: Record<string, GitStatusResponse>) {
  const storage = new Map<string, string>();
  const mockWindow = {
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  const mockDocument = {
    visibilityState: "visible",
    addEventListener: () => {},
    querySelector: () => null,
    activeElement: null,
  };
  const mockStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  };
  const mockFetch = async (input: string | URL | Request) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, "http://localhost");
    if (url.pathname === "/api/git/status") {
      const dir = url.searchParams.get("dir") ?? "";
      const node = url.searchParams.get("node") ?? "";
      const key = `${node}\0${dir}`;
      const body = gitByKey[key];
      if (!body) return new Response(JSON.stringify({ error: `unexpected git key: ${key}` }), { status: 404 });
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: `unexpected url: ${raw}` }), { status: 404 });
  };

  Object.assign(globalThis, {
    window: mockWindow,
    document: mockDocument,
    sessionStorage: mockStorage,
    fetch: mockFetch,
  });

  const gitBtn = new FakeElement();
  gitBtn.hidden = true;
  const gitBranchEl = new FakeElement();
  const gitCountEl = new FakeElement();
  gitCountEl.hidden = true;

  const controller = mountFileWorkspace({
    workspace: new FakeElement() as unknown as HTMLElement,
    conversationBody: new FakeElement() as unknown as HTMLElement,
    explorerPanel: new FakeElement() as unknown as HTMLElement,
    explorerResizer: new FakeElement() as unknown as HTMLElement,
    viewerPanel: new FakeElement() as unknown as HTMLElement,
    paneResizer: new FakeElement() as unknown as HTMLElement,
    toggleExplorerBtn: new FakeElement() as unknown as HTMLButtonElement,
    gitBtn: gitBtn as unknown as HTMLButtonElement,
    gitBranchEl: gitBranchEl as unknown as HTMLElement,
    gitCountEl: gitCountEl as unknown as HTMLElement,
  });

  return { controller, gitBtn, gitBranchEl, gitCountEl };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

test("displays git branch and dirty count for node-scoped sessions", async () => {
  const { controller, gitBtn, gitBranchEl, gitCountEl } = setupBrowser({
    "node-remote\0/repo": {
      isRepo: true,
      repoRoot: "/repo",
      gitDir: "/repo/.git",
      branch: "feat/remote",
      files: [
        { path: "a.ts", absPath: "/repo/a.ts", status: "M", xy: " M", staged: false, unstaged: true, untracked: false },
        { path: "b.ts", absPath: "/repo/b.ts", status: "?", xy: "??", staged: false, unstaged: false, untracked: true },
      ],
      totalCount: 2,
    },
    "\0/repo": {
      isRepo: true,
      repoRoot: "/repo",
      gitDir: "/repo/.git",
      branch: "main",
      files: [],
      totalCount: 0,
    },
    "node-local\0/repo": {
      isRepo: true,
      repoRoot: "/repo",
      gitDir: "/repo/.git",
      branch: "local-dev",
      files: [
        { path: "c.ts", absPath: "/repo/c.ts", status: "A", xy: "A ", staged: true, unstaged: false, untracked: false },
      ],
      totalCount: 1,
    },
  });

  controller.setSession("s-remote", "/repo", "node-remote");
  await flush();
  expect(gitBtn.hidden).toBe(false);
  expect(gitBranchEl.textContent).toBe("feat/remote");
  expect(gitCountEl.hidden).toBe(false);
  expect(gitCountEl.textContent).toBe("2");

  // Same cwd on local node (undefined nodeId) uses its own cache bucket
  controller.setSession("s-local", "/repo", undefined);
  await flush();
  expect(gitBtn.hidden).toBe(false);
  expect(gitBranchEl.textContent).toBe("main");
  expect(gitCountEl.hidden).toBe(true);

  // Explicit nodeId via updateCwd (e.g. initial load before /api/nodes resolves)
  controller.setSession("s-init", undefined, undefined);
  controller.updateCwd("s-init", "/repo", "node-local");
  await flush();
  expect(gitBtn.hidden).toBe(false);
  expect(gitBranchEl.textContent).toBe("local-dev");
  expect(gitCountEl.hidden).toBe(false);
  expect(gitCountEl.textContent).toBe("1");
});
