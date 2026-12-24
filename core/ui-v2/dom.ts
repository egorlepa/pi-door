const SVG_NS = "http://www.w3.org/2000/svg";

export const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err);

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

export function readStoredList(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  } catch { return []; }
}

export function readStoredString(key: string): string | undefined {
  try { return localStorage.getItem(key)?.trim() || undefined; }
  catch { return undefined; }
}

export function writeStorage(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Storage can be blocked. */ }
}

export function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** "Group / folder" with the group in its own element, so a narrow header can hide it. */
export function setScopeText(node: HTMLElement, scope: string): void {
  if (node.textContent === scope) return;
  const cut = scope.lastIndexOf(" / ");
  if (cut < 0) node.textContent = scope;
  else node.replaceChildren(createEl("span", "top-bar-scope-group", scope.slice(0, cut + 3)), scope.slice(cut + 3));
}

export function createSvg(paths: string[], size: number, strokeWidth = "1.35", className?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  const attrs: [string, string][] = [["width", String(size)], ["height", String(size)], ["viewBox", "0 0 16 16"], ["fill", "none"], ["aria-hidden", "true"]];
  if (className) attrs.unshift(["class", className]);
  for (const [k, v] of attrs) svg.setAttribute(k, v);
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, "path");
    for (const [k, v] of [["d", d], ["stroke", "currentColor"], ["stroke-width", strokeWidth], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]] as const) {
      p.setAttribute(k, v);
    }
    svg.append(p);
  }
  return svg;
}

export const createCheckIcon = (className: string): SVGSVGElement =>
  createSvg(["M3.5 8.5L6.5 11.5L12.5 4.5"], 13, "1.7", className);
