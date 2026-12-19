import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TOOL_NAME = "web_search";
const CONFIG_FILENAME = "web-search.json";
const PROMPT_FILENAME = "web-search.md";
const DEFAULT_PROVIDER = "gemini";
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GEMINI_API_KEY_ENV = "GEMINI_API_KEY";
const DEFAULT_GEMINI_THINKING_LEVEL: GeminiThinkingLevel = "minimal";
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_REDIRECT_TIMEOUT_MS = 4_000;
const DEFAULT_MAX_REDIRECT_RESOLVES = 12;
const REDIRECT_PREFIX = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;
const VALID_THINKING_LEVELS = new Set<GeminiThinkingLevel>(["minimal", "low", "medium", "high"]);

const DEFAULT_SYSTEM_PROMPT =
  "You are a search engine bot. You will be given a query from a user. Your task is to search the web for relevant information that will help the user. You MUST perform a web search. Do not respond or interact with the user, please respond as if they typed the query into a search bar.";
const DEFAULT_SYSTEM_HINT =
  "Use `web_search` early for public external facts, especially anything recent or changing.";

type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high";

interface WebSearchConfig {
  provider?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  model?: string;
  thinkingLevel?: GeminiThinkingLevel;
  timeoutMs?: number;
  resolveRedirects?: boolean;
  redirectTimeoutMs?: number;
  maxRedirectResolves?: number;
  systemHint?: string | false;
}

interface WebSearchSource { title: string; url: string; }

interface GenerateContentResponse {
  modelVersion?: string;
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    groundingMetadata?: {
      webSearchQueries?: string[];
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { code?: number; message?: string; status?: string };
}

function readConfig(): WebSearchConfig {
  const cfgPath = path.join(getAgentDir(), CONFIG_FILENAME);
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as WebSearchConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Invalid ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readSystemPrompt(): string {
  try {
    return fs.readFileSync(path.join(getAgentDir(), PROMPT_FILENAME), "utf8").trim() || DEFAULT_SYSTEM_PROMPT;
  } catch {
    return DEFAULT_SYSTEM_PROMPT;
  }
}

function resolveApiKey(config: WebSearchConfig): string {
  const envName = typeof config.apiKeyEnv === "string" && config.apiKeyEnv.trim() ? config.apiKeyEnv.trim() : DEFAULT_GEMINI_API_KEY_ENV;
  const fromConfig = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  if (fromConfig) return fromConfig;
  const fromEnv = (process.env[envName] ?? "").trim();
  if (fromEnv) return fromEnv;
  throw new Error(`Missing API key for web_search. Set ${envName} or add "apiKey" to ${path.join(getAgentDir(), CONFIG_FILENAME)}.`);
}

const positiveInt = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

const normalizeDomain = (domain?: string) =>
  domain?.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "") || undefined;

const createTimeoutSignal = (parent: AbortSignal | undefined, timeoutMs: number): AbortSignal => {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
};

const sanitizeDiagnostic = (text: string, maxChars = 300) =>
  text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars);

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.includes(":")) {
    return (
      host === "::1" || host === "::" ||
      host.startsWith("fc") || host.startsWith("fd") ||
      host.startsWith("fe80:") || host.startsWith("::ffff:")
    );
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) || (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
  );
}

function isSafePublicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username && !parsed.password && !isPrivateOrLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`response exceeded ${maxBytes} byte limit`);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string | undefined): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

async function resolveRedirectUrl(uri: string, timeoutMs: number, parentSignal?: AbortSignal): Promise<string | null> {
  if (!isSafePublicUrl(uri)) return null;
  if (!uri.startsWith(REDIRECT_PREFIX)) return uri;
  try {
    const res = await fetch(uri, {
      method: "HEAD", redirect: "manual", signal: createTimeoutSignal(parentSignal, timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      if (location) return isSafePublicUrl(location) ? location : null;
    }
  } catch { /* keep original Google redirect URI if probe fails or times out */ }
  return uri;
}

async function collectSources(
  rawSources: WebSearchSource[], resolveRedirects: boolean, redirectTimeoutMs: number, maxRedirectResolves: number, signal?: AbortSignal,
): Promise<WebSearchSource[]> {
  const uniqueRaw = uniqueBy(rawSources, (s) => s.url);
  if (uniqueRaw.length === 0) return [];
  const resolved = resolveRedirects
    ? await Promise.all(uniqueRaw.map(async (entry, idx) => {
        if (idx >= maxRedirectResolves) return isSafePublicUrl(entry.url) ? entry : null;
        const url = await resolveRedirectUrl(entry.url, redirectTimeoutMs, signal);
        return url ? { title: entry.title, url } : null;
      }))
    : uniqueRaw.filter((entry) => isSafePublicUrl(entry.url));
  return uniqueBy(resolved.filter((e): e is WebSearchSource => e !== null), (s) => s.url);
}

async function searchWithGemini(query: string, domain: string | undefined, config: WebSearchConfig, signal?: AbortSignal) {
  const apiKey = resolveApiKey(config);
  const baseUrl = (config.baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  const model = config.model?.trim() || DEFAULT_GEMINI_MODEL;
  const thinkingLevel: GeminiThinkingLevel =
    typeof config.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(config.thinkingLevel)
      ? config.thinkingLevel
      : DEFAULT_GEMINI_THINKING_LEVEL;
  const timeoutMs = positiveInt(config.timeoutMs, DEFAULT_TIMEOUT_MS);
  const input = domain ? `${query}\n\nPrioritize results from domain: ${domain}` : query;
  const endpoint = `${baseUrl}/models/${model.split("/").map(encodeURIComponent).join("/")}:generateContent`;

  let rawText: string;
  let status: number;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "User-Agent": "pi-web-search", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: readSystemPrompt() }] },
        contents: [{ role: "user", parts: [{ text: input }] }],
        tools: [{ google_search: {} }],
        generationConfig: { thinkingConfig: { thinkingLevel } },
      }),
      signal: createTimeoutSignal(signal, timeoutMs),
    });
    status = res.status;
    rawText = await readBoundedText(res, MAX_PROVIDER_RESPONSE_BYTES);
  } catch (err) {
    if (signal?.aborted) throw new Error("web_search aborted.");
    const msg = err instanceof Error && err.name === "TimeoutError"
      ? `Timed out after ${timeoutMs}ms`
      : err instanceof Error ? err.message : String(err);
    throw new Error(`web_search request failed: ${msg}`);
  }

  if (status < 200 || status >= 300) {
    let msg = rawText;
    try {
      const errData = JSON.parse(rawText) as { error?: { message?: string } };
      if (errData?.error?.message) msg = errData.error.message;
    } catch { /* non-JSON error body */ }
    throw new Error(`web_search provider HTTP ${status}: ${sanitizeDiagnostic(msg)}`);
  }

  let data: GenerateContentResponse;
  try {
    data = JSON.parse(rawText) as GenerateContentResponse;
  } catch {
    throw new Error(`web_search received non-JSON response (HTTP ${status}): ${sanitizeDiagnostic(rawText)}`);
  }

  const candidate = data.candidates?.[0];
  let answer = "";
  for (const part of candidate?.content?.parts ?? []) {
    if (!part.thought && typeof part.text === "string") answer += part.text;
  }
  const gm = candidate?.groundingMetadata;
  const rawSources: WebSearchSource[] = [];
  for (const chunk of gm?.groundingChunks ?? []) {
    const url = chunk?.web?.uri?.trim();
    if (url) rawSources.push({ title: chunk?.web?.title?.trim() || url, url });
  }
  const sources = await collectSources(
    rawSources,
    config.resolveRedirects !== false,
    positiveInt(config.redirectTimeoutMs, DEFAULT_REDIRECT_TIMEOUT_MS),
    positiveInt(config.maxRedirectResolves, DEFAULT_MAX_REDIRECT_RESOLVES),
    signal,
  );
  const queries = uniqueBy(
    (gm?.webSearchQueries ?? []).filter((q): q is string => typeof q === "string").map((q) => q.trim()),
    (q) => q,
  );

  return {
    answer: answer.trim(),
    sources,
    details: {
      provider: "gemini",
      model: data.modelVersion ?? model,
      thinkingLevel,
      queries,
      sourceCount: sources.length,
      usage: data.usageMetadata,
    },
  };
}

function formatResult(answer: string, sources: WebSearchSource[]): string {
  const body = answer || "No search results returned.";
  if (sources.length === 0) return body;
  const lines = sources.map((s) => {
    const label = s.title.replace(/[\r\n]+/g, " ").replace(/([\\\[\]])/g, "\\$1").trim() || "source";
    return `- [${label}](${encodeURI(s.url)})`;
  });
  return `${body}\n\nSources:\n${lines.join("\n")}`;
}

function resolveSystemHint(): string | null {
  let config: WebSearchConfig;
  try { config = readConfig(); } catch { return DEFAULT_SYSTEM_HINT; }
  if (config.systemHint === false) return null;
  return typeof config.systemHint === "string" ? config.systemHint.trim() || null : DEFAULT_SYSTEM_HINT;
}

export default function webSearchExtension(pi: ExtensionAPI) {
  let cachedSystemHint: string | null | undefined;
  pi.on("session_start", () => { cachedSystemHint = undefined; });

  pi.on("before_agent_start", (event) => {
    if (cachedSystemHint === undefined) cachedSystemHint = resolveSystemHint();
    const active = pi.getActiveTools();
    if (cachedSystemHint && (active.includes(TOOL_NAME) || active.includes("tool_search"))) {
      event.systemPromptOptions.sections.web_search = cachedSystemHint;
    } else {
      delete event.systemPromptOptions.sections.web_search;
    }
  });

  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_NAME,
    description:
      "Performs a web search for a given query. Returns a summary of relevant information with URL citations.",
    exposure: "deferred",
    executionMode: "parallel",
    parameters: Type.Object({
      query: Type.String({
        description: "Search query",
      }),
      domain: Type.Optional(
        Type.String({
          description: "Optional domain to recommend the search prioritize",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const query = params.query.trim();
      if (!query) throw new Error("web_search requires a non-empty query.");
      const config = readConfig();
      const providerName = (config.provider?.trim() || DEFAULT_PROVIDER).toLowerCase();
      if (providerName !== DEFAULT_PROVIDER) {
        throw new Error(`Unknown web_search provider "${providerName}". Available providers: ${DEFAULT_PROVIDER}.`);
      }
      const result = await searchWithGemini(query, normalizeDomain(params.domain), config, signal);
      return {
        content: [{ type: "text", text: formatResult(result.answer, result.sources) }],
        details: { ...result.details, outputMimeType: "text/markdown" },
      };
    },
  });
}
