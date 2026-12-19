export function attachLightDismissFallback(dialog: HTMLDialogElement, onDismiss?: () => void): () => void {
  if (typeof HTMLDialogElement === "undefined" || "closedBy" in HTMLDialogElement.prototype) return () => {};
  let downOutside = false;
  const isOutside = (ev: PointerEvent) => {
    if (ev.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
  };
  const onPointerDown = (ev: PointerEvent) => { downOutside = isOutside(ev); };
  const onPointerUp = (ev: PointerEvent) => {
    const close = downOutside && isOutside(ev);
    downOutside = false;
    if (!close) return;
    if (onDismiss) onDismiss();
    else dialog.close();
  };
  const onPointerCancel = () => { downOutside = false; };
  dialog.addEventListener("pointerdown", onPointerDown);
  dialog.addEventListener("pointerup", onPointerUp);
  dialog.addEventListener("pointercancel", onPointerCancel);
  return () => {
    dialog.removeEventListener("pointerdown", onPointerDown);
    dialog.removeEventListener("pointerup", onPointerUp);
    dialog.removeEventListener("pointercancel", onPointerCancel);
  };
}
