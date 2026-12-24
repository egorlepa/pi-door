/* Motion of the live feed. Only what arrives while you watch moves: `data-live` appears on the feed shortly after it
   is shown, so opened history, scrollback and restored views stay still. The entry of a step itself is in app.css. */

const GLIDE_TAU_MS = 85;
const TAIL_MAX_PX = 45;
const LIVE_AFTER_MS = 500;
const RISE_MS = 420;
const RISE_PX = 40;

const motionAllowed = () => window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches === true;

/** What is left of a distance after `dt` ms. Growth simply adds to the rest, so fast steps never queue up. */
export function glideRest(rest: number, dt: number): number {
  const next = rest * Math.exp(-Math.max(0, Math.min(dt, 64)) / GLIDE_TAU_MS);
  return Math.abs(next) < 0.5 ? 0 : next;
}

export interface FeedMotion {
  /** Call after the feed was laid out anew. Returns false when the caller has to pin the feed itself. */
  follow(): boolean;
  dispose(): void;
}

export function createFeedMotion(list: HTMLElement, inner: HTMLElement, stuck: { current: boolean }): FeedMotion {
  let height = inner.offsetHeight;
  let slotTop = 0;
  let tail = 0;
  let gliding = false;
  // Kept apart from scrollTop, which is rounded: the rest would never reach zero.
  let position = 0;
  let written = 0;
  let last = 0;
  let frame = 0;
  let armTimer: ReturnType<typeof setTimeout> | undefined;

  const slot = () => inner.querySelector<HTMLElement>(":scope > .activity-slot");
  const bottom = () => Math.max(0, list.scrollHeight - list.clientHeight);

  /* The tail - the waiting outline and whatever is below it - moves against the feed at the same speed: on screen the
     outline stands still, and finished steps leave it upwards. */
  const placeTail = () => {
    const shift = tail ? `0 ${-Math.round(tail)}px` : "";
    for (let el: Element | null = slot(); el; el = el.nextElementSibling) (el as HTMLElement).style.translate = shift;
  };

  const step = (now: number) => {
    frame = 0;
    const dt = now - last;
    last = Math.max(last, now);
    tail = glideRest(tail, dt);
    placeTail();
    if (gliding) {
      const max = bottom();
      if (stuck.current && list.scrollTop < Math.min(written, max) - 2) stuck.current = false;
      const rest = glideRest(Math.max(0, max - position), dt);
      gliding = stuck.current && rest > 0;
      if (stuck.current) {
        position = max - rest;
        list.scrollTop = gliding ? max - Math.round(rest) : list.scrollHeight;
        written = list.scrollTop;
      }
    }
    if (tail || gliding) frame = requestAnimationFrame(step);
  };

  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0; tail = 0; gliding = false;
    placeTail();
  };

  const arm = () => {
    clearTimeout(armTimer);
    delete inner.dataset.live;
    if (document.hidden) { stop(); return; }
    armTimer = setTimeout(() => { inner.dataset.live = ""; }, LIVE_AFTER_MS);
  };
  document.addEventListener("visibilitychange", arm);
  arm();
  slotTop = slot()?.offsetTop ?? 0;

  return {
    follow() {
      const grew = inner.offsetHeight - height;
      const nextSlotTop = slot()?.offsetTop ?? 0;
      const slotMoved = nextSlotTop - slotTop;
      height += grew;
      slotTop = nextSlotTop;
      const live = inner.dataset.live !== undefined && motionAllowed();
      if (live && (grew > 0 || slotMoved > 0)) {
        if (slotMoved > 0) tail = Math.min(TAIL_MAX_PX, tail + slotMoved);
        if (stuck.current && grew > 0) {
          if (!gliding) position = written = list.scrollTop;
          gliding = bottom() - position < list.clientHeight * 0.9;
        }
        placeTail();
        if (!frame) { last = performance.now(); frame = requestAnimationFrame(step); }
      }
      return gliding;
    },
    dispose() {
      document.removeEventListener("visibilitychange", arm);
      clearTimeout(armTimer);
      delete inner.dataset.live;
      stop();
    },
  };
}

/** Call before sending; the returned function lets the new bubble rise into its place. The element can be replaced on
    the way (sending, queued, committed), so the one that takes over continues from the same moment. */
export function prepareMessageRise(inner: HTMLElement): () => void {
  if (!motionAllowed()) return () => {};
  const known = new Set(inner.querySelectorAll(".user-bubble"));

  return () => {
    const start = performance.now();
    let target: HTMLElement | undefined;
    const follow = (now: number) => {
      const elapsed = Math.max(0, now - start);
      if (elapsed >= RISE_MS) return;
      const next = [...inner.querySelectorAll<HTMLElement>(".user-bubble")].filter((el) => !known.has(el)).at(-1);
      if (next && next !== target) {
        target = next;
        next.animate(
          [{ opacity: 0, translate: `0 ${RISE_PX}px`, scale: 0.97 }, {}],
          { duration: RISE_MS, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
        ).currentTime = elapsed;
      }
      requestAnimationFrame(follow);
    };
    requestAnimationFrame(follow);
  };
}

const SLIDE_MS = 260;
const SLIDE_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** More rows than this coming or going at once is a reload, not an event worth showing. */
const SLIDE_MAX_CHANGES = 3;

interface PlacedRow { el: HTMLElement; top: number; left: number; width: number; height: number }

/** Keeps a list calm: rows slide to their new places, a new one fades into the gap, a gone one fades out of it.
    Call after every commit; rows are found by `data-motion`. */
export function createListMotion(): (root: HTMLElement, view?: string) => void {
  let placed = new Map<string, PlacedRow>();
  let shownView: string | undefined;
  const slides = new WeakMap<HTMLElement, Animation>();
  const timing = { duration: SLIDE_MS, easing: SLIDE_EASING };

  return (root, view) => {
    const before = placed;
    placed = new Map();
    const sameView = view === shownView;
    shownView = view;
    if (!root.clientHeight) return; // Hidden: whatever is shown next starts still.
    for (const el of root.querySelectorAll<HTMLElement>("[data-motion]")) {
      placed.set(el.dataset.motion!, { el, top: el.offsetTop, left: el.offsetLeft, width: el.offsetWidth, height: el.offsetHeight });
    }
    const came = [...placed.keys()].filter((id) => !before.has(id));
    const gone = [...before.keys()].filter((id) => !placed.has(id));
    if (!before.size || !sameView || came.length + gone.length > SLIDE_MAX_CHANGES || document.hidden || !motionAllowed()) return;

    const stayed = [...placed.keys()].filter((id) => before.has(id));
    const swapped = [...before.keys()].filter((id) => placed.has(id)).some((id, i) => id !== stayed[i]);
    for (const id of stayed) {
      const { el, top, height } = placed.get(id)!;
      const old = before.get(id)!;
      const grew = height - old.height;
      if (grew > 0) {
        // Its new part opens together with the gap below; the negative insets spare the glow of the status slit.
        el.animate([{ clipPath: `inset(-12px -12px ${grew}px -12px)` }, { clipPath: "inset(-12px -12px 0 -12px)" }], timing);
      }
      if (top === old.top) continue;
      // An interrupted slide goes on from where the row is right now.
      const running = slides.get(el);
      const shift = running?.playState === "running" ? parseFloat(getComputedStyle(el).translate.split(" ")[1] ?? "0") || 0 : 0;
      running?.cancel();
      const from = old.top + shift - top;
      const above = swapped && from > 0 ? { zIndex: 1, backgroundColor: "var(--panel)" } : {};
      slides.set(el, el.animate([{ translate: `0 ${from}px`, ...above }, { translate: "0 0", ...above }], timing));
    }
    for (const id of came) {
      placed.get(id)!.el.animate([{ opacity: 0, translate: "0 -6px" }, {}], { ...timing, delay: 100, fill: "backwards" });
    }
    for (const id of gone) {
      const { el, top, left, width } = before.get(id)!;
      const ghost = el.cloneNode(true) as HTMLElement;
      delete ghost.dataset.motion;
      ghost.inert = true;
      ghost.ariaHidden = "true";
      ghost.style.cssText = `position: absolute; top: ${top}px; left: ${left}px; width: ${width}px;`;
      root.append(ghost);
      const fade = ghost.animate([{}, { opacity: 0 }], { duration: 90, easing: "ease-out", fill: "forwards" });
      fade.onfinish = fade.oncancel = () => ghost.remove();
    }
  };
}
