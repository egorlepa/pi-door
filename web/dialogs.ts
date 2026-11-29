import type { DialogResponse, SessionDialog } from "../vscode/src/protocol";

export function browserDialogs(send: (id: string, response: DialogResponse) => void) {
  const pending = new Map<string, SessionDialog>();
  let active: { id: string; element: HTMLDialogElement } | undefined;

  function show(): void {
    if (active) return;
    const dialog = pending.values().next().value;
    if (!dialog) return;
    const element = document.createElement("dialog");
    element.className = "session-dialog";
    const form = document.createElement("form");
    const heading = document.createElement("h2");
    heading.textContent = dialog.title;
    form.append(heading);
    if (dialog.message) {
      const message = document.createElement("p");
      message.textContent = dialog.message;
      form.append(message);
    }
    const dismiss = () => send(dialog.id, { cancelled: true });
    const buttons = document.createElement("footer");
    function button(label: string, action: () => void): void {
      const control = document.createElement("button");
      control.type = "button";
      control.textContent = label;
      control.addEventListener("click", action);
      buttons.append(control);
    }
    button("Cancel", dismiss);
    element.addEventListener("cancel", (event) => { event.preventDefault(); dismiss(); });
    form.addEventListener("submit", (event) => event.preventDefault());
    if (dialog.method === "confirm") {
      button("No", () => send(dialog.id, { confirmed: false }));
      button("Yes", () => send(dialog.id, { confirmed: true }));
    } else {
      let field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      if (dialog.method === "select") {
        field = document.createElement("select");
        for (const value of dialog.options ?? []) field.append(new Option(value, value));
      } else if (dialog.method === "editor") {
        field = document.createElement("textarea");
        field.value = dialog.prefill ?? "";
      } else {
        field = document.createElement("input");
        field.placeholder = dialog.placeholder ?? "";
      }
      field.setAttribute("aria-label", dialog.title);
      form.append(field);
      const accept = () => send(dialog.id, { value: field.value });
      button("OK", accept);
      form.addEventListener("submit", accept);
    }
    form.append(buttons);
    element.append(form);
    document.body.append(element);
    active = { id: dialog.id, element };
    element.showModal();
  }

  return {
    open(dialog: SessionDialog) { pending.set(dialog.id, dialog); show(); },
    close(id: string) {
      pending.delete(id);
      if (active?.id === id) { active.element.remove(); active = undefined; }
      show();
    },
    reset() { pending.clear(); active?.element.remove(); active = undefined; },
  };
}
