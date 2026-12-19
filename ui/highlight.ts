import type { LanguageFn } from "highlight.js";
import hljs from "highlight.js/lib/core";

const HTML_ESCAPE: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (raw: string): string => raw.replace(/[&<>"']/g, (c) => HTML_ESCAPE[c]);

const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
  xml: () => import("highlight.js/lib/languages/xml"),
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  diff: () => import("highlight.js/lib/languages/diff"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  perl: () => import("highlight.js/lib/languages/perl"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  php: () => import("highlight.js/lib/languages/php"),
  "php-template": () => import("highlight.js/lib/languages/php-template"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
  python: () => import("highlight.js/lib/languages/python"),
  "python-repl": () => import("highlight.js/lib/languages/python-repl"),
  r: () => import("highlight.js/lib/languages/r"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"),
  wasm: () => import("highlight.js/lib/languages/wasm"),
};

const LANGUAGE_ALIASES: Record<string, string> = {};
for (const entry of [
  "xml:html xhtml rss atom xjb xsd xsl plist wsf svg", "bash:sh zsh",
  "cpp:cc c++ h++ hpp h hh hxx cxx", "csharp:cs c#", "markdown:md mkdown mkd", "diff:patch",
  "ruby:rb gemspec podspec thor irb", "go:golang", "graphql:gql", "ini:toml", "java:jsp",
  "javascript:js jsx mjs cjs", "json:jsonc json5", "kotlin:kt kts ktm ktx", "lua:pluto",
  "makefile:mk mak make", "perl:pl pm", "objectivec:mm objc obj-c obj-c++ objective-c++",
  "plaintext:text txt", "python:py gyp ipython", "python-repl:pycon", "rust:rs",
  "shell:console shellsession", "yaml:yml", "typescript:ts tsx mts cts", "vbnet:vb",
]) {
  const [target, list] = entry.split(":");
  for (const alias of list.split(" ")) LANGUAGE_ALIASES[alias] = target;
}

export function resolveLanguage(raw: string): string | undefined {
  const lower = raw.toLowerCase();
  if (Object.hasOwn(LANGUAGE_LOADERS, lower)) return lower;
  return Object.hasOwn(LANGUAGE_ALIASES, lower) ? LANGUAGE_ALIASES[lower] : undefined;
}

export const isLanguageLoaded = (canonical: string): boolean => Boolean(hljs.getLanguage(canonical));

const LANGUAGE_RETRY_COOLDOWN_MS = 30_000;
const languagePromises = new Map<string, Promise<boolean>>();
const languageFailedAt = new Map<string, number>();
const languageListeners = new Map<string, Set<() => void>>();

export function subscribeLanguage(lang: string, listener: () => void): () => void {
  let set = languageListeners.get(lang);
  if (!set) languageListeners.set(lang, set = new Set());
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (set!.size === 0) languageListeners.delete(lang);
  };
}

export function ensureLanguage(lang: string): void {
  if (hljs.getLanguage(lang) || languagePromises.has(lang)) return;
  const failedAt = languageFailedAt.get(lang);
  if (failedAt !== undefined && Date.now() - failedAt < LANGUAGE_RETRY_COOLDOWN_MS) return;
  const loader = Object.hasOwn(LANGUAGE_LOADERS, lang) ? LANGUAGE_LOADERS[lang] : undefined;
  if (!loader) return;
  const promise = loader()
    .then((mod) => {
      languageFailedAt.delete(lang);
      if (!hljs.getLanguage(lang)) hljs.registerLanguage(lang, mod.default ?? (mod as unknown as LanguageFn));
      const listeners = languageListeners.get(lang);
      if (listeners) {
        languageListeners.delete(lang);
        for (const listener of listeners) listener();
      }
      return true;
    })
    .catch(() => {
      languagePromises.delete(lang);
      languageFailedAt.set(lang, Date.now());
      return false;
    });
  languagePromises.set(lang, promise);
}

const HIGHLIGHT_CACHE_LIMIT = 256;
const HIGHLIGHT_CACHE_CHAR_LIMIT = 4_000_000;
const highlightCache = new Map<string, string>();
let highlightCacheChars = 0;

export function highlightCached(text: string, canonical: string): string {
  const key = `${canonical}\0${text}`;
  const cached = highlightCache.get(key);
  if (cached !== undefined) {
    highlightCache.delete(key);
    highlightCache.set(key, cached);
    return cached;
  }
  const value = hljs.highlight(text, { language: canonical, ignoreIllegals: true }).value;
  const entryChars = key.length + value.length;
  while (
    highlightCache.size > 0 &&
    (highlightCache.size >= HIGHLIGHT_CACHE_LIMIT || highlightCacheChars + entryChars > HIGHLIGHT_CACHE_CHAR_LIMIT)
  ) {
    const oldest = highlightCache.keys().next().value;
    if (oldest === undefined) break;
    const oldestVal = highlightCache.get(oldest);
    highlightCache.delete(oldest);
    highlightCacheChars -= oldest.length + (oldestVal?.length ?? 0);
  }
  if (entryChars <= HIGHLIGHT_CACHE_CHAR_LIMIT) {
    highlightCache.set(key, value);
    highlightCacheChars += entryChars;
  }
  return value;
}

const SPAN_TAG_RE = /<span\b[^>]*>|<\/span>/g;

/**
 * Splits highlight.js HTML into per-line fragments while balancing open <span> tags
 * across line breaks so each line can be rendered in its own DOM row safely.
 */
export function splitHighlightedLines(html: string): string[] {
  const rawLines = html.split("\n");
  const openTags: string[] = [];
  const result = new Array<string>(rawLines.length);
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const prefix = openTags.join("");
    SPAN_TAG_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SPAN_TAG_RE.exec(raw)) !== null) {
      if (match[0] === "</span>") openTags.pop();
      else openTags.push(match[0]);
    }
    const suffix = openTags.length > 0 ? "</span>".repeat(openTags.length) : "";
    result[i] = prefix + raw + suffix;
  }
  return result;
}
