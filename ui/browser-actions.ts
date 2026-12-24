import { parseAllowedExternalUrl } from "../shared/client";

export const EXTERNAL_URL_SCHEME_STORAGE_KEY = "door.externalUrlScheme";
const VALID_CUSTOM_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;
const RESERVED_SCHEMES = new Set([
  "http",
  "https",
  "mailto",
  "javascript",
  "data",
  "blob",
  "file",
  "about",
  "vbscript",
]);

export function parseExternalUrlScheme(raw: string | null | undefined): string | undefined {
  const normalized = raw?.trim().replace(/:$/, "").toLowerCase();
  if (!normalized || !VALID_CUSTOM_SCHEME_RE.test(normalized) || RESERVED_SCHEMES.has(normalized)) {
    return undefined;
  }
  return normalized;
}

export function getExternalUrlScheme(): string | undefined {
  try {
    return parseExternalUrlScheme(localStorage.getItem(EXTERNAL_URL_SCHEME_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

export function applyExternalUrlSchemeFromLocation(): void {
  try {
    const url = new URL(location.href);
    if (!url.searchParams.has("external_url_scheme")) return;
    const raw = url.searchParams.get("external_url_scheme")?.trim() ?? "";
    const lowered = raw.toLowerCase();
    if (!raw || lowered === "off" || lowered === "none") {
      localStorage.removeItem(EXTERNAL_URL_SCHEME_STORAGE_KEY);
    } else {
      const scheme = parseExternalUrlScheme(raw);
      if (scheme) localStorage.setItem(EXTERNAL_URL_SCHEME_STORAGE_KEY, scheme);
    }
    url.searchParams.delete("external_url_scheme");
    history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    /* Ignore storage or history restrictions. */
  }
}

export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to legacy copy */
    }
  }

  let field: HTMLTextAreaElement | undefined;
  const previous = document.activeElement;
  try {
    field = document.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.tabIndex = -1;
    field.style.position = "fixed";
    field.style.insetBlockStart = "0";
    field.style.opacity = "0";
    document.body.append(field);
    field.focus({ preventScroll: true });
    field.select();
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    field?.remove();
    if (previous instanceof HTMLElement) {
      try {
        previous.focus({ preventScroll: true });
      } catch {
        /* ignore focus restore failure */
      }
    }
  }
}

export function saveMarkdown(text: string): void {
  const href = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = "door-answer.md";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export function openExternalUrl(href: string): void {
  const url = parseAllowedExternalUrl(href);
  if (!url) return;
  if (url.protocol === "mailto:") {
    location.assign(url.href);
    return;
  }
  const customScheme = getExternalUrlScheme();
  const isSameOrigin = typeof location !== "undefined" && url.origin === location.origin;
  if (customScheme && !isSameOrigin && (url.protocol === "http:" || url.protocol === "https:")) {
    location.assign(`${customScheme}:${url.href}`);
    return;
  }
  window.open(url.href, "_blank", "noopener,noreferrer");
}
