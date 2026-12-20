import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

interface BiDiResponse {
  id: number;
  error?: string;
  message?: string;
  result?: any;
}

export async function waitFor<T>(
  operation: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 8_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await operation();
    if (value !== undefined) return value;
    await Bun.sleep(intervalMs);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}.`);
}

export function writeArchivedSessionFixture(stateDir: string, id: string, cwd: string, assistantText: string): void {
  const sessDir = join(stateDir, id);
  mkdirSync(sessDir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(sessDir, "session.json"), JSON.stringify({ id, cwd, createdAt: now }));
  const jsonl = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(now).toISOString(), cwd }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: new Date(now + 1).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: assistantText }],
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: now + 1,
      },
    }),
    JSON.stringify({
      type: "custom",
      customType: "pi-door:lifecycle",
      id: "lc1",
      parentId: "m1",
      timestamp: new Date(now + 2).toISOString(),
      data: { lifecycle: "archived" },
    }),
  ].join("\n") + "\n";
  writeFileSync(join(sessDir, `2026-12-19T12-00-00-000Z_${id}.jsonl`), jsonl, "utf8");
}

export async function startFirefox(directory: string) {
  const profile = join(directory, "firefox");
  await mkdir(profile);
  const logPath = join(profile, "launch.log");
  const firefox = Bun.spawn(["firefox", "--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0"], {
    stdout: "ignore", stderr: Bun.file(logPath),
  });
  let socket: WebSocket | undefined;
  const close = async () => {
    socket?.close();
    firefox.kill();
    await firefox.exited;
  };
  try {
    const address = await waitFor(async () => /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(await readFile(logPath, "utf8"))?.[1], "Firefox BiDi");
    const ws = socket = new WebSocket(`${address}/session`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    let nextId = 0;
    const requests = new Map<number, (response: BiDiResponse) => void>();
    ws.addEventListener("message", ({ data }) => {
      const response = JSON.parse(String(data)) as BiDiResponse;
      requests.get(response.id)?.(response);
    });
    const command = (method: string, params: object): Promise<any> => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timeout = setTimeout(() => { requests.delete(id); reject(new Error(`Firefox timed out on ${method}.`)); }, 8_000);
      requests.set(id, (response) => {
        clearTimeout(timeout);
        requests.delete(id);
        if (response.error) reject(new Error(`${method}: ${response.message}`));
        else resolve(response.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await command("session.new", { capabilities: {} });
    return {
      async tab(viewport = { width: 390, height: 700 }) {
        const { context } = await command("browsingContext.create", { type: "tab" });
        await command("browsingContext.setViewport", { context, viewport });
        const evaluate = async <T>(expression: string): Promise<T> => {
          const result = await command("script.evaluate", { expression, target: { context }, awaitPromise: true });
          if (result.type !== "success") throw new Error(result.exceptionDetails?.text ?? "Firefox script failed.");
          return result.result.value as T;
        };
        return {
          navigate: (url: URL | string) => command("browsingContext.navigate", { context, url: String(url), wait: "complete" }),
          close: () => command("browsingContext.close", { context }),
          evaluate,
          waitBool: (expression: string, label: string, timeoutMs = 8_000) =>
            waitFor(async () => (await evaluate<boolean>(expression)) ? true : undefined, label, timeoutMs),
        };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
