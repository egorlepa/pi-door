import { isAllowedExternalUrl } from "../shared/client";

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
  anchor.download = "pi-answer.md";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

export function openExternalUrl(href: string): void {
  const trimmed = href.trim();
  if (!isAllowedExternalUrl(trimmed)) return;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return;
  }
  if (url.protocol === "mailto:") {
    location.assign(url.href);
  } else {
    window.open(url.href, "_blank", "noopener,noreferrer");
  }
}
