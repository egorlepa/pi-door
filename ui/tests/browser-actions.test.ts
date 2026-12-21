import { afterEach, expect, test } from "bun:test";
import {
  EXTERNAL_URL_SCHEME_STORAGE_KEY,
  applyExternalUrlSchemeFromLocation,
  openExternalUrl,
  parseExternalUrlScheme,
} from "../browser-actions";

const originalGlobals = {
  location: globalThis.location,
  localStorage: globalThis.localStorage,
  history: globalThis.history,
  window: globalThis.window,
};

afterEach(() => {
  Object.assign(globalThis, originalGlobals);
});

function installMockBrowser(initialHref: string, initialScheme?: string) {
  const store = new Map<string, string>();
  if (initialScheme !== undefined) store.set(EXTERNAL_URL_SCHEME_STORAGE_KEY, initialScheme);
  const assigned: string[] = [];
  const opened: Array<[string, string | undefined, string | undefined]> = [];
  const replaced: string[] = [];
  const parsed = new URL(initialHref);

  const mockLocation = {
    href: parsed.href,
    origin: parsed.origin,
    assign: (url: string) => {
      assigned.push(url);
    },
  };
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  const mockHistory = {
    state: null,
    replaceState: (_state: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === "string") replaced.push(url);
    },
  };
  const mockWindow = {
    open: (url: string, target?: string, features?: string) => {
      opened.push([url, target, features]);
      return null;
    },
  };

  Object.assign(globalThis, {
    location: mockLocation,
    localStorage: mockStorage,
    history: mockHistory,
    window: mockWindow,
  });

  return { store, assigned, opened, replaced };
}

test("parseExternalUrlScheme validates and normalizes custom schemes", () => {
  expect(parseExternalUrlScheme("door-open")).toBe("door-open");
  expect(parseExternalUrlScheme(" Door-Open: ")).toBe("door-open");
  expect(parseExternalUrlScheme("ext+firefox")).toBe("ext+firefox");
  expect(parseExternalUrlScheme("http")).toBeUndefined();
  expect(parseExternalUrlScheme("https")).toBeUndefined();
  expect(parseExternalUrlScheme("javascript")).toBeUndefined();
  expect(parseExternalUrlScheme("file")).toBeUndefined();
  expect(parseExternalUrlScheme("mailto")).toBeUndefined();
  expect(parseExternalUrlScheme("bad scheme")).toBeUndefined();
  expect(parseExternalUrlScheme("")).toBeUndefined();
});

test("openExternalUrl routes cross-origin http(s) links through custom scheme when configured", () => {
  const { assigned, opened } = installMockBrowser("https://door.example/s/1", "door-open");

  openExternalUrl("https://example.com/path?a=1#frag");
  expect(assigned).toEqual(["door-open:https://example.com/path?a=1#frag"]);
  expect(opened).toEqual([]);

  // Same-origin links stay in browser instead of bouncing through custom scheme.
  openExternalUrl("https://door.example/s/2");
  expect(opened).toEqual([["https://door.example/s/2", "_blank", "noopener,noreferrer"]]);

  // mailto keeps using native mailto handling.
  openExternalUrl("mailto:test@example.com");
  expect(assigned).toEqual([
    "door-open:https://example.com/path?a=1#frag",
    "mailto:test@example.com",
  ]);
});

test("openExternalUrl falls back to window.open without custom scheme", () => {
  const { assigned, opened } = installMockBrowser("https://door.example/s/1");
  openExternalUrl("https://example.com/");
  expect(assigned).toEqual([]);
  expect(opened).toEqual([["https://example.com/", "_blank", "noopener,noreferrer"]]);
});

test("applyExternalUrlSchemeFromLocation persists and clears scheme from query param", () => {
  const enable = installMockBrowser("https://door.example/?external_url_scheme=door-open&keep=1#top");
  applyExternalUrlSchemeFromLocation();
  expect(enable.store.get(EXTERNAL_URL_SCHEME_STORAGE_KEY)).toBe("door-open");
  expect(enable.replaced).toEqual(["/?keep=1#top"]);

  const disable = installMockBrowser("https://door.example/?external_url_scheme=off", "door-open");
  applyExternalUrlSchemeFromLocation();
  expect(disable.store.has(EXTERNAL_URL_SCHEME_STORAGE_KEY)).toBe(false);
  expect(disable.replaced).toEqual(["/"]);
});
