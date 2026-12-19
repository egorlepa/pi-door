import { describe, expect, test } from "bun:test";
import webSearchExtension, { isPrivateOrLoopbackHost } from "../web-search.ts";
import { createMockPi, withTempAgentDir } from "./helpers.ts";

const GEMINI_ENDPOINT_PREFIX = "https://generativelanguage.googleapis.com/v1beta/models/";
const REDIRECT_PREFIX = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;

async function withWebSearch(
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  fn: (execute: (params: { query: string; domain?: string }) => Promise<any>) => Promise<void>,
): Promise<void> {
  await withTempAgentDir("pi-web-search-test-", async () => {
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-gemini-key";
    globalThis.fetch = fetchImpl as typeof fetch;
    try {
      const mock = createMockPi();
      webSearchExtension(mock.pi);
      const tool = mock.tools.get("web_search");
      expect(tool).toBeDefined();
      await fn((params) => tool.execute("call-1", params));
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
}

describe("isPrivateOrLoopbackHost", () => {
  test("allows public domains starting with fc/fd", () => {
    expect(isPrivateOrLoopbackHost("fd.io")).toBe(false);
    expect(isPrivateOrLoopbackHost("fdocs.dev")).toBe(false);
    expect(isPrivateOrLoopbackHost("fcp.example")).toBe(false);
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
    expect(isPrivateOrLoopbackHost("2001:4860:4860::8888")).toBe(false);
  });

  test("blocks IPv6 ULA, loopback, link-local, and mapped addresses", () => {
    expect(isPrivateOrLoopbackHost("fd00::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("[fd00::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("fc00::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("fe80::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("::")).toBe(true);
    expect(isPrivateOrLoopbackHost("::ffff:127.0.0.1")).toBe(true);
  });

  test("blocks localhost with trailing dots and private IPv4 ranges", () => {
    expect(isPrivateOrLoopbackHost("localhost")).toBe(true);
    expect(isPrivateOrLoopbackHost("localhost.")).toBe(true);
    expect(isPrivateOrLoopbackHost("sub.localhost.")).toBe(true);
    expect(isPrivateOrLoopbackHost("printer.local.")).toBe(true);
    expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("127.0.0.1.")).toBe(true);
    expect(isPrivateOrLoopbackHost("10.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("172.16.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.1.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrLoopbackHost("100.64.0.1")).toBe(true);
  });
});

describe("web_search security and streaming bounds", () => {
  test("requests Gemini with redirect: error and surfaces redirect rejection cleanly", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    await withWebSearch(
      async (input, init) => {
        calls.push({ url: String(input), init });
        throw new TypeError("redirect mode is set to error");
      },
      async (execute) => {
        let caught: Error | undefined;
        try {
          await execute({ query: "latest release" });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).toBeDefined();
        expect(caught!.message).toBe("web_search request failed: redirect mode is set to error");
        expect(caught!.message).not.toContain("test-gemini-key");
      },
    );

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url.startsWith(GEMINI_ENDPOINT_PREFIX)).toBe(true);
    expect(url.endsWith(":generateContent")).toBe(true);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("test-gemini-key");
  });

  test("resolves grounding redirects with redirect: manual and drops unsafe Location targets", async () => {
    const targets = new Map<string, string>([
      [`${REDIRECT_PREFIX}ok`, "https://example.com/article"],
      [`${REDIRECT_PREFIX}loopback`, "http://127.0.0.1/admin"],
      [`${REDIRECT_PREFIX}metadata`, "http://169.254.169.254/latest/meta-data/"],
      [`${REDIRECT_PREFIX}file`, "file:///etc/passwd"],
      [`${REDIRECT_PREFIX}js`, "javascript:alert(1)"],
    ]);
    const headCalls: Array<{ url: string; init?: RequestInit }> = [];

    await withWebSearch(
      async (input, init) => {
        const url = String(input);
        if (url.startsWith(GEMINI_ENDPOINT_PREFIX)) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: { parts: [{ text: "Summary body." }] },
                  groundingMetadata: {
                    groundingChunks: [
                      { web: { uri: `${REDIRECT_PREFIX}ok`, title: "Safe Doc" } },
                      { web: { uri: `${REDIRECT_PREFIX}loopback`, title: "Loopback" } },
                      { web: { uri: `${REDIRECT_PREFIX}metadata`, title: "Metadata" } },
                      { web: { uri: `${REDIRECT_PREFIX}file`, title: "File" } },
                      { web: { uri: `${REDIRECT_PREFIX}js`, title: "JavaScript" } },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        headCalls.push({ url, init });
        const location = targets.get(url);
        expect(location).toBeDefined();
        return new Response(null, { status: 302, headers: { Location: location! } });
      },
      async (execute) => {
        const result = await execute({ query: "redirect safety" });
        const text = result.content[0].text as string;
        expect(result.details.sourceCount).toBe(1);
        expect(text).toContain("Summary body.");
        expect(text).toContain("- [Safe Doc](https://example.com/article)");
        for (const forbidden of [
          "Loopback",
          "Metadata",
          "File",
          "JavaScript",
          "127.0.0.1",
          "169.254.169.254",
          "file://",
          "javascript:",
          REDIRECT_PREFIX,
        ]) {
          expect(text).not.toContain(forbidden);
        }
      },
    );

    expect(headCalls).toHaveLength(targets.size);
    for (const call of headCalls) {
      expect(call.init?.method).toBe("HEAD");
      expect(call.init?.redirect).toBe("manual");
      expect(new Headers(call.init?.headers).get("x-goog-api-key")).toBeNull();
    }
  });

  test("cancels stream and fails when response body exceeds 2 MiB cap", async () => {
    const chunkSize = 512 * 1024;
    const maxChunks = 20;
    const chunk = new Uint8Array(chunkSize);
    let pulls = 0;
    let cancelCalls = 0;

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls > maxChunks) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelCalls += 1;
        },
      },
      { highWaterMark: 0 },
    );

    await withWebSearch(
      async () =>
        new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } }),
      async (execute) => {
        let caught: Error | undefined;
        try {
          await execute({ query: "oversized response" });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).toBeDefined();
        expect(caught!.message).toBe(
          `web_search request failed: response exceeded ${MAX_PROVIDER_RESPONSE_BYTES} byte limit`,
        );
      },
    );

    expect(pulls).toBe(5);
    expect(cancelCalls).toBe(1);
  });
});
