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
