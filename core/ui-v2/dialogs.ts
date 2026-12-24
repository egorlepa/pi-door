import type { DialogResponse, SessionDialog } from "../../shared/protocol";
import { createEl } from "./dom";

export function browserDialogs(send: (id: string, response: DialogResponse) => void | Promise<unknown>) {
  const pending = new Map<string, SessionDialog>();
  let active: { id: string; element: HTMLDialogElement } | undefined;

  function clearActive(id: string): void {
    pending.delete(id);
    if (active?.id === id) {
      const { element } = active;
      active = undefined;
      element.remove();
    }
    show();
  }

  function show(): void {
    if (active) return;
    const dialog = pending.values().next().value;
    if (!dialog) return;
    const element = createEl("dialog", "session-dialog");
    element.setAttribute("closedby", "none");
    const form = createEl("form");
    const heading = createEl("h1", undefined, dialog.title);
    heading.id = `session-dialog-title-${dialog.id}`;
    element.setAttribute("aria-labelledby", heading.id);
    form.append(heading);
    const messageText = dialog.kind === "confirm"
      ? dialog.message
      : dialog.kind === "oauth"
        ? `Open the authorization page for ${dialog.serverName}. This dialog closes automatically once login completes.`
        : undefined;
    if (messageText) form.append(createEl("p", undefined, messageText));

    let settled = false;
    const controls: HTMLButtonElement[] = [];
    const respond = (response: DialogResponse) => {
      if (settled) return;
      settled = true;
      for (const control of controls) control.disabled = true;
      try {
        void Promise.resolve(send(dialog.id, response)).catch(() => {
          clearActive(dialog.id);
        });
      } catch {
        clearActive(dialog.id);
      }
    };

    const dismiss = () => respond({ kind: "cancelled" });
    const buttons = createEl("footer");
    function button(label: string, action: () => void, primary = false): HTMLButtonElement {
      const control = Object.assign(createEl("button", primary ? "btn btn-primary" : "btn", label), { type: "button" as const });
      control.addEventListener("click", action);
      controls.push(control);
      buttons.append(control);
      return control;
    }
    const cancelBtn = button("Cancel", dismiss);
    if (dialog.kind === "confirm") cancelBtn.autofocus = true;
    element.addEventListener("cancel", (event) => { event.preventDefault(); dismiss(); });
    element.addEventListener("close", () => {
      if (active?.id === dialog.id) {
        active = undefined;
        element.remove();
        if (!settled) dismiss();
        show();
      }
    });
    let accept: (() => void) | undefined;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      accept?.();
    });
    if (dialog.kind === "oauth") {
      let safeHref: string | null = null;
      try {
        const parsed = new URL(dialog.url);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") safeHref = parsed.href;
      } catch { /* ignore invalid URL */ }
      if (safeHref) {
        const link = Object.assign(createEl("a", "btn btn-primary", "Open authorization page"), {
          href: safeHref,
          target: "_blank",
          rel: "noopener noreferrer",
          autofocus: true,
        });
        buttons.append(link);
      } else {
        cancelBtn.autofocus = true;
      }
    } else if (dialog.kind === "confirm") {
      button("No", () => respond({ kind: "confirm", confirmed: false }));
      button("Yes", () => respond({ kind: "confirm", confirmed: true }), true);
    } else {
      let field: HTMLInputElement | HTMLSelectElement;
      if (dialog.kind === "select") {
        field = createEl("select", "field");
        for (const value of dialog.options) field.append(new Option(value, value));
      } else {
        field = createEl("input", "field");
        field.placeholder = dialog.placeholder ?? "";
      }
      field.autofocus = true;
      field.setAttribute("aria-label", dialog.title);
      form.append(field);
      accept = () => respond({ kind: dialog.kind, value: field.value });
      button("OK", accept, true);
    }
    form.append(buttons);
    element.append(form);
    document.body.append(element);
    active = { id: dialog.id, element };
    element.showModal();
  }

  return {
    open(dialog: SessionDialog) { pending.set(dialog.id, dialog); show(); },
    close(id: string) { clearActive(id); },
    reset() {
      pending.clear();
      const current = active;
      active = undefined;
      current?.element.remove();
    },
  };
}
