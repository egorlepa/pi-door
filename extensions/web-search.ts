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

interface WebSearchRequest {
  query: string;
  domain?: string;
}

interface WebSearchSource {
  title: string;
  url: string;
}

interface WebSearchResult {
  answer: string;
  sources: WebSearchSource[];
  details?: Record<string, unknown>;
}

type SearchProvider = (
  req: WebSearchRequest,
  config: WebSearchConfig,
  signal?: AbortSignal,
) => Promise<WebSearchResult>;

interface GenerateContentResponse {
  modelVersion?: string;
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
      }>;
    };
    groundingMetadata?: {
      webSearchQueries?: string[];
      groundingChunks?: Array<{
        web?: {
          uri?: string;
          title?: string;
        };
      }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

function readConfig(): WebSearchConfig {
  const cfgPath = path.join(getAgentDir(), CONFIG_FILENAME);
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as WebSearchConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    throw new Error(`Invalid ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readSystemPrompt(): string {
  const promptPath = path.join(getAgentDir(), PROMPT_FILENAME);
  if (!fs.existsSync(promptPath)) return DEFAULT_SYSTEM_PROMPT;
  try {
    const text = fs.readFileSync(promptPath, "utf8").trim();
    return text || DEFAULT_SYSTEM_PROMPT;
  } catch {
    return DEFAULT_SYSTEM_PROMPT;
  }
}

function resolveApiKey(config: WebSearchConfig, defaultEnv: string): string {
  const envName =
    typeof config.apiKeyEnv === "string" && config.apiKeyEnv.trim()
      ? config.apiKeyEnv.trim()
      : defaultEnv;
  const fromConfig = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  if (fromConfig) return fromConfig;
  const fromEnv = (process.env[envName] ?? "").trim();
  if (fromEnv) return fromEnv;
  throw new Error(
    `Missing API key for web_search. Set ${envName} or add "apiKey" to ${path.join(getAgentDir(), CONFIG_FILENAME)}.`,
  );
}

function normalizeThinkingLevel(value: unknown, fallback: GeminiThinkingLevel): GeminiThinkingLevel {
  if (typeof value === "string" && VALID_THINKING_LEVELS.has(value as GeminiThinkingLevel)) {
    return value as GeminiThinkingLevel;
  }
  return fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function normalizeDomain(domain?: string): string | undefined {
  const cleaned = domain
    ?.trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "");
  return cleaned || undefined;
}

function encodeModelPath(model: string): string {
  return model
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function createTimeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onParentAbort = () => {
    controller.abort(parent?.reason);
  };

  if (parent) {
    if (parent.aborted) {
      clearTimeout(timer);
      controller.abort(parent.reason);
    } else {
      parent.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  if (host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:") || host.startsWith("::ffff:")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function isSafePublicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`response exceeded ${maxBytes} byte limit`);
    }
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

function sanitizeDiagnostic(text: string, maxChars = 300): string {
  return text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

async function resolveRedirectUrl(
  uri: string,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<string | null> {
  if (!uri.startsWith(REDIRECT_PREFIX)) return isSafePublicUrl(uri) ? uri : null;
  const { signal, cleanup } = createTimeoutSignal(parentSignal, timeoutMs);
  try {
    const res = await fetch(uri, {
      method: "HEAD",
      redirect: "manual",
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      if (location) {
        return isSafePublicUrl(location) ? location : null;
      }
    }
  } catch {
    // Keep original Google redirect URI if probe fails or times out.
  } finally {
    cleanup();
  }
  return isSafePublicUrl(uri) ? uri : null;
}

async function collectSources(
  rawSources: WebSearchSource[],
  resolveRedirects: boolean,
  redirectTimeoutMs: number,
  maxRedirectResolves: number,
  signal?: AbortSignal,
): Promise<WebSearchSource[]> {
  if (rawSources.length === 0) return [];

  const uniqueRaw: WebSearchSource[] = [];
  const seenRaw = new Set<string>();
  for (const item of rawSources) {
    if (!item.url || seenRaw.has(item.url)) continue;
    seenRaw.add(item.url);
    uniqueRaw.push(item);
  }

  const resolvedEntries = resolveRedirects
    ? await Promise.all(
        uniqueRaw.map(async (entry, idx) => {
          if (idx >= maxRedirectResolves) {
            return isSafePublicUrl(entry.url) ? entry : null;
          }
          const url = await resolveRedirectUrl(entry.url, redirectTimeoutMs, signal);
          return url ? { title: entry.title, url } : null;
        }),
      )
    : uniqueRaw.filter((entry) => isSafePublicUrl(entry.url));

  const deduped: WebSearchSource[] = [];
  const seenFinal = new Set<string>();
  for (const entry of resolvedEntries) {
    if (!entry || seenFinal.has(entry.url)) continue;
    seenFinal.add(entry.url);
    deduped.push(entry);
  }
  return deduped;
}

const searchWithGemini: SearchProvider = async (req, config, signal) => {
  const apiKey = resolveApiKey(config, DEFAULT_GEMINI_API_KEY_ENV);
  const baseUrl = (config.baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  const model = config.model?.trim() || DEFAULT_GEMINI_MODEL;
  const thinkingLevel = normalizeThinkingLevel(config.thinkingLevel, DEFAULT_GEMINI_THINKING_LEVEL);
  const timeoutMs = positiveInt(config.timeoutMs, DEFAULT_TIMEOUT_MS);
  const resolveRedirects = config.resolveRedirects !== false;
  const redirectTimeoutMs = positiveInt(config.redirectTimeoutMs, DEFAULT_REDIRECT_TIMEOUT_MS);
  const maxRedirectResolves = positiveInt(config.maxRedirectResolves, DEFAULT_MAX_REDIRECT_RESOLVES);

  const systemPrompt = readSystemPrompt();
  const input = req.domain
    ? `${req.query}\n\nPrioritize results from domain: ${req.domain}`
    : req.query;

  const endpoint = `${baseUrl}/models/${encodeModelPath(model)}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts: [{ text: input }] }],
    tools: [{ google_search: {} }],
    generationConfig: {
      thinkingConfig: { thinkingLevel },
    },
  };

  const { signal: reqSignal, cleanup } = createTimeoutSignal(signal, timeoutMs);
  let rawText: string;
  let status: number;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "pi-web-search",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: reqSignal,
    });
    status = res.status;
    rawText = await readBoundedText(res, MAX_PROVIDER_RESPONSE_BYTES);
  } catch (err) {
    if (signal?.aborted) {
      throw new Error("web_search aborted.");
    }
    throw new Error(
      `web_search request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    cleanup();
  }

  let data: GenerateContentResponse;
  try {
    data = JSON.parse(rawText) as GenerateContentResponse;
  } catch {
    throw new Error(
      `web_search received non-JSON response (HTTP ${status}): ${sanitizeDiagnostic(rawText, 300)}`,
    );
  }

  if (status < 200 || status >= 300) {
    const msg = sanitizeDiagnostic(data?.error?.message || rawText, 300);
    throw new Error(`web_search provider HTTP ${status}: ${msg}`);
  }

  const candidate = data.candidates?.[0];
  const answer = (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();

  const gm = candidate?.groundingMetadata;
  const rawSources: WebSearchSource[] = [];
  for (const chunk of gm?.groundingChunks ?? []) {
    const url = chunk?.web?.uri?.trim();
    if (!url) continue;
    rawSources.push({ title: chunk?.web?.title?.trim() || url, url });
  }

  const sources = await collectSources(
    rawSources,
    resolveRedirects,
    redirectTimeoutMs,
    maxRedirectResolves,
    signal,
  );
  const queries = Array.from(
    new Set(
      (gm?.webSearchQueries ?? [])
        .map((q) => (typeof q === "string" ? q.trim() : ""))
        .filter(Boolean),
    ),
  );

  return {
    answer,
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
};

const PROVIDERS: Record<string, SearchProvider> = {
  gemini: searchWithGemini,
};

function escapeMarkdownLabel(label: string): string {
  return label.replace(/[\r\n]+/g, " ").replace(/([\\\[\]])/g, "\\$1").trim() || "source";
}

function formatResult(result: WebSearchResult): string {
  const answer = result.answer || "No search results returned.";
  if (result.sources.length === 0) return answer;
  const sourceLines = result.sources.map(
    (s) => `- [${escapeMarkdownLabel(s.title)}](${encodeURI(s.url)})`,
  );
  return `${answer}\n\nSources:\n${sourceLines.join("\n")}`;
}

function resolveSystemHint(): string | null {
  let config: WebSearchConfig;
  try {
    config = readConfig();
  } catch {
    return DEFAULT_SYSTEM_HINT;
  }
  if (config.systemHint === false) return null;
  if (typeof config.systemHint === "string") {
    const trimmed = config.systemHint.trim();
    return trimmed || null;
  }
  return DEFAULT_SYSTEM_HINT;
}

export default function webSearchExtension(pi: ExtensionAPI) {
  let cachedSystemHint: string | null | undefined;

  pi.on("session_start", () => {
    cachedSystemHint = undefined;
  });

  pi.on("before_agent_start", (event) => {
    if (cachedSystemHint === undefined) {
      cachedSystemHint = resolveSystemHint();
    }
    const activeTools = pi.getActiveTools();
    const canUseWebSearch = activeTools.includes(TOOL_NAME) || activeTools.includes("tool_search");
    if (cachedSystemHint && canUseWebSearch) {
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
      if (!query) {
        throw new Error("web_search requires a non-empty query.");
      }

      const config = readConfig();
      const providerName = (config.provider?.trim() || DEFAULT_PROVIDER).toLowerCase();
      const provider = PROVIDERS[providerName];
      if (!provider) {
        const available = Object.keys(PROVIDERS).join(", ");
        throw new Error(
          `Unknown web_search provider "${providerName}". Available providers: ${available}.`,
        );
      }

      const result = await provider(
        { query, domain: normalizeDomain(params.domain) },
        config,
        signal,
      );

      return {
        content: [{ type: "text", text: formatResult(result) }],
        details: { ...result.details, outputMimeType: "text/markdown" },
      };
    },
  });
}
