export function attachLightDismissFallback(dialog: HTMLDialogElement, onDismiss?: () => void): () => void {
  if (typeof HTMLDialogElement === "undefined" || "closedBy" in HTMLDialogElement.prototype) {
    return () => {};
  }
  let downOutside = false;
  const isOutside = (ev: PointerEvent): boolean => {
    if (ev.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      ev.clientX < rect.left
      || ev.clientX > rect.right
      || ev.clientY < rect.top
      || ev.clientY > rect.bottom
    );
  };
  const onPointerDown = (ev: PointerEvent) => {
    downOutside = isOutside(ev);
  };
  const onPointerUp = (ev: PointerEvent) => {
    const shouldClose = downOutside && isOutside(ev);
    downOutside = false;
    if (!shouldClose) return;
    if (onDismiss) onDismiss();
    else dialog.close();
  };
  const onPointerCancel = () => {
    downOutside = false;
  };
  dialog.addEventListener("pointerdown", onPointerDown);
  dialog.addEventListener("pointerup", onPointerUp);
  dialog.addEventListener("pointercancel", onPointerCancel);
  return () => {
    dialog.removeEventListener("pointerdown", onPointerDown);
    dialog.removeEventListener("pointerup", onPointerUp);
    dialog.removeEventListener("pointercancel", onPointerCancel);
  };
}
